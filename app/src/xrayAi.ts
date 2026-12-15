/**
 * X-Ray's AI pass, in three steps a model gets right one at a time:
 *
 *  1. names: what each name is (person, place, organisation, thing), so a
 *     character the rules took for a thing ("Chelsea") joins the people and a
 *     company ("Walgreens") leaves them;
 *  1b. voices: in a first-person book, who says "tôi" in each part (a diary
 *     or letters can hand the narration to a character), so those parts'
 *     "tôi" counts as that character;
 *  2. people: who each one is so far;
 *  3. pairs: how two people are connected, told who both are (step 2), from
 *     passages where both appear, with a quote from those passages as proof.
 *     An answer that names other people than the pair, or whose quote is not in
 *     its own passages, is asked again on its own, then dropped: a wrong label
 *     is worse than none.
 *
 * Pure: the caller gives the text (sentences around mentions, chunk texts)
 * and the model call (ai.rs `xray_ai_run`), so a script can run it on a real
 * book without the app.
 */
import type { Entity, Link, Mention, Voice, XrAi, XrEdits, XrIndex, XrType } from "./xrayIndex";
import type { RelKind } from "./graphLayout";

/** Labels made before this (no proof asked, passages that could miss one of the two) are made again. */
export const AI_VERSION = 2;

export interface PersonItem {
  id: string;
  name: string;
  aliases: string[];
  previous?: string;
  passages: string[];
  /** Some of the passages are theirs as "tôi" (their diary). */
  tells?: boolean;
}
export interface PairItem {
  id: string;
  a: string;
  b: string;
  /** Who each is, from the people step. */
  about_a?: string;
  about_b?: string;
  /** a / b say "tôi" in some passages. */
  tells_a?: boolean;
  tells_b?: boolean;
  previous?: string;
  passages: string[];
}
export interface NameItem {
  id: string;
  name: string;
  passages: string[];
}
/** A part of a first-person book: how it starts, what comes just before it, and sentences where the narration says "tôi". */
export interface VoiceItem {
  id: string;
  before: string;
  opening: string;
  passages: string[];
}
export interface Job {
  title: string;
  lang: string;
  people: PersonItem[];
  pairs: PairItem[];
  names: NameItem[];
  voices: VoiceItem[];
  /** Everyone on the map with their ids, so `same_as` can name someone in another batch. */
  roster: { id: string; name: string }[];
}

export type AiKind = "family" | "love" | "work" | "school" | "friends" | "conflict" | "same_person" | "acquaintances" | "unclear";
export const AI_KINDS: AiKind[] = ["family", "love", "work", "school", "friends", "conflict", "same_person", "acquaintances", "unclear"];
export type AiRole = "main" | "supporting" | "minor" | "not_a_character";
const ROLES: AiRole[] = ["main", "supporting", "minor", "not_a_character"];
const TYPES: XrType[] = ["person", "place", "org", "term"];

export interface PersonOut {
  id: string;
  description: string;
  same_as?: string;
  role?: string;
  caption?: string;
  group?: string;
}
export interface PairOut {
  id: string;
  a?: string;
  b?: string;
  kind?: string;
  label: string;
  detail?: string;
  evidence?: string;
}
export interface NameOut {
  id: string;
  type?: string;
}
export interface VoiceOut {
  id: string;
  /** "narrator", a roster id ("p3") or "other". */
  speaker?: string;
}
export interface RunResult {
  result: { people?: PersonOut[]; pairs?: PairOut[]; names?: NameOut[]; voices?: VoiceOut[] };
  cost_usd: number;
}

/** The map's kind of tie for the AI's kind. */
export function relKindOf(kind: string | undefined): RelKind | undefined {
  switch (kind) {
    case "family":
    case "love":
    case "conflict":
      return kind;
    case "same_person":
      return "same";
    case "work":
    case "school":
    case "friends":
    case "acquaintances":
      return "social";
    default:
      return undefined;
  }
}

