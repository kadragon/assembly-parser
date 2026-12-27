import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEMO_SESSIONS, startDemo } from '../src/demo.js';
import { parseJsonl } from '../src/importer.js';
import { summaryToText } from '../src/profile.js';
import { PROMPT_VERSION } from '../src/summarizer.js';

const demoDir = fileURLToPath(new URL('../demo/', import.meta.url));
const tree = (dir) =>
  fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => {
      const file = path.join(d.parentPath, d.name);
      return [path.relative(dir, file), fs.readFileSync(file, 'utf8')];
    })
    .sort(([a], [b]) => a.localeCompare(b));

test('the demo serves a precomputed general session from a copy, offline', async (t) => {
  const before = tree(DEMO_SESSIONS);
  const app = await startDemo({
    port: 0,
    listBroadcasts: async () => {
      throw new Error('offline');
    },
  });
  t.after(() => app.close());
  assert.notEqual(path.resolve(app.root), path.resolve(DEMO_SESSIONS));

  const { sessions } = await (await fetch(`${app.origin}/api/sessions`)).json();
  assert.deepEqual(
    sessions.map((s) => [s.id, s.meeting.profile, s.collection, s.summary]),
    [['library-committee', 'general', 'imported', 'complete']],
  );
  const state = await (await fetch(`${app.origin}/sessions/library-committee/api/state`)).json();
  assert.equal(state.timeBasis, 'elapsed');
  assert.deepEqual(state.categories, ['시설·공사', '예산', '그외']);
  assert.equal(state.windows.length, 4);
  assert.ok(state.windows.every((w) => w.summary && w.routed));
  assert.ok(state.topics.length > 0);
  assert.ok(state.topics.every((t) => state.categories.includes(t.category)));
  assert.deepEqual(state.rebuild, { pending: false, required: [], rebuiltFrom: null });
  assert.deepEqual(state.running, []);

  // a write in the demo copy never reaches the committed demo
  const { token } = await (await fetch(`${app.origin}/api/sessions`)).json();
  const res = await fetch(`${app.origin}/api/sessions/library-committee/config`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: app.origin, 'x-session-token': token },
    body: JSON.stringify({ config: { windowMinutes: 10 } }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(tree(DEMO_SESSIONS), before);
});

test('caption search data reflects the latest final in the synthetic meeting', async (t) => {
  const app = await startDemo({ port: 0 });
  t.after(() => app.close());
  const transcript = path.join(app.root, 'library-committee', 'transcript.jsonl');
  const rows = fs.readFileSync(transcript, 'utf8').trim().split('\n').map(JSON.parse);
  rows[1].text = '폐기된 예산 안건입니다.';
  fs.writeFileSync(transcript, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
  const url = `${app.origin}/sessions/library-committee/api/transcript`;
  const before = await fetch(url);
  assert.equal(before.status, 200);
  assert.equal(before.headers.get('cache-control'), 'no-store');
  assert.equal((await before.json()).lines[1].text, rows[1].text);

  const latest = { ...rows[1], text: '예산 이월을 재검토합니다.' };
  fs.appendFileSync(transcript, `${JSON.stringify({ ...latest, ts: rows.at(-1).ts + 1 })}\n`);
  const raw = fs.readFileSync(transcript, 'utf8');
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    timeBasis: 'elapsed',
    lines: [rows[0], latest, ...rows.slice(2)],
  });
  assert.equal(fs.readFileSync(transcript, 'utf8'), raw);
  const unknown = await fetch(`${app.origin}/sessions/missing/api/transcript`);
  assert.equal(unknown.ok, false);
});

test('committed demo content is synthetic and free of runtime artifacts', () => {
  const files = tree(demoDir);
  const names = files.map(([name]) => name);
  assert.ok(names.includes(path.join('source', 'library-committee.jsonl')));
  for (const [file, content] of files) {
    const name = file.split(path.sep).join('/');
    assert.doesNotMatch(name, /(^|\/)(\.|archive\/)|\.(log|lock)$/, name);
    assert.doesNotMatch(content, /\/Users\/|\/home\/|\/private\/|\/tmp\/|[A-Z]:\\/, name);
    assert.doesNotMatch(content, /"pid"\s*:/, name);
    assert.doesNotMatch(content, /api[_-]?key|token|secret|password/i, name);
  }
  const state = JSON.parse(
    fs.readFileSync(path.join(DEMO_SESSIONS, 'library-committee', 'state.json'), 'utf8'),
  );
  assert.equal(state.running, undefined);
  // a prompt change makes saved output stale: regenerate the demo when PROMPT_VERSION moves
  assert.equal(state.settings.promptVersion, PROMPT_VERSION);
  // the precomputed session was summarized from the committed synthetic source
  const source = parseJsonl(
    fs.readFileSync(path.join(demoDir, 'source', 'library-committee.jsonl'), 'utf8'),
  );
  const transcript = fs
    .readFileSync(path.join(DEMO_SESSIONS, 'library-committee', 'transcript.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.deepEqual(transcript, source.lines);
});

test('demo summary speakers match the labeled source cues and remain filterable', () => {
  const dir = path.join(DEMO_SESSIONS, 'library-committee');
  const { lines } = parseJsonl(
    fs.readFileSync(path.join(demoDir, 'source/library-committee.jsonl'), 'utf8'),
  );
  const speakers = new Map(lines.map((l) => [l.source, l.speaker]));
  // The question and its reply often belong to different people.
  for (const [id, cues] of Object.entries({
    t004: [6, 3, 6, 7, 7, 8],
    t007: [4, 4, 5, 5, 5, 39],
    t009: [16, 17, 18, 21, 22, 40],
    t010: [16, 19, 20, 20],
    t011: [23, 24, 24, 25],
    t014: [30, 31, 31, 31],
    t015: [35, 36, 36, 36],
    t016: [37, 38, 38],
  })) {
    const file = path.join(dir, 'topics', id);
    const { summary, entries } = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8'));
    assert.deepEqual(
      summary.bullets.map((b) => b.speaker),
      cues.map((n) => speakers.get(`c${String(n).padStart(2, '0')}`)),
      id,
    );
    for (const b of summary.bullets)
      assert.ok(
        entries.some((e) => e.speakers.includes(b.speaker)),
        id,
      );
    assert.ok(fs.readFileSync(`${file}.md`, 'utf8').includes(summaryToText(summary)), id);
  }
});

test('chair filtering includes the demo opening, agenda transitions and closing', async (t) => {
  const app = await startDemo({ port: 0 });
  t.after(() => app.close());
  const url = `${app.origin}/sessions/library-committee/api`;
  const { topics } = await (await fetch(`${url}/state`)).json();
  const { lines } = await (await fetch(`${url}/transcript`)).json();
  const procedure = topics.find((topic) => topic.title === '회의 진행');
  const chair = lines[0].speaker;
  assert.deepEqual(
    procedure.entries.filter((e) => e.speakers.includes(chair)).map((e) => e.start),
    [0, 300000, 900000],
  );
  const markdown = fs.readFileSync(
    path.join(app.root, 'library-committee/topics', `${procedure.id}.md`),
    'utf8',
  );
  for (const e of procedure.entries) assert.ok(markdown.includes(`### ${e.label} — ${chair}`));
});
