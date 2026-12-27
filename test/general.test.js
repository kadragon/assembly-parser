import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startApp } from '../src/app.js';
import { Sessions } from '../src/control.js';
import { parseJsonl } from '../src/importer.js';
import { snapshot, windowLines } from '../src/snapshot.js';
import { writeJson } from '../src/store.js';

const fixture = (name) => fs.readFileSync(new URL(`fixtures/${name}`, import.meta.url), 'utf8');
const HEADER = '{"format":"assembly-parser.transcript","version":1}';

// An executable fake Claude: never credentials. It logs every call and echoes the first
// explicit [speaker] label it was given, so tests can follow speakers through the pipeline.
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const schema = args.includes('--json-schema') ? args[args.indexOf('--json-schema') + 1] : '';
const system = args[args.indexOf('--system-prompt') + 1];
let input = '';
process.stdin.on('data', (d) => (input += d));
process.stdin.on('end', () => {
  fs.appendFileSync(process.env.CALL_LOG, JSON.stringify({ system, input, schema }) + '\\n');
  const mode = process.env.FAKE_MODE ?? 'ok';
  if (mode === 'empty' && !schema) return console.log('# Heading only');
  if (mode === 'fail' && !schema) {
    console.error('synthetic window failure');
    process.exit(1);
  }
  if (mode === 'auth') {
    console.error('Invalid API key · Please run /login');
    process.exit(1);
  }
  const speaker =
    /^\\[([^\\]]+)\\]/m.exec(input.slice(input.indexOf('<자막>')))?.[1] ??
    /화자: ([^,)]+)/.exec(input)?.[1];
  if (schema.includes('topic_id')) {
    if (process.env.BLOCK_MARKDOWN) fs.mkdirSync(process.env.BLOCK_MARKDOWN, { recursive: true });
    if (mode === 'bad') return console.log(JSON.stringify({ structured_output: { items: [{ topic_id: 'new' }] } }));
    const category = JSON.parse(schema).properties.items.items.properties.new_category.enum[0];
    const item = { topic_id: 'new', new_title: '합성 주제', new_category: category, new_description: '합성', notes: '- 합성 메모' };
    if (schema.includes('speakers')) Object.assign(item, { speakers: speaker ? [speaker] : [], organizations: [] });
    else Object.assign(item, { members: [], institutions: [] });
    const items = [item];
    if (process.env.BLOCK_SECOND_TOPIC) {
      fs.mkdirSync(process.env.BLOCK_SECOND_TOPIC, { recursive: true });
      items.push({ ...item, new_title: 'Second topic' });
    }
    if (mode === 'missing-title') delete item.new_title;
    if (mode === 'empty-notes') item.notes = '# Heading only';
    if (mode === 'mixed') items.push({ ...item, new_title: undefined }, { ...item, notes: '# Heading only' });
    console.log(JSON.stringify({ structured_output: { items } }));
  } else if (schema.includes('bullets')) {
    if (mode === 'block-export') {
      const file = require('node:path').resolve(process.env.CALL_LOG, '../export/topics/t001.md');
      fs.unlinkSync(file);
      fs.mkdirSync(file);
    }
    const bullet = schema.includes('organization')
      ? { tag: '설명', speaker: speaker ?? '', organization: '', text: '합성 불릿' }
      : { tag: '질의', member: '', institution: '', text: '합성 불릿' };
    if (mode === 'empty-topic')
      return console.log(JSON.stringify({ structured_output: { core: ' ', bullets: [{ ...bullet, text: ' ' }] } }));
    console.log(JSON.stringify({ structured_output: { core: '합성 핵심', bullets: [bullet] } }));
  } else console.log('**핵심**: 합성 요약');
});
`;

function fakeClaude(root, mode = 'ok') {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), FAKE_CLAUDE, { mode: 0o755 });
  const log = path.join(root, 'calls.jsonl');
  return {
    env: {
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
      CALL_LOG: log,
      FAKE_MODE: mode,
    },
    calls: () =>
      fs.existsSync(log)
        ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
        : [],
  };
}

async function until(fn, ms = 10000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail('condition not reached');
}

// The application passes its own environment to workers; point it at the fake for one test.
function withEnv(t, env) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [k, v] of Object.entries(saved))
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  });
}

async function app(t, root) {
  const instance = await startApp({ root, port: 0, interval: 60000 });
  t.after(() => instance.close());
  const token = (await (await fetch(`${instance.origin}/api/sessions`)).json()).token;
  const post = (url, body = {}, headers = {}) =>
    fetch(`${instance.origin}${url}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: instance.origin,
        'X-Session-Token': token,
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const sessions = async () =>
    (await (await fetch(`${instance.origin}/api/sessions`)).json()).sessions;
  const state = async (id) => (await fetch(`${instance.origin}/sessions/${id}/api/state`)).json();
  return { ...instance, post, sessions, state };
}

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-general-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const upload = (id, content = fixture('general-meeting.jsonl'), extra = {}) => ({
  id,
  title: '주간 운영 회의',
  config: { windowMinutes: 5 },
  content,
  ...extra,
});

test('leading hyphens in a session ID are preserved by the summary worker', async (t) => {
  const root = tempRoot(t);
  withEnv(t, fakeClaude(root).env);
  const a = await app(t, root);
  const id = '--once';
  assert.equal((await a.post('/api/upload', upload(id))).status, 200);
  await until(async () => ['complete', 'error'].includes((await a.sessions())[0]?.summary));
  const [session] = await a.sessions();
  assert.equal(session.summary, 'complete', session.summaryError);
  assert.equal((await a.state(id)).windows.length, 3);
});

