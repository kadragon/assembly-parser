import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startApp } from '../src/app.js';
import { acquireLock, alive } from '../src/ownership.js';
import { writeJson } from '../src/store.js';

const player = (id) => `https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=${id}`;
const metadata = (ids) => ({
  ...ids,
  committee: '테스트 위원회',
  subject: '합성 회의',
  date: '2026-10-24',
  live: true,
  smiServer: 'wss://smiai.webcast.go.kr:8091/aistt/test',
});
async function until(fn) {
  const end = Date.now() + 5000;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('condition not reached');
}
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-api-'));
  const collector = path.join(root, 'collector.cjs');
  const summary = path.join(root, 'summary.cjs');
  fs.writeFileSync(
    collector,
    `const fs=require('node:fs'); const path=require('node:path'); const root=process.argv[process.argv.indexOf('--data')+1]; const id=new URL(process.argv[2]).searchParams.get('xcgcd'); fs.appendFileSync(path.join(root,'workers.jsonl'),JSON.stringify({role:'collector',pid:process.pid,id,args:process.argv})+'\\n'); setInterval(()=>{},1000);`,
  );
  fs.writeFileSync(
    summary,
    `const fs=require('node:fs'); const path=require('node:path'); const root=process.argv[process.argv.indexOf('--data')+1]; fs.appendFileSync(path.join(root,'workers.jsonl'),JSON.stringify({role:'summary',pid:process.pid,id:process.argv.at(-1),args:process.argv})+'\\n'); if(fs.existsSync(path.join(root,'fail'))) { console.error(fs.readFileSync(path.join(root,'fail'),'utf8')||'synthetic model failure'); process.exit(2); } if(process.argv.includes('--rebuild')) fs.writeFileSync(path.join(root,process.argv.at(-1),'state.json'),JSON.stringify({windows:{},rebuiltFrom:'archive/synthetic'})); else if(fs.existsSync(path.join(root,'stale'))) { console.log('progress log'); console.error(fs.readFileSync(path.join(root,'stale'),'utf8')||'rebuild required:\\n- focus changed'); process.exit(3); } setTimeout(()=>process.exit(0),200);`,
  );
  const app = await startApp({
    root,
    port: 0,
    resolveMeeting: async (ids) => metadata(ids),
    worker: (role) => (role === 'collector' ? collector : summary),
    interval: 60000,
    ...options,
  });
  t.after(async () => {
    await app.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const token = (await (await fetch(`${app.origin}/api/sessions`)).json()).token;
  const post = (url, body = {}, headers = {}) =>
    fetch(`${app.origin}${url}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: app.origin,
        'X-Session-Token': token,
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const workers = () => {
    try {
      return fs
        .readFileSync(path.join(root, 'workers.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map(JSON.parse);
    } catch {
      return [];
    }
  };
  return { ...app, root, post, workers };
}

test('HTTP validation rejects requests before creating sessions or workers', async (t) => {
  const app = await fixture(t);
  for (const body of [
    { url: player('../x') },
    { url: 'https://evil.test/main/player.asp?xcode=58&xcgcd=a' },
    { url: player('a'), config: { windowMinutes: 7 } },
    { url: player('a'), config: { focusNote: 'without focus' } },
    { url: player('a'), extra: true },
  ])
    assert.equal((await app.post('/api/start', body)).status, 400);
  assert.equal(
    (await app.post('/api/start', { url: player('a') }, { Origin: 'https://evil.test' })).status,
    403,
  );
  assert.equal(
    (await app.post('/api/start', { url: player('a') }, { 'X-Session-Token': 'wrong' })).status,
    403,
  );
  assert.equal((await app.post('/api/sessions/a/stop', { unexpected: true })).status, 400);
  const foreign = await new Promise((resolve) => {
    const req = http.get(app.origin, { headers: { Host: 'evil.test' } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    });
    req.on('error', (error) => {
      throw error;
    });
  });
  assert.equal(foreign, 403);
  assert.equal(app.sessions.list().length, 0);
  assert.equal(app.workers().length, 0);
});

test('concurrent Start is idempotent, literal settings persist, and summaries queue across sessions', async (t) => {
  const app = await fixture(t);
  const config = { focus: '$(touch pwn);`literal`', focusKeywords: 'a,b', focusNote: 'scope' };
  const results = await Promise.all(
    Array.from({ length: 4 }, () => app.post('/api/start', { url: player('one'), config })),
  );
  assert.ok(results.every((res) => res.status === 200));
  assert.equal((await app.post('/api/start', { url: player('two') })).status, 200);
  assert.equal(app.sessions.load('two').state.summary, 'queued');
  await until(() => app.workers().filter((w) => w.role === 'summary').length === 2);
  assert.equal(app.workers().filter((w) => w.role === 'collector' && w.id === 'one').length, 1);
  const first = app.workers().find((w) => w.role === 'summary');
  assert.ok(first.args.includes(`--focus=${config.focus}`));
  assert.equal(alive(first.pid), false);
  const html = await (await fetch(`${app.origin}/sessions/one/`)).text();
  assert.match(html, /세션 관리/);
  assert.equal((await fetch(`${app.origin}/sessions/one/api/state`)).status, 200);
  await app.close();
  assert.ok(app.workers().every((worker) => !alive(worker.pid)));
  const restarted = await startApp({ root: app.root, port: 0 });
  t.after(() => restarted.close());
  assert.equal(restarted.sessions.load('one').config.focus, config.focus);
  assert.equal(restarted.sessions.load('one').state.collection, 'stopped');
  assert.equal(restarted.sessions.load('one').collector, null);
});

test('summary failure preserves collection, retry is scoped, stop then finalize passes the final-window flag', async (t) => {
  const app = await fixture(t);
  fs.writeFileSync(path.join(app.root, 'fail'), '');
  await app.post('/api/start', { url: player('one') });
  await until(() => app.sessions.load('one').state.summary === 'error');
  assert.equal(app.sessions.load('one').state.collection, 'running');
  assert.match(app.sessions.load('one').state.summaryError, /synthetic model failure/);
  fs.unlinkSync(path.join(app.root, 'fail'));
  await app.post('/api/sessions/one/retry');
  await until(() => app.sessions.load('one').state.summary === 'idle');
  assert.equal((await app.post('/api/sessions/one/finalize')).status, 400);
  const stopped = await app.post('/api/sessions/one/stop');
  assert.ok((await stopped.json()).missedSince > 0);
  assert.ok(app.workers().every((worker) => !alive(worker.pid)));
  await app.post('/api/sessions/one/finalize');
  await until(() => app.sessions.load('one').state.summary === 'complete');
  assert.ok(app.workers().at(-1).args.includes('--finalize'));
  await app.post('/api/sessions/one/resume');
  assert.ok(app.sessions.load('one').state.gap.to >= app.sessions.load('one').state.gap.from);
});

test('CLI lock contention does not overwrite metadata or start a worker', async (t) => {
  const app = await fixture(t);
  const dir = path.join(app.root, 'one');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), metadata({ xcode: '58', xcgcd: 'one' }));
  const before = fs.readFileSync(path.join(dir, 'meeting.json'), 'utf8');
  const release = acquireLock(dir, 'collector');
  try {
    assert.equal((await app.post('/api/start', { url: player('one') })).status, 400);
  } finally {
    release();
  }
  assert.equal(fs.readFileSync(path.join(dir, 'meeting.json'), 'utf8'), before);
  assert.equal(app.workers().length, 0);
});

test('CLI rejects invalid ports and a busy port without creating its data directory', async (t) => {
  const app = await fixture(t);
  for (const port of ['0', '70000', String(app.server.address().port)]) {
    const root = path.join(app.root, `unused-${port}`);
    const child = spawn(process.execPath, ['src/app.js', '--data', root, '--port', port]);
    const [code] = await once(child, 'close');
    assert.notEqual(code, 0);
    assert.equal(fs.existsSync(root), false);
  }
});

test('interrupted persisted sessions remain stopped until explicitly resumed', async (t) => {
  const app = await fixture(t);
  const dir = path.join(app.root, 'interrupted');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), metadata({ xcode: '58', xcgcd: 'interrupted' }));
  writeJson(path.join(dir, 'session.json'), {
    config: { windowMinutes: 5, focus: '', focusKeywords: '', focusNote: '' },
    state: { collection: 'running', summary: 'running', startedAt: 123 },
  });
  const entry = app.sessions.load('interrupted');
  assert.equal(entry.state.collection, 'interrupted');
  assert.equal(entry.state.summary, 'interrupted');
  assert.equal(entry.state.missedSince, 123);
  assert.equal(app.workers().length, 0);
});

for (const action of ['finalize', 'retry', 'stop']) {
  test(`retry after graceful shutdown preserves only pending live finalization (${action})`, async (t) => {
    const app = await fixture(t);
    const dir = path.join(app.root, 'live');
    fs.mkdirSync(dir);
    writeJson(path.join(dir, 'meeting.json'), metadata({ xcode: '58', xcgcd: 'live' }));
    writeJson(path.join(dir, 'session.json'), {
      config: { windowMinutes: 5, focus: '', focusKeywords: '', focusNote: '' },
      state: { collection: 'stopped', summary: 'stopped' },
    });
    // Keep the first worker alive until Stop or server shutdown.
    const hold = path.join(app.root, 'hold.cjs');
    fs.writeFileSync(hold, 'setInterval(() => {}, 1000);');
    app.sessions.worker = () => hold;
    await app.sessions.action('live', action === 'retry' ? 'retry' : 'finalize');
    if (action === 'stop') await app.sessions.action('live', 'stop');
    await app.close();

    const restarted = await startApp({
      root: app.root,
      port: 0,
      worker: () => path.join(app.root, 'summary.cjs'),
    });
    try {
      const entry = restarted.sessions.load('live');
      assert.equal(entry.summarizer, null);
      assert.equal(entry.collector, null);
      // Older servers also kept finalizing=true on explicit Stop.
      if (action === 'stop') {
        assert.equal(entry.state.summary, 'stopped');
        assert.equal(entry.finalizing, true);
      }
      await restarted.sessions.action('live', 'retry');
      await until(() => !entry.summarizer);
      assert.equal(app.workers().at(-1).args.includes('--finalize'), action === 'finalize');
      assert.equal(entry.state.summary, action === 'finalize' ? 'complete' : 'idle');
    } finally {
      await restarted.close();
    }
  });
}

for (const summary of ['queued', 'running']) {
  test(`retry preserves interrupted live finalization after restart from ${summary}`, async (t) => {
    const app = await fixture(t);
    for (const id of ['ordinary', 'final']) {
      const dir = path.join(app.root, id);
      fs.mkdirSync(dir);
      writeJson(path.join(dir, 'meeting.json'), metadata({ xcode: '58', xcgcd: id }));
      writeJson(path.join(dir, 'session.json'), {
        config: { windowMinutes: 5, focus: '', focusKeywords: '', focusNote: '' },
        state: { collection: 'stopped', summary },
        ...(id === 'final' && { finalizing: true }),
      });
      const entry = app.sessions.load(id);
      assert.equal(entry.state.summary, 'interrupted');
      assert.equal(entry.summarizer, null);
      assert.ok((await app.post(`/api/sessions/${id}/retry`)).ok);
      await until(() => !entry.summarizer);
      assert.equal(app.workers().at(-1).args.includes('--finalize'), id === 'final');
      assert.equal(entry.state.summary, id === 'final' ? 'complete' : 'idle');
    }
  });
}

test('interrupted collection uses the last caption write only from the current run', async (t) => {
  const app = await fixture(t);
  const observed = 1_700_000_000_000;
  for (const [id, delta] of [
    ['recent', 60000],
    ['older', -60000],
  ]) {
    const dir = path.join(app.root, id);
    fs.mkdirSync(dir);
    writeJson(path.join(dir, 'meeting.json'), metadata({ xcode: '58', xcgcd: id }));
    writeJson(path.join(dir, 'session.json'), {
      config: { windowMinutes: 5, focus: '', focusKeywords: '', focusNote: '' },
      state: { collection: 'running', summary: 'idle', lastObservedAt: observed },
    });
    const transcript = path.join(dir, 'transcript.jsonl');
    const written = (observed + delta) / 1000;
    fs.writeFileSync(
      transcript,
      JSON.stringify({ key: '1', ts: observed + delta - 500, text: '회의' }),
    );
    fs.utimesSync(transcript, written, written);
    const entry = app.sessions.load(id);
    assert.equal(entry.state.missedSince, Math.max(observed, observed + delta));
    assert.equal(entry.collector, null);
  }
  const resumed = await app.post('/api/sessions/recent/resume');
  assert.equal(resumed.status, 200);
  assert.equal((await resumed.json()).gap.from, observed + 60000);
});

test('unavailable and mismatched metadata start no session', async (t) => {
  const app = await fixture(t);
  for (const override of [
    { live: false },
    { xcgcd: 'wrong' },
    { smiServer: 'wss://evil.test/socket' },
    { smiServer: 'wss://smi.webcast.go.kr' },
  ]) {
    app.sessions.resolveMeeting = async (ids) => ({ ...metadata(ids), ...override });
    assert.equal((await app.post('/api/start', { url: player('one') })).status, 400);
    assert.equal(fs.existsSync(path.join(app.root, 'one')), false);
  }
  assert.equal(app.workers().length, 0);
});

test('catalog API distinguishes empty and failed lookups while direct URL Start keeps working', async (t) => {
  const calls = [];
  let result = { checkedAt: 'now', broadcasts: [] };
  const app = await fixture(t, {
    listBroadcasts: async (refresh) => {
      calls.push(refresh);
      if (result instanceof Error) throw result;
      return result;
    },
  });
  const catalog = (query = '') => fetch(`${app.origin}/api/catalog${query}`);
  let res = await catalog();
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).broadcasts, []);
  result = {
    checkedAt: 'now',
    broadcasts: [
      { committee: '교육위', subject: '합성', status: '개의', live: true, url: player('one') },
    ],
  };
  res = await catalog('?refresh=1');
  assert.equal((await res.json()).broadcasts[0].committee, '교육위');
  assert.deepEqual(calls, [false, true]);
  result = new Error('upstream timeout');
  res = await catalog();
  assert.equal(res.status, 502);
  assert.match((await res.json()).error, /upstream timeout/);
  assert.equal((await app.post('/api/start', { url: player('one') })).status, 200);
  await until(() => app.workers().some((worker) => worker.role === 'collector'));
});

test('Start revalidates a listed meeting and explains ineligible captions without writes', async (t) => {
  const app = await fixture(t, {
    listBroadcasts: async () => ({
      checkedAt: 'now',
      broadcasts: [
        { committee: '교육위', subject: '합성', status: '개의', live: true, url: player('one') },
      ],
    }),
  });
  const listed = (await (await fetch(`${app.origin}/api/catalog`)).json()).broadcasts[0];
  for (const [override, reason] of [
    [{ live: false }, /not live/],
    [{ smiServer: '' }, /no subtitle server/],
    [{ smiServer: 'wss://smi.webcast.go.kr' }, /stenographer/],
  ]) {
    app.sessions.resolveMeeting = async (ids) => ({ ...metadata(ids), ...override });
    const res = await app.post('/api/start', { url: listed.url });
    assert.equal(res.status, 400);
    assert.match((await res.json()).error, reason);
    assert.equal(fs.existsSync(path.join(app.root, 'one')), false);
  }
  assert.equal(app.workers().length, 0);
});

test('server subprocess shutdown kills owned worker descendants', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-tree-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const worker = path.join(root, 'worker.cjs');
  fs.writeFileSync(
    worker,
    `const fs=require('node:fs'); const {spawn}=require('node:child_process'); const child=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{}); setInterval(()=>{},1000)"],{stdio:'ignore'}); fs.appendFileSync(${JSON.stringify(path.join(root, 'pids'))},process.pid+' '+child.pid+'\\n'); setInterval(()=>{},1000);`,
  );
  const launcher = path.join(root, 'server.mjs');
  fs.writeFileSync(
    launcher,
    `import {startApp} from ${JSON.stringify(new URL('../src/app.js', import.meta.url).href)}; const app=await startApp({root:${JSON.stringify(root)},port:0,worker:()=>${JSON.stringify(worker)},resolveMeeting:async(ids)=>({...ids,committee:'Synthetic',subject:'Fixture',live:true,smiServer:'wss://smiai.webcast.go.kr:8091/aistt/test'})}); process.send(app.origin); process.on('SIGTERM',async()=>{await app.close();process.exit(0)});`,
  );
  const child = spawn(process.execPath, [launcher], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => child.kill('SIGKILL'));
  const [origin] = await once(child, 'message');
  const token = (await (await fetch(`${origin}/api/sessions`)).json()).token;
  const res = await fetch(`${origin}/api/start`, {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json', 'X-Session-Token': token },
    body: JSON.stringify({ url: player('one') }),
  });
  assert.equal(res.status, 200);
  const log = path.join(root, 'pids');
  await until(
    () => fs.existsSync(log) && fs.readFileSync(log, 'utf8').trim().split('\n').length === 2,
  );
  const pids = fs.readFileSync(log, 'utf8').trim().split(/\s+/).map(Number);
  const closed = once(child, 'close');
  child.kill('SIGTERM');
  await closed;
  await until(() => pids.every((pid) => !alive(pid)));
  assert.equal(fs.existsSync(path.join(root, '.application.lock')), false);
  assert.equal(fs.existsSync(path.join(root, 'one', '.collector.lock')), false);
});

