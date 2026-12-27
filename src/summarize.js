#!/usr/bin/env node
// Reads the collected transcript and keeps window summaries (state.json) and
// per-topic records (topics/*.json) up to date. Safe to stop and restart at any time.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { categoryRules } from './categories.js';
import { formatElapsed, isElapsed, profileOf } from './profile.js';
import {
  archiveOutput,
  fingerprint,
  finishRebuild,
  STALE_EXIT,
  STATE_VERSION,
  staleReasons,
  staleReport,
} from './rebuild.js';
import { MODEL, runningJobs, stopModelChildren, watchJobs } from './runner.js';
import { effectiveSettings, SETTING_FLAGS, savedSettings } from './settings.js';
import { files, meetingDir, readJson, readTranscript, writeJson } from './store.js';
import {
  curateTopics,
  factCheckTopic,
  PROMPT_VERSION,
  routeWindow,
  summarizeTopic,
  summarizeWindow,
} from './summarizer.js';
import { pendingFactCheck, pendingSummary, Topics, validateCuration } from './topics.js';
import { closedWindows } from './transcript.js';
import { exitWhenStopped, underServer, workerLock } from './worker.js';

// timestamp every log line so pipeline timing can be read from the log
for (const level of ['log', 'warn', 'error']) {
  const orig = console[level].bind(console);
  console[level] = (...args) =>
    orig(new Date().toLocaleTimeString('ko-KR', { hour12: false }), ...args);
}

const supervised = underServer();
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    data: { type: 'string', default: 'data' },
    ...SETTING_FLAGS,
    ...(supervised && { poll: { type: 'boolean' } }), // automatic live tick from the server
    rebuild: { type: 'boolean', default: false }, // archive all derived output, then summarize from scratch
    finalize: { type: 'boolean', default: false },
    once: { type: 'boolean', default: false }, // process closed windows, then exit
    factcheck: { type: 'boolean', default: false }, // web-check members' factual claims (slow, uses web search)
    curate: { type: 'boolean', default: false }, // review the whole topic list and log proposed fixes (not applied yet)
  },
});
if (!positionals[0]) {
  console.error(
    'usage: node src/summarize.js <player.asp URL | xcgcd> [--window 5] [--focus 기관명 --focus-keywords k1,k2 --focus-note 소관사업 | --categories JSON] [--rebuild] [--once] [--factcheck] [--curate] [--data data]',
  );
  process.exit(1);
}

const dir = meetingDir(positionals[0], values.data);
const f = files(dir);
const meeting = readJson(f.meeting);
if (!meeting) {
  console.error(`${f.meeting} not found; start collect.js first`);
  process.exit(1);
}

if (values.finalize && !values.once) throw new Error('--finalize requires --once');
const profile = profileOf(meeting);
// fact checks search the public web and curation is tuned to Assembly topics
if (profile !== 'assembly' && (values.factcheck || values.curate)) {
  console.error('--factcheck and --curate are only available for Assembly sessions');
  process.exit(1);
}
// an uploaded file is complete: every populated window is due, independent of the clock
const complete = meeting.complete === true;
const release = workerLock(dir, 'summarizer');
process.on('exit', release);
// everything below runs as the session's only summary writer
const resumed = finishRebuild(dir);
if (resumed) console.log(`completed interrupted rebuild; previous output in ${resumed.archive}`);
const settings = effectiveSettings(resumed?.settings ?? savedSettings(readJson(f.state)), values, {
  model: MODEL,
  promptVersion: PROMPT_VERSION,
  profile,
});
const { windowMinutes } = settings;
const leaveServer = exitWhenStopped(stopModelChildren);
const windowMs = windowMinutes * 60_000;
// tail of the previous window passed to the window summary, so a statement cut at the boundary has context
const overlapMs = 60_000;
// captions land in the file a few seconds after their timestamp; wait before closing a window
const graceMs = 30_000;
// a window that keeps failing is skipped after this many tries so later windows are not blocked
const MAX_ATTEMPTS = 3;
// topic curation looks at the whole meeting, so it runs rarely
const CURATE_EVERY_MS = 30 * 60_000;
// the router's categories in order; anything it files elsewhere goes to the fallback
const routing = categoryRules(settings);
const { names: categories, fallback, focusNote } = routing;

