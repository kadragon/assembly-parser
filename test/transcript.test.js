import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aiSubtitleUrl, parsePlayerUrl } from '../src/meeting.js';
import { mentions, Transcript, toLine, windowStart } from '../src/transcript.js';

const msg = (over) => ({
  transcript: '국정감사를 시작하겠습니다',
  transcripts: [[-1, '국정감사를 시작하겠습니다']],
  'send-timestamp': '2026-10-16T10:09:21.552474+09:00',
  'segment-offset': 415840,
  segment: 188,
  scd: false,
  final: true,
  ...over,
});

test('interim results are ignored', () => {
  assert.equal(toLine(msg({ final: false })), null);
});

test('speaker-split final replaces the earlier final and keeps its window', () => {
  const t = new Transcript();
  t.upsert(toLine(msg()));
  t.upsert(
    toLine(
      msg({
        scd: true,
        'send-timestamp': '2026-10-16T10:10:05+09:00',
        transcripts: [
          [0, '국정감사를'],
          [1, '- 시작하겠습니다'],
        ],
      }),
    ),
  );
  const lines = t.lines();
  assert.equal(lines.length, 1);
  assert.equal(lines[0].text, '국정감사를\n- 시작하겠습니다');
  assert.equal(lines[0].ts, Date.parse('2026-10-16T10:09:21.552474+09:00'));
});

test('same segment number after an STT restart is a different line', () => {
  const t = new Transcript();
  t.upsert(toLine(msg()));
  t.upsert(toLine(msg({ 'segment-offset': 1200, transcripts: [[-1, '다른 발언']] })));
  assert.equal(t.lines().length, 2);
});

test('windows align to KST wall-clock 10-minute boundaries', () => {
  const tenMin = 600_000;
  assert.equal(
    windowStart(Date.parse('2026-10-16T10:09:59+09:00'), tenMin),
    Date.parse('2026-10-16T10:00:00+09:00'),
  );
  assert.equal(
    windowStart(Date.parse('2026-10-16T10:10:00+09:00'), tenMin),
    Date.parse('2026-10-16T10:10:00+09:00'),
  );
});

test('player URL and subtitle endpoint resolution', () => {
  assert.deepEqual(
    parsePlayerUrl(
      'https://assembly.webcast.go.kr/main/player.asp?xcode=58&xcgcd=DCM00005822439A401&',
    ),
    { xcode: '58', xcgcd: 'DCM00005822439A401' },
  );
  assert.equal(
    aiSubtitleUrl('wss://smiai.webcast.go.kr:8091/aistt/gyoyuk'),
    'wss://smiai.webcast.go.kr:8091/aistt/gyoyuk/hls',
  );
  assert.throws(() => aiSubtitleUrl('https://smi.webcast.go.kr/x'), /stenographer/);
});

test('keyword match ignores STT spacing', () => {
  const lines = [{ text: '한국 교원 대학교 총장님께 묻겠습니다' }];
  assert.equal(mentions(lines, ['교원대학교']), true);
  assert.equal(mentions([{ text: '집행률' }], ['집행 률']), true);
  assert.equal(mentions(lines, ['서울대']), false);
});

test('model output cleanup drops headings, <br> and code fences', async () => {
  const { clean } = await import('../src/runner.js');
  assert.equal(clean('<br>\n\n## 제목\n**한 줄 요약**: 내용\n```'), '**한 줄 요약**: 내용');
});

test('preamble before the summary line is dropped', async () => {
  const { fromSummaryStart } = await import('../src/summarizer.js');
  assert.equal(
    fromSummaryStart('기존 요약이 없으므로…\n\n**핵심**: 충원율 하락'),
    '**핵심**: 충원율 하락',
  );
  assert.equal(fromSummaryStart('**한 줄 요약**: 핵심'), '**한 줄 요약**: 핵심');
});

test('member names drop titles; structured summary renders with who/where', async () => {
  const { summaryToText } = await import('../src/profile.js');
  const { memberName } = await import('../src/summarizer.js');
  assert.equal(memberName('김민전 위원님'), '김민전');
  assert.equal(memberName('정을호 의원'), '정을호');
  assert.equal(memberName('고민정'), '고민정');
  assert.equal(
    summaryToText({
      core: '충원율 하락',
      bullets: [
        { tag: '질의', member: '김민전', institution: '한국교원대', text: '하락 원인 질의' },
        { tag: '약속', member: '', institution: '', text: '대책 마련' },
      ],
    }),
    '**핵심**: 충원율 하락\n- [질의] (김민전 위원 · 한국교원대) 하락 원인 질의\n- [약속] 대책 마련',
  );
});

test('a malformed speaker split falls back to the plain final without stopping collection', () => {
  const split = { transcripts: [null, [1, '- second turn']] };
  assert.equal(toLine(msg({ ...split, transcript: 'full caption' })).text, 'full caption');
  assert.equal(toLine(msg({ ...split, transcript: undefined })), null);
});

test('a final with an invalid send time cannot pin a corrected segment to the epoch', () => {
  const transcript = new Transcript();
  for (const message of [msg({ 'send-timestamp': 'invalid' }), msg()]) {
    const line = toLine(message);
    if (line) transcript.upsert(JSON.parse(JSON.stringify(line)));
  }
  assert.deepEqual(transcript.lines(), [toLine(msg())]);
});

test('a correction without a timestamp still replaces the text of a timed segment', () => {
  const transcript = new Transcript();
  const original = toLine(msg());
  transcript.upsert(original);
  const correction = toLine(msg({ 'send-timestamp': undefined, transcripts: [[1, 'corrected']] }));
  if (correction) transcript.upsert(JSON.parse(JSON.stringify(correction)));
  assert.deepEqual(transcript.lines(), [{ ...original, text: 'corrected' }]);
});
