import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { files, readJson, writeJson } from '../src/store.js';
import { pendingFactCheck, pendingSummary, Topics } from '../src/topics.js';

const MINUTE = 60_000;
const window = (n) => ({
  start: n * 5 * MINUTE,
  end: (n + 1) * 5 * MINUTE,
  label: `window ${n}`,
});
const routed = (over) => ({ topic_id: 'new', notes: '- 메모', ...over });
const asked = (over) => routed({ members: [], institutions: [], ...over });

function session(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'assembly-topics-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const open = () =>
    new Topics(dir, {
      profile: 'assembly',
      categories: ['예산', '그외'],
      fallback: '그외',
      fmtTime: String,
      ...options,
    });
  const saved = (id) => readJson(path.join(files(dir).topics, `${id}.json`));
  const markdown = (id) => fs.readFileSync(path.join(files(dir).topics, `${id}.md`), 'utf8');
  const seed = (topic) => {
    fs.mkdirSync(files(dir).topics, { recursive: true });
    writeJson(path.join(files(dir).topics, `${topic.id}.json`), topic);
  };
  return { open, saved, markdown, seed };
}

test('routed items open topics once, use the fallback category and survive a restart', (t) => {
  const s = session(t);
  const first = s.open();
  const ids = first.record(window(0), [
    asked({ new_title: '집행률', new_category: '예산', notes: '- 하나' }),
    asked({ new_title: '집행률', new_category: '예산', notes: '- 둘' }),
    asked({ new_title: '기타 사안', new_category: '없는 범주' }),
    asked({ topic_id: 't099' }),
  ]);
  assert.deepEqual(ids, ['t001', 't002'], 'an unknown topic without a title is skipped');
  assert.equal(s.saved('t001').entries[0].notes, '- 하나\n- 둘');
  assert.equal(s.saved('t002').category, '그외');

  const second = s.open();
  assert.deepEqual(second.record(window(1), [asked({ topic_id: 't001' })]), ['t001']);
  assert.deepEqual(second.record(window(1), [asked({ new_title: '새 사안' })]), ['t003']);
  assert.equal(s.saved('t001').entries.length, 2);
});

test('fallback routing reuses a title only within its resolved category', (t) => {
  const s = session(t);
  const item = (new_category, notes) => asked({ new_title: '집행률', new_category, notes });
  const ids = s
    .open()
    .record(window(0), [item('예산', 'a'), item(undefined, 'b'), item('없는 범주', 'c')]);
  assert.deepEqual(ids, ['t001', 't002']);
  assert.equal(s.saved('t002').entries[0].notes, 'b\nc');
  assert.deepEqual(s.open().record(window(1), [item(undefined, 'd')]), ['t002']);
});

test('entries are replaced per window, never duplicated, and stay in time order', (t) => {
  const s = session(t);
  const topics = s.open();
  topics.record(window(2), [asked({ new_title: '집행률', notes: 'b' })]);
  topics.record(window(1), [asked({ topic_id: 't001', notes: 'a' })]);
  topics.record(window(2), [asked({ topic_id: 't001', notes: 'b2' })]);
  assert.deepEqual(
    s.saved('t001').entries.map((e) => e.notes),
    ['a', 'b2'],
  );
});

test('the first appearance follows a window recovered before it, not one replaced after it', (t) => {
  const s = session(t);
  s.open().record(window(2), [asked({ new_title: '집행률' })]);
  const topics = s.open();
  const firstSeen = () => [s.saved('t001').created, s.markdown('t001').match(/처음 등장 (\d+)/)[1]];
  topics.record(window(1), [asked({ topic_id: 't001' })]);
  assert.deepEqual(firstSeen(), [window(1).start, String(window(1).start)]);
  topics.record(window(2), [asked({ topic_id: 't001' })]);
  assert.deepEqual(firstSeen(), [window(1).start, String(window(1).start)]);
});

test('a new topic is numbered after the highest saved id', (t) => {
  const s = session(t);
  for (const id of ['t002', 't010']) s.seed({ id, title: id, category: '그외', entries: [] });
  assert.deepEqual(s.open().record(window(0), [asked({ new_title: '새 사안' })]), ['t011']);
});

test('Assembly institutions keep one spelling in entries and summaries; speakers of procedure are left out', (t) => {
  const s = session(t);
  const topics = s.open();
  topics.record(window(0), [
    asked({
      new_title: '충원율',
      members: ['김하나'],
      institutions: ['한국교원대', '한국교원대학교'],
    }),
    asked({ new_title: '회의 진행', members: ['이둘'], institutions: ['한국교원대학교'] }),
  ]);
  assert.deepEqual(s.saved('t001').entries[0].institutions, ['한국교원대']);
  assert.deepEqual(s.saved('t002').entries[0].institutions, ['한국교원대']);
  assert.deepEqual(s.saved('t002').entries[0].members, []);
  assert.deepEqual(topics.speakers(), ['김하나']);

  const topic = topics.get('t001');
  assert.equal(pendingSummary(topic).length, 1);
  assert.equal(pendingSummary(topics.get('t002')).length, 0, 'procedure is never summarized');
  topics.setSummary(topic, {
    core: '핵심',
    bullets: [{ tag: '질의', member: '', institution: '한국교원대학교', text: '질의' }],
  });
  assert.equal(s.saved('t001').summary.bullets[0].institution, '한국교원대');
  assert.equal(pendingSummary(topic).length, 0);
});

