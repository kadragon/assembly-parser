import fs from 'node:fs';
import path from 'node:path';
import {
  organizationsOf,
  speakerLabel,
  speakersOf,
  storedFields,
  summaryToText,
} from './profile.js';
import { files, readJson, writeJson } from './store.js';

/**
 * One file per topic under data/<xcgcd>/topics/:
 *   t001.json  source of truth — entries are only ever added or replaced per window
 *   t001.md    human-readable copy, regenerated on every save
 *
 * topic = { id, category, title, description, created,
 *           entries: [{ start, end, label, notes, members, institutions }],
 *           summary: { core, bullets: [{ tag, member, institution, text }], until, missed? } | null,
 * General sessions store speakers/organizations and speaker/organization instead.
 *           factcheck?: { until, missed?, checks: [{ member, claim, verdict, explanation, sides: [{ who, view, sources }], sources: [{ title, url }] }] } }
 * `summary` and `factcheck` cover the entries that end by `until`, except those whose start is in
 * `missed`: a window recovered or replaced afterwards.
 */

/** Procedural chatter (opening, oaths, recess notices): no members, no topic summary, no fact checks. */
const PROCEDURAL = '회의 진행';

// "한국교원대학교" / "경인교대" / "방통대" → one key per institution
const instKey = (name) =>
  name
    .replace(/\s+/g, '')
    .replace(/대학교$/, '대')
    .replace(/교육대/, '교대')
    .replace(/체육대/, '체대')
    .replace(/과학기술대/, '과기대')
    .replace(/방송통신대|방통대/, '방송대');

/** The spelling already in use for this institution, or the name itself if it is new. */
export function canonicalInstitution(name, known) {
  const key = instKey(name);
  return known.find((k) => instKey(k) === key) ?? name;
}

export function loadTopics(dir) {
  const tdir = files(dir).topics;
  if (!fs.existsSync(tdir)) return [];
  return fs
    .readdirSync(tdir)
    .filter((n) => /^t\d+\.json$/.test(n))
    .map((n) => readJson(path.join(tdir, n)))
    .filter(Boolean)
    .sort((a, b) => a.id.localeCompare(b.id));
}

function nextTopicId(topics) {
  const max = topics.reduce((m, t) => Math.max(m, Number(t.id.slice(1))), 0);
  return `t${String(max + 1).padStart(3, '0')}`;
}

/** Add or replace this window's entry, so re-running a window never duplicates it. */
function upsertEntry(topic, entry) {
  const entries = topic.entries.filter((e) => e.start !== entry.start);
  entries.push(entry);
  entries.sort((a, b) => a.start - b.start);
  const changes = { entries, created: entries[0].start };
  for (const key of ['summary', 'factcheck']) {
    const cover = topic[key];
    if (cover && entry.end <= cover.until)
      changes[key] = { ...cover, missed: [...new Set([...(cover.missed ?? []), entry.start])] };
  }
  return changes;
}

const uncovered = (topic, cover) =>
  topic.entries.filter((e) => e.end > (cover?.until ?? 0) || cover.missed?.includes(e.start));

/** Entries the topic summary does not cover yet. Procedural topics are never summarized. */
export function pendingSummary(topic) {
  if (topic.title === PROCEDURAL) return [];
  return uncovered(topic, topic.summary);
}

/** Entries with members' remarks that the last fact check does not cover. Procedural topics are skipped. */
export function pendingFactCheck(topic) {
  if (topic.title === PROCEDURAL) return [];
  return uncovered(topic, topic.factcheck).filter((e) => e.members?.length);
}