// Output is never silently reused or replaced: a mismatch exits until --rebuild is requested.
class StaleError extends Error {}
let exiting = false;
async function exitIfStale(reasons) {
  if (!reasons.length) return;
  exiting = true;
  stopModelChildren();
  // exiting at once would drop whatever the stderr pipe cannot hold yet; the caller never resumes
  await new Promise(() => {
    process.stderr.write(`${staleReport(reasons)}\n`, () => process.exit(STALE_EXIT));
  });
}

/**
 * windows[start] = { start, end, lineCount, fingerprint, signedNumbers?, summary?, error?, routed?, routeError?,
 *                    topics?: [topicId], skipped? }
 */
const fresh = (rebuiltFrom) => ({
  version: STATE_VERSION,
  settings,
  windowMinutes,
  categories,
  // `rebuilding` lasts until the first complete pass, so viewers know output is refilling
  ...(rebuiltFrom && { rebuiltFrom, rebuilding: true }),
  windows: {},
});
let state = readJson(f.state);
if (values.rebuild) {
  const archived = archiveOutput(dir, settings);
  if (archived) console.log(`previous output archived to ${archived}`);
  state = fresh(archived ?? resumed?.archive);
} else {
  await exitIfStale(staleReasons(dir, state, settings, readTranscript(f.transcript)));
  state ??= fresh(resumed?.archive);
}
const save = () => writeJson(f.state, state);
// pid lets serve ignore a list left behind by a process that was killed mid-call
watchJobs(() => {
  state.running = { pid: process.pid, jobs: runningJobs() };
  save();
});
// Standalone runs have no session.json to remember --finalize if a window fails.
// A later ordinary run supersedes that intent.
if (!supervised && values.finalize && !complete) state.cliFinalizingAt = Date.now();
else delete state.cliFinalizingAt;
state.running = { pid: process.pid, jobs: [] };
save();