test('an uploaded meeting is summarized, viewable and reopened without terminal arguments', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  withEnv(t, claude.env);
  const first = await app(t, root);
  const res = await first.post('/api/upload', upload('weekly'));
  assert.equal(res.status, 200, await res.clone().text());
  const uploaded = await res.json();
  assert.equal(uploaded.collection, 'imported');
  assert.equal(uploaded.meeting.format, 'assembly-parser.transcript');
  await until(async () => (await first.sessions())[0]?.summary === 'complete');

  const s = await first.state('weekly');
  assert.equal(s.profile, 'general');
  assert.equal(s.timeBasis, 'elapsed');
  assert.equal(s.complete, true);
  assert.deepEqual(s.current.lines, [], 'a completed file has no live window');
  // every populated window, including the last partial one (10:00–10:25 of a 5-minute grid)
  assert.deepEqual(
    s.windows.map((w) => [w.start, w.lineCount, Boolean(w.summary), w.routed]),
    [
      [600_000, 1, true, true],
      [300_000, 2, true, true],
      [0, 3, true, true],
    ],
  );
  const [topic] = s.topics;
  assert.deepEqual(
    topic.entries.map((e) => [e.label, e.speakers]),
    [
      ['00:00–00:05', ['진행자']],
      ['00:05–00:10', ['김하늘']],
      ['00:10–00:15', ['진행자']],
    ],
  );
  assert.equal(topic.summary.bullets[0].speaker, '진행자');

  // model input: explicit speakers kept as labels; general prompts carry no parliamentary roles
  const calls = claude.calls();
  assert.ok(calls.some((c) => c.input.includes('[김하늘] 지난주 고객 문의는')));
  for (const call of calls) {
    assert.doesNotMatch(call.system, /국회/);
    assert.doesNotMatch(call.schema, /members|institutions/);
  }

  // Markdown export uses elapsed labels and plain speaker names
  const markdown = fs.readFileSync(path.join(root, 'weekly', 'topics', `${topic.id}.md`), 'utf8');
  assert.match(markdown, /### 00:05–00:10 — 김하늘/);
  assert.doesNotMatch(markdown, /위원/);

  await first.close();
  const second = await app(t, root);
  const [reopened] = await second.sessions();
  assert.equal(reopened.id, 'weekly');
  assert.equal(reopened.collection, 'imported');
  assert.equal((await second.state('weekly')).topics.length, 1);
  // there is no broadcast to resume
  const resume = await second.post('/api/sessions/weekly/resume');
  assert.equal(resume.status, 400);
  assert.match((await resume.json()).error, /no live collection/);
});

test('rejected uploads expose no session, leave no staging files and start no workers', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  withEnv(t, claude.env);
  const a = await app(t, root);
  const listing = () => fs.readdirSync(root).filter((n) => !['bin', 'calls.jsonl'].includes(n));
  const before = listing();
  const cases = [
    [upload('../escape'), /Invalid session identifier/],
    [upload('a/b'), /Invalid session identifier/],
    [upload(''), /Invalid session identifier/],
    [upload('ok', undefined, { title: '' }), /Title/],
    [upload('ok', undefined, { title: '줄\n바꿈' }), /Title/],
    [upload('ok', undefined, { config: { factcheck: true } }), /Unknown setting/],
    [upload('ok', undefined, { extra: 1 }), /Invalid upload payload/],
    [upload('ok', `${HEADER}\n{"start":10,"end":5,"text":"역전"}`), /line 2: end is before start/],
    [upload('ok', `${HEADER}\n{"start":-1,"text":"음수"}`), /line 2: start must be/],
    [upload('ok', `${HEADER}\n{"start":0,"text":""}`), /line 2: text must be a non-empty/],
    [upload('ok', HEADER), /no transcript records/],
    [upload('ok', `${HEADER}\n${'x'.repeat(5 * 1024 * 1024)}`), /larger than 5 MB/],
  ];
  for (const [body, error] of cases) {
    const res = await a.post('/api/upload', body);
    assert.equal(res.status, 400, JSON.stringify(body.id));
    assert.match((await res.json()).error, error);
  }
  const tooLarge = await a.post('/api/upload', upload('ok', 'x'.repeat(11 * 1024 * 1024)));
  assert.equal(tooLarge.status, 400);
  const foreign = await a.post('/api/upload', upload('ok'), { 'X-Session-Token': 'wrong' });
  assert.equal(foreign.status, 403);
  assert.deepEqual(listing(), before);
  assert.deepEqual(await a.sessions(), []);
  assert.equal(claude.calls().length, 0);

  // an existing destination is refused, never overwritten
  assert.equal((await a.post('/api/upload', upload('dup'))).status, 200);
  await until(async () => (await a.sessions())[0]?.summary === 'complete');
  const transcript = fs.readFileSync(path.join(root, 'dup', 'transcript.jsonl'), 'utf8');
  const again = await a.post('/api/upload', upload('dup', fixture('general-lecture.jsonl')));
  assert.equal(again.status, 400);
  assert.match((await again.json()).error, /already exists/);
  assert.equal(fs.readFileSync(path.join(root, 'dup', 'transcript.jsonl'), 'utf8'), transcript);
  assert.ok(!fs.readdirSync(root).some((n) => n.startsWith('.upload-')));
  // an Assembly start cannot take over an uploaded session's directory
  const start = await a.post('/api/start', {
    url: 'https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=dup',
  });
  assert.equal(start.status, 400);
});