// macOS answers EPERM, not ESRCH, for a group whose remaining processes are all dying
async function refusingSignals(t, refused, fn) {
  const kill = process.kill;
  const { mock } = t.mock.method(process, 'kill', (pid, signal) => {
    if (refused(pid)) throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
    return kill.call(process, pid, signal);
  });
  try {
    await fn();
  } finally {
    mock.restore();
  }
}

test('a dying process group that refuses signals does not fail stop or shutdown', async (t) => {
  const app = await fixture(t);
  for (const id of ['one', 'two']) await app.post('/api/start', { url: player(id) });
  await until(() => ['one', 'two'].every((id) => app.sessions.load(id).state.summary === 'idle'));
  await refusingSignals(
    t,
    (pid) => pid < 0 && !alive(-pid),
    async () => {
      const res = await app.post('/api/sessions/one/stop');
      assert.equal(res.status, 200, await res.text());
      const saved = JSON.parse(fs.readFileSync(path.join(app.root, 'one', 'session.json'), 'utf8'));
      assert.equal(saved.state.collection, 'stopped');
      assert.equal(saved.state.summary, 'stopped');
      await app.sessions.close();
    },
  );
});

test('stop signals the worker itself when its group refuses, and fails if that is refused too', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', { url: player('one') });
  await until(() => app.sessions.load('one').state.summary === 'idle');
  const { pid } = app.sessions.load('one').collector;
  await refusingSignals(
    t,
    (target) => Math.abs(target) === pid,
    async () => {
      const res = await app.post('/api/sessions/one/stop');
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /EPERM/);
    },
  );
  assert.equal(alive(pid), true);
  await refusingSignals(
    t,
    (target) => target === -pid,
    async () => assert.equal((await app.post('/api/sessions/one/stop')).status, 200),
  );
  assert.equal(alive(pid), false);
});

