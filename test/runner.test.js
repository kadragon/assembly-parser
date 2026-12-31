import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { categoryRules } from '../src/categories.js';
import { parseJsonl } from '../src/importer.js';
import { runClaude, schemaError } from '../src/runner.js';
import { writeJson } from '../src/store.js';
import { curateTopics, factCheckTopic, routeWindow, summarizeTopic } from '../src/summarizer.js';

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-runner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// Installs an executable fake `claude` first on PATH for this process and its children.
function fake(t, root, source) {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${saved}`;
  t.after(() => {
    process.env.PATH = saved;
  });
}

test('schema validation names the first mismatch and ignores absent optional fields', () => {
  const schema = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { notes: { type: 'string' }, title: { type: 'string' } },
          required: ['notes'],
        },
      },
    },
    required: ['items'],
  };
  assert.equal(schemaError(schema, { items: [{ notes: 'a', title: null }] }), null);
  assert.equal(schemaError(schema, {}), 'output.items is missing');
  assert.equal(schemaError(schema, { items: {} }), 'output.items must be an array');
  assert.equal(schemaError(schema, { items: [{}] }), 'output.items[0].notes is missing');
  assert.equal(
    schemaError(schema, { items: [{ notes: 1 }] }),
    'output.items[0].notes must be a string',
  );
});

test('summary calls run without tools or user settings; fact checks get only web tools', async (t) => {
  const root = tempRoot(t);
  const log = path.join(root, 'args.jsonl');
  fake(
    t,
    root,
    `require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdin.resume(); process.stdin.on('end', () => console.log('**핵심**: ok'));`,
  );
  await runClaude('system', 'prompt');
  await runClaude('system', 'prompt', { tools: ['WebSearch', 'WebFetch'] });
  const [plain, web] = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
  const value = (args, flag) => args[args.indexOf(flag) + 1];
  assert.equal(value(plain, '--tools'), '');
  assert.ok(!plain.includes('--allowedTools'));
  assert.equal(value(plain, '--setting-sources'), '');
  assert.ok(plain.includes('--strict-mcp-config'));
  assert.equal(value(web, '--tools'), 'WebSearch,WebFetch');
  assert.equal(value(web, '--allowedTools'), 'WebSearch,WebFetch');
});

test('each session kind gets its own prompt, answer schema and field names', async (t) => {
  const root = tempRoot(t);
  const log = path.join(root, 'calls.jsonl');
  // answers with exactly the fields the schema requires, untidied
  fake(
    t,
    root,
    `const args = process.argv.slice(2);
const schema = JSON.parse(args[args.indexOf('--json-schema') + 1]);
const system = args[args.indexOf('--system-prompt') + 1];
let input = '';
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ system, input }) + '\\n');
  const row = (schema.properties.items ?? schema.properties.bullets).items;
  const names = { members: ['김하나 위원님', '김하나'], institutions: [' 교육부 '], speakers: ['가 위원', '가 위원'], organizations: [' 팀 '],
    member: '김하나 의원', institution: ' 교육부 ', speaker: ' 가 위원 ', organization: ' 팀 ' };
  const values = { topic_id: 'new', notes: '- 메모', tag: '답변', text: ' 글 ', ...names };
  const answer = Object.fromEntries(row.required.map((key) => [key, values[key]]));
  console.log(JSON.stringify({ structured_output: { items: [answer], core: ' 핵심 ', bullets: [answer] } }));
});`,
  );
  const expected = [
    [
      { committee: '위원회', subject: '안건', date: '2026-01-01' },
      /국회 회의/,
      '회의: 위원회 — 안건 (2026-01-01)',
      ['위원', '기관'],
      { members: ['김하나'], institutions: ['교육부'] },
      { member: '김하나', institution: '교육부' },
    ],
    [
      { profile: 'general', title: '주간 회의' },
      /회의·강의/,
      '자료: 주간 회의',
      ['화자', '조직'],
      { speakers: ['가 위원'], organizations: ['팀'] },
      { speaker: '가 위원', organization: '팀' },
    ],
  ];
  for (const [meeting, system, header, names, item, bullet] of expected) {
    const items = await routeWindow({
      meeting,
      routing: categoryRules({}),
      catalog: [],
      label: '구간',
      lines: [{ text: '발언' }],
    });
    assert.deepEqual(items, [{ topic_id: 'new', notes: '- 메모', ...item }]);
    const summary = await summarizeTopic({
      meeting,
      topic: { title: '주제', category: '전체' },
      entries: [{ label: '구간', notes: '- 메모' }],
    });
    assert.deepEqual(summary, { core: '핵심', bullets: [{ tag: '답변', ...bullet, text: '글' }] });
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n').slice(-2).map(JSON.parse);
    for (const call of calls) {
      assert.match(call.system, system);
      assert.ok(call.input.startsWith(header));
    }
    for (const name of names) assert.ok(calls[0].input.includes(`<등장 ${name}>`));
  }
});

test('topic records are written into every prompt with the labels of the session kind', async (t) => {
  const root = tempRoot(t);
  const log = path.join(root, 'calls.jsonl');
  fake(
    t,
    root,
    `let input = '';