test('SRT meetings and WebVTT lectures go through the same upload and summary pipeline', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  withEnv(t, claude.env);
  const first = await app(t, root);
  for (const [id, name, format] of [
    ['srt-meeting', 'general-meeting.srt', 'srt'],
    ['vtt-lecture', 'general-lecture.vtt', 'vtt'],
  ]) {
    const res = await first.post('/api/upload', upload(id, fixture(name), { format }));
    assert.equal(res.status, 200, await res.clone().text());
  }
  await until(async () => (await first.sessions()).every((s) => s.summary === 'complete'));

  // the final cue starts at 9:58 (SRT) / 9:59 (VTT) and ends past 10:00: one window, no repeat
  const meeting = await first.state('srt-meeting');
  assert.equal(meeting.profile, 'general');
  assert.equal(meeting.timeBasis, 'elapsed');
  assert.deepEqual(
    meeting.windows.map((w) => [w.start, w.lineCount, Boolean(w.summary), w.routed]),
    [
      [300_000, 2, true, true],
      [0, 3, true, true],
    ],
  );
  const lecture = await first.state('vtt-lecture');
  assert.deepEqual(
    lecture.windows.map((w) => [w.start, w.lineCount]),
    [
      [300_000, 2],
      [0, 6],
    ],
  );
  assert.deepEqual(
    lecture.topics[0].entries.map((e) => [e.label, e.speakers]),
    [
      ['00:00–00:05', ['강사']],
      ['00:05–00:10', ['강사']],
    ],
  );
  const saved = (id) => JSON.parse(fs.readFileSync(path.join(root, id, 'meeting.json'), 'utf8'));
  assert.equal(saved('srt-meeting').format, 'srt');
  const meta = saved('vtt-lecture');
  assert.equal(meta.format, 'webvtt');
  assert.equal(meta.duration, 602_000);

  // voice labels reach the model as explicit speakers; SRT text stays unlabeled and markup-free
  const inputs = claude.calls().map((c) => c.input);
  assert.ok(inputs.some((i) => i.includes('[질문자] 열과 일은 같은 단위인가요?')));
  assert.ok(
    inputs.some((i) => i.includes('지난주 고객 문의는 120건으로\n전주보다 15% 늘었습니다.')),
  );
  assert.ok(inputs.every((i) => !/<\/?(?:i|b|v|c)\b/.test(i)));

  const [topic] = lecture.topics;
  const markdown = fs.readFileSync(
    path.join(root, 'vtt-lecture', 'topics', `${topic.id}.md`),
    'utf8',
  );
  assert.match(markdown, /### 00:00–00:05 — 강사/);

  await first.close();
  const second = await app(t, root);
  assert.deepEqual((await second.sessions()).map((s) => s.collection).sort(), [
    'imported',
    'imported',
  ]);
});

test('rejected subtitle uploads name the problem line and expose no session', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  withEnv(t, claude.env);
  const a = await app(t, root);
  const listing = () => fs.readdirSync(root).filter((n) => !['bin', 'calls.jsonl'].includes(n));
  const before = listing();
  const srt = (text) => upload('sub', text, { format: 'srt' });
  const vtt = (text) => upload('sub', text, { format: 'vtt' });
  const cases = [
    [srt('1\n00:00:0x,000 --> 00:00:01,000\n가\n'), /line 2: invalid start time/],
    [srt('1\n00:00:05,000 --> 00:00:01,000\n가\n'), /line 2: end is before start/],
    [srt('1\n00:00:00,000 --> 00:00:01,000\n<i> </i>\n'), /no subtitle cues/],
    [srt(''), /no subtitle cues/],
    [srt(fixture('general-lecture.vtt')), /line 1: this looks like a WebVTT file/],
    [vtt(fixture('general-meeting.srt')), /line 1: WebVTT files must start with "WEBVTT"/],
    [vtt('WEBVTT\n\nNOTE 메모만\n'), /no subtitle cues/],
    [upload('sub', fixture('general-meeting.srt')), /line 1: this looks like an SRT file/],
    [upload('sub', fixture('general-meeting.srt'), { format: 'docx' }), /Unsupported file format/],
    [upload('sub', fixture('general-meeting.srt'), { format: 'toString' }), /Unsupported/],
  ];
  for (const [body, error] of cases) {
    const res = await a.post('/api/upload', body);
    assert.equal(res.status, 400, JSON.stringify(body.content.slice(0, 40)));
    assert.match((await res.json()).error, error);
  }
  assert.deepEqual(listing(), before);
  assert.deepEqual(await a.sessions(), []);
  assert.equal(claude.calls().length, 0);
});

// Lays out an uploaded session on disk, as the application does, for direct CLI runs.
function session(root, id, content) {
  const dir = path.join(root, id);
  fs.mkdirSync(dir, { recursive: true });
  const { lines, duration } = parseJsonl(content);
  writeJson(path.join(dir, 'meeting.json'), {
    version: 1,
    profile: 'general',
    timeBasis: 'elapsed',
    complete: true,
    title: '합성 강의',
    committee: '',
    subject: '합성 강의',
    date: '',
    duration,
  });
  fs.writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    lines.map((l) => `${JSON.stringify(l)}\n`).join(''),
  );
  return dir;
}

