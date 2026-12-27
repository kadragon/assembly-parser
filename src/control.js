import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTranscript } from './importer.js';
import { aiSubtitleUrl, fetchMeeting, parsePlayerUrl, playerUrl } from './meeting.js';
import { acquireLock } from './ownership.js';
import { profileOf } from './profile.js';
import {
  readStaleReport,
  STALE_EXIT,
  staleReasons,
  staleReport,
  windowsWithOutput,
} from './rebuild.js';
import { applyConfig, configFlags, outputConfig, validateConfig } from './settings.js';
import {
  files,
  lastTranscriptWrite,
  meetingDir,
  readJson,
  readTranscript,
  writeJson,
} from './store.js';
import { startWorker } from './worker.js';

// characters from the end of a failed worker's output, shown as its error
const KEPT_ERROR = 4000;
const here = path.dirname(fileURLToPath(import.meta.url));
const complete = (entry) => entry.meeting?.complete === true;
// Partial finalization can save either result before the worker records finalizedThrough.
// A still-open window with saved output must survive a rebuild and block new collection.
function finalizedBoundary(dir, state) {
  const now = Date.now();
  let boundary = state?.finalizedThrough ?? 0;
  const open = Object.values(state?.windows ?? {}).filter((w) => w.end > now);
  for (const w of windowsWithOutput(dir, open)) boundary = Math.max(boundary, w.end);
  return boundary;
}

function finalStatus(state) {
  const skipped = Object.values(state?.windows ?? {}).some(
    (w) => w.skipped && (!w.summary || !w.routed),
  );
  return skipped ? 'incomplete' : 'complete';
}
export function validatePort(value) {
  if (!/^\d+$/.test(String(value)) || Number(value) < 1 || Number(value) > 65535)
    throw new Error('Port must be an integer from 1 to 65535');
  return Number(value);
}

