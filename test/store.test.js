import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readTranscript, transcriptAppender } from '../src/store.js';

const row = (ts) => ({ key: String(ts), ts, text: `자막 ${ts}` });
const json = (ts) => JSON.stringify(row(ts));

for (const interrupted of [true, false]) {
  const tail = interrupted ? 'an interrupted UTF-8 caption' : 'a valid unterminated caption';
  test(`resuming after ${tail} preserves bytes and separates new captions`, (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-store-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'transcript.jsonl');
    const original = Buffer.from(`${json(1)}\n${json(2)}`);
    const prefix = interrupted ? original.subarray(0, original.lastIndexOf('막') + 1) : original;
    fs.writeFileSync(file, prefix);

    const append = transcriptAppender(file);
    assert.deepEqual(fs.readFileSync(file), prefix);
    append(row(3));
    append(row(4));
    transcriptAppender(file)(row(5));

    const suffix = Buffer.from(`\n${json(3)}\n${json(4)}\n${json(5)}\n`);
    assert.deepEqual(fs.readFileSync(file), Buffer.concat([prefix, suffix]));
    const expected = interrupted ? [1, 3, 4, 5] : [1, 2, 3, 4, 5];
    assert.deepEqual(readTranscript(file).lines(), expected.map(row));
  });
}
