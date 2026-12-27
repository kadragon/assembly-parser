import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatElapsed, isElapsed } from './profile.js';
import { files, readJson, writeJson } from './store.js';
import { loadTopics } from './topics.js';
import { windowStart } from './transcript.js';

/**
 * Derived output (state.json, topics/, curation.jsonl) depends on the settings and source text
 * it was made from. Both are recorded, and a mismatch stops summarizing until an explicit
 * rebuild archives the old output. There is no partial replay: routing and rolling summaries
 * depend on every earlier window.
 */
export const STATE_VERSION = 2;
// summarize.js writes a stale report and exits with this code when output needs an explicit rebuild
export const STALE_EXIT = 3;
const STALE_LEAD = 'rebuild required:';
// The report is shown in the browser and saved with the session, and must fit in the worker output
// that worker.js keeps.
const REPORT_LIMIT = 20_000;
export function staleReport(reasons) {
  const report = `${STALE_LEAD}\n${reasons.map((r) => `- ${r}`).join('\n')}`;
  return report.length > REPORT_LIMIT ? `${report.slice(0, REPORT_LIMIT)}…` : report;
}
/** The report at the end of a worker's output, which also holds progress logs. */
export const readStaleReport = (output) =>
  // matched as a whole line, so a setting that contains the same words is not taken for it
  `\n${output}`.slice(`\n${output}`.lastIndexOf(`\n${STALE_LEAD}\n`)).trim();
const DERIVED = ['state', 'topics', 'curation'];
const marker = (dir) => path.join(dir, '.rebuild.json');

// The STT server re-sends a final with speaker turns split onto "-" lines; only a change in
// the words themselves counts as a correction. Keep minus signs attached to numbers.
const words = (text) => text.replace(/^-(?!\d)/gm, '').replace(/\s+/g, '');
const hashInput = (input) =>
  createHash('sha256').update(JSON.stringify(input)).digest('hex').slice(0, 16);

export function fingerprint(lines, profile) {
  // Uploaded speakers and literal text (including minus signs) are part of the model input.
  const upload = profile === 'general';
  const input = lines.map((l) => (upload ? [l.key, l.speaker, l.text] : [l.key, words(l.text)]));
  const digest = hashInput(input);
  return upload ? `upload:${digest}` : digest;
}

// Older uploads used the same comparison as live captions. Keep reading them until rebuilt.
export const captionsChanged = (w, lines) =>
  w.fingerprint !==
  fingerprint(lines, w.fingerprint?.startsWith('upload:') ? 'general' : 'assembly');

// Only explain a mismatch. Before 0.2.31, both -12 and 12 could produce this same hash.
function ambiguousSign(w, lines) {
  if (w.signedNumbers || w.fingerprint?.startsWith('upload:')) return false;
  const legacy = lines.map((l) => [l.key, l.text.replace(/^-/gm, '').replace(/\s+/g, '')]);
  return w.fingerprint === hashInput(legacy);
}

const minute = (t) => new Date(t).toISOString().slice(11, 16);
// uploaded files carry elapsed time, which must not be shown as a clock time
const windowName = (dir, start) =>
  isElapsed(readJson(files(dir).meeting))
    ? `${formatElapsed(start)} elapsed`
    : `${minute(start)} UTC`;

// Category lists are long: name them, mark the fallback (*), and when only details changed,
// name just the categories whose details did.
const categoryNames = (list) =>
  list ? list.map((c) => `${c.name}${c.fallback ? '*' : ''}`).join(', ') : '(none)';
const change = (key, from, to) => {
  if (key !== 'categories')
    return `${key} changed: ${JSON.stringify(from)} → ${JSON.stringify(to)}`;
  const [before, after] = [categoryNames(from), categoryNames(to)];
  if (before !== after) return `categories changed: ${before} → ${after}`;
  const edited = to.filter((c, i) => JSON.stringify(c) !== JSON.stringify(from[i]));
  return `categories changed: descriptions or keywords of ${categoryNames(edited)}`;
};

