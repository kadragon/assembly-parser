import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import vm from 'node:vm';

test('live and expanded source captions keep negative numbers and hide speaker markers', async () => {
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  const lines = [{ key: 'a', ts: 1000, text: '-12%\n- Answer' }];
  const state = {
    meeting: { subject: 'Fixture' },
    windowMinutes: 5,
    current: { start: 300000, lines: [{ key: 'b', ts: 301000, text: '-25%\n- Reply' }] },
    windows: [{ start: 0, end: 300000, lineCount: 1, summary: 'Summary' }],
    topics: [],
    categories: [],
  };
  const elements = {};
  const events = {};
  const document = {
    getElementById: (id) => (elements[id] ??= { addEventListener() {} }),
    addEventListener: (name, handler) => {
      events[name] = handler;
    },
  };
  vm.runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)[1], {
    document,
    location: { pathname: '/' },
    setInterval() {},
    EventSource: class {},
    fetch: async (url) =>
      Response.json(url === 'api/state' ? state : { timeBasis: 'absolute', lines }),
  });
  await setImmediate();
  await events.click({ target: { closest: () => ({ dataset: { captions: '0' } }) } });
  assert.match(elements.live.innerHTML, /-25%.*Reply/);
  assert.doesNotMatch(elements.live.innerHTML, /- Reply/);
  assert.match(elements.windows.innerHTML, /-12%.*Answer/);
  assert.doesNotMatch(elements.windows.innerHTML, /- Answer/);
});