async function summarize(id, root, env, args = []) {
  const child = spawn(
    process.execPath,
    ['src/summarize.js', id, '--data', root, '--once', ...args],
    { env: { ...process.env, ...env } },
  );
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  const [code] = await once(child, 'close');
  return { code, stderr };
}

test('general sessions refuse Assembly-only fact checks and curation before writing', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  const dir = session(root, 'lecture', fixture('general-lecture.jsonl'));
  for (const flag of ['--factcheck', '--curate']) {
    const result = await summarize('lecture', root, claude.env, [flag]);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /only available for Assembly sessions/);
  }
  assert.equal(fs.existsSync(path.join(dir, 'state.json')), false);
  assert.equal(claude.calls().length, 0);
});

test('windows past 24 hours keep counting and a completed file needs no --finalize', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  const day = 24 * 3600_000;
  session(
    root,
    'long',
    [HEADER, JSON.stringify({ start: day + 60_000, end: day + 400_000, text: '긴 강의 끝' })].join(
      '\n',
    ),
  );
  const result = await summarize('long', root, claude.env);
  assert.equal(result.code, 0, result.stderr);
  const s = snapshot(path.join(root, 'long'));
  assert.deepEqual(
    s.windows.map((w) => w.start),
    [day],
  );
  assert.equal(s.topics[0].entries[0].label, '24:00–24:05');
});

test('model setup failures are actionable and invalid structured output is never persisted', async (t) => {
  const root = tempRoot(t);
  const dir = session(root, 'one', fixture('general-lecture.jsonl'));
  const state = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  const emptyBin = path.join(root, 'empty-bin');
  fs.mkdirSync(emptyBin);
  await summarize('one', root, { PATH: emptyBin });
  const missing = state().windows[0];
  assert.match(missing.error, /Claude Code CLI not found/);
  assert.match(missing.routeError, /Claude Code CLI not found/);

  await summarize('one', root, fakeClaude(root, 'auth').env);
  assert.match(state().windows[0].error, /not signed in: run `claude` once and sign in/);

  await summarize('one', root, fakeClaude(root, 'bad').env);
  const bad = state().windows[0];
  assert.equal(bad.summary, '**핵심**: 합성 요약');
  assert.match(bad.routeError, /bad structured output: output\.items\[0\]\.notes is missing/);
  assert.notEqual(bad.routed, true);
  assert.equal(fs.existsSync(path.join(dir, 'topics')), false);
});

test('legacy Assembly topics are read through the neutral adapter without being rewritten', (t) => {
  const root = tempRoot(t);
  const dir = path.join(root, 'legacy');
  fs.mkdirSync(path.join(dir, 'topics'), { recursive: true });
  writeJson(path.join(dir, 'meeting.json'), { committee: '교육위원회', subject: '합성', date: '' });
  writeJson(path.join(dir, 'state.json'), { windowMinutes: 5, windows: {} });
  const legacy = {
    id: 't001',
    category: '전체',
    title: '충원율',
    description: '',
    created: 0,
    entries: [
      { start: 0, end: 300000, label: '10:00–10:05', notes: '- 질의', members: ['김민전'] },
    ],
    summary: {
      core: '핵심',
      bullets: [{ tag: '질의', member: '김민전', institution: '교원대', text: '질의' }],
      until: 300000,
    },
  };
  const file = path.join(dir, 'topics', 't001.json');
  fs.writeFileSync(file, JSON.stringify(legacy));
  const bytes = fs.readFileSync(file);
  const s = snapshot(dir);
  assert.equal(s.profile, 'assembly');
  assert.equal(s.timeBasis, 'absolute');
  assert.deepEqual(s.topics[0].entries[0].speakers, ['김민전']);
  assert.deepEqual(s.topics[0].entries[0].organizations, []);
  assert.equal(s.topics[0].summary.bullets[0].speaker, '김민전');
  assert.equal(s.topics[0].summary.bullets[0].organization, '교원대');
  assert.deepEqual(fs.readFileSync(file), bytes);
});

test('every line of a multi-line cue keeps its explicit speaker in the model input', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  session(
    root,
    'multi',
    [HEADER, JSON.stringify({ start: 0, speaker: '김하늘', text: '첫 줄\n둘째 줄' })].join('\n'),
  );
  const result = await summarize('multi', root, claude.env);
  assert.equal(result.code, 0, result.stderr);
  assert.ok(claude.calls().some((c) => c.input.includes('[김하늘] 첫 줄\n[김하늘] 둘째 줄')));
});