test('unexpected collector exit releases idle summary ownership for resume', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', { url: player('one') });
  await until(() => app.sessions.load('one').state.summary === 'idle');
  process.kill(app.sessions.load('one').collector.pid, 'SIGKILL');
  await until(() => app.sessions.load('one').state.collection === 'error');
  const response = await app.post('/api/sessions/one/resume');
  assert.equal(response.status, 200, await response.text());
  assert.equal(app.sessions.load('one').state.collection, 'running');
});

test('real once summary workers exit with IPC and allow the next session to run', async (t) => {
  const app = await fixture(t);
  const fake = app.sessions.worker;
  app.sessions.worker = (role) =>
    role === 'summarizer' ? path.resolve('src/summarize.js') : fake(role);
  await app.post('/api/start', { url: player('one') });
  await app.post('/api/start', { url: player('two') });
  await until(
    () =>
      app.sessions.load('one').state.summary === 'idle' &&
      app.sessions.load('two').state.summary === 'idle',
  );
  assert.equal(app.sessions.summary, null);
  assert.equal(app.sessions.load('one').summarizer, null);
  assert.equal(app.sessions.load('two').summarizer, null);
});

test('unreadable summary state fails only that retry and lets the queue continue', async (t) => {
  const app = await fixture(t, { worker: () => path.resolve('src/summarize.js') });
  for (const id of ['broken', 'next']) {
    const dir = path.join(app.root, id);
    fs.mkdirSync(dir);
    writeJson(path.join(dir, 'meeting.json'), metadata({ xcode: '58', xcgcd: id }));
    writeJson(path.join(dir, 'session.json'), {
      config: { windowMinutes: 5, focus: '', focusKeywords: '', focusNote: '' },
      state: { collection: 'stopped', summary: 'stopped' },
    });
  }
  const broken = path.join(app.root, 'broken', 'state.json');
  fs.writeFileSync(broken, '{broken');
  const { sessions } = app;
  await sessions.action('broken', 'retry');
  assert.equal((await sessions.action('next', 'retry')).summary, 'queued');
  await until(() => sessions.load('next').state.summary === 'idle');
  const { state } = sessions.load('broken');
  assert.equal(state.summary, 'error');
  assert.match(state.summaryError, /JSON/);
  assert.equal(fs.readFileSync(broken, 'utf8'), '{broken');
  assert.equal(fs.existsSync(path.join(app.root, 'broken', '.summarizer.lock')), false);
});

