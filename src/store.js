import fs from 'node:fs';
import path from 'node:path';
import { isId, parsePlayerUrl } from './meeting.js';
import { Transcript } from './transcript.js';

/**
 * On-disk layout shared by the processes (data/<xcgcd>/); files() is the only place that names it:
 *   meeting.json      written by collect and the application server
 *   transcript.jsonl  appended by collect (raw finals; readers de-duplicate) or written by an upload
 *   session.json      settings and worker status, written by the application server
 *   state.json        written by summarize, read by serve
 *   topics/           one record per topic, written by summarize (see topics.js)
 *   curation.jsonl    proposed topic fixes, appended by summarize
 */
export function meetingDir(arg, root = 'data') {
  const xcgcd = /^https?:/.test(arg) ? parsePlayerUrl(arg).xcgcd : arg;
  if (!isId(xcgcd)) throw new Error('Invalid session identifier');
  const dir = path.resolve(root, xcgcd);
  if (fs.existsSync(dir) && (fs.lstatSync(dir).isSymbolicLink() || !fs.statSync(dir).isDirectory()))
    throw new Error('Session must be a real directory');
  return dir;
}

export const files = (dir) => ({
  meeting: path.join(dir, 'meeting.json'),
  transcript: path.join(dir, 'transcript.jsonl'),
  session: path.join(dir, 'session.json'),
  state: path.join(dir, 'state.json'),
  topics: path.join(dir, 'topics'),
  curation: path.join(dir, 'curation.jsonl'),
});

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw err;
  }
}

// write-then-rename so a concurrent reader never sees a half-written file
export function writeJson(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

// The live collector only appends, so mtime tracks the most recent caption arrival.
export function lastTranscriptWrite(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
}

export function transcriptAppender(file) {
  // The collector holds the writer lock. Separate an unfinished row only when data arrives.
  let prefix = '';
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
  if (size) {
    const fd = fs.openSync(file, 'r');
    try {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) prefix = '\n';
    } finally {
      fs.closeSync(fd);
    }
  }
  return (line) => {
    fs.appendFileSync(file, `${prefix}${JSON.stringify(line)}\n`);
    prefix = '';
  };
}

export function readTranscript(file) {
  const t = new Transcript();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return t;
    throw err;
  }
  for (const row of text.split('\n')) {
    if (!row) continue;
    try {
      t.upsert(JSON.parse(row));
    } catch {
      // An interrupted append can leave a partial row even after collection resumes.
    }
  }
  return t;
}