test('ordinary live retry waits for closure but failed live finalization retries the partial window after restart', async (t) => {
  const root = tempRoot(t);
  withEnv(t, fakeClaude(root, 'fail').env);
  const dir = path.join(root, 'live');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), { committee: 'Synthetic', subject: 'Fixture' });
  writeJson(path.join(dir, 'session.json'), {
    config: { windowMinutes: 5, focus: '', focusKeywords: '', focusNote: '' },
    state: { collection: 'stopped', summary: 'stopped' },
  });
  fs.writeFileSync(
    path.join(dir, 'transcript.jsonl'),
    [0, Date.now()]
      .map((ts) => JSON.stringify({ key: String(ts), ts, text: 'Caption' }))
      .join('\n'),
  );
  let server = await app(t, root);
  const run = async (action, mode) => {
    process.env.FAKE_MODE = mode;
    assert.ok((await server.post(`/api/sessions/live/${action}`)).ok);
    await until(async () => !['running', 'queued'].includes((await server.sessions())[0].summary));
    return (await server.sessions())[0].summary;
  };
  assert.equal(await run('retry', 'fail'), 'error');
  assert.equal(await run('retry', 'ok'), 'idle');
  assert.equal((await server.state('live')).windows.length, 1);

  assert.equal(await run('finalize', 'fail'), 'error');
  assert.equal((await server.state('live')).windows[0].attempts, 1);
  assert.equal(await run('retry', 'fail'), 'error');
  assert.equal((await server.state('live')).windows[0].attempts, 2);
  await server.close();
  server = await app(t, root);
  assert.equal(await run('retry', 'ok'), 'complete');
  const [partial] = (await server.state('live')).windows;
  assert.ok(partial.summary && partial.routed);
  assert.equal(partial.attempts, undefined);
});

function liveSessions(t, root) {
  const collector = path.join(root, 'collector.cjs');
  fs.writeFileSync(collector, 'setInterval(() => {}, 1000);');
  const sessions = new Sessions(root, {
    resolveMeeting: async (ids) => ({
      ...ids,
      committee: 'Synthetic',
      subject: 'Fixture',
      live: true,
      smiServer: 'wss://smiai.webcast.go.kr:8091/aistt/test',
    }),
    worker: (role) => (role === 'collector' ? collector : 'src/summarize.js'),
  });
  t.after(async () => {
    await sessions.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  return sessions;
}

test('topic summary failure keeps a finalized live window closed to resume', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-live-'));
  const claude = fakeClaude(root, 'empty-topic');
  withEnv(t, claude.env);
  const sessions = liveSessions(t, root);
  await sessions.start({
    url: 'https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=live',
  });
  await sessions.action('live', 'stop');
  const entry = sessions.load('live');
  fs.writeFileSync(
    path.join(entry.dir, 'transcript.jsonl'),
    JSON.stringify({ key: '1', ts: 1000, text: 'Caption' }),
  );
  await sessions.action('live', 'finalize');
  await until(() => !sessions.summary);
  assert.equal(entry.state.summary, 'error');
  assert.match(entry.state.summaryError, /empty topic summary/);
  const [window] = snapshot(entry.dir).windows;
  assert.ok(window.summary && window.routed);
  // Keep the server clock inside the window even if the worker crosses a real boundary.
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  await assert.rejects(sessions.action('live', 'resume'), /current window was finalized/);

  t.mock.timers.reset();
  const before = claude.calls().length;
  process.env.FAKE_MODE = 'ok';
  await sessions.action('live', 'retry');
  await until(() => !sessions.summary);
  assert.equal(entry.state.summary, 'complete', entry.state.summaryError);
  assert.equal(claude.calls().length, before + 1);
  assert.match(claude.calls().at(-1).schema, /bullets/);
});

for (const phase of ['queued', 'running'])
  test(`live browser skips after three failures and honors retry during a ${phase} poll`, (t) =>
    checkLiveRetry(t, phase));

async function checkLiveRetry(t, phase) {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-live-'));
  withEnv(t, fakeClaude(root, 'fail').env);
  const sessions = liveSessions(t, root);
  const dir = path.join(root, 'live');
  fs.mkdirSync(dir);
  const append = (ts) =>
    fs.appendFileSync(
      path.join(dir, 'transcript.jsonl'),
      `${JSON.stringify({ key: String(ts), ts, text: 'Caption' })}\n`,
    );
  const windows = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).windows;
  const hasSkippedWindows = () => sessions.list().find((s) => s.id === 'live').hasSkippedWindows;
  const finish = async (status) => {
    await until(() => !sessions.summary);
    const { state } = sessions.load('live');
    assert.equal(state.summary, status, state.summaryError);
  };
  append(0);
  await sessions.start({
    url: 'https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=live',
  });
  await finish('error');
  await sessions.action('live', 'retry');
  await finish('error');
  await sessions.action('live', 'retry');
  await finish('idle');
  assert.equal(windows()[0].skipped, true);
  assert.equal(hasSkippedWindows(), true);

  // A new window can progress without calling the model again for the skipped one.
  process.env.FAKE_MODE = 'ok';
  append(300000);
  t.mock.timers.tick(30000);
  await finish('idle');
  assert.ok(windows()[300000].summary);
  assert.equal(windows()[0].skipped, true);
  assert.equal(hasSkippedWindows(), true);
  // Keep the worker slot busy for the queued case. The retry arrives before either
  // worker can exit because the timer and action run in the same event loop turn.
  if (phase === 'queued')
    await sessions.start({
      url: 'https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=other',
    });
  t.mock.timers.tick(30000);
  assert.equal(sessions.load('live').state.summary, phase);
  await sessions.action('live', 'retry');
  await finish('idle');
  assert.ok(windows()[0].summary);
  assert.equal(windows()[0].skipped, undefined);
  assert.equal(hasSkippedWindows(), undefined);
  assert.equal(windows()[0].attempts, undefined);
}