// Routing can fail after publishing some topic JSON files. Check the committed
// entries only for windows whose state alone cannot tell us whether output exists.
export function windowsWithOutput(dir, windows) {
  let recorded;
  return windows.filter((w) => {
    if (w.summary || w.routed) return true;
    recorded ??= new Set(loadTopics(dir).flatMap((t) => t.entries.map((e) => e.start)));
    return recorded.has(w.start);
  });
}

/** Why existing output no longer matches the requested settings or the transcript; [] if it does. */
export function staleReasons(dir, state, settings, transcript) {
  if (!state) return fs.existsSync(files(dir).topics) ? ['topics exist without summary state'] : [];
  if (!state.settings) return ['existing output has no recorded settings (legacy format)'];
  const reasons = [];
  if (state.version !== STATE_VERSION)
    reasons.push(`state version changed: ${state.version} → ${STATE_VERSION}`);
  // output saved before profiles existed is Assembly output
  const saved = { profile: 'assembly', ...state.settings };
  const next = { profile: 'assembly', ...settings };
  // both sides' keys: categories are recorded only while set
  for (const reason of [...new Set([...Object.keys(next), ...Object.keys(saved)])]
    .filter((k) => JSON.stringify(saved[k]) !== JSON.stringify(next[k]))
    .map((k) => change(k, saved[k], next[k])))
    reasons.push(reason);
  // one pass over the transcript: the snapshot API runs this every second
  const windowMs = state.settings.windowMinutes * 60_000;
  const byWindow = new Map();
  for (const line of transcript.lines()) {
    const start = windowStart(line.ts, windowMs);
    if (!byWindow.has(start)) byWindow.set(start, []);
    byWindow.get(start).push(line);
  }
  const done = windowsWithOutput(dir, Object.values(state.windows));
  const changed = new Map();
  for (const w of done) {
    const lines = byWindow.get(w.start) ?? [];
    if (captionsChanged(w, lines)) changed.set(w.start, ambiguousSign(w, lines));
  }
  // a window that gains its first captions after later windows were summarized
  const last = Math.max(-Infinity, ...done.map((w) => w.start));
  const late = [...byWindow.keys()].filter((s) => s < last && !state.windows[s]);
  for (const start of [...changed.keys(), ...late].sort((a, b) => a - b)) {
    const name = windowName(dir, start);
    reasons.push(
      changed.get(start)
        ? `${name} window: cannot verify the original minus sign because versions before 0.2.31 ignored it. Rebuild from the current captions.`
        : `captions for ${name} window changed after it was summarized`,
    );
  }
  return reasons;
}

/**
 * Completes a rebuild that stopped after its archive was published.
 * Returns { archive, settings } so the rebuild continues with the settings it was asked for.
 */
export function finishRebuild(dir) {
  const pending = readJson(marker(dir));
  if (!pending) return null;
  for (const key of DERIVED) fs.rmSync(files(dir)[key], { recursive: true, force: true });
  fs.rmSync(marker(dir));
  return pending;
}

/**
 * Copy all derived output into archive/<time>/ and publish it with one rename before anything
 * live is removed, so an interruption at any point leaves a complete copy somewhere.
 * Returns the archive path relative to the session, or null when there was nothing to keep.
 */
export function archiveOutput(dir, settings) {
  const present = DERIVED.filter((key) => fs.existsSync(files(dir)[key]));
  if (!present.length) return null;
  const name = new Date().toISOString().replace(/[:.]/g, '-');
  const staging = path.join(dir, 'archive', `.${name}.tmp`);
  fs.mkdirSync(staging, { recursive: true });
  for (const key of present) fs.cpSync(files(dir)[key], files(staging)[key], { recursive: true });
  const archive = path.join('archive', name);
  fs.renameSync(staging, path.join(dir, archive));
  writeJson(marker(dir), { archive, settings });
  finishRebuild(dir);
  return archive;
}

export const rebuildPending = (dir) => fs.existsSync(marker(dir));