process.stdin.on('data', (d) => (input += d)).on('end', () => {
  require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(input) + '\\n');
  console.log(JSON.stringify({ structured_output: { core: '', bullets: [], checks: [], ops: [] } }));
});`,
  );
  const last = () => JSON.parse(fs.readFileSync(log, 'utf8').trim().split('\n').at(-1));
  const topic = (entry) => ({ id: 't001', category: '전체', title: '주제', entries: [entry] });
  const assembly = topic({
    label: '10:00–10:05',
    notes: '- 질의',
    members: ['김하나', '이두리'],
    institutions: ['교육부'],
  });
  const meeting = { committee: '교육위', subject: '감사', date: '2026-01-01' };
  await summarizeTopic({ meeting, topic: assembly, entries: assembly.entries });
  assert.ok(last().includes('\n## 10:00–10:05 (위원: 김하나, 이두리 / 기관: 교육부)\n- 질의\n'));
  await curateTopics({ meeting, routing: categoryRules({}), topics: [assembly] });
  assert.ok(last().includes('\n### 10:00–10:05 (위원: 김하나, 이두리 / 기관: 교육부)\n- 질의\n'));
  await factCheckTopic({ meeting, topic: assembly, entries: assembly.entries });
  assert.ok(last().includes('\n## 10:00–10:05 (위원: 김하나, 이두리)\n- 질의\n'));

  const general = topic({
    label: '00:00–00:05',
    notes: '- 논의',
    speakers: [],
    organizations: ['팀'],
  });
  await summarizeTopic({
    meeting: { profile: 'general', title: '주간 회의' },
    topic: general,
    entries: general.entries,
  });
  assert.ok(last().includes('\n## 00:00–00:05 (조직: 팀)\n- 논의\n'));
});

test('a hung model call is killed at its timeout', async (t) => {
  const root = tempRoot(t);
  fake(t, root, 'setInterval(() => {}, 1000);');
  const started = Date.now();
  await assert.rejects(runClaude('s', 'p', { timeoutMs: 300 }), /timed out after 0.3s/);
  assert.ok(Date.now() - started < 5000);
});

test('a Korean character split between output chunks survives', async (t) => {
  const root = tempRoot(t);
  // writes half of a character, then the rest once the first chunk has been read
  const halves = (stream, code) =>
    `const text = Buffer.from('요약'); process.${stream}.write(text.subarray(0, 4));
setTimeout(() => process.${stream}.write(text.subarray(4), () => process.exit(${code})), 200);`;
  fake(t, root, halves('stdout', 0));
  assert.equal(await runClaude('s', 'p'), '요약');
  fake(t, root, halves('stderr', 1));
  await assert.rejects(runClaude('s', 'p'), { message: 'claude exited 1: 요약' });
});

test('topic summaries stay within four concurrent model calls', async (t) => {
  const root = tempRoot(t);
  const active = path.join(root, 'active');
  const samples = path.join(root, 'samples');
  fs.mkdirSync(active);
  // The router proposes eight topics in one window, so eight topic summaries are due at once.
  fake(
    t,
    root,
    `const fs = require('node:fs'); const path = require('node:path');
const args = process.argv.slice(2);
const schema = args.includes('--json-schema') ? args[args.indexOf('--json-schema') + 1] : '';
const isTopic = schema.includes('bullets');
const mine = path.join(${JSON.stringify(active)}, String(process.pid));
if (isTopic) {
  fs.writeFileSync(mine, '');
  const now = fs.readdirSync(${JSON.stringify(active)}).length;
  fs.appendFileSync(${JSON.stringify(samples)}, now + '\\n');
}
process.stdin.resume();
process.stdin.on('end', () => setTimeout(() => {
  if (isTopic) fs.rmSync(mine);
  if (schema.includes('topic_id')) {
    const items = Array.from({ length: 8 }, (_, i) => ({ topic_id: 'new', new_title: 'T' + i, new_category: '전체', notes: '- n', speakers: [], organizations: [] }));
    console.log(JSON.stringify({ structured_output: { items } }));
  } else if (isTopic) console.log(JSON.stringify({ structured_output: { core: 'c', bullets: [] } }));
  else console.log('**핵심**: s');
}, 300));`,
  );
  const dir = path.join(root, 'one');
  fs.mkdirSync(dir);
  writeJson(path.join(dir, 'meeting.json'), {
    profile: 'general',
    timeBasis: 'elapsed',
    complete: true,
    title: 't',
    subject: 't',
  });
  const { lines } = parseJsonl(
    '{"format":"assembly-parser.transcript","version":1}\n{"start":0,"text":"a"}',
  );
  fs.writeFileSync(path.join(dir, 'transcript.jsonl'), `${JSON.stringify(lines[0])}\n`);
  const child = spawn(process.execPath, ['src/summarize.js', 'one', '--data', root, '--once']);
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d;
  });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  const topics = fs.readdirSync(path.join(dir, 'topics')).filter((n) => n.endsWith('.json'));
  assert.equal(topics.length, 8);
  const counts = fs.readFileSync(samples, 'utf8').trim().split('\n').map(Number);
  assert.equal(counts.length, 8);
  const max = Math.max(...counts);
  assert.ok(max > 1 && max <= 4, `peak concurrency ${max}`);
});