test('mixed routing results retain usable entries and allow the next window to run', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root, 'mixed');
  const dir = session(root, 'mixed', fixture('general-lecture.jsonl'));
  const result = await summarize('mixed', root, claude.env);
  assert.equal(result.code, 0, result.stderr);
  const { windows, topics } = snapshot(dir);
  assert.equal(windows.length, 2);
  assert.ok(windows.every((w) => w.routed && w.summary));
  assert.deepEqual(
    topics.map((topic) => topic.entries.map((e) => e.notes)),
    [['- 합성 메모', '- 합성 메모']],
  );
});

test('unusable routing items keep the whole window retryable without repeating its summary', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  const dir = session(root, 'route', [HEADER, '{"start":0,"text":"원문"}'].join('\n'));
  for (const mode of ['empty-notes', 'missing-title']) {
    const result = await summarize('route', root, { ...claude.env, FAKE_MODE: mode });
    assert.equal(result.code, 1, mode);
    const {
      windows: [w],
      topics,
    } = snapshot(dir);
    assert.ok(w.summary);
    assert.match(w.routeError, /topic/i);
    assert.notEqual(w.routed, true);
    assert.deepEqual(topics, []);
  }
  assert.equal((await summarize('route', root, claude.env)).code, 0);
  const {
    windows: [w],
    topics,
  } = snapshot(dir);
  assert.equal(w.routed, true);
  assert.equal(w.routeError, undefined);
  assert.equal(topics[0].entries.length, 1);
  assert.equal(claude.calls().filter((c) => !c.schema).length, 1);
});

test('an empty topic update preserves the prior summary and retries only the topic', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  const dir = session(root, 'topic', [HEADER, '{"start":0,"text":"처음"}'].join('\n'));
  const summary = () => snapshot(dir).topics[0].summary;
  assert.equal((await summarize('topic', root, claude.env)).code, 0);
  const previous = summary();
  assert.equal(previous.until, 300000);
  fs.appendFileSync(path.join(dir, 'transcript.jsonl'), '{"key":"#3","ts":300000,"text":"다음"}\n');

  const failed = await summarize('topic', root, { ...claude.env, FAKE_MODE: 'empty-topic' });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /empty topic summary/);
  assert.deepEqual(summary(), previous);

  const before = claude.calls().length;
  assert.equal((await summarize('topic', root, claude.env)).code, 0);
  assert.equal(claude.calls().length, before + 1);
  assert.match(claude.calls().at(-1).input, /기존 요약/);
  assert.equal(summary().until, 600000);
});

test('an empty window summary fails the upload worker and retry reuses the routing', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root, 'empty');
  withEnv(t, claude.env);
  const a = await app(t, root);
  const content = [HEADER, JSON.stringify({ start: 0, text: '원문' })].join('\n');
  assert.equal((await a.post('/api/upload', upload('empty', content))).status, 200);
  const status = async () => (await a.sessions())[0].summary;
  await until(async () => ['complete', 'error'].includes(await status()));
  assert.equal(await status(), 'error');
  const [window] = (await a.state('empty')).windows;
  assert.equal(window.attempts, 1);
  assert.match(window.error, /empty window summary/);
  assert.equal(window.routed, true);

  process.env.FAKE_MODE = 'ok';
  assert.equal((await a.post('/api/sessions/empty/retry')).status, 200);
  await until(async () => (await status()) === 'complete');
  assert.equal((await a.state('empty')).windows[0].summary, '**핵심**: 합성 요약');
  assert.equal(claude.calls().filter((c) => c.schema.includes('topic_id')).length, 1);
});

test('retry refuses to pair a corrected caption with topics routed before the correction', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root, 'fail');
  const dir = path.join(root, 'partial');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), { committee: 'Synthetic', subject: 'Fixture' });
  const caption = (text) =>
    fs.appendFileSync(
      path.join(dir, 'transcript.jsonl'),
      `${JSON.stringify({ key: 'a', ts: 0, text })}\n`,
    );
  caption('Original');
  assert.equal((await summarize('partial', root, claude.env)).code, 1);
  const [window] = snapshot(dir).windows;
  assert.ok(window.routed && !window.summary);
  const before = claude.calls().length;

  caption('Corrected');
  const retry = await summarize('partial', root, { ...claude.env, FAKE_MODE: 'ok' });
  assert.equal(retry.code, 3);
  assert.match(retry.stderr, /changed after it was summarized/);
  assert.equal(claude.calls().length, before);
});

test('an uploaded window that keeps failing is skipped across one-shot runs', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root, 'fail');
  const dir = session(root, 'flaky', fixture('general-lecture.jsonl'));
  const windows = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).windows;
  await summarize('flaky', root, claude.env);
  await summarize('flaky', root, claude.env);
  assert.equal(windows()[0].attempts, 2);
  assert.notEqual(windows()[0].skipped, true);
  await summarize('flaky', root, claude.env);
  assert.equal(windows()[0].skipped, true);
  // the next window is no longer blocked by the first
  assert.equal(windows()[300000].attempts, 1);
  // a later run gives the skipped window one more try, then still moves on
  const before = claude.calls().filter((c) => !c.schema).length;
  await summarize('flaky', root, claude.env);
  assert.equal(claude.calls().filter((c) => !c.schema).length, before + 2);
  assert.equal(windows()[0].skipped, true);
  assert.equal(windows()[300000].attempts, 2);
});