test('resuming a finalized current window is refused until it closes', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', { url: player('one') });
  await app.post('/api/sessions/one/stop');
  const file = path.join(app.root, 'one', 'state.json');
  writeJson(file, { windows: {}, finalizedThrough: Date.now() + 60000 });
  const before = app.workers().length;
  const refused = await app.post('/api/sessions/one/resume');
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /finalized/);
  assert.equal(app.workers().length, before);
  writeJson(file, { windows: {}, finalizedThrough: Date.now() - 1 });
  assert.equal((await app.post('/api/sessions/one/resume')).status, 200);
});

test('Korean settings survive a UTF-8 character split between request chunks', async (t) => {
  const app = await fixture(t);
  const token = (await (await fetch(`${app.origin}/api/sessions`)).json()).token;
  const body = Buffer.from(
    JSON.stringify({ url: player('one'), config: { focus: '한국교원대학교' } }),
  );
  const split = body.indexOf(Buffer.from('한')) + 1;
  const result = await new Promise((resolve, reject) => {
    const req = http.request(
      `${app.origin}/api/start`,
      {
        method: 'POST',
        headers: {
          Origin: app.origin,
          'Content-Type': 'application/json',
          'X-Session-Token': token,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolve({ status: res.statusCode, data: JSON.parse(Buffer.concat(chunks)) }),
        );
      },
    );
    req.on('error', reject);
    req.write(body.subarray(0, split));
    setTimeout(() => req.end(body.subarray(split)), 30);
  });
  assert.equal(result.status, 200);
  assert.equal(result.data.config.focus, '한국교원대학교');
});

