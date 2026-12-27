import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collect } from '../src/collector.js';
import { alive } from '../src/ownership.js';
import { writeJson } from '../src/store.js';
import { windowStart } from '../src/transcript.js';

test('standalone collector preserves uploads and still collects Assembly sessions', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-collect-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const mock = `
    globalThis.fetch = async () => Response.json({
      xcode: '58', xcgcd: 'one', xstat: 1, xsami: 'wss://smiai.webcast.go.kr:8091/test'
    });
    globalThis.WebSocket = class { addEventListener() {} };
  `;
  const collectOnce = () =>
    spawnSync(
      process.execPath,
      [
        '--import',
        `data:text/javascript,${encodeURIComponent(mock)}`,
        'src/collect.js',
        'https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=one',
        '--data',
        root,
      ],
      { encoding: 'utf8' },
    );
  const meeting = path.join(root, 'one', 'meeting.json');
  const transcript = path.join(root, 'one', 'transcript.jsonl');
  for (const run of ['new', 'existing']) {
    const result = collectOnce();
    assert.equal(result.status, 0, `${run}: ${result.stderr}`);
    assert.equal(JSON.parse(fs.readFileSync(meeting)).xcgcd, 'one');
  }

  writeJson(meeting, { profile: 'general', complete: true, title: 'Upload' });
  fs.writeFileSync(transcript, '{"key":"#2","ts":0,"text":"Original"}\n');
  const contents = () => [meeting, transcript].map((file) => fs.readFileSync(file, 'utf8'));
  const before = contents();
  const refused = collectOnce();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /uploaded/);
  assert.deepEqual(contents(), before);
});

async function viewer(t, setupAfterListen = '') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-serve-'));
  const dir = path.join(root, 'one');
  fs.mkdirSync(dir);
  const state = path.join(dir, 'state.json');
  fs.writeFileSync(state, '{broken');
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), '{"key":"a","ts":1,"text":"Original"}\n');

  // Observe the actual listener without changing its bind address.
  const setup = `
    import { Server } from 'node:http';
    import fs from 'node:fs';
    const listen = Server.prototype.listen;
    Server.prototype.listen = function (...args) {
      this.once('listening', () => {
        ${setupAfterListen}
        process.send(this.address());
      });
      return listen.apply(this, args);
    };
  `;
  const child = spawn(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(setup)}`,
      'src/serve.js',
      'one',
      '--data',
      root,
      '--port',
      '0',
    ],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] },
  );
  const closed = once(child, 'close');
  t.after(async () => {
    child.kill();
    await closed;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const [{ address, port }] = await once(child, 'message', { signal: AbortSignal.timeout(5000) });
  assert.equal(address, '127.0.0.1');
  const get = (route) =>
    fetch(`http://127.0.0.1:${port}/api/${route}`, { signal: AbortSignal.timeout(5000) });
  return { get, state, transcript: path.join(dir, 'transcript.jsonl') };
}

test('standalone viewer binds to loopback and recovers after snapshot repair', async (t) => {
  const { get, state } = await viewer(t);
  assert.equal((await get('state')).status, 500);
  assert.equal(fs.readFileSync(state, 'utf8'), '{broken');
  assert.equal((await (await get('transcript')).json()).lines[0].text, 'Original');
  writeJson(state, { windowMinutes: 10, windows: {} });
  const repaired = await get('state');
  assert.equal(repaired.status, 200);
  assert.equal((await repaired.json()).windowMinutes, 10);
});

async function nextCaption(response) {
  let buffer = '';
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    const match = /data: (.*)\n\n/.exec(buffer);
    if (match) return JSON.parse(match[1]);
  }
  assert.fail('stream ended before a caption arrived');
}

test('standalone viewer retries an interrupted transcript read from the same offset', async (t) => {
  const { get, transcript } = await viewer(
    t,
    `
    const read = fs.readSync;
    fs.readSync = () => {
      fs.readSync = (fd, buffer, offset, length, position) => {
        fs.readSync = read;
        // Leave the last byte of a Korean character, the closing quote, brace and newline.
        return read(fd, buffer, offset, length - 4, position);
      };
      throw new Error('temporary read failure');
    };
  `,
  );
  const stream = await get('live');
  const line = { key: 'b', ts: 2, text: '다음' };
  fs.appendFileSync(transcript, `${JSON.stringify(line)}\n`);
  assert.deepEqual(await nextCaption(stream), line);
});

