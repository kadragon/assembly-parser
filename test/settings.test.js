import assert from 'node:assert/strict';
import test from 'node:test';
import { parseArgs } from 'node:util';
import {
  applyConfig,
  configFlags,
  effectiveSettings,
  outputConfig,
  SETTING_FLAGS,
  validateConfig,
} from '../src/settings.js';

const CATEGORIES = [
  { name: '예산', description: '- 편성\n- 집행', keywords: ['결산', '추경'], fallback: false },
  { name: '그외', description: '', keywords: [], fallback: true },
];
const CONFIGS = [
  {},
  { windowMinutes: 15 },
  { focus: '기관' },
  { focus: '-기관', focusKeywords: '가, 나,,다', focusNote: '- 사업 1\n- 사업 2' },
  { windowMinutes: 30, categories: CATEGORIES },
].map(validateConfig);
const identity = { model: 'm', promptVersion: 1, profile: 'assembly' };
const received = (config) =>
  parseArgs({ args: configFlags(config), options: SETTING_FLAGS, strict: true }).values;

test('a configuration survives the worker flags whatever settings the old output has', () => {
  for (const before of [null, ...CONFIGS]) {
    const saved = before && effectiveSettings(null, received(before), identity);
    for (const config of CONFIGS) {
      const settings = effectiveSettings(saved, received(config), identity);
      assert.deepEqual(outputConfig({ settings }).categories, config.categories);
      assert.deepEqual(
        { ...applyConfig(saved ?? identity, config) },
        { categories: undefined, ...settings },
        'the control server and the worker agree on the requested settings',
      );
    }
  }
});

test('settings recorded with output turn back into the configuration that made them', () => {
  for (const config of CONFIGS) {
    const settings = effectiveSettings(null, received(config), identity);
    const again = effectiveSettings(null, received(outputConfig({ settings })), identity);
    assert.deepEqual(again, settings);
  }
  assert.deepEqual(outputConfig(null), validateConfig());
  assert.equal(outputConfig({ windowMinutes: 10, categories: ['기관', '그외'] }).focus, '기관');
});

test('separator-only focus keywords fall back to the focus name and stay equal on the next run', () => {
  const flags = { focus: '기관', 'focus-keywords': ' , ,' };
  const settings = effectiveSettings(null, flags, identity);
  assert.deepEqual(settings.focusKeywords, ['기관']);
  assert.deepEqual(effectiveSettings(settings, {}, identity), settings);
});