// ---- Batches -------------------------------------------------------------------

/** Items per request: small answers that never hit the output limit, and few enough that none is mixed up with another. */
export const BATCH = { names: 30, voices: 40, people: 8, pairs: 6 };

const empty = (job: Job): Job => ({ ...job, people: [], pairs: [], names: [], voices: [] });

/** One job per request. */
export function batches(job: Job): Job[] {
  const out: Job[] = [];
  for (let i = 0; i < job.names.length; i += BATCH.names) out.push({ ...empty(job), names: job.names.slice(i, i + BATCH.names) });
  for (let i = 0; i < job.voices.length; i += BATCH.voices) out.push({ ...empty(job), voices: job.voices.slice(i, i + BATCH.voices) });
  for (let i = 0; i < job.people.length; i += BATCH.people) out.push({ ...empty(job), people: job.people.slice(i, i + BATCH.people) });
  for (let i = 0; i < job.pairs.length; i += BATCH.pairs) out.push({ ...empty(job), pairs: job.pairs.slice(i, i + BATCH.pairs) });
  return out;
}

const size = (job: Job) => job.names.length + job.voices.length + job.people.length + job.pairs.length;

/** A batch cut off by the output limit, sent again in two. */
export function halves(job: Job): Job[] {
  const cut = <T,>(xs: T[]): [T[], T[]] => [xs.slice(0, Math.ceil(xs.length / 2)), xs.slice(Math.ceil(xs.length / 2))];
  const [n1, n2] = cut(job.names);
  const [v1, v2] = cut(job.voices);
  const [p1, p2] = cut(job.people);
  const [r1, r2] = cut(job.pairs);
  return [
    { ...job, names: n1, voices: v1, people: p1, pairs: r1 },
    { ...job, names: n2, voices: v2, people: p2, pairs: r2 },
  ].filter((j) => size(j) > 0);
}

// ---- Passages ------------------------------------------------------------------

const tidy = (s: string) => s.replace(/\s+/g, " ").trim();

/**
 * The part of a chunk where both people are, about `max` characters, cut at
 * sentence ends when it can be. `a` and `b` are [offset, length] of their
 * mentions in `text`. Two far-apart mentions give two pieces joined by " … ".
 */