test('standalone live corrections keep the first timestamp across window boundaries', async (t) => {
  const { get, transcript } = await viewer(t);
  for (const ts of [300001, null]) {
    const stream = await get('live');
    const correction = { key: 'a', ts, text: `정정 ${ts}` };
    fs.appendFileSync(transcript, `${JSON.stringify(correction)}\n`);
    const received = await nextCaption(stream);
    assert.deepEqual(received, { ...correction, ts: 1 });
    assert.deepEqual((await (await get('transcript')).json()).lines, [received]);
  }
});

test('collection reconnects after a disconnect and ignores late events after stop', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sockets = [];
  class Socket extends EventTarget {
    constructor() {
      super();
      sockets.push(this);
    }
    close() {
      this.dispatchEvent(new Event('close'));
    }
  }
  const original = globalThis.WebSocket;
  globalThis.WebSocket = Socket;
  t.after(() => {
    globalThis.WebSocket = original;
  });
  const lines = [];
  const stop = collect('wss://fixture.test', {
    onLine: (line) => lines.push(line.text),
    log: () => {},
  });
  const send = (socket, segment, transcript) =>
    socket.dispatchEvent(
      new MessageEvent('message', {
        data: JSON.stringify({
          segment,
          final: true,
          transcript,
          'send-timestamp': '2026-10-16T10:09:21+09:00',
        }),
      }),
    );
  sockets[0].dispatchEvent(new Event('open'));
  send(sockets[0], 1, 'before');
  sockets[0].close();
  t.mock.timers.tick(30_000);
  assert.equal(sockets.length, 2);
  sockets[1].dispatchEvent(new Event('open'));
  send(sockets[1], 2, 'after');
  assert.deepEqual(lines, ['before', 'after']);

  sockets[1].close();
  stop();
  sockets[1].dispatchEvent(new Event('open'));
  send(sockets[1], 3, 'late');
  t.mock.timers.tick(130000);
  assert.equal(sockets.length, 2);
  assert.deepEqual(lines, ['before', 'after']);
});

async function run(args, env) {
  const child = spawn(process.execPath, ['src/summarize.js', ...args], { env });
  let output = '';
  child.stderr.on('data', (data) => {
    output += data;
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, output);
}

test('real summary CLI finalizes current partial window and leaves unchanged output alone', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-finalize-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'one');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), { committee: 'Synthetic', subject: 'Fixture' });
  const ts = Date.now();
  fs.writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    `${JSON.stringify({ key: 'one', ts, text: 'Synthetic final caption' })}\n`,
  );
  // Exercise the actual CLI transport using an executable fake Claude, never credentials.
  fs.writeFileSync(
    path.join(root, 'claude'),
    `#!/usr/bin/env node\nconst fs=require('node:fs'); fs.appendFileSync(process.env.CALL_LOG,'call\\n'); process.stdin.resume(); process.stdin.on('end',()=>console.log(process.argv.includes('--json-schema') ? JSON.stringify({structured_output:{items:[]}}) : '**핵심** 합성 요약'));\n`,
    { mode: 0o755 },
  );
  const log = path.join(root, 'calls');
  const env = {
    ...process.env,
    PATH: `${root}${path.delimiter}${process.env.PATH}`,
    CALL_LOG: log,
  };
  const args = ['one', '--data', root, '--once'];
  await run(args, env);
  assert.equal(fs.existsSync(log), false);
  await run([...args, '--finalize'], env);
  const state = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.ok(state.windows[windowStart(ts, 300000)].summary);
  assert.equal(state.windows[windowStart(ts, 300000)].routed, true);
  assert.equal(state.finalizedThrough, windowStart(ts, 300000) + 300000);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
  await run([...args, '--finalize'], env);
  assert.equal(fs.readFileSync(log, 'utf8').trim().split('\n').length, 2);
});