test('unreadable saved entries do not prevent startup or hide valid sessions', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', { url: player('one') });
  await app.close();
  for (const id of ['backup.2024', 'broken']) {
    const dir = path.join(app.root, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'meeting.json'), id === 'broken' ? '{broken' : '{}');
  }
  const restarted = await startApp({ root: app.root, port: 0 });
  t.after(() => restarted.close());
  const result = await (await fetch(`${restarted.origin}/api/sessions`)).json();
  assert.equal(result.sessions.length, 1);
  assert.equal(result.sessions[0].id, 'one');
  assert.equal(result.warnings.length, 2);
  assert.equal(fs.readFileSync(path.join(app.root, 'broken', 'meeting.json'), 'utf8'), '{broken');
});

test('stop excludes timer-driven enqueue while waiting for a stubborn collector', async (t) => {
  const app = await fixture(t);
  fs.appendFileSync(path.join(app.root, 'collector.cjs'), "process.on('SIGTERM',()=>{});");
  await app.post('/api/start', { url: player('one') });
  await until(() => app.sessions.load('one').state.summary === 'idle');
  const entry = app.sessions.load('one');
  const stopping = app.sessions.action('one', 'stop');
  app.sessions.enqueue(entry);
  await stopping;
  assert.equal(app.sessions.pending.includes(entry), false);
  assert.equal(entry.summarizer, null);
  assert.equal(entry.state.summary, 'stopped');
  assert.equal(app.workers().filter((worker) => worker.role === 'summary').length, 1);
});

for (const action of ['retry', 'resume', 'shutdown']) {
  test(`${action} after finalize during a running poll`, async (t) => {
    const app = await fixture(t);
    await app.post('/api/start', { url: player('one') });
    const entry = app.sessions.load('one');
    await until(() => entry.state.summary === 'idle');

    // Keep the poll running while the server handles Finalize and the next action.
    const script = path.join(app.root, 'summary.cjs');
    const original = fs.readFileSync(script, 'utf8');
    fs.writeFileSync(
      script,
      `if (process.argv.includes('--poll')) {
        const done = require('node:path').join(__dirname, 'finish-poll');
        setInterval(() => { if (require('node:fs').existsSync(done)) process.exit(0); }, 10);
      } else { ${original} }`,
    );
    app.sessions.enqueue(entry, { poll: true });
    process.kill(entry.collector.pid, 'SIGKILL');
    await until(() => entry.state.collection === 'error');
    assert.ok((await app.post('/api/sessions/one/finalize')).ok);
    const saved = () => JSON.parse(fs.readFileSync(path.join(entry.dir, 'session.json'), 'utf8'));
    assert.equal(saved().finalizing, true);
    if (action === 'shutdown') {
      await app.close();
      const restarted = await startApp({ root: app.root, port: 0, worker: () => script });
      try {
        const restored = restarted.sessions.load('one');
        assert.equal(restored.state.summary, 'interrupted');
        assert.equal(restored.collector, null);
        assert.equal(restored.summarizer, null);
        await restarted.sessions.action('one', 'retry');
        await until(() => !restored.summarizer);
        assert.ok(app.workers().at(-1).args.includes('--finalize'));
        assert.equal(restored.state.summary, 'complete');
      } finally {
        await restarted.close();
      }
      return;
    }
    assert.ok((await app.post(`/api/sessions/one/${action}`)).ok);
    assert.equal(saved().finalizing, action === 'retry' ? true : undefined);
    fs.writeFileSync(path.join(app.root, 'finish-poll'), '');
    await until(() => !entry.summarizer);

    const summaries = app.workers().filter((w) => w.role === 'summary');
    assert.equal(summaries.length, 2); // initial run and one follow-up
    assert.equal(summaries.at(-1).args.includes('--finalize'), action === 'retry');
    assert.equal(entry.state.summary, action === 'retry' ? 'complete' : 'idle');
  });
}

test('finalize upgrades a queued retry to one finalizing worker', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', { url: player('one') });
  await app.post('/api/sessions/one/stop');
  const script = path.join(app.root, 'summary.cjs');
  const original = fs.readFileSync(script, 'utf8');
  fs.writeFileSync(
    script,
    `if(process.argv.at(-1)==='two') setInterval(()=>{},1000); else {${original}}`,
  );
  await app.post('/api/start', { url: player('two') });
  await app.post('/api/sessions/one/retry');
  const entry = app.sessions.load('one');
  assert.equal(entry.state.summary, 'queued');
  for (let i = 0; i < 2; i++)
    assert.equal((await app.post('/api/sessions/one/finalize')).status, 200);
  assert.deepEqual(app.sessions.pending, [entry]);
  await app.post('/api/sessions/two/stop');
  await until(() => !entry.summarizer);
  assert.equal(entry.state.summary, 'complete');
  assert.ok(app.workers().at(-1).args.includes('--finalize'));
});

