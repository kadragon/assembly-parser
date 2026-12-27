import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { acquireLock } from '../src/ownership.js';
import { archiveOutput } from '../src/rebuild.js';
import { snapshot } from '../src/snapshot.js';
import { writeJson } from '../src/store.js';

// Window-aligned, long closed: every window is due on the first run.
const T0 = Date.UTC(2026, 0, 1, 1, 0, 0);
const STALE = 3;

// An executable fake Claude: never credentials, one log line per call.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
fs.appendFileSync(process.env.CALL_LOG, 'call\\n');
const schema = process.argv[process.argv.indexOf('--json-schema') + 1] ?? '';
process.stdin.resume();
process.stdin.on('end', () => {
  if (schema.includes('topic_id')) {
    const category = JSON.parse(schema).properties.items.items.properties.new_category.enum[0];
    const item = { topic_id: 'new', new_title: '합성 주제', new_category: category, new_description: '합성', notes: '- 합성 메모', members: [], institutions: [] };
    console.log(JSON.stringify({ structured_output: { items: [item] } }));
  } else if (schema.includes('bullets')) {
    console.log(JSON.stringify({ structured_output: { core: '합성 핵심', bullets: [] } }));
  } else console.log('**핵심**: 합성 요약');
});
`;

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-rebuild-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'one');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), { committee: 'Synthetic', subject: 'Fixture' });
  const transcript = path.join(dir, 'transcript.jsonl');
  const caption = (key, ts, text) =>
    fs.appendFileSync(transcript, `${JSON.stringify({ key, ts, text })}\n`);
  caption('a', T0 + 1_000, '첫 발언');
  caption('b', T0 + 6 * 60_000, '둘째 발언');
  fs.writeFileSync(path.join(root, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  const log = path.join(root, 'calls');
  const env = {
    ...process.env,
    PATH: `${root}${path.delimiter}${process.env.PATH}`,
    CALL_LOG: log,
  };
  const run = async (args) => {
    const child = spawn(
      process.execPath,
      ['src/summarize.js', 'one', '--data', root, '--once', ...args],
      { env },
    );
    let stderr = '';
    child.stderr.on('data', (data) => {
      stderr += data;
    });
    const [code] = await once(child, 'close');
    return { code, stderr };
  };
  const calls = () =>
    fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').length : 0;
  const read = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
  return { root, dir, env, run, calls, read, caption };
}

async function ok(fixture, args) {
  const result = await fixture.run(args);
  assert.equal(result.code, 0, result.stderr);
}

async function refused(fixture, args, reason) {
  const state = fixture.read('state.json');
  const before = fixture.calls();
  const result = await fixture.run(args);
  assert.equal(result.code, STALE, result.stderr);
  assert.match(result.stderr, reason);
  assert.equal(fixture.read('state.json'), state, 'stale output must not be rewritten');
  assert.equal(fixture.calls(), before, 'stale output must not reach the model');
}

test('changed focus note or keywords require a rebuild instead of silently reusing summaries', async (t) => {
  const f = setup(t);
  const focus = ['--focus', '기관', '--focus-keywords', 'k1', '--focus-note', '사업 A'];
  await ok(f, focus);
  await refused(
    f,
    ['--focus', '기관', '--focus-keywords', 'k1', '--focus-note', '사업 B'],
    /focusNote/,
  );
  await refused(
    f,
    ['--focus', '기관', '--focus-keywords', 'k2', '--focus-note', '사업 A'],
    /focusKeywords/,
  );
});

test('a caption corrected after its window was summarized marks the output stale', async (t) => {
  const f = setup(t);
  await ok(f, []);
  f.caption('a', T0 + 1_000, '첫 발언 정정');
  await refused(f, [], /changed after it was summarized/);
  // a late caption landing in an earlier, never-summarized window is also a source change
  const g = setup(t);
  await ok(g, []);
  g.caption('late', T0 + 11 * 60_000, '늦은 자막');
  await ok(g, []);
  g.caption('early', T0 - 4 * 60_000, '앞 구간에 늦게 도착');
  await refused(g, [], /changed after it was summarized/);
});

test('a legacy sign ambiguity requires a rebuild even for an unchanged negative', async (t) => {
  for (const original of ['-12%', '12%']) {
    const f = setup(t);
    f.caption('a', T0 + 1_000, original);
    await ok(f, []);
    const state = JSON.parse(f.read('state.json'));
    delete state.windows[T0].signedNumbers;
    // 0.2.30 stored the same fingerprint for both originals.
    state.windows[T0].fingerprint = '750361eafbc1ada6';
    writeJson(path.join(f.dir, 'state.json'), state);
    if (original === '12%') f.caption('a', T0 + 1_000, '-12%');

    await refused(f, [], /01:00 UTC.*cannot verify.*minus sign.*before 0\.2\.31/);
    await ok(f, ['--rebuild']);
    assert.deepEqual(snapshot(f.dir).rebuild.required, []);
  }
});

test('a corrected minus sign in live captions invalidates the summary', async (t) => {
  const f = setup(t);
  f.caption('a', T0 + 1_000, '12%');
  f.caption('b', T0 + 6 * 60_000, '증감률 12%');
  await ok(f, []);
  f.caption('a', T0 + 1_000, '-12%');
  await refused(f, [], /changed after it was summarized/);
  f.caption('b', T0 + 6 * 60_000, '증감률 -12%');
  assert.equal(snapshot(f.dir).rebuild.required.length, 2);
});

test('a stale report too long for a pipe is visibly shortened instead of losing its end', async (t) => {
  const f = setup(t);
  await ok(f, []);
  const state = JSON.parse(f.read('state.json'));
  // summarized windows whose captions are gone: one reason each, over 64 KiB together
  for (let i = 1; i <= 1200; i++) {
    const start = T0 - i * 5 * 60_000;
    state.windows[start] = { start, summary: '합성 요약', fingerprint: 'gone' };
  }
  writeJson(path.join(f.dir, 'state.json'), state);
  await refused(f, [], /^rebuild required:\n- captions for [^…]+…\n$/);
});

// a worker that never gets as far as a test waits for must fail the test, not hang it
const LIMIT = { timeout: 20_000 };
// Runs before summarize.js: earlier logs that leave almost no room in the stderr pipe, and a fast tick.
const FULL_STDERR = `data:text/javascript,${encodeURIComponent(`
  process.stderr.write('x'.repeat(65_499) + '\\n');
  const every = setInterval;
  // Run each initial step normally, then start the fast ticks together after the correction.
  globalThis.setInterval = (fn) => process.once('message', () => every(fn, 100));
  // Observe the failure without draining the stderr FIFO.
  const error = console.error;
  console.error = (...args) => {
    error(...args);
    process.send(args.join(' '));
  };
`)}`;
function start(t, f, args, stderr) {
  const child = spawn(
    process.execPath,
    ['--import', FULL_STDERR, 'src/summarize.js', 'one', '--data', f.root, ...args],
    { env: f.env, stdio: ['ignore', 'ignore', stderr, 'ipc'] },
  );
  t.after(() => child.kill('SIGKILL'));
  return { child, closed: once(child, 'close', { signal: t.signal }) };
}
/** Stderr is a FIFO, because a child_process pipe is read ahead even before anyone listens. */
function startUnread(t, f, args) {
  const fifo = path.join(f.root, 'stderr');
  execFileSync('mkfifo', [fifo]);
  const reader = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  const writer = fs.openSync(fifo, 'w');
  const { child, closed } = start(t, f, args, writer);
  fs.closeSync(writer);
  const read = async () => {
    const chunk = Buffer.alloc(65_536);
    let stderr = Buffer.alloc(0);
    for (let size = 1; size; ) {
      try {
        size = fs.readSync(reader, chunk);
        stderr = Buffer.concat([stderr, chunk.subarray(0, size)]);
      } catch (err) {
        if (err.code !== 'EAGAIN') throw err;
        await delay(10, null, { signal: t.signal }); // still open, nothing to read yet
      }
    }
    fs.closeSync(reader);
    return { code: (await closed)[0], stderr: stderr.toString() };
  };
  return { child, closed, read };
}
const REPORT =
  /^x+\n(rebuild required:\n- captions for [^\n]+ window changed after it was summarized\n)$/;

test(
  'a stale report behind unread stderr output is written before the worker exits',
  LIMIT,
  async (t) => {
    const f = setup(t);
    await ok(f, []);
    f.caption('a', T0 + 1_000, '첫 발언 정정');
    const { closed, read } = startUnread(t, f, ['--once']);
    // read only once the report is waiting, or the worker is already gone
    await Promise.race([closed, delay(1500)]);
    const { code, stderr } = await read();
    assert.equal(code, STALE);
    assert.match(stderr, REPORT);
  },
);

// a member's remark makes the topic due for a fact check
function dueForFactCheck(f) {
  const topic = JSON.parse(f.read('topics/t001.json'));
  topic.entries[0].members = ['합성 위원'];
  writeJson(path.join(f.dir, 'topics', 't001.json'), topic);
}

test(
  'a stale worker starts no further step while its report waits to be read',
  LIMIT,
  async (t) => {
    const f = setup(t);
    await ok(f, []);
    dueForFactCheck(f);
    // a fact check that never answers
    const checks = path.join(f.root, 'checks');
    fs.writeFileSync(
      path.join(f.root, 'claude'),
      `#!/usr/bin/env node