test('general sessions store neutral names exactly as given', (t) => {
  const s = session(t, { profile: 'general' });
  const topics = s.open();
  topics.record(window(0), [
    routed({ new_title: '일정', speakers: ['가'], organizations: ['서울대', '서울대학교'] }),
  ]);
  const [entry] = s.saved('t001').entries;
  assert.deepEqual(entry.speakers, ['가']);
  assert.deepEqual(entry.organizations, ['서울대', '서울대학교']);
  assert.equal('members' in entry, false);
});

test('general procedural entries keep the speakers supplied by the router', (t) => {
  const s = session(t, { profile: 'general' });
  s.open().record(window(0), [
    routed({ new_title: '회의 진행', speakers: ['진행자'], organizations: [] }),
  ]);
  const topic = s.open().get('t001');
  assert.deepEqual(topic.entries[0].speakers, ['진행자']);
  assert.match(s.markdown('t001'), /### window 0 — 진행자\n/);
  assert.deepEqual(pendingSummary(topic), []);
});

test('fact checks accumulate', (t) => {
  const s = session(t);
  const topics = s.open();
  topics.record(window(0), [asked({ new_title: '집행률', members: ['김하나'] })]);
  const check = (claim) => ({
    member: '',
    claim,
    verdict: '사실',
    explanation: '',
    sides: [],
    sources: [],
  });
  topics.addChecks(topics.get('t001'), [check('하나')], topics.get('t001').entries);
  topics.record(window(1), [asked({ topic_id: 't001', members: ['김하나'] })]);
  topics.addChecks(topics.get('t001'), [check('둘')], topics.get('t001').entries);
  const { until, checks } = s.saved('t001').factcheck;
  assert.equal(until, window(1).end);
  assert.deepEqual(
    checks.map((c) => c.claim),
    ['하나', '둘'],
  );
});

const starts = (entries) => entries.map((e) => e.start);

test('a window recovered or replaced behind the summary and fact check is pending until covered', (t) => {
  const s = session(t);
  let topics = s.open();
  const say = (n, id = 't001') =>
    topics.record(window(n), [asked({ topic_id: id, new_title: '집행률', members: ['김하나'] })]);
  const cover = () => {
    const topic = topics.get('t001');
    topics.setSummary(topic, { core: '핵심', bullets: [] });
    topics.addChecks(topic, [], topic.entries);
  };
  say(1, 'new');
  say(2);
  cover();
  assert.deepEqual(pendingSummary(topics.get('t001')), []);
  assert.deepEqual(pendingFactCheck(topics.get('t001')), []);

  for (const n of [0, 1]) {
    say(n);
    topics = s.open(); // what is pending survives a restart
    assert.deepEqual(starts(pendingSummary(topics.get('t001'))), [window(n).start]);
    assert.deepEqual(starts(pendingFactCheck(topics.get('t001'))), [window(n).start]);
    cover();
    topics = s.open();
    assert.deepEqual(pendingSummary(topics.get('t001')), []);
    assert.deepEqual(pendingFactCheck(topics.get('t001')), []);
  }
});

test('an entry recorded while a fact check runs stays pending', (t) => {
  const s = session(t);
  const topics = s.open();
  const say = (n, id = 't001') =>
    topics.record(window(n), [asked({ topic_id: id, new_title: '집행률', members: ['김하나'] })]);
  say(1, 'new');
  const topic = topics.get('t001');
  const { entries } = topic;
  say(0);
  say(1);
  say(2);
  topics.addChecks(topic, [], entries);
  assert.deepEqual(
    starts(pendingFactCheck(topic)),
    [0, 1, 2].map((n) => window(n).start),
  );
});

test('a failed topic write leaves the summary and fact check pending in the running worker', (t) => {
  const s = session(t);
  const topics = s.open();
  topics.record(window(0), [asked({ new_title: '집행률', members: ['가'] })]);
  const topic = topics.get('t001');
  const summary = { core: '핵심', bullets: [] };
  const rename = fs.renameSync;
  const failure = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to.endsWith('.json')) throw new Error('write failed');
    rename(from, to);
  });
  assert.throws(() => topics.record(window(1), [asked({ topic_id: 't001' })]), /write failed/);
  assert.throws(() => topics.record(window(1), [asked({ new_title: '신규' })]), /write failed/);
  assert.deepEqual(topics.list(), [topic]);
  assert.throws(() => topics.setSummary(topic, summary), /write failed/);
  assert.throws(() => topics.addChecks(topic, [], topic.entries), /write failed/);
  assert.deepEqual(topic, s.saved('t001'));
  assert.deepEqual(pendingSummary(topic), topic.entries);
  assert.deepEqual(pendingFactCheck(topic), topic.entries);

  failure.mock.restore();
  topics.setSummary(topic, summary);
  topics.addChecks(topic, [], topic.entries);
  assert.deepEqual(s.saved('t001'), topic);
  assert.deepEqual(pendingSummary(topic), []);
  assert.deepEqual(pendingFactCheck(topic), []);
});