test('finalize reports a running retry and accepts a repeated finalization', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', { url: player('one') });
  await app.post('/api/sessions/one/stop');
  fs.writeFileSync(path.join(app.root, 'summary.cjs'), 'setInterval(()=>{},1000);');
  const entry = app.sessions.load('one');
  await app.post('/api/sessions/one/retry');
  const retry = entry.summarizer;
  const busy = await app.post('/api/sessions/one/finalize');
  assert.equal(busy.status, 400);
  assert.match((await busy.json()).error, /running.*finaliz/i);
  assert.equal(entry.summarizer, retry);
  assert.equal(entry.finalizing, false);
  await app.post('/api/sessions/one/stop');
  assert.equal((await app.post('/api/sessions/one/finalize')).status, 200);
  const finalizer = entry.summarizer;
  assert.equal((await app.post('/api/sessions/one/finalize')).status, 200);
  assert.equal(entry.summarizer, finalizer);
  assert.equal(entry.finalizing, true);
  assert.equal(app.sessions.pending.length, 0);
});

test('resume cancels queued finalization before restarting collection', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', { url: player('one') });
  await app.post('/api/sessions/one/stop');
  fs.writeFileSync(path.join(app.root, 'summary.cjs'), 'setInterval(()=>{},1000);');
  await app.post('/api/start', { url: player('two') });
  await app.post('/api/sessions/one/finalize');
  assert.equal(app.sessions.load('one').finalizing, true);
  assert.equal((await app.post('/api/sessions/one/resume')).status, 200);
  assert.equal(app.sessions.load('one').finalizing, false);
  assert.equal(app.sessions.pending.filter((entry) => entry.id === 'one').length, 1);
});

test('resume reuses ownership while a normal summary retry is running', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', { url: player('one') });
  await app.post('/api/sessions/one/stop');
  fs.writeFileSync(path.join(app.root, 'summary.cjs'), 'setInterval(()=>{},1000);');
  await app.post('/api/sessions/one/retry');
  const summary = app.sessions.load('one').summarizer;
  assert.equal((await app.post('/api/sessions/one/resume')).status, 200);
  assert.equal(app.sessions.load('one').summarizer, summary);
  assert.equal(app.sessions.load('one').state.summary, 'running');
});

test('a session holds its summary lock while it collects, summarizes or waits in the queue', async (t) => {
  const app = await fixture(t);
  // each summary worker runs until the test lets that session's one finish
  fs.writeFileSync(
    path.join(app.root, 'summary.cjs'),
    "const fs=require('node:fs'); const path=require('node:path'); setInterval(()=>{ if(fs.existsSync(path.join(__dirname,'finish-'+process.argv.at(-1)))) process.exit(0); },10);",
  );
  const finish = (id) => fs.writeFileSync(path.join(app.root, `finish-${id}`), '');
  const held = (id) => fs.existsSync(path.join(app.root, id, '.summarizer.lock'));
  await app.post('/api/start', { url: player('one') });
  await app.post('/api/start', { url: player('two') });
  const [one, two] = ['one', 'two'].map((id) => app.sessions.load(id));
  assert.deepEqual([one.state.summary, two.state.summary], ['running', 'queued']);

  process.kill(two.collector.pid, 'SIGKILL');
  await until(() => two.state.collection === 'error');
  assert.ok(held('two'), 'queued without a collector');
  finish('one');
  await until(() => one.state.summary === 'idle' && two.state.summary === 'running');
  assert.ok(held('one'), 'collecting without a summary');
  assert.ok(held('two'), 'summarizing without a collector');
  finish('two');
  await until(() => two.state.summary === 'idle');
  assert.equal(held('two'), false);

  fs.rmSync(path.join(app.root, 'finish-one'));
  await app.post('/api/sessions/one/retry');
  process.kill(one.collector.pid, 'SIGKILL');
  await until(() => one.state.collection === 'error');
  assert.ok(held('one'), 'collector lost during a summary');
  finish('one');
  await until(() => one.state.summary === 'idle');
  assert.equal(held('one'), false);
});

test('failed Stop does not permanently block future summary actions', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', { url: player('one') });
  const { collector } = app.sessions.load('one');
  const original = collector.stop;
  collector.stop = async () => {
    throw new Error('synthetic signal failure');
  };
  assert.equal((await app.post('/api/sessions/one/stop')).status, 400);
  collector.stop = original;
  assert.equal(app.sessions.load('one').stopping, false);
  assert.equal((await app.post('/api/sessions/one/stop')).status, 200);
});

test('synchronous worker launch failure is persisted as error and releases acquired locks', async (t) => {
  const app = await fixture(t);
  app.sessions.launch = () => {
    throw new Error('synthetic launch failure');
  };
  assert.equal((await app.post('/api/start', { url: player('one') })).status, 400);
  assert.equal(app.sessions.load('one').state.collection, 'error');
  assert.match(app.sessions.load('one').state.collectionError, /synthetic launch/);
  assert.equal(fs.existsSync(path.join(app.root, 'one', '.collector.lock')), false);
  assert.equal(fs.existsSync(path.join(app.root, 'one', '.summarizer.lock')), false);
});

test('summary launch failure keeps ownership only while collecting', async (t) => {
  const app = await fixture(t);
  const worker = app.sessions.worker;
  app.sessions.worker = (role) => {
    if (role === 'summarizer') throw new Error('synthetic launch failure');
    return worker(role);
  };
  const dir = path.join(app.root, 'one');
  const live = await app.post('/api/start', { url: player('one') });
  assert.equal((await live.json()).summary, 'error');
  assert.throws(() => acquireLock(dir, 'summarizer'), /already owned/);

  await app.post('/api/sessions/one/stop');
  const retry = await app.post('/api/sessions/one/retry');
  const state = await retry.json();
  assert.equal(state.summary, 'error');
  assert.equal(state.summaryError, 'synthetic launch failure');
  const release = acquireLock(dir, 'summarizer');
  release();
});