function toMarkdown(topic, fmtTime, profile) {
  const out = [`# ${topic.title}`, '', `${topic.category} · 처음 등장 ${fmtTime(topic.created)}`];
  if (topic.description) out.push('', topic.description);
  const people = (e) =>
    [...speakersOf(e).map((m) => speakerLabel(m, profile)), ...organizationsOf(e)].join(' · ');
  const all = {
    speakers: [...new Set(topic.entries.flatMap(speakersOf))],
    organizations: [...new Set(topic.entries.flatMap(organizationsOf))],
  };
  if (people(all)) out.push('', people(all));
  if (topic.summary)
    out.push(
      '',
      `## 요약 (${fmtTime(topic.summary.until)}까지)`,
      '',
      topic.summary.bullets ? summaryToText(topic.summary) : topic.summary.text,
    );
  if (topic.factcheck?.checks.length) {
    const links = (sources) => sources.map((s) => `[${s.title}](${s.url})`).join(', ');
    out.push('', '## 팩트체크');
    for (const c of topic.factcheck.checks) {
      out.push(
        '',
        `- **${c.verdict}** ${c.member ? `(${c.member} 위원) ` : ''}${c.claim}`,
        `  - ${c.explanation}`,
      );
      for (const side of c.sides)
        out.push(
          `  - ${side.who}: ${side.view}${side.sources.length ? ` — ${links(side.sources)}` : ''}`,
        );
      if (c.sources.length) out.push(`  - 출처: ${links(c.sources)}`);
    }
  }
  out.push('', '## 구간별 기록');
  for (const e of topic.entries)
    out.push('', `### ${e.label}${people(e) ? ` — ${people(e)}` : ''}`, '', e.notes);
  return `${out.join('\n')}\n`;
}

/**
 * A session's topic records and the rules for adding to them: ids, reuse of a title the router
 * proposes again, the fallback category, and one spelling per institution. Every change is saved
 * at once. The summary worker is the only writer.
 */
export class Topics {
  #dir;
  #profile;
  #categories;
  #fallback;
  #fmtTime;
  #byId;

  constructor(dir, { profile, categories, fallback, fmtTime }) {
    this.#dir = dir;
    this.#profile = profile;
    this.#categories = categories;
    this.#fallback = fallback;
    this.#fmtTime = fmtTime;
    this.#byId = new Map(loadTopics(dir).map((t) => [t.id, t]));
  }

  get(id) {
    return this.#byId.get(id);
  }