export class Sessions {
  constructor(
    root,
    {
      resolveMeeting = fetchMeeting,
      worker = (role) => path.join(here, role === 'collector' ? 'collect.js' : 'summarize.js'),
      interval = 30000,
    } = {},
  ) {
    this.root = path.resolve(root);
    this.resolveMeeting = resolveMeeting;
    this.worker = worker;
    this.entries = new Map();
    this.pending = [];
    this.summary = null;
    this.closing = false;
    this.chain = Promise.resolve();
    this.timer = setInterval(() => {
      for (const entry of this.entries.values())
        if (entry.collector && entry.state.summary === 'idle') this.enqueue(entry, { poll: true });
    }, interval);
  }
  serial(fn) {
    const run = this.chain.then(() => {
      if (this.closing) throw new Error('Server is stopping');
      return fn();
    });
    this.chain = run.catch(() => {});
    return run;
  }
  dir(id) {
    return meetingDir(id, this.root);
  }
  load(id) {
    if (this.entries.has(id)) return this.entries.get(id);
    const dir = this.dir(id);
    const meeting = readJson(files(dir).meeting);
    if (!meeting) throw new Error('Session not found');
    const saved = readJson(files(dir).session);
    const entry = {
      id,
      dir,
      meeting,
      config: saved?.config ?? null,
      finalizing: saved?.finalizing ?? false,
      state: saved?.state ?? { collection: 'stopped', summary: 'idle' },
      collector: null,
      summarizer: null,
    };
    if (['running', 'starting'].includes(entry.state.collection)) {
      entry.state.collection = 'interrupted';
      const observed = entry.state.lastObservedAt ?? entry.state.startedAt;
      const written = lastTranscriptWrite(files(dir).transcript);
      entry.state.missedSince = written > observed && written <= Date.now() ? written : observed;
    }
    if (['running', 'queued'].includes(entry.state.summary)) entry.state.summary = 'interrupted';
    if (['complete', 'incomplete'].includes(entry.state.summary))
      entry.state.summary = finalStatus(readJson(files(dir).state));
    this.entries.set(id, entry);
    return entry;
  }
  view(entry) {
    const view = { id: entry.id, meeting: entry.meeting, config: entry.config, ...entry.state };
    if (entry.state.collection === 'running' && entry.hasSkippedWindows)
      view.hasSkippedWindows = true;
    if (!entry.config) {
      // what the settings editor starts from for output made outside the browser
      try {
        view.outputConfig = outputConfig(readJson(files(entry.dir).state));
      } catch {}
    }
    return view;
  }
  list() {
    this.warnings = [];
    if (!fs.existsSync(this.root)) return [];
    return fs
      .readdirSync(this.root, { withFileTypes: true })
      .filter(
        (d) =>
          d.isDirectory() &&
          !d.name.startsWith('.') &&
          fs.existsSync(files(path.join(this.root, d.name)).meeting),
      )
      .flatMap((d) => {
        try {
          return [this.view(this.load(d.name))];
        } catch (error) {
          this.warnings.push(`${d.name}: ${error.message}`);
          return [];
        }
      });
  }
  save(entry) {
    const finalizing = entry.finalizing || entry.afterPoll?.finalizing;
    writeJson(files(entry.dir).session, {
      config: entry.config,
      state: entry.state,
      // Retry must remember whether a failed or interrupted live run included the partial window.
      ...(finalizing && !complete(entry) && { finalizing: true }),
    });
  }
  /** The summary lock is held while the session collects, summarizes or waits in the queue. */
  releaseSummary(entry) {
    if (entry.collector || entry.summarizer || this.pending.includes(entry)) return;
    entry.summaryRelease?.();
    entry.summaryRelease = null;
  }
  async start(input) {
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).some((k) => !['url', 'config'].includes(k))
    )
      throw new Error('Invalid start payload');
    if (typeof input.url !== 'string' || input.url.length > 2048)
      throw new Error('Invalid player URL');
    const ids = parsePlayerUrl(input.url);
    const config = validateConfig(input.config);
    const dir = this.dir(ids.xcgcd);
    const existing = fs.existsSync(files(dir).meeting) ? this.load(ids.xcgcd) : null;
    if (existing && profileOf(existing.meeting) !== 'assembly')
      throw new Error('This session was uploaded from a file and has no live broadcast');
    if (existing?.collector) {
      // New settings never touch saved output: the next summary run reports it as stale
      // and waits for an explicit rebuild while collection goes on.
      if (JSON.stringify(config) !== JSON.stringify(existing.config)) {
        this.save({ ...existing, config });
        existing.config = config;
        this.enqueue(existing);
      }
      return this.view(existing);
    }
    const meeting = await this.resolveMeeting(ids);
    if (
      meeting.xcode !== ids.xcode ||
      meeting.xcgcd !== ids.xcgcd ||
      typeof meeting.committee !== 'string' ||
      typeof meeting.subject !== 'string'
    )
      throw new Error('Meeting metadata does not identify this broadcast');
    // The catalog may be stale; recheck before any write or worker start.
    if (!meeting.live)
      throw new Error('This meeting is not live now; refresh the list or choose another meeting');
    aiSubtitleUrl(meeting.smiServer);
    if (existing?.finalizing && existing.summarizer)
      throw new Error('Finalization is running; wait for it to finish before resuming');
    const summaryState = readJson(files(dir).state);
    const hasSkippedWindows = finalStatus(summaryState) === 'incomplete';
    const finalizedThrough = finalizedBoundary(dir, summaryState);
    if (finalizedThrough > Date.now()) {
      throw new Error(
        `The current window was finalized; resume after ${new Date(finalizedThrough).toISOString()} to avoid missing new captions in its summary`,
      );
    }
    fs.mkdirSync(dir, { recursive: true });
    const release = acquireLock(dir, 'collector');
    let summaryRelease;
    try {
      summaryRelease = existing?.summaryRelease ?? acquireLock(dir, 'summarizer');
    } catch (error) {
      release();
      throw error;
    }
    const entry = existing ?? { id: ids.xcgcd, dir, state: {}, collector: null, summarizer: null };
    entry.meeting = meeting;
    entry.hasSkippedWindows = hasSkippedWindows;
    entry.config = config;
    entry.summaryRelease = summaryRelease;
    entry.url = input.url;
    if (entry.state.stoppedAt || entry.state.missedSince)
      entry.state.gap = { from: entry.state.missedSince ?? entry.state.stoppedAt, to: Date.now() };
    this.pending = this.pending.filter((pending) => pending !== entry);
    entry.finalizing = false;
    delete entry.afterPoll;
    entry.state.collection = 'running';
    entry.state.summary = entry.summarizer ? 'running' : 'idle';
    entry.state.startedAt = Date.now();
    entry.state.lastObservedAt = Date.now();
    delete entry.state.collectionError;
    delete entry.state.summaryError;
    this.entries.set(entry.id, entry);
    try {
      writeJson(files(dir).meeting, meeting);
      this.save(entry);
      entry.collector = this.launch(entry, 'collector', [input.url, '--data', this.root], release);
      this.enqueue(entry);
    } catch (error) {
      await entry.collector?.stop();
      release();
      this.releaseSummary(entry);
      entry.state.collection = 'error';
      entry.state.collectionError = error.message;
      this.save(entry);
      throw error;
    }
    return this.view(entry);
  }
  /**
   * Import a whole transcript file (JSONL, SRT or WebVTT) as a new, complete general session. The
   * file is validated and staged under a hidden name first, so a rejected upload never appears in
   * the session list.
   */
  upload(input) {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some((k) => !['id', 'title', 'config', 'content', 'format'].includes(k))
    )
      throw new Error('Invalid upload payload');
    if (typeof input.id !== 'string') throw new Error('Invalid session identifier');
    const dir = this.dir(input.id);
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title || title.length > 200 || [...title].some((c) => c < ' ' || c === '\x7f'))
      throw new Error('Title must be 1 to 200 characters on one line');
    const config = validateConfig(input.config);
    const { lines, duration, format } = parseTranscript(input.content, input.format ?? 'jsonl');
    if (fs.existsSync(dir) || this.entries.has(input.id))
      throw new Error(`Session ${input.id} already exists; choose another session ID`);
    fs.mkdirSync(this.root, { recursive: true });
    const staging = fs.mkdtempSync(path.join(this.root, `.upload-${input.id}-`));
    try {
      writeJson(files(staging).meeting, {
        version: 1,
        source: 'upload',
        format,
        profile: 'general',
        timeBasis: 'elapsed',
        complete: true,
        title,
        committee: '',
        subject: title,
        date: '',
        importedAt: new Date().toISOString(),
        cues: lines.length,
        duration,
      });
      fs.writeFileSync(
        files(staging).transcript,
        lines.map((line) => `${JSON.stringify(line)}\n`).join(''),
      );
      writeJson(files(staging).session, {
        config,
        state: { collection: 'imported', summary: 'idle' },
      });
      fs.renameSync(staging, dir);
    } catch (error) {
      fs.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    const entry = this.load(input.id);
    this.enqueue(entry, { finalizing: true });
    return this.view(entry);
  }
  /**
   * Save new settings for an existing session. Saved output is never touched here: a change that
   * affects it pauses summaries as stale until an explicit rebuild, and reverting the change
   * clears that again.
   */
  configure(id, input) {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      Object.keys(input).some((k) => k !== 'config')
    )
      throw new Error('Invalid settings payload');
    const config = validateConfig(input.config);
    const entry = this.load(id);
    if (JSON.stringify(config) === JSON.stringify(entry.config)) return this.view(entry);
    // Publish the change in memory only after the check and the session write succeed.
    const updated = { ...entry, config, state: { ...entry.state } };
    // A running summary still uses the old settings: check once it finishes. A queued one
    // starts with the new settings and reports stale output itself.
    if (entry.summarizer) updated.recheck = true;
    else if (!this.pending.includes(entry)) this.recheck(updated);
    this.save(updated);
    Object.assign(entry, updated);
    return this.view(entry);
  }
  /** Compare saved output with the session's settings, without starting a worker. */
  recheck(entry, state = readJson(files(entry.dir).state)) {
    entry.recheck = false;
    // without state there is no summary to compare; leftover topics are the worker's to report
    const reasons = state
      ? staleReasons(
          entry.dir,
          state,
          // model and prompt changes are the worker's to report
          applyConfig(state.settings, entry.config),
          // legacy output is stale whatever its captions say, so they are not read
          state.settings && readTranscript(files(entry.dir).transcript),
        )
      : [];
    if (reasons.length) {
      if (entry.state.summary !== 'stale') entry.state.summaryBeforeStale = entry.state.summary;
      entry.state.summary = 'stale';
      entry.state.staleReasons = staleReport(reasons);
    } else if (entry.state.summary === 'stale' && entry.state.summaryBeforeStale) {
      // only a pause this check started is lifted; a worker-reported one waits for a rebuild
      entry.state.summary = entry.state.summaryBeforeStale;
      delete entry.state.summaryBeforeStale;
      delete entry.state.staleReasons;
    }
  }
  launch(entry, role, args, release = () => {}) {
    const field = role === 'collector' ? 'collection' : 'summary';
    return startWorker(this.worker(role), args, ({ code, error, output, stopped }) => {
      release();
      entry[role] = null;
      let state;
      if (role === 'summarizer') {
        try {
          state = readJson(files(entry.dir).state);
          if (state && entry.state.collection === 'running')
            entry.hasSkippedWindows = finalStatus(state) === 'incomplete';
        } catch (cause) {
          // The worker may have failed on this same file. Keep its diagnostic and drain the queue.
          if (code === 0) error = new Error(`Cannot read summary state: ${cause.message}`);
        }
      }
      if (stopped) {
        // A shutdown interrupts live finalization. Explicit Stop cancels it.
        const interrupted =
          this.closing && role === 'summarizer' && entry.finalizing && !complete(entry);
        entry.state[field] = interrupted ? 'interrupted' : 'stopped';
      } else if (role === 'summarizer' && code === STALE_EXIT) {
        entry.state.summary = 'stale';
        entry.state.staleReasons = readStaleReport(output);
      } else if (error || code !== 0) {
        entry.state[field] = 'error';
        entry.state[`${field}Error`] =
          error?.message ?? (output.slice(-KEPT_ERROR) || `Worker exited ${code}`);
      } else
        entry.state[field] =
          role === 'collector' ? 'stopped' : entry.finalizing ? finalStatus(state) : 'idle';
      if (role === 'collector') {
        entry.state.stoppedAt = Date.now();
        entry.state.missedSince = Date.now();
      }
      if (role === 'summarizer') {
        this.summary = null;
        entry.rebuilding = false;
        if (code !== STALE_EXIT) {
          delete entry.state.staleReasons;
          delete entry.state.summaryBeforeStale;
        }
        if (entry.recheck && code === 0 && !error && !stopped) {
          try {
            this.recheck(entry, state);
          } catch (cause) {
            entry.state.summary = 'error';
            entry.state.summaryError = `Cannot check summary settings: ${cause.message}`;
          }
        }
        const rebuiltFrom = state?.rebuiltFrom;
        if (rebuiltFrom) entry.state.lastArchive = rebuiltFrom;
        const retry = entry.afterPoll;
        delete entry.afterPoll;
        if (this.closing && retry?.finalizing) {
          // Shutdown prevents the accepted follow-up from entering the queue.
          entry.finalizing = true;
          entry.state.summary = 'interrupted';
        } else if (retry && !stopped && entry.state.summary !== 'stale') this.enqueue(entry, retry);
      }
      this.releaseSummary(entry);
      this.save(entry);
      if (!this.closing) this.drain();
    });
  }
  enqueue(entry, { finalizing = false, rebuilding = false, poll = false } = {}) {
    if (entry.stopping || this.closing) return;
    // An explicit retry includes skipped windows. Upgrade a queued poll in place, or
    // coalesce retries into one follow-up if the poll already has its arguments.
    if (entry.summarizer) {
      if (entry.poll && !poll) {
        entry.afterPoll = { finalizing };
        if (finalizing) this.save(entry);
      }
      return;
    }
    if (this.pending.includes(entry)) {
      if (!poll) entry.poll = false;
      if (finalizing && !entry.finalizing) {
        entry.finalizing = true;
        this.save(entry);
      }
      return;
    }
    entry.finalizing = finalizing;
    entry.rebuilding = rebuilding;
    entry.poll = poll;
    entry.state.summary = 'queued';
    this.pending.push(entry);
    this.save(entry);
    this.drain();
  }
  drain() {
    if (this.summary || this.closing) return;
    const entry = this.pending.shift();
    if (!entry) return;
    try {
      entry.summaryRelease ??= acquireLock(entry.dir, 'summarizer');
      const args = ['--data', this.root, ...configFlags(entry.config), '--once'];
      if (entry.finalizing) args.push('--finalize');
      if (entry.rebuilding) args.push('--rebuild');
      if (entry.poll) args.push('--poll');
      args.push('--', entry.id); // A session ID can start with a hyphen.
      entry.state.summary = 'running';
      delete entry.state.summaryError;
      this.save(entry);
      entry.summarizer = this.launch(entry, 'summarizer', args);
      this.summary = entry;
    } catch (error) {
      entry.state.summary = 'error';
      entry.state.summaryError = error.message;
      this.releaseSummary(entry);
      this.save(entry);
      this.drain();
    }
  }
  async action(id, action) {
    const entry = this.load(id);
    if (action === 'resume') {
      if (complete(entry)) throw new Error('Uploaded sessions have no live collection to resume');
      if (!entry.config) throw new Error('Use URL entry to configure this session');
      return this.start({
        url: playerUrl({ xcode: entry.meeting.xcode, xcgcd: id }),
        config: entry.config,
      });
    }
    if (action === 'stop') {
      entry.stopping = true;
      try {
        this.pending = this.pending.filter((e) => e !== entry);
        await entry.collector?.stop();
        await entry.summarizer?.stop();
        this.releaseSummary(entry);
        entry.state.summary = 'stopped';
        // an uploaded file has nothing left to collect, so nothing can be missed
        if (!complete(entry)) {
          entry.state.collection = 'stopped';
          entry.state.stoppedAt = Date.now();
          entry.state.missedSince = Date.now();
        }
        this.save(entry);
      } finally {
        entry.stopping = false;
      }
    } else if (action === 'rebuild') {
      if (entry.summarizer) throw new Error('A summary is running; rebuild after it finishes');
      const previous = readJson(files(entry.dir).state);
      entry.config ??= outputConfig(previous);
      this.pending = this.pending.filter((e) => e !== entry);
      // The old window may just have closed, but a longer replacement can still be open.
      const status = entry.state.summaryBeforeStale ?? entry.state.summary;
      // A standalone CLI run can follow a browser Stop. A subsequent collection
      // supersedes it even if stale settings prevent the next worker from saving.
      const lastCollection = Math.max(entry.state.startedAt ?? 0, entry.state.stoppedAt ?? 0);
      const finishing =
        (entry.finalizing && status !== 'stopped') || previous?.cliFinalizingAt > lastCollection;
      this.enqueue(entry, {
        finalizing:
          complete(entry) ||
          (!entry.collector && (finishing || Boolean(finalizedBoundary(entry.dir, previous)))),
        rebuilding: true,
      });
    } else if (action === 'retry' || action === 'finalize') {
      if (!entry.config) throw new Error('Legacy session cannot be reconfigured yet');
      if (action === 'finalize' && entry.collector)
        throw new Error('Stop collection before finalizing');
      if (action === 'finalize' && entry.summarizer && !entry.finalizing && !entry.poll)
        throw new Error('A summary is running; wait for it to finish before finalizing');
      const retryFinal =
        !entry.collector &&
        (entry.afterPoll?.finalizing ||
          entry.state.summary === 'incomplete' ||
          (['error', 'interrupted'].includes(entry.state.summary) && entry.finalizing));
      this.enqueue(entry, { finalizing: action === 'finalize' || complete(entry) || retryFinal });
    } else throw new Error('Unknown action');
    return this.view(entry);
  }
  async close() {
    this.closing = true;
    clearInterval(this.timer);
    await this.chain;
    this.pending = [];
    await Promise.all(
      [...this.entries.values()].map(async (entry) => {
        await entry.collector?.stop();
        await entry.summarizer?.stop();
        this.releaseSummary(entry);
      }),
    );
  }
}