test('changed settings pause summaries as stale while collecting; rebuild passes explicit settings', async (t) => {
  const app = await fixture(t);
  await app.post('/api/start', {
    url: player('one'),
    config: { focus: '기관', focusNote: '사업' },
  });
  await until(() => app.sessions.load('one').state.summary === 'idle');
  fs.writeFileSync(path.join(app.root, 'stale'), '');
  const changed = await app.post('/api/start', {
    url: player('one'),
    config: { focus: '다른 기관' },
  });
  assert.equal(changed.status, 200);
  await until(() => app.sessions.load('one').state.summary === 'stale');
  const entry = app.sessions.load('one');
  assert.equal(entry.state.collection, 'running');
  assert.match(entry.state.staleReasons, /focus changed/);
  const args = app.workers().at(-1).args;
  for (const arg of ['--focus=다른 기관', '--focus-keywords=', '--focus-note='])
    assert.ok(args.includes(arg), arg);
  assert.equal(entry.state.staleReasons, 'rebuild required:\n- focus changed');
  const sessions = (await (await fetch(`${app.origin}/api/sessions`)).json()).sessions;
  assert.equal(sessions[0].summary, 'stale');
  assert.equal((await app.post('/api/sessions/one/rebuild')).status, 200);
  await until(() => app.sessions.load('one').state.summary === 'idle');
  assert.ok(app.workers().at(-1).args.includes('--rebuild'));
  assert.equal(entry.state.lastArchive, 'archive/synthetic');
  assert.equal(entry.state.staleReasons, undefined);
  assert.equal(entry.state.collection, 'running');
});

test('a stale report longer than an error message keeps all of its reasons', async (t) => {
  const app = await fixture(t);
  const note = (word) => JSON.stringify(word.repeat(Math.floor(2000 / word.length)));
  // a note or a category name with the words of the first line is not the start of the report
  const report = `rebuild required:\n- focusNote changed: ${note('예산')} → ${note('rebuild required: ')}\n- categories changed: 기관 → rebuild required:\n- model changed: "a" → "b"`;
  assert.ok(report.length > 4000);
  fs.writeFileSync(path.join(app.root, 'stale'), report);
  await app.post('/api/start', { url: player('one') });
  await until(() => app.sessions.load('one').state.summary === 'stale');
  assert.equal(app.sessions.load('one').state.staleReasons, report);
});

test('a failed worker keeps only the end of its output as the error', async (t) => {
  const app = await fixture(t);
  fs.writeFileSync(path.join(app.root, 'fail'), `${'x'.repeat(9000)}the cause`);
  await app.post('/api/start', { url: player('one') });
  await until(() => app.sessions.load('one').state.summary === 'error');
  const error = app.sessions.load('one').state.summaryError;
  assert.equal(error.length, 4000);
  assert.match(error, /the cause\n$/);
});

test('legacy sessions without saved settings rebuild with their recorded window and focus', async (t) => {
  const app = await fixture(t);
  const dir = path.join(app.root, 'legacy');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), metadata({ xcode: '58', xcgcd: 'legacy' }));
  writeJson(path.join(dir, 'state.json'), {
    windowMinutes: 10,
    categories: ['기관', '그외'],
    windows: {},
    finalizedThrough: 1,
  });
  assert.equal((await app.post('/api/sessions/legacy/retry')).status, 400);
  assert.equal((await app.post('/api/sessions/legacy/rebuild')).status, 200);
  await until(() => app.sessions.load('legacy').state.summary === 'complete');
  const args = app.workers().at(-1).args;
  for (const arg of ['--window=10', '--focus=기관']) assert.ok(args.includes(arg), arg);
  assert.ok(args.includes('--rebuild') && args.includes('--finalize'));
  assert.equal(app.sessions.load('legacy').config.windowMinutes, 10);
});

test('a settings edit reports legacy output as stale and ignores topics left without state', async (t) => {
  const app = await fixture(t);
  for (const id of ['legacy', 'topics-only']) {
    fs.mkdirSync(path.join(app.root, id, 'topics'), { recursive: true });
    writeJson(path.join(app.root, id, 'meeting.json'), metadata({ xcode: '58', xcgcd: id }));
  }
  writeJson(path.join(app.root, 'legacy', 'state.json'), { windowMinutes: 5, windows: {} });
  // legacy output is reported without reading its captions, so an unreadable file cannot block it
  fs.mkdirSync(path.join(app.root, 'legacy', 'transcript.jsonl'));
  const configure = async (id) =>
    (await app.post(`/api/sessions/${id}/config`, { config: { windowMinutes: 10 } })).json();
  const legacy = await configure('legacy');
  assert.equal(legacy.summary, 'stale');
  assert.equal(
    legacy.staleReasons,
    'rebuild required:\n- existing output has no recorded settings (legacy format)',
  );
  assert.equal((await configure('topics-only')).summary, 'idle');
  assert.deepEqual(app.workers(), []);
});

test('live replay reports the last transcript write, not the connection time', async (t) => {
  const app = await fixture(t);
  const dir = path.join(app.root, 'live');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), metadata({ xcode: '58', xcgcd: 'live' }));
  const file = path.join(dir, 'transcript.jsonl');
  const now = Date.UTC(2026, 0, 1, 1, 4);
  t.mock.method(Date, 'now', () => now);
  const ts = now - 120_000;
  fs.writeFileSync(file, `${JSON.stringify({ key: 'a', ts, text: '기존 자막' })}\n`);
  fs.utimesSync(file, ts / 1000, ts / 1000);

  const res = await fetch(`${app.origin}/sessions/live/api/live`, {
    signal: AbortSignal.timeout(5000),
  });
  let data = '';
  for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
    data += chunk;
    const event = /^data: (.+)\n\n/m.exec(data);
    if (event) {
      assert.equal(JSON.parse(event[1]).lastLineAt, ts);
      return;
    }
  }
  assert.fail('no replayed caption');
});