test('a skipped uploaded window is retried by the next run', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root, 'fail');
  // one window, already routed: nothing after its summary saves the state again
  const dir = session(
    root,
    'recovered',
    [HEADER, JSON.stringify({ start: 0, text: '원문' })].join('\n'),
  );
  const first = () => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')).windows[0];
  for (let run = 0; run < 3; run++) await summarize('recovered', root, claude.env);
  assert.equal(first().skipped, true);
  const result = await summarize('recovered', root, { ...claude.env, FAKE_MODE: 'ok' });
  assert.equal(result.code, 0, result.stderr);
  assert.ok(first().summary);
  assert.equal(first().error, undefined);
  assert.equal(first().skipped, undefined);
  assert.equal(first().attempts, undefined);
});

test('stale reasons for an uploaded file name the elapsed window, past 24 hours', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  const day = 24 * 3600_000;
  const dir = session(
    root,
    'late',
    [HEADER, JSON.stringify({ id: 'a', start: day + 600_000, text: '원문' })].join('\n'),
  );
  assert.equal((await summarize('late', root, claude.env)).code, 0);
  fs.appendFileSync(
    path.join(dir, 'transcript.jsonl'),
    `${JSON.stringify({ key: 'id:a', ts: day + 600_000, text: '정정' })}\n`,
  );
  const result = await summarize('late', root, claude.env);
  assert.equal(result.code, 3);
  assert.match(result.stderr, /captions for 24:10 elapsed window changed/);
});

for (const mode of ['fail', 'bad', 'partial'])
  test(`resume waits for the window boundary after partial finalization (${mode})`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-live-'));
    const blocked = path.join(root, 'live', 'topics', 't002.json');
    withEnv(t, {
      ...fakeClaude(root, mode === 'partial' ? 'fail' : mode).env,
      ...(mode === 'partial' && { BLOCK_SECOND_TOPIC: blocked }),
    });
    const sessions = liveSessions(t, root);
    await sessions.start({
      url: 'https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=live',
    });
    await sessions.action('live', 'stop');
    const entry = sessions.load('live');
    fs.writeFileSync(
      path.join(entry.dir, 'transcript.jsonl'),
      JSON.stringify({ key: '1', ts: 1000, text: 'Caption' }),
    );
    await sessions.action('live', 'finalize');
    await until(() => !sessions.summary);
    assert.equal(entry.state.summary, 'error');
    if (mode === 'partial') {
      fs.rmdirSync(blocked);
      assert.equal(snapshot(entry.dir).topics[0].entries[0].start, 0);
    }
    const [window] = snapshot(entry.dir).windows;
    assert.equal(Boolean(window.routed), mode === 'fail');
    assert.equal(Boolean(window.summary), mode === 'bad');

    t.mock.timers.enable({ apis: ['Date'], now: 1000 });
    await assert.rejects(sessions.action('live', 'resume'), /current window was finalized/);
    t.mock.timers.setTime(window.end);
    assert.equal((await sessions.action('live', 'resume')).collection, 'running');
  });

test('speaker and sign corrections invalidate uploaded summaries and window sources', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  const cue = { id: 'a', start: 0, speaker: 'A', text: '-12' };
  const dir = session(root, 'edited', [HEADER, JSON.stringify(cue)].join('\n'));
  assert.equal((await summarize('edited', root, claude.env)).code, 0);
  assert.equal(windowLines(dir, 0).stale, false);
  const calls = claude.calls().length;
  for (const edit of [{ speaker: 'B' }, { text: '12' }]) {
    const { lines } = parseJsonl([HEADER, JSON.stringify({ ...cue, ...edit })].join('\n'));
    fs.writeFileSync(path.join(dir, 'transcript.jsonl'), JSON.stringify(lines[0]));
    assert.equal(windowLines(dir, 0).stale, true);
    assert.equal(snapshot(dir).rebuild.required.length, 1);
    assert.equal((await summarize('edited', root, claude.env)).code, 3);
  }
  assert.equal(claude.calls().length, calls);
});

test('retry publishes a failed Markdown export from the saved topic without another model call', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  const dir = session(root, 'export', [HEADER, '{"start":0,"text":"원문"}'].join('\n'));
  // Interrupt the export after routing, when the rolling summary is being saved.
  const markdown = path.join(dir, 'topics', 't001.md');
  const result = await summarize('export', root, { ...claude.env, FAKE_MODE: 'block-export' });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /t001\.md/);
  assert.equal(snapshot(dir).topics[0].summary.core, '합성 핵심');
  fs.rmdirSync(markdown);
  const before = claude.calls().length;
  assert.equal((await summarize('export', root, claude.env)).code, 0);
  assert.match(fs.readFileSync(markdown, 'utf8'), /합성 핵심/);
  assert.equal(claude.calls().length, before);
});

test('a settings rebuild keeps the last live window after unusable routing', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-live-'));
  withEnv(t, fakeClaude(root, 'empty-notes').env);
  const sessions = liveSessions(t, root);
  await sessions.start({
    url: 'https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=live',
  });
  await sessions.action('live', 'stop');
  const entry = sessions.load('live');
  fs.writeFileSync(
    path.join(entry.dir, 'transcript.jsonl'),
    JSON.stringify({ key: 'a', ts: Date.now(), text: '-12%' }),
  );
  await sessions.action('live', 'finalize');
  await until(() => !sessions.summary);
  assert.ok(snapshot(entry.dir).windows[0].summary);
  sessions.configure('live', { config: { windowMinutes: 10 } });
  assert.equal(entry.state.summary, 'stale');

  process.env.FAKE_MODE = 'ok';
  await sessions.action('live', 'rebuild');
  await until(() => !sessions.summary);
  const { windows, topics } = snapshot(entry.dir);
  assert.equal(windows.length, 1);
  assert.ok(windows[0].summary && windows[0].routed);
  assert.deepEqual(windows[0].topics, [topics[0].id]);
  assert.equal(entry.state.summary, 'complete');
});

