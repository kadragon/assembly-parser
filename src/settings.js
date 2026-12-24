// Summary settings in their three shapes, and the only place that converts between them:
//   config    what the browser sends and session.json keeps; keywords are one comma-separated string
//   settings  what state.json records with the output it produced; keywords are a list
//   flags     how summarize.js receives either from the control server or a terminal
import { validateCategories } from './categories.js';

/** parseArgs options for the setting flags; omitted ones keep the values saved with existing output. */
export const SETTING_FLAGS = {
  window: { type: 'string' }, // minutes, default 5
  focus: { type: 'string' }, // e.g. 한국교원대학교 — becomes the first topic category
  'focus-keywords': { type: 'string' }, // comma-separated, e.g. 교원대 — hints the router
  'focus-note': { type: 'string' }, // projects of the focus institution, e.g. 부설 장애인 체육 특수학교 설립
  // JSON list of { name, description, keywords, fallback }; replaces the focus shorthand
  categories: { type: 'string' },
};

export function validateConfig(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new Error('Invalid configuration');
  for (const key of Object.keys(input))
    if (!['windowMinutes', 'focus', 'focusKeywords', 'focusNote', 'categories'].includes(key))
      throw new Error(`Unknown setting: ${key}`);
  const windowMinutes = input.windowMinutes ?? 5;
  if (!Number.isInteger(windowMinutes) || windowMinutes <= 0 || 60 % windowMinutes !== 0)
    throw new Error('Window must be a positive integer dividing 60');
  const config = { windowMinutes };
  for (const key of ['focus', 'focusKeywords', 'focusNote']) {
    const value = input[key] ?? '';
    if (typeof value !== 'string' || value.length > 2000 || value.includes('\0'))
      throw new Error(`Invalid ${key}`);
    config[key] = value.trim();
  }
  const categories = validateCategories(input.categories);
  if (categories.length && (config.focus || config.focusKeywords || config.focusNote))
    throw new Error('Use either categories or the focus shorthand, not both');
  if (!config.focus && (config.focusKeywords || config.focusNote))
    throw new Error('Focus name is required for keywords or scope notes');
  // stored only when set, so focus and overall configurations keep their saved shape
  if (categories.length) config.categories = categories;
  return config;
}

const splitKeywords = (text) =>
  text
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

// keywords with nothing but separators count as omitted: the focus name stands in for them
function keywordList(focus, keywords) {
  if (!focus) return [];
  const list = splitKeywords(keywords);
  return list.length ? list : splitKeywords(focus);
}

/** Settings saved with output; legacy output only implies its window size and focus. */
export function savedSettings(state) {
  if (state?.settings) return state.settings;
  if (!state) return null;
  const focus = state.categories?.length > 1 ? state.categories[0] : '';
  return { windowMinutes: state.windowMinutes ?? 5, focus, focusKeywords: [], focusNote: '' };
}

/** Summary settings for a validated configuration; categories are recorded only when set. */
function settingsOf(config) {
  return {
    windowMinutes: config.windowMinutes,
    focus: config.focus,
    focusKeywords: keywordList(config.focus, config.focusKeywords),
    focusNote: config.focusNote,
    ...(config.categories && { categories: config.categories }),
  };
}

/** Configuration recorded with a session's output; legacy output only implies window and focus. */
export function outputConfig(state) {
  const saved = savedSettings(state);
  return validateConfig(
    saved
      ? {
          windowMinutes: saved.windowMinutes,
          focus: saved.focus,
          focusKeywords: saved.focusKeywords.join(','),
          focusNote: saved.focusNote,
          categories: saved.categories,
        }
      : {},
  );
}

/** Saved settings with a requested configuration applied; model and prompt identity stay as saved. */
export function applyConfig(settings, config) {
  return { ...settings, categories: undefined, ...settingsOf(config) };
}

/**
 * Setting flags for a validated configuration. Every setting is explicit, so values saved with
 * older output never fill a gap. `--name=value` keeps a value that starts with "-" (a bulleted
 * note) from parsing as a flag.
 */
export function configFlags(config) {
  return [
    `--window=${config.windowMinutes}`,
    `--focus=${config.focus}`,
    `--focus-keywords=${config.focusKeywords}`,
    `--focus-note=${config.focusNote}`,
    `--categories=${JSON.stringify(config.categories ?? [])}`,
  ];
}

const NO_FOCUS = { focus: '', focusKeywords: [], focusNote: '' };

/**
 * Explicit CLI values override saved settings; omitted ones keep them. Keywords and notes
 * belong to a focus, so a different explicit focus drops the saved ones. Explicit categories
 * replace a saved focus and an explicit focus replaces saved categories; giving both is an error.
 */
export function effectiveSettings(saved, flags, identity) {
  const base = saved ?? { windowMinutes: 5, ...NO_FOCUS };
  let explicit;
  if (flags.categories !== undefined) {
    try {
      explicit = JSON.parse(flags.categories);
    } catch {}
    if (!Array.isArray(explicit)) throw new Error('--categories must be a JSON list');
  }
  const categories = explicit ?? (flags.focus === undefined ? (base.categories ?? []) : []);
  const legacy = explicit?.length ? NO_FOCUS : base;
  const focus = flags.focus ?? legacy.focus;
  const keep = focus.trim() === legacy.focus;
  const config = validateConfig({
    windowMinutes: flags.window === undefined ? base.windowMinutes : Number(flags.window),
    focus,
    focusKeywords: flags['focus-keywords'] ?? (keep ? legacy.focusKeywords.join(',') : ''),
    focusNote: flags['focus-note'] ?? (keep ? legacy.focusNote : ''),
    categories,
  });
  return { ...settingsOf(config), ...identity };
}