require('node:fs').appendFileSync(${JSON.stringify(checks)}, process.pid + '\\n');
setInterval(() => {}, 1000);
`,
    );
    const { child, read } = startUnread(t, f, ['--factcheck']);
    const pids = () =>
      fs.existsSync(checks) ? fs.readFileSync(checks, 'utf8').trim().split('\n') : [];
    while (!pids().length) await delay(20, null, { signal: t.signal });
    const state = f.read('state.json');
    f.caption('a', T0 + 1_000, '첫 발언 정정');
    child.send('start');
    await delay(1000); // about ten ticks
    assert.equal(child.exitCode, null, 'the worker waits for its report to be read');
    const { code, stderr } = await read();
    assert.equal(code, STALE);
    assert.match(stderr, REPORT);
    assert.equal(pids().length, 1, 'no model call starts after the mismatch');
    assert.equal(f.read('state.json'), state, 'state is not written after the mismatch');
  },
);

test('a fact check that is due again does not start once the output is stale', LIMIT, async (t) => {
  const f = setup(t);
  await ok(f, []);
  dueForFactCheck(f);
  // A failed check is due again on the next tick.
  const checks = path.join(f.root, 'checks');
  fs.writeFileSync(path.join(f.root, 'claude'), `#!/bin/sh\necho call >> '${checks}'\nexit 1\n`);
  const { child, read } = startUnread(t, f, ['--factcheck']);
  // The marker only proves the fake started. Wait for the worker to handle its exit.
  const [failure] = await once(child, 'message', { signal: t.signal });
  assert.match(failure, /fact-check step failed/);
  f.caption('a', T0 + 1_000, '첫 발언 정정');
  child.send('start');
  await delay(1000);
  const { code, stderr } = await read();
  assert.equal(code, STALE);
  const started = fs.readFileSync(checks, 'utf8').trim().split('\n').length;
  assert.equal(started, 1, 'no retry starts after the correction');
  assert.equal(stderr.match(/fact-check step failed/g).length, started);
  assert.match(stderr, /\nrebuild required:\n- [^\n]+\n$/);
});