test('a blocked routing export keeps committed topics associated with their captions', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  const dir = session(root, 'route', [HEADER, '{"start":0,"text":"Original"}'].join('\n'));
  const markdown = path.join(dir, 'topics', 't001.md');
  const failed = await summarize('route', root, {
    ...claude.env,
    FAKE_MODE: 'fail',
    BLOCK_MARKDOWN: markdown,
  });
  assert.equal(failed.code, 1);
  assert.equal(snapshot(dir).topics[0].entries.length, 1);
  fs.rmdirSync(markdown);

  const file = path.join(dir, 'transcript.jsonl');
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, original.replace('Original', 'Corrected'));
  const calls = claude.calls().length;
  assert.equal((await summarize('route', root, claude.env)).code, 3);
  assert.equal(claude.calls().length, calls);

  fs.writeFileSync(file, original);
  assert.equal((await summarize('route', root, claude.env)).code, 0);
  assert.equal(claude.calls().filter((c) => c.schema.includes('topic_id')).length, 1);
  assert.deepEqual(snapshot(dir).windows[0].topics, ['t001']);
  assert.match(fs.readFileSync(markdown, 'utf8'), /합성 메모/);
});

test('a partial multi-topic write protects the original captions but allows a retry', async (t) => {
  const root = tempRoot(t);
  const claude = fakeClaude(root);
  const dir = session(root, 'multi', [HEADER, '{"start":0,"text":"Original"}'].join('\n'));
  const blocked = path.join(dir, 'topics', 't002.json');
  const failed = await summarize('multi', root, {
    ...claude.env,
    FAKE_MODE: 'fail',
    BLOCK_SECOND_TOPIC: blocked,
  });
  assert.equal(failed.code, 1);
  fs.rmdirSync(blocked);
  const { windows, topics } = snapshot(dir);
  assert.equal(topics[0].entries[0].start, 0);
  assert.ok(!windows[0].summary && !windows[0].routed);
  assert.match(windows[0].routeError, /t002\.json/);

  const file = path.join(dir, 'transcript.jsonl');
  const original = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, original.replace('Original', 'Corrected'));
  const calls = claude.calls().length;
  assert.equal((await summarize('multi', root, claude.env)).code, 3);
  assert.equal(claude.calls().length, calls);

  fs.writeFileSync(file, original);
  assert.equal((await summarize('multi', root, claude.env)).code, 0);
  const [retried] = snapshot(dir).windows;
  assert.ok(retried.routed && retried.summary);
  assert.deepEqual(retried.topics, ['t001']);
});

for (const scenario of [
  'finalization',
  'poll',
  'finalization after stop',
  'finalization before resume',
])
  test(`a longer rebuild respects a partial CLI ${scenario}`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-live-'));
    const sessions = liveSessions(t, root);
    const dir = path.join(root, 'live');
    fs.mkdirSync(dir);
    writeJson(path.join(dir, 'meeting.json'), { committee: 'Synthetic', subject: 'Fixture' });
    fs.writeFileSync(
      path.join(dir, 'transcript.jsonl'),
      JSON.stringify({ key: 'a', ts: 1000, text: 'Caption' }),
    );
    if (scenario === 'finalization after stop')
      writeJson(path.join(dir, 'session.json'), {
        state: { collection: 'stopped', summary: 'stopped', stoppedAt: 330000 },
      });
    // Both workers see a closed five-minute window and an open ten-minute replacement.
    const claude = fakeClaude(root);
    withEnv(t, {
      ...claude.env,
      NODE_OPTIONS: '--import=data:text/javascript,Date.now=()=>360000',
    });
    const result = await summarize(
      'live',
      root,
      { FAKE_MODE: 'bad' },
      scenario === 'poll' ? [] : ['--finalize'],
    );
    assert.equal(result.code, 1);
    const [old] = snapshot(dir).windows;
    assert.ok(old.summary && !old.routed);
    assert.equal(old.end, 300000);

    const config = { windowMinutes: 10 };
    if (scenario === 'finalization before resume') {
      await sessions.start({
        url: 'https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=live',
        config,
      });
      await until(() => !sessions.summary);
      const entry = sessions.load('live');
      assert.equal(entry.state.summary, 'stale');
      await entry.collector.stop();
    } else sessions.configure('live', { config });
    const finalize = scenario === 'finalization' || scenario === 'finalization after stop';
    await sessions.action('live', 'rebuild');
    await until(() => !sessions.summary);
    const { windows } = snapshot(dir);
    assert.equal(windows.length, finalize ? 1 : 0);
    if (finalize) {
      assert.equal(windows[0].end, 600000);
      assert.ok(windows[0].summary && windows[0].routed);
    }
    assert.equal(sessions.load('live').state.summary, finalize ? 'complete' : 'idle');
  });