export function pairWindow(text: string, a: [number, number][], b: [number, number][], max = 900): string {
  if (!a.length || !b.length) return tidy(text.length <= max ? text : text.slice(0, max) + "…");
  let best: [number, number] = [a[0][0], b[0][0]];
  let gap = Infinity;
  for (const [pa, la] of a) {
    for (const [pb, lb] of b) {
      const lo = Math.min(pa, pb);
      const hi = Math.max(pa + la, pb + lb);
      if (hi - lo < gap) {
        gap = hi - lo;
        best = [lo, hi];
      }
    }
  }
  const piece = (lo: number, hi: number, room: number) => {
    const pad = Math.max(0, Math.floor((room - (hi - lo)) / 2));
    let s = Math.max(0, lo - pad);
    let e = Math.min(text.length, hi + pad);
    // Start after a sentence end, end at one, when one is near.
    const before = text.slice(s, lo);
    const m = /[.!?…\n]["”’»)]*\s+(?=\S)/g;
    let cut = -1;
    for (let x = m.exec(before); x; x = m.exec(before)) cut = x.index + x[0].length;
    if (cut >= 0 && cut < before.length) s += cut;
    // No sentence end near: at least whole words.
    else if (s > 0) while (s < lo && !/\s/.test(text[s - 1])) s++;
    const after = text.slice(hi, e);
    const end = /[.!?…]["”’»)]*(?=\s|$)/.exec(after.slice(Math.floor(after.length / 3)));
    if (end) e = hi + Math.floor(after.length / 3) + end.index + end[0].length;
    else while (e > hi && e < text.length && !/\s/.test(text[e])) e--;
    return (s > 0 ? "…" : "") + tidy(text.slice(s, e)) + (e < text.length ? "…" : "");
  };
  const [lo, hi] = best;
  if (hi - lo <= max) return piece(lo, hi, max);
  // Too far apart: a piece around each.
  const pa = a.reduce((p, q) => (Math.abs(q[0] - lo) < Math.abs(p[0] - lo) ? q : p));
  const pb = b.reduce((p, q) => (Math.abs(q[0] - hi) < Math.abs(p[0] - hi) ? q : p));
  const [x, y] = pa[0] < pb[0] ? [pa, pb] : [pb, pa];
  return piece(x[0], x[0] + x[1], max / 2).replace(/…$/, "") + " … " + piece(y[0], y[0] + y[1], max / 2).replace(/^…/, "");
}

// ---- Proof ---------------------------------------------------------------------

/** Lower case, one kind of quote and dash, single spaces: how a quote is matched to its passage. */
export function normText(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[“”«»„‟"]/g, '"')
    .replace(/[‘’‚‛`´]/g, "'")
    .replace(/[–—−‐]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

/** Words of a name, without marks or brackets ("Tôi (người kể)" → "toi"). */
function nameKey(s: string): string[] {
  return s
    .replace(/\([^)]*\)/g, " ")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= 2);
}
const sameName = (x: string, y: string) => {
  const a = nameKey(x);
  const b = nameKey(y);
  return a.length > 0 && b.length > 0 && (a.every((w) => b.includes(w)) || b.every((w) => a.includes(w)));
};

export type Check = "ok" | "empty" | "names" | "evidence";

/**
 * Whether an answer is about its pair and proved by its passages: the two
 * names copied back are the pair's, and every piece of the quote (split at
 * "…") is in the passages word for word.
 */
export function checkPair(item: PairItem, out: PairOut): Check {
  if (!out.label?.trim() || out.kind === "unclear") return "empty";
  if (out.a != null || out.b != null) {
    const a = out.a ?? "";
    const b = out.b ?? "";
    const fits = (sameName(a, item.a) && sameName(b, item.b)) || (sameName(a, item.b) && sameName(b, item.a));
    if (!fits) return "names";
  }
  const where = normText(item.passages.join(" \n "));
  const parts = normText(out.evidence ?? "")
    .replace(/^["']|["']$/g, "")
    .split(/\s*(?:…|\.\.\.)\s*/)
    .map((p) => p.replace(/^["',.;:\s]+|["',;:\s]+$/g, ""))
    .filter((p) => p.length >= 8);
  if (!parts.length || parts.reduce((n, p) => n + p.length, 0) < 12) return "evidence";
  return parts.every((p) => where.includes(p)) ? "ok" : "evidence";
}

// ---- Jobs ----------------------------------------------------------------------

/** What the jobs are made from. */
export interface Source {
  title: string;
  /** Language to write in ("vi" / "en"). */
  lang: string;
  /** Reading fraction the AI may see up to. */
  limit: number;
  index: XrIndex;
  ai: XrAi;
  edits: XrEdits;
  byKey: Map<string, Entity>;
  /** The sentence around each mention. */
  contexts: (ms: Mention[]) => Promise<string[]>;
  /** Chunk texts as in their sections (mention offsets point into them). */
  chunks: (ids: number[]) => Promise<Map<number, string>>;
}

const seenUpTo = (e: Entity, limit: number) => (limit >= 1 ? e.mentions : e.mentions.filter((m) => m[4] <= limit + 1e-9));
/** Spread picks: the first, the last and some between. */
const spread = <T,>(xs: T[], n: number): T[] =>
  xs.length <= n ? xs : [...new Set(Array.from({ length: n }, (_, i) => xs[Math.round((i * (xs.length - 1)) / (n - 1))]))];

/** At least this many appearances to be worth asking about. */
const NAME_MIN = 3;
/** At most this many names per run (most seen first). */
const NAME_MAX = 80;

/** Step 1: names the AI has not typed yet (the reader's types are left alone). */
export async function nameItems(src: Source, ents: Entity[], ids: Map<string, string>): Promise<NameItem[]> {
  const todo = ents
    .filter((e) => !e.narrator && !e.kin && !src.edits.types[e.key] && !src.ai.types?.[e.key])
    .map((e) => ({ e, ms: seenUpTo(e, src.limit) }))
    .filter((x) => x.ms.length >= NAME_MIN)
    .sort((a, b) => b.ms.length - a.ms.length)
    .slice(0, NAME_MAX);
  const out: NameItem[] = [];
  for (const [i, { e, ms }] of todo.entries()) {
    const passages = [...new Set(await src.contexts(spread(ms, 3)))].filter(Boolean);
    if (!passages.length) continue;
    const id = `n${i + 1}`;
    ids.set(id, e.key);
    out.push({ id, name: e.name, passages });
  }
  return out;
}

/** Parts of about this many characters (never across sections) whose "tôi" is asked about. */
const PART_CHARS = 20000;
/** A part with fewer "tôi" in its narration than this is not asked about. */
const VOICE_MIN = 8;

/** A stretch of the book, as reading fractions [from, to) and chunks. */
export interface Part {
  from: number;
  to: number;
  first: number;
  last: number;
}

/** The book in parts of about PART_CHARS characters, cut at chunk ends and section ends. */
export function bookParts(index: XrIndex): Part[] {
  const out: Part[] = [];
  let first = 0;
  let len = 0;
  index.chunks.forEach((c, i) => {
    len += c.end - c.start;
    const next = index.chunks[i + 1];
    if (!next || next.sec !== c.sec || len >= PART_CHARS) {
      out.push({ from: index.chunks[first].fraction, to: next ? next.fraction : 1 + 1e-9, first, last: i });
      first = i + 1;
      len = 0;
    }
  });
  return out;
}

/** How a part is saved in `XrAi.voices`. */
export const voiceKey = (from: number) => from.toFixed(6);

/**
 * Step 1b: the parts of a first-person book read so far, when one of them has
 * not been asked about yet: all of them, in order, so the model can tell the
 * book's own narrator from a character who takes over (a diary, letters).
 */
export async function voiceItems(src: Source, parts: Map<string, Part>): Promise<VoiceItem[]> {
  const raw = src.index.forms.find((f) => f.role === "narrator");
  if (!raw || ![...src.byKey.values()].some((e) => e.narrator)) return [];
  const seen = bookParts(src.index)
    .filter((p) => p.from <= src.limit)
    .map((p) => ({ p, ms: raw.mentions.filter((m) => m[3] >= p.first && m[3] <= p.last && m[4] <= src.limit + 1e-9) }))
    .filter((x) => x.ms.length >= VOICE_MIN);
  if (seen.length < 2 || seen.every((x) => src.ai.voices?.[voiceKey(x.p.from)])) return [];
  const out: VoiceItem[] = [];
  for (const { p, ms } of seen) {
    const texts = await src.chunks(p.first > 0 ? [p.first - 1, p.first] : [p.first]);
    const id = `v${out.length + 1}`;
    parts.set(id, p);
    out.push({
      id,
      before: p.first > 0 ? tidy((texts.get(p.first - 1) ?? "").slice(-300)) : "",
      opening: tidy((texts.get(p.first) ?? "").slice(0, 300)),
      passages: (await src.contexts(spread(ms, 5))).filter(Boolean),
    });
  }
  return out;
}

/** At most this many people per run (the first ones as the caller ordered them). */
const PEOPLE_MAX = 40;

/** The people a run is about, with their ids (for `same_as` and the voices). */
export function rosterOf(people: Entity[], ids: Map<string, string>): Job["roster"] {
  const listed = people.slice(0, PEOPLE_MAX);
  listed.forEach((e, i) => ids.set(`p${i + 1}`, e.key));
  return listed.map((e, i) => ({ id: `p${i + 1}`, name: e.name }));
}

/** Step 2: a few sentences for each person, from what was read since their last description. */
export async function peopleItems(src: Source, people: Entity[], ids: Map<string, string>): Promise<{ items: PersonItem[]; roster: Job["roster"] }> {
  const listed = people.slice(0, PEOPLE_MAX);
  const roster = rosterOf(people, ids);
  const roleForms = new Set(src.index.forms.filter((f) => f.role).map((f) => f.form));
  const items: PersonItem[] = [];
  for (const [i, e] of listed.entries()) {
    const old = src.ai.descriptions[e.key];
    const prev = old?.lang === src.lang ? old : undefined;
    // "Tôi (người kể)" / "Bố tôi" not yet tied to a name: always ask, with more to go on.
    const unnamed = e.forms.every((f) => roleForms.has(f));
    const seen = seenUpTo(e, src.limit);
    const fresh = unnamed ? seen : seen.filter((m) => !prev || m[4] > prev.upTo);
    if (!fresh.length) continue;
    const passages = (await src.contexts(spread(fresh, unnamed ? 6 : 4))).filter(Boolean);
    items.push({
      id: `p${i + 1}`,
      name: e.name,
      aliases: e.forms.filter((f) => f !== e.name).slice(0, 4),
      previous: prev?.text,
      passages,
      ...(e.tells ? { tells: true } : {}),
    });
  }
  return { items, roster };
}

/** At most this many pairs per run, and passages per pair. */
const PAIRS_MAX = 50;
const PAIR_PASSAGES = 4;

/**
 * Step 3: for each tie, passages where both appear (the part of each chunk
 * around the two), and who both are. Pairs the reader labelled, and those the
 * book labels itself ("bố tôi"), are skipped; labels from before AI_VERSION
 * are made again from everything read.
 */
export async function pairItems(
  src: Source,
  edges: Link[],
  about: (key: string) => string | undefined,
  skip: (key: string) => boolean,
  ids: Map<string, string>,
): Promise<PairItem[]> {
  const out: PairItem[] = [];
  const posIn = (e: Entity, c: number) => {
    const start = src.index.chunks[c]?.start ?? 0;
    return e.mentions.filter((m) => m[3] === c).map((m): [number, number] => [m[1] - start, m[2]]);
  };
  for (const l of edges.slice(0, PAIRS_MAX)) {
    if (src.edits.labels[l.key] || skip(l.key)) continue;
    const a = src.byKey.get(l.a);
    const b = src.byKey.get(l.b);
    if (!a || !b) continue;
    const old = src.ai.labels[l.key];
    const prev = old?.lang === src.lang && old.v === AI_VERSION ? old : undefined;
    const fresh = l.chunks.filter((c) => !prev || (src.index.chunks[c]?.fraction ?? 0) > prev.upTo);
    if (!fresh.length) continue;
    // Where the two are named closest together (the sentence that says what
    // they are to each other, more often than not), in book order.
    const gap = (c: number) => {
      let best = Infinity;
      for (const [x] of posIn(a, c)) for (const [y] of posIn(b, c)) best = Math.min(best, Math.abs(x - y));
      return best;
    };
    const pick = fresh
      .map((c) => ({ c, g: gap(c) }))
      .sort((x, y) => x.g - y.g || x.c - y.c)
      .slice(0, PAIR_PASSAGES)
      .map((x) => x.c)
      .sort((x, y) => x - y);
    const texts = await src.chunks(pick);
    const passages = pick.map((c) => pairWindow(texts.get(c) ?? "", posIn(a, c), posIn(b, c))).filter(Boolean);
    if (!passages.length) continue;
    const id = `r${out.length + 1}`;
    ids.set(id, l.key);
    out.push({
      id,
      a: a.name,
      b: b.name,
      about_a: about(l.a),
      about_b: about(l.b),
      ...(a.tells ? { tells_a: true } : {}),
      ...(b.tells ? { tells_b: true } : {}),
      previous: prev?.label,
      passages,
    });
  }
  return out;
}

// ---- Running -------------------------------------------------------------------

/** What a run found, under entity and pair keys. */
export interface AiUpdate {
  types?: Record<string, XrType>;
  people?: { key: string; description: string; role?: AiRole; caption: string; group: string }[];
  labels?: { key: string; label: string; detail: string; kind?: AiKind; evidence: string }[];
  /** Pairs whose old label goes (asked again, and no answer stood up). */
  drop?: string[];
  /** Names the AI says are one person. */
  same?: [string, string][];
  /** Who says "tôi" in parts of the book ("narrator", an entity key, or "other"). */
  voices?: { from: number; to: number; speaker: string }[];
}

/** The saved AI notes with an update in (made at reading fraction `limit`, in `lang`). */
export function applyUpdate(ai: XrAi, u: AiUpdate, limit: number, lang: string, provider?: string): XrAi {
  const next: XrAi = {
    ...ai,
    upTo: Math.max(ai.upTo, limit),
    ...(provider ? { provider } : {}),
    descriptions: { ...ai.descriptions },
    labels: { ...ai.labels },
    roles: { ...(ai.roles ?? {}) },
    captions: { ...(ai.captions ?? {}) },
    groups: { ...(ai.groups ?? {}) },
    types: { ...(ai.types ?? {}) },
  };
  for (const [k, type] of Object.entries(u.types ?? {})) next.types![k] = { type, upTo: limit };
  if (u.voices?.length) next.voices = { ...(ai.voices ?? {}) };
  for (const v of u.voices ?? []) next.voices![voiceKey(v.from)] = { from: v.from, to: v.to, speaker: v.speaker, upTo: limit } satisfies Voice;
  for (const p of u.people ?? []) {
    next.descriptions[p.key] = { text: p.description, upTo: limit, lang };
    // How much they matter, the line under their name and their group (phone list and map).
    if (p.role) next.roles![p.key] = { role: p.role, upTo: limit };
    if (p.caption) next.captions![p.key] = { text: p.caption, upTo: limit, lang };
    else delete next.captions![p.key];
    if (p.group) next.groups![p.key] = { text: p.group, upTo: limit, lang };
    else delete next.groups![p.key];
  }
  for (const l of u.labels ?? []) {
    next.labels[l.key] = { label: l.label, detail: l.detail, upTo: limit, lang, ...(l.kind ? { kind: l.kind } : {}), evidence: l.evidence, v: AI_VERSION };
  }
  for (const k of u.drop ?? []) delete next.labels[k];
  return next;
}

export interface Plan {
  names: NameItem[];
  voices: VoiceItem[];
  people: PersonItem[];
  /** The people the run is about (as the caller ordered them). */
  peopleList: Entity[];
  roster: Job["roster"];
  pairs: PairItem[];
  /** The ties the pairs were picked from. */
  edges: Link[];
  ids: Map<string, string>;
}

/** What a run would send now (for the cost shown before it is sent). */
export async function plan(src: Source, ents: Entity[], people: Entity[], edges: Link[], skip: (key: string) => boolean): Promise<Plan> {
  const ids = new Map<string, string>();
  const names = await nameItems(src, ents, ids);
  const voices = await voiceItems(src, new Map());
  const { items, roster } = await peopleItems(src, people, ids);
  const about = (k: string) => aboutOf(src, k);
  const pairs = await pairItems(src, edges, about, skip, ids);
  return { names, voices, people: items, peopleList: people, roster, pairs, edges, ids };
}

/** Who someone is, for a pair: their description (in the reader's language), else nothing. */
export function aboutOf(src: Source, key: string, fresh?: Map<string, string>): string | undefined {
  const f = fresh?.get(key);
  if (f) return f;
  const d = src.ai.descriptions[key];
  const cap = src.ai.captions?.[key];
  if (d && d.lang === src.lang && d.upTo <= src.limit + 1e-6) return d.text;
  if (cap && cap.lang === src.lang && cap.upTo <= src.limit + 1e-6) return cap.text;
  return undefined;
}

export interface Hooks {
  call: (job: Job) => Promise<RunResult>;
  progress?: (done: number, total: number) => void;
  /** Keep what came back (called once per answered request). */
  apply: (u: AiUpdate) => void;
  /**
   * After the names step changed some types: the people and ties as the map
   * now has them, and the source to read them with.
   */
  refresh: () => Promise<{ src: Source; people: Entity[]; edges: Link[] }>;
  skip: (key: string) => boolean;
}

export interface Summary {
  names: number;
  people: number;
  labels: number;
  /** Pairs asked about with no answer that stood up. */
  dropped: number;
  cost: number;
}

/**
 * Run the three steps. `first` is the plan the cost was shown for; the people
 * and pairs are planned again when the names step changes who is a person,
 * and the pairs always are, once the people step has said who everyone is.
 */
export async function run(src0: Source, first: Plan, hooks: Hooks): Promise<Summary> {
  const sum: Summary = { names: 0, people: 0, labels: 0, dropped: 0, cost: 0 };
  const base: Job = { title: src0.title, lang: src0.lang, people: [], pairs: [], names: [], voices: [], roster: first.roster };
  const count = (items: number, per: number) => Math.ceil(items / per);
  let total =
    count(first.names.length, BATCH.names) +
    count(first.voices.length, BATCH.voices) +
    count(first.people.length, BATCH.people) +
    count(first.pairs.length, BATCH.pairs);
  let done = 0;
  hooks.progress?.(done, total);

  /** Send every batch of a job; halve a batch the output limit cut off. */
  const send = async (job: Job, each: (res: RunResult, b: Job) => void) => {
    const queue = batches(job);
    while (queue.length) {
      const b = queue.shift()!;
      let res: RunResult;
      try {
        res = await hooks.call(b);
      } catch (e) {
        if (String(e) === "max_tokens" && size(b) > 1) {
          queue.unshift(...halves(b));
          total += 1;
          hooks.progress?.(done, total);
          continue;
        }
        throw e;
      }
      sum.cost += res.cost_usd ?? 0;
      each(res, b);
      done++;
      hooks.progress?.(done, total);
    }
  };

  // 1. Names.
  const types: Record<string, XrType> = {};
  await send({ ...base, names: first.names }, (res) => {
    const got: Record<string, XrType> = {};
    for (const n of res.result.names ?? []) {
      const key = first.ids.get(n.id);
      if (key && TYPES.includes(n.type as XrType)) got[key] = n.type as XrType;
    }
    Object.assign(types, got);
    sum.names += Object.keys(got).length;
    if (Object.keys(got).length) hooks.apply({ types: got });
  });
  let changed = Object.entries(types).some(([k, t]) => (src0.byKey.get(k)?.type ?? t) !== t);
  let src = src0;
  let list = first.peopleList;
  let edges = first.edges;
  const refresh = async () => {
    const now = await hooks.refresh();
    src = now.src;
    list = now.people;
    edges = now.edges;
  };
  if (changed) await refresh();

  // 1b. Who says "tôi" in each part.
  const parts = new Map<string, Part>();
  const voices = changed || first.voices.length ? await voiceItems(src, parts) : [];
  total += count(voices.length, BATCH.voices) - count(first.voices.length, BATCH.voices);
  if (voices.length) {
    const vids = new Map<string, string>();
    const roster = rosterOf(list, vids);
    let moved = false;
    await send({ ...base, roster, voices }, (res) => {
      const got: NonNullable<AiUpdate["voices"]> = [];
      for (const v of res.result.voices ?? []) {
        const p = parts.get(v.id);
        if (!p || !v.speaker) continue;
        const speaker = v.speaker === "narrator" || v.speaker === "other" ? v.speaker : vids.get(v.speaker);
        if (!speaker) continue;
        got.push({ from: p.from, to: p.to, speaker });
        // A part someone else tells, now or before.
        const was = src.ai.voices?.[voiceKey(p.from)]?.speaker ?? "narrator";
        if (speaker !== was) moved = true;
      }
      if (got.length) hooks.apply({ voices: got });
    });
    if (moved) {
      await refresh();
      changed = true;
    }
  }

  // 2. People (again from the map as it now is, when the steps above changed it).
  let people: PersonItem[] = first.people;
  let roster = first.roster;
  const ids = new Map(first.ids);
  if (changed) {
    // New ids for the new list (an old one could name someone else now).
    for (const k of [...ids.keys()]) if (k.startsWith("p")) ids.delete(k);
    const p = await peopleItems(src, list, ids);
    total += count(p.items.length, BATCH.people) - count(first.people.length, BATCH.people);
    people = p.items;
    roster = p.roster;
    hooks.progress?.(done, total);
  }
  const fresh = new Map<string, string>();
  await send({ ...base, roster, people }, (res) => {
    const got: NonNullable<AiUpdate["people"]> = [];
    const same: [string, string][] = [];
    for (const p of res.result.people ?? []) {
      const key = ids.get(p.id);
      if (!key || !p.description?.trim()) continue;
      const role = ROLES.includes(p.role as AiRole) ? (p.role as AiRole) : undefined;
      got.push({ key, description: p.description.trim(), role, caption: p.caption?.trim() ?? "", group: p.group?.trim() ?? "" });
      fresh.set(key, p.description.trim());
      const other = p.same_as?.trim();
      if (other && other !== p.id && ids.has(other) && other.startsWith("p")) same.push([key, ids.get(other)!]);
    }
    sum.people += got.length;
    if (got.length || same.length) hooks.apply({ people: got, ...(same.length ? { same } : {}) });
  });

  // 3. Pairs, told who both are.
  const pairIds = new Map<string, string>();
  const pairs = await pairItems(src, edges, (k) => aboutOf(src, k, fresh), hooks.skip, pairIds);
  total += count(pairs.length, BATCH.pairs) - count(first.pairs.length, BATCH.pairs);
  hooks.progress?.(done, total);
  const retry: PairItem[] = [];
  /** Keep the answers that stand up; ask again (once, alone) about the rest. */
  const take = (res: RunResult, asked: PairItem[], solo: boolean) => {
    const labels: NonNullable<AiUpdate["labels"]> = [];
    const same: [string, string][] = [];
    const drop: string[] = [];
    const outs = new Map<string, PairOut>();
    for (const out of res.result.pairs ?? []) if (!outs.has(out.id)) outs.set(out.id, out);
    for (const item of asked) {
      const key = pairIds.get(item.id)!;
      const out = outs.get(item.id);
      const check = out ? checkPair(item, out) : "names";
      if (out && check === "ok") {
        const kind = AI_KINDS.includes(out.kind as AiKind) ? (out.kind as AiKind) : undefined;
        labels.push({ key, label: out.label.trim(), detail: out.detail?.trim() ?? "", kind, evidence: out.evidence?.trim() ?? "" });
        if (kind === "same_person") same.push(key.split("\u0001") as [string, string]);
      } else if (!solo && check !== "empty") retry.push(item);
      // No tie shown, or no answer that stands up: a label from before this
      // version goes; one made by this version (given as `previous`) stays.
      else if (item.previous == null) drop.push(key);
    }
    sum.labels += labels.length;
    sum.dropped += drop.length;
    if (labels.length || drop.length || same.length) hooks.apply({ labels, ...(drop.length ? { drop } : {}), ...(same.length ? { same } : {}) });
  };
  await send({ ...base, roster, pairs }, (res, b) => take(res, b.pairs, false));
  // Asked again, alone: an answer mixed up with another pair's gets a second chance.
  if (retry.length) {
    total += retry.length;
    hooks.progress?.(done, total);
    for (const item of [...retry]) await send({ ...base, roster, pairs: [item] }, (res, b) => take(res, b.pairs, true));
  }
  return sum;
}