test('a window recovered later reaches its topic summary and fact checks', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-recovered-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'one');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), { committee: 'Synthetic', subject: 'Fixture' });
  fs.writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    ['EARLIER', 'LATER']
      .map((text, i) => `${JSON.stringify({ key: text, ts: i * 300000 + 1, text })}\n`)
      .join(''),
  );
  fs.writeFileSync(
    path.join(root, 'claude'),
    `#!/usr/bin/env node
const args = process.argv.join(' ');
let input = '';
process.stdin.on('data', (data) => { input += data; });
process.stdin.on('end', () => {
  const step = ['bullets', 'checks', 'items'].find((key) => args.includes('"' + key + '"'));
  if (!step) return console.log('**핵심** 합성 요약');
  require('node:fs').appendFileSync(process.env.CALL_LOG, JSON.stringify({ step, input }) + '\\n');
  const output = {
    bullets: { core: 'core', bullets: [{ tag: '질의', member: '', institution: '', text: 'text' }] },
    checks: { checks: [] },
    items: { items: [{ topic_id: input.includes('t001') ? 't001' : 'new', new_title: 'Topic', new_category: '', new_description: '', notes: '- ' + ((input.split('<자막>')[1] ?? '').includes('EARLIER') ? 'EARLIER' : 'LATER'), members: ['Kim'], institutions: [] }] },
  }[step];
  console.log(JSON.stringify({ structured_output: output }));
});
`,
    { mode: 0o755 },
  );
  const log = path.join(root, 'calls');
  const env = {
    ...process.env,
    PATH: `${root}${path.delimiter}${process.env.PATH}`,
    CALL_LOG: log,
  };
  const args = ['one', '--data', root, '--once', '--factcheck'];
  await run(args, env);
  // the output a run leaves when it skipped the first window's routing
  const stateFile = path.join(dir, 'state.json');
  const topicFile = path.join(dir, 'topics', 't001.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  delete state.windows[0].routed;
  delete state.windows[0].topics;
  state.windows[0].skipped = true;
  writeJson(stateFile, state);
  const topic = JSON.parse(fs.readFileSync(topicFile, 'utf8'));
  topic.entries.shift();
  writeJson(topicFile, topic);
  fs.rmSync(log);

  await run(args, env);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(
    calls.map((call) => call.step),
    ['items', 'bullets', 'checks'],
  );
  const [, summary, check] = calls.map((call) => call.input);
  // the stored summary cannot take an older record, so the topic is summarized again in time order
  assert.doesNotMatch(summary, /<기존 요약>/);
  assert.match(summary, /EARLIER[\s\S]*LATER/);
  assert.match(check, /EARLIER/);
  assert.doesNotMatch(check, /LATER/);
});

test('summary termination kills active model children and frees writer ownership', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-model-stop-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'one');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), { committee: 'Synthetic', subject: 'Fixture' });
  fs.writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    `${JSON.stringify({ key: 'one', ts: 1, text: 'Synthetic caption' })}\n`,
  );
  fs.writeFileSync(
    path.join(root, 'claude'),
    `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(process.env.PID_LOG,process.pid+'\\n'); setInterval(()=>{},1000);\n`,
    { mode: 0o755 },
  );
  const log = path.join(root, 'pids');
  const child = spawn(process.execPath, ['src/summarize.js', 'one', '--data', root, '--once'], {
    env: { ...process.env, PATH: `${root}${path.delimiter}${process.env.PATH}`, PID_LOG: log },
  });
  t.after(() => child.kill('SIGKILL'));
  const deadline = Date.now() + 15000;
  let pids = [];
  while (pids.length < 2) {
    assert.equal(child.exitCode, null, 'summarizer exited before both models started');
    assert.equal(child.signalCode, null, 'summarizer was killed before both models started');
    assert.ok(Date.now() < deadline, 'timed out waiting for both model PIDs');
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (fs.existsSync(log)) pids = fs.readFileSync(log, 'utf8').trim().split('\n').map(Number);
  }
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(pids.every((pid) => !alive(pid)));
  assert.equal(fs.existsSync(path.join(dir, '.summarizer.lock')), false);
});