test('a summary window serves its source captions read-only', async (t) => {
  const app = await fixture(t);
  const dir = path.join(app.root, 'past');
  fs.mkdirSync(dir);
  const start = Date.UTC(2026, 0, 1, 1, 0, 0);
  writeJson(path.join(dir, 'meeting.json'), metadata({ xcode: '58', xcgcd: 'past' }));
  writeJson(path.join(dir, 'state.json'), {
    windowMinutes: 5,
    windows: { [start]: { start, end: start + 300_000, fingerprint: 'outdated' } },
  });
  fs.writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    `${JSON.stringify({ key: 's:0', ts: start + 1000, text: '원문' })}\n`,
  );
  const res = await fetch(`${app.origin}/sessions/past/api/window/${start}`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.deepEqual(
    body.lines.map((l) => l.text),
    ['원문'],
  );
  assert.equal(body.stale, true);
  assert.equal(body.timeBasis, 'absolute');
  for (const url of [
    `/sessions/past/api/window/${start + 1}`,
    '/sessions/past/api/window/abc',
    `/sessions/missing/api/window/${start}`,
    `/sessions/..%2Fpast/api/window/${start}`,
  ])
    assert.notEqual((await fetch(`${app.origin}${url}`)).status, 200, url);
  assert.deepEqual(app.workers(), []);
  assert.equal(fs.existsSync(path.join(dir, 'session.json')), false);
});

for (const [profile, action] of [
  ['general', 'retry'],
  ['assembly', 'finalize'],
]) {
  test(`${profile} finalization reports skipped windows until all are summarized`, async (t) => {
    const app = await fixture(t);
    const dir = path.join(app.root, 'one');
    fs.mkdirSync(dir);
    writeJson(path.join(dir, 'meeting.json'), { profile, complete: profile === 'general' });
    writeJson(path.join(dir, 'session.json'), {
      config: { windowMinutes: 5, focus: '', focusKeywords: '', focusNote: '' },
      state: { collection: profile === 'general' ? 'imported' : 'stopped', summary: 'complete' },
    });
    const done = { summary: 'ok', routed: true };
    const file = path.join(dir, 'state.json');
    writeJson(file, { windows: { 0: { skipped: true } } });
    assert.equal(app.sessions.list()[0].summary, 'incomplete');
    async function finish(action, last) {
      writeJson(file, { windows: { 0: done, 300000: last } });
      assert.ok((await app.post(`/api/sessions/one/${action}`)).ok);
      await until(() => !app.sessions.load('one').summarizer);
      return app.sessions.list()[0].summary;
    }
    assert.equal(await finish(action, { skipped: true }), 'incomplete');
    assert.equal(await finish('retry', { ...done, skipped: true }), 'complete');
    assert.ok(app.workers().at(-1).args.includes('--finalize'));
  });
}

test('an unreadable transcript during a deferred settings check does not stop the queue', async (t) => {
  const { sessions } = await fixture(t);
  await sessions.start({ url: player('broken') });
  const entry = sessions.load('broken');
  writeJson(path.join(entry.dir, 'state.json'), {
    version: 2,
    settings: { windowMinutes: 5, focus: '', focusKeywords: [], focusNote: '' },
    windows: {},
  });
  fs.mkdirSync(path.join(entry.dir, 'transcript.jsonl'));
  sessions.configure('broken', { config: { windowMinutes: 10 } });
  assert.equal((await sessions.start({ url: player('next') })).summary, 'queued');
  await until(() => sessions.load('next').state.summary === 'idle');
  assert.equal(entry.state.summary, 'error');
  assert.match(entry.state.summaryError, /EISDIR/);
});

test('a rejected settings edit does not make an identical retry a no-op', async (t) => {
  const { sessions, post } = await fixture(t);
  await sessions.start({ url: player('one') });
  await sessions.action('one', 'stop');
  const entry = sessions.load('one');
  const state = path.join(entry.dir, 'state.json');
  const saved = () => JSON.parse(fs.readFileSync(path.join(entry.dir, 'session.json')));
  const edit = () => post('/api/sessions/one/config', { config: { windowMinutes: 10 } });
  fs.writeFileSync(state, '{broken');
  assert.equal((await edit()).status, 400);
  assert.deepEqual(entry.config, saved().config);
  writeJson(state, {
    version: 2,
    settings: { windowMinutes: 5, focus: '', focusKeywords: [], focusNote: '' },
    windows: {},
  });
  assert.equal((await (await edit()).json()).summary, 'stale');
  assert.equal(saved().config.windowMinutes, 10);
});

test('an active session accepts the same Start settings after a failed write', async (t) => {
  const { sessions, post } = await fixture(t);
  const url = player('one');
  await sessions.start({ url });
  const entry = sessions.load('one');
  await until(() => entry.state.summary === 'idle');
  const file = path.join(entry.dir, 'session.json');
  const tmp = `${file}.${process.pid}.tmp`;
  const edit = () => post('/api/start', { url, config: { windowMinutes: 10 } });
  fs.mkdirSync(tmp);
  assert.equal((await edit()).status, 400);
  fs.rmdirSync(tmp);
  assert.equal((await edit()).status, 200);
  assert.equal(JSON.parse(fs.readFileSync(file)).config.windowMinutes, 10);
  assert.equal(entry.state.collection, 'running');
});