const fmt = new Intl.DateTimeFormat('ko-KR', {
  timeZone: 'Asia/Seoul',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const fmtTime = (t) => (isElapsed(meeting) ? formatElapsed(t) : fmt.format(t));
const label = (start) => `${fmtTime(start)}–${fmtTime(start + windowMs)}`;

const topics = new Topics(dir, { profile, categories, fallback, fmtTime });

// Run tasks concurrently; keep whatever succeeded, then surface the first failure.
async function settle(tasks) {
  const results = await Promise.allSettled(tasks);
  save();
  const failed = results.find((r) => r.status === 'rejected');
  if (failed) throw failed.reason;
}

async function processWindow(transcript, start) {
  const lines = transcript.between(start, start + windowMs);
  state.windows[start] ??= { start, end: start + windowMs };
  const w = state.windows[start];
  w.lineCount = lines.length;
  // checked against the transcript before every tick; a later correction makes output stale
  w.fingerprint = fingerprint(lines, profile);
  if (profile === 'assembly') w.signedNumbers = true;
  const prev = state.windows[start - windowMs];
  const tasks = [];

  if (!w.summary) {
    console.log(`summarizing ${label(start)} (${lines.length} lines)`);
    tasks.push(
      summarizeWindow({
        meeting,
        label: label(start),
        lines,
        previous: prev?.summary,
        before: transcript.between(start - overlapMs, start),
      }).then(
        (summary) => {
          w.summary = summary;
          delete w.error;
        },
        (err) => {
          w.error = err.message;
          throw err;
        },
      ),
    );
  }
  if (!w.routed) {
    console.log(`routing ${label(start)} into topics`);
    const previousItems = (prev?.topics ?? []).map((id) => {
      const t = topics.get(id);
      return {
        id,
        title: t.title,
        notes: t.entries.find((e) => e.start === prev.start)?.notes ?? '',
      };
    });
    const catalog = topics.list().map(({ id, category, title, description }) => ({
      id,
      category,
      title,
      description,
    }));
    tasks.push(
      routeWindow({
        meeting,
        routing,
        catalog,
        label: label(start),
        lines,
        previousItems,
        knownPeople: topics.speakers(),
        knownOrganizations: topics.organizations(),
      })
        .then((items) => {
          // An explicit empty list means no topics. Keep usable items from a partial answer.
          const usable = items.filter(
            (item) => item.notes && (topics.get(item.topic_id) || item.new_title?.trim()),
          );
          if (items.length && !usable.length)
            throw new Error('Claude returned no usable topic entries');
          if (usable.length < items.length)
            console.warn(
              `Skipped ${items.length - usable.length} unusable topic entries for ${label(start)}`,
            );
          w.topics = topics.record({ start: w.start, end: w.end, label: label(start) }, usable);
          w.routed = true;
          delete w.routeError;
        })
        .catch((err) => {
          w.routeError = err.message;
          throw err;
        }),
    );
  }
  await settle(tasks);
}

// Bounded parallelism so a backlog doesn't spawn dozens of CLI processes at once.
async function pool(items, limit, fn) {
  const queue = [...items];
  const errors = [];
  const workers = Array.from({ length: Math.min(limit, queue.length) }, async () => {
    while (queue.length) await fn(queue.shift()).catch((e) => errors.push(e));
  });
  await Promise.all(workers);
  if (errors.length) throw errors[0];
}

/** Fold each topic's new entries into its rolling summary. */
async function updateTopics() {
  const stale = topics.list().filter((t) => pendingSummary(t).length);
  await pool(stale, 4, async (topic) => {
    const entries = pendingSummary(topic);
    console.log(`updating topic ${topic.id} ${topic.title} (+${entries.length})`);
    // Start over when the summary has only `text` (from before the structured format), or when a
    // window behind it was recovered or replaced: new records are folded in as later ones.
    const previous = topic.summary?.bullets && !topic.summary.missed ? topic.summary : null;
    const summary = await summarizeTopic({
      meeting,
      topic,
      previous,
      entries: previous ? entries : topic.entries,
    });
    topics.setSummary(topic, summary);
  });
}

/** Web-check members' claims in entries added since each topic's last check. */
async function factCheck() {
  const stale = topics.list().filter((t) => pendingFactCheck(t).length);
  await pool(stale, 2, async (topic) => {
    const entries = pendingFactCheck(topic);
    const covered = topic.entries; // taken before the call: entries may change meanwhile
    console.log(`fact-checking topic ${topic.id} ${topic.title} (+${entries.length})`);
    const previous = topic.factcheck?.checks ?? [];
    const checks = await factCheckTopic({ meeting, topic, entries, previous });
    topics.addChecks(topic, checks, covered);
  });
}

/**
 * Ask for merges, moves, renames and category fixes across all topics.
 * Proposal mode: valid ops are only appended to curation.jsonl for review, topics are untouched.
 */
async function curate({ force = false } = {}) {
  const live = topics.list().filter((t) => !t.mergedInto && t.entries.length);
  const until = Math.max(0, ...live.flatMap((t) => t.entries.map((e) => e.end)));
  const last = state.curation;
  if (!force && last && (until <= last.until || Date.now() - last.at < CURATE_EVERY_MS)) return;
  console.log(`curating ${live.length} topics (proposal only)`);
  const raw = await curateTopics({ meeting, routing, topics: live });
  const ops = validateCuration(raw, live, categories);
  const rejected = raw.filter((o) => !ops.includes(o));
  fs.appendFileSync(
    f.curation,
    `${JSON.stringify({ at: Date.now(), until, mode: 'proposal', ops, rejected })}\n`,
  );
  state.curation = { at: Date.now(), until };
  save();
  console.log(
    `curation: ${ops.length} proposals${rejected.length ? `, ${rejected.length} invalid` : ''}`,
  );
}

// Uploads and browser-controlled live sessions run in short-lived workers. Keep failures
// across runs, but only retry a skipped window on an explicit run, never on a timer poll.
// A standalone live summarizer still starts with a fresh retry budget on restart.
const persistAttempts = complete || supervised;
const memory = new Map();
const attempts = {
  get: (start) => (persistAttempts ? state.windows[start]?.attempts : memory.get(start)),
  set(start, n) {
    if (persistAttempts) state.windows[start].attempts = n;
    else memory.set(start, n);
  },
};
if (persistAttempts)
  for (const w of Object.values(state.windows))
    if (w.skipped) w.attempts = values.poll ? MAX_ATTEMPTS : MAX_ATTEMPTS - 1;

async function tick() {
  const transcript = readTranscript(f.transcript);
  const reasons = staleReasons(dir, state, settings, transcript);
  if (reasons.length) throw Object.assign(new StaleError('rebuild required'), { reasons });
  const starts = closedWindows(
    transcript.lines(),
    windowMs,
    values.finalize || complete ? Infinity : Date.now(),
    graceMs,
  )
    .filter((s) => !state.windows[s]?.summary || !state.windows[s].routed)
    .filter((s) => (attempts.get(s) ?? 0) < MAX_ATTEMPTS);
  // windows go in order: each uses the previous window as context and the topic list so far;
  // within a window the summary and topic routing run in parallel
  for (const start of starts) {
    try {
      await processWindow(transcript, start);
      delete state.windows[start].skipped;
      delete state.windows[start].attempts;
      save();
    } catch (err) {
      const n = (attempts.get(start) ?? 0) + 1;
      attempts.set(start, n);
      if (n < MAX_ATTEMPTS) {
        save();
        throw err; // retry next tick, before any later window
      }
      console.error(`${label(start)} failed ${n} times, skipping: ${err.message}`);
      state.windows[start].skipped = true;
      save();
    }
  }
  // A failed topic update must not reopen a completed live window to new captions.
  if (values.finalize) {
    delete state.cliFinalizingAt;
    state.finalizedThrough = Math.max(
      state.finalizedThrough ?? 0,
      ...Object.values(state.windows)
        .filter((w) => w.summary && w.routed)
        .map((w) => w.end),
    );
    save();
  }
  await updateTopics();
  topics.retryExports();
  if (state.rebuilding) {
    delete state.rebuilding;
    save();
  }
  // after the windows, so a review never delays a summary that is due; it never edits topics yet
  if (values.curate) await curate({ force: values.once });
}

console.log(`${meeting.committee} — ${meeting.subject}`);
console.log(`categories: ${categories.join(' / ')}; topics in ${f.topics}`);
if (focusNote) console.log(`focus note: ${focusNote}`);

if (values.once) {
  try {
    await tick();
  } catch (err) {
    if (err instanceof StaleError) await exitIfStale(err.reasons);
    throw err;
  }
  if (values.factcheck) await factCheck();
  leaveServer();
} else {
  // fact checks run on their own loop so slow web searches never hold up window summaries
  const every = (step, name) => {
    let busy = false;
    const loop = async () => {
      if (busy || exiting) return;
      busy = true;
      try {
        await step();
      } catch (err) {
        // collection goes on; summaries wait for an explicit rebuild
        if (err instanceof StaleError) await exitIfStale(err.reasons);
        console.error(`${name} step failed, retrying next tick: ${err.message}`);
      } finally {
        busy = false;
      }
    };
    setInterval(loop, 30_000);
    loop();
  };
  every(tick, 'summary');
  if (values.factcheck) every(factCheck, 'fact-check');
}