  list() {
    return [...this.#byId.values()];
  }

  // names seen so far, so speakers and organizations keep one spelling each
  speakers() {
    return [...new Set(this.list().flatMap((t) => t.entries.flatMap(speakersOf)))];
  }

  organizations() {
    return [...new Set(this.list().flatMap((t) => t.entries.flatMap(organizationsOf)))];
  }

  /**
   * File one window's routed items, creating the topics the router asked for. Recording a window
   * again replaces its entries. Returns the ids of the topics it touched.
   */
  record({ start, end, label }, items) {
    const fields = storedFields(this.#profile);
    const touched = new Map();
    const opened = [];
    const known = this.organizations();
    for (const item of items) {
      const topic = this.#byId.get(item.topic_id) ?? this.#open(item, start, opened);
      if (!topic) {
        console.warn(`router referenced unknown topic ${item.topic_id}; skipped`);
        continue;
      }
      // several items for one topic in the same window become one entry
      const acc = touched.get(topic) ?? { notes: [], people: new Set(), organizations: new Set() };
      acc.notes.push(item.notes);
      // In Assembly sessions, the chair calling the next speaker is not that member's remark.
      if (this.#profile !== 'assembly' || topic.title !== PROCEDURAL)
        for (const name of item[fields.people]) acc.people.add(name);
      for (const name of item[fields.organizations]) {
        const organization = this.#canonical(name, known);
        if (!known.includes(organization)) known.push(organization);
        acc.organizations.add(organization);
      }
      touched.set(topic, acc);
    }
    for (const [topic, acc] of touched) {
      const changes = upsertEntry(topic, {
        start,
        end,
        label,
        notes: acc.notes.join('\n'),
        [fields.people]: [...acc.people],
        [fields.organizations]: [...acc.organizations],
      });
      this.#save(topic, changes);
    }
    return [...touched.keys()].map((topic) => topic.id);
  }

  /** Replace a topic's rolling summary with one that covers all of its entries. */
  setSummary(topic, summary) {
    if (!summary.core && !summary.bullets.length)
      throw new Error('Claude returned an empty topic summary');
    const known = this.organizations();
    for (const b of summary.bullets)
      if (b.institution) b.institution = this.#canonical(b.institution, known);
    this.#save(topic, { summary: { ...summary, until: topic.entries.at(-1).end } });
  }

  /** Add fact checks that cover `entries`: the topic's entries when the check started. */
  addChecks(topic, checks, entries) {
    const until = entries.at(-1).end;
    // recording a window makes a new entry, so one recorded during the check is not in `entries`
    const missed = topic.entries.filter((e) => e.end <= until && !entries.includes(e));
    const factcheck = {
      until,
      ...(missed.length && { missed: missed.map((e) => e.start) }),
      checks: [...(topic.factcheck?.checks ?? []), ...checks],
    };
    this.#save(topic, { factcheck });
  }

  /** The topic a "new" item belongs to, or undefined when the item proposes none. */
  #open(item, created, opened) {
    if (!item.new_title) return undefined;
    const category = this.#categories.includes(item.new_category)
      ? item.new_category
      : this.#fallback;
    // the router may propose the same new title twice in one window
    const topics = this.list().concat(opened);
    const same = topics.find((t) => t.title === item.new_title && t.category === category);
    if (same) return same;
    const topic = {
      id: nextTopicId(topics),
      category,
      title: item.new_title,
      description: item.new_description ?? '',
      created,
      entries: [],
      summary: null,
    };
    opened.push(topic);
    console.log(`new topic ${topic.id} [${topic.category}] ${topic.title}`);
    return topic;
  }

  // Assembly institution names have known variants ("교원대학교" / "교원대"); others are kept as given
  #canonical(name, known) {
    return this.#profile === 'assembly' ? canonicalInstitution(name, known) : name;
  }

  #save(topic, changes) {
    const tdir = files(this.#dir).topics;
    fs.mkdirSync(tdir, { recursive: true });
    const next = { ...topic, ...changes };
    const markdown = path.join(tdir, `${topic.id}.md`);
    fs.writeFileSync(`${markdown}.tmp`, toMarkdown(next, this.#fmtTime, this.#profile));
    // Only advance coverage after the source of truth is on disk, so the next tick can retry.
    writeJson(path.join(tdir, `${topic.id}.json`), next);
    Object.assign(topic, changes);
    this.#byId.set(topic.id, topic);
    try {
      fs.renameSync(`${markdown}.tmp`, markdown);
    } catch (error) {
      // Routing has already committed this entry. Finish recording the window so a
      // correction cannot slip past the stale check. retryExports will retry or fail the tick.
      if (!changes.entries) throw error;
      console.warn(`Pending Markdown export for ${topic.id}: ${error.message}`);
    }
  }

  // A failed or interrupted save can leave a temporary export on either side of the JSON
  // commit. Always reconstruct it from the committed topic, never trust the partial file.
  retryExports() {
    const dir = files(this.#dir).topics;
    for (const topic of this.#byId.values()) {
      const markdown = path.join(dir, `${topic.id}.md`);
      const tmp = `${markdown}.tmp`;
      if (!fs.existsSync(tmp)) continue;
      fs.writeFileSync(tmp, toMarkdown(topic, this.#fmtTime, this.#profile));
      fs.renameSync(tmp, markdown);
    }
  }
}

/**
 * Keep only curation operations that point at live topics and existing entries.
 * op = { type: 'merge' | 'move' | 'rename' | 'recategorize', from, to?, entry? (window label), title?, description?, category?, reason }
 */
export function validateCuration(ops, topics, categories) {
  const live = new Map(topics.filter((t) => !t.mergedInto).map((t) => [t.id, t]));
  return ops.filter((op) => {
    const from = live.get(op.from);
    if (!from) return false;
    switch (op.type) {
      case 'merge':
        return live.has(op.to) && op.to !== op.from;
      case 'move':
        return (
          live.has(op.to) && op.to !== op.from && from.entries.some((e) => e.label === op.entry)
        );
      case 'rename':
        return Boolean(op.title?.trim()) && op.title.trim() !== from.title;
      case 'recategorize':
        return categories.includes(op.category) && op.category !== from.category;
      default:
        return false;
    }
  });
}