test('a stale worker still exits when nobody reads its report', LIMIT, async (t) => {
  const f = setup(t);
  await ok(f, []);
  f.caption('a', T0 + 1_000, '첫 발언 정정');
  // sleep never reads its input, and closes it when it ends
  const reader = spawn('sleep', ['1.5'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const { closed } = start(t, f, ['--once'], reader.stdin);
  reader.stdin.destroy();
  const [code] = await closed;
  assert.equal(code, STALE);
});

test('unchanged input resumes without model calls or duplicate entries; presentation flags do not invalidate', async (t) => {
  const f = setup(t);
  await ok(f, ['--focus', '기관', '--focus-keywords', 'k1, k2']);
  const calls = f.calls();
  // `running` records the worker pid on every start; everything derived must stay identical
  const derived = () => {
    const { running, ...rest } = JSON.parse(f.read('state.json'));
    return rest;
  };
  const state = derived();
  const topic = f.read('topics/t001.json');
  await ok(f, ['--focus', ' 기관 ', '--focus-keywords', 'k1,k2', '--factcheck']);
  await ok(f, []); // omitted flags reuse the saved effective settings
  assert.equal(f.calls(), calls);
  assert.deepEqual(derived(), state);
  assert.equal(f.read('topics/t001.json'), topic);
  assert.equal(JSON.parse(topic).entries.length, 2);
  // an explicit flag still overrides the saved value
  await refused(f, ['--window', '10'], /windowMinutes/);
  await refused(f, ['--focus', ''], /focus/);
});

test('explicit rebuild archives state, topics and proposals together and reprocesses in order', async (t) => {
  const f = setup(t);
  await ok(f, ['--window', '10']);
  fs.writeFileSync(path.join(f.dir, 'curation.jsonl'), '{"ops":[]}\n');
  const state = f.read('state.json');
  const topic = f.read('topics/t001.json');
  const transcript = f.read('transcript.jsonl');
  f.caption('a', T0 + 1_000, '첫 발언 정정');
  await refused(f, [], /changed after it was summarized/);
  const before = f.calls();
  await ok(f, ['--rebuild']);
  assert.ok(f.calls() > before);
  const archives = fs.readdirSync(path.join(f.dir, 'archive'));
  assert.equal(archives.length, 1);
  const archived = path.join(f.dir, 'archive', archives[0]);
  assert.equal(fs.readFileSync(path.join(archived, 'state.json'), 'utf8'), state);
  assert.equal(fs.readFileSync(path.join(archived, 'topics', 't001.json'), 'utf8'), topic);
  assert.ok(fs.existsSync(path.join(archived, 'curation.jsonl')));
  assert.equal(fs.existsSync(path.join(f.dir, 'curation.jsonl')), false);
  assert.equal(
    f.read('transcript.jsonl'),
    `${transcript}${JSON.stringify({ key: 'a', ts: T0 + 1_000, text: '첫 발언 정정' })}\n`,
  );
  const rebuilt = JSON.parse(f.read('state.json'));
  assert.equal(rebuilt.settings.windowMinutes, 10, 'omitted --window keeps the saved setting');
  assert.equal(rebuilt.rebuiltFrom, path.join('archive', archives[0]));
  assert.deepEqual(Object.keys(rebuilt.windows).map(Number), [T0]);
  await ok(f, []);
});

test('a failed archive publication leaves live output and the previous archive intact', (t) => {
  const f = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const state = path.join(f.dir, 'state.json');
  writeJson(state, { windows: {} });
  const first = archiveOutput(f.dir, {});
  const archived = path.join(first, 'state.json');
  const original = f.read(archived);

  // The same clock reading makes the next archive collide with the existing one.
  writeJson(state, { windows: { [T0]: { start: T0, summary: 'New' } } });
  const current = f.read('state.json');
  assert.throws(() => archiveOutput(f.dir, {}));
  assert.equal(f.read('state.json'), current);
  assert.equal(f.read(archived), original);
});

test('an interrupted rebuild resumes from its published archive without mixing old and new output', async (t) => {
  const f = setup(t);
  await ok(f, ['--window', '10', '--focus', '기관']);
  // simulate a crash after the archive was published and the old topics were removed
  const archived = path.join(f.dir, 'archive', 'interrupted');
  fs.mkdirSync(archived, { recursive: true });
  fs.copyFileSync(path.join(f.dir, 'state.json'), path.join(archived, 'state.json'));
  fs.cpSync(path.join(f.dir, 'topics'), path.join(archived, 'topics'), { recursive: true });
  const { settings } = JSON.parse(f.read('state.json'));
  writeJson(path.join(f.dir, '.rebuild.json'), {
    archive: path.join('archive', 'interrupted'),
    settings,
  });
  // the crash also removed the live state, so only the marker remembers the requested settings
  fs.rmSync(path.join(f.dir, 'topics'), { recursive: true });
  fs.renameSync(path.join(f.dir, 'state.json'), path.join(f.root, 'old-state.json'));
  const old = fs.readFileSync(path.join(f.root, 'old-state.json'), 'utf8');
  await ok(f, []);
  assert.equal(fs.existsSync(path.join(f.dir, '.rebuild.json')), false);
  const state = JSON.parse(f.read('state.json'));
  assert.notEqual(f.read('state.json'), old);
  assert.equal(state.rebuiltFrom, path.join('archive', 'interrupted'));
  assert.deepEqual(state.settings, settings);
  assert.equal(state.rebuilding, undefined, 'a completed pass clears the rebuilding flag');
  assert.deepEqual(
    fs.readdirSync(path.join(f.dir, 'topics')).filter((n) => n.endsWith('.json')),
    ['t001.json'],
  );
  assert.equal(fs.readFileSync(path.join(archived, 'state.json'), 'utf8'), old);
});

test('a held summarizer lock prevents rebuild writes', async (t) => {
  const f = setup(t);
  await ok(f, []);
  const state = f.read('state.json');
  const release = acquireLock(f.dir, 'summarizer');
  try {
    const result = await f.run(['--rebuild']);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /already owned/);
  } finally {
    release();
  }
  assert.equal(f.read('state.json'), state);
  assert.equal(fs.existsSync(path.join(f.dir, 'archive')), false);
});

test('legacy output without recorded settings stays viewable and unmodified until rebuilt', async (t) => {
  const f = setup(t);
  const legacy = {
    windowMinutes: 5,
    categories: ['기관', '그외'],
    windows: {
      [T0]: {
        start: T0,
        end: T0 + 300_000,
        lineCount: 1,
        summary: '옛 요약',
        routed: true,
        topics: [],
      },
    },
  };
  writeJson(path.join(f.dir, 'state.json'), legacy);
  const view = snapshot(f.dir);
  assert.equal(view.windows[0].summary, '옛 요약');
  assert.match(view.rebuild.required.join(' '), /no recorded settings/);
  await refused(f, ['--focus', '기관'], /no recorded settings/);
  await ok(f, ['--rebuild']);
  const state = JSON.parse(f.read('state.json'));
  assert.equal(state.settings.focus, '기관', 'rebuild derives omitted settings from legacy output');
  assert.deepEqual(snapshot(f.dir).rebuild.required, []);
});

test('speaker-split finals and bulleted notes do not break unchanged output', async (t) => {
  const f = setup(t);
  await ok(f, ['--focus=기관', '--focus-note=- 부설 학교\n- 기숙사']);
  // the STT server re-sends a final with turns split onto "-" lines; the words are unchanged
  f.caption('b', T0 + 6 * 60_000, '둘째\n- 발언');
  await ok(f, []);
  assert.equal(JSON.parse(f.read('state.json')).settings.focusNote, '- 부설 학교\n- 기숙사');
});

test('output written by another state version requires a rebuild', async (t) => {
  const f = setup(t);
  await ok(f, []);
  const state = JSON.parse(f.read('state.json'));
  writeJson(path.join(f.dir, 'state.json'), { ...state, version: 1 });
  await refused(f, [], /state version changed/);
});

test('the documented timing replay agrees with the worker on late sign corrections', async (t) => {
  const f = setup(t);
  const file = path.join(f.dir, 'transcript.jsonl');
  fs.writeFileSync(file, '');
  f.caption('a', null, 'Untimed');
  f.caption('a', T0 + 1000, '12%');
  f.caption('b', T0 + 360000, 'Next');
  await ok(f, []);
  f.caption('a', null, '-12%');
  const stale = snapshot(f.dir).rebuild.required.length;

  const doc = fs.readFileSync(new URL('../docs/live-caption-timing.md', import.meta.url), 'utf8');
  const replay = doc.split(/```js\r?\n/)[1].split('```')[0];
  const output = execFileSync(process.execPath, ['--input-type=module', '-', file], {
    input: replay,
    encoding: 'utf8',
  });
  assert.ok(output.includes(`window 5 min, grace 30 s: ${stale} stale events`), output);
  assert.match(output, /max out-of-order 0 ms/);
});
