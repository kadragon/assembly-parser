#!/usr/bin/env node
// Long-running subtitle collector. Keep this process alive for the whole meeting;
// summarize.js and serve.js can be restarted freely without losing subtitles.
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { collect } from './collector.js';
import { aiSubtitleUrl, fetchMeeting, parsePlayerUrl } from './meeting.js';
import { profileOf } from './profile.js';
import { files, meetingDir, readJson, transcriptAppender, writeJson } from './store.js';
import { exitWhenStopped, underServer, workerLock } from './worker.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { data: { type: 'string', default: 'data' } },
});
if (!positionals[0]) {
  console.error('usage: node src/collect.js <player.asp URL> [--data data]');
  process.exit(1);
}

const ids = parsePlayerUrl(positionals[0]);
const meeting = underServer()
  ? readJson(files(meetingDir(ids.xcgcd, values.data)).meeting)
  : await fetchMeeting(ids);
if (!meeting.live) console.warn('warning: meeting is not live; subtitles may not arrive');
const wsUrl = aiSubtitleUrl(meeting.smiServer);

const dir = meetingDir(meeting.xcgcd, values.data);
fs.mkdirSync(dir, { recursive: true });
const release = workerLock(dir, 'collector');
process.on('exit', release);
const f = files(dir);
if (profileOf(readJson(f.meeting)) !== 'assembly')
  throw new Error('This session was uploaded from a file and has no live broadcast');
writeJson(f.meeting, meeting);

const append = transcriptAppender(f.transcript);
let count = 0;
const stop = collect(wsUrl, {
  onLine(line) {
    append(line);
    if (++count % 50 === 0) console.log(`${count} lines collected`);
  },
});
console.log(`${meeting.committee} — ${meeting.subject}`);
console.log(`collecting into ${f.transcript}`);

exitWhenStopped(stop);
