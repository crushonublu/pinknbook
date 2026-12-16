import { invoke } from "@tauri-apps/api/core";

/** Idle longer than this stops the clock, as the reader's own reading time does. */
const IDLE_MS = 3 * 60_000;
/** A page turned in under this, with no progress, is not worth a row. */
const MIN_ACTIVE_MS = 1000;

export type Entry = "next" | "prev" | "jump" | "open";

interface Open {
  startedAt: number;
  fracStart: number;
  section: number | null;
  page: number | null;
  pages: number | null;
  chars: number | null;
  entry: Entry;
  reread: boolean;
}

export interface PageInfo {
  fraction: number;
  section: number | null;
  page: number | null;
  pages: number | null;
  chars: number | null;
  entry: Entry;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The reading day of a moment: it starts at 04:00 local time, as in `stats.rs`. */
export function readingDay(ms: number): string {
  const d = new Date(ms - 4 * 3_600_000);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * One `page_span` event per page the reader was on: how long it was really
 * read (visible, and not idle for 3 minutes), where it starts, and how far it
 * moved the reader forward. Queued for the sync Worker (`sync_enqueue`; a
 * no-op while sync is off).
 */
export class PageSpans {
  private cur: Open | null = null;
  private acc = 0;
  private lastInput = Date.now();
  private visibleSince: number | null = Date.now();
  private furthest: number;
  private readonly session = crypto.randomUUID();

  constructor(
    private readonly asin: string,
    private readonly textLength: number,
    private readonly layout: () => Record<string, unknown>,
    furthest = 0,
  ) {
    this.furthest = furthest;
  }

  private tick(now: number) {
    if (this.visibleSince === null) return;
    const end = Math.min(now, this.lastInput + IDLE_MS);
    if (end > this.visibleSince) this.acc += end - this.visibleSince;
    this.visibleSince = now;
  }

  /** Any input on the page: the clock keeps running. */
  input(now = Date.now()) {
    this.tick(now);
    this.lastInput = now;
  }

  hide(now = Date.now()) {
    this.tick(now);
    this.visibleSince = null;
  }

  show(now = Date.now()) {
    if (this.visibleSince === null) this.visibleSince = now;
    this.lastInput = now;
  }

  /** The reader moved to another page: the last one is done. */
  turn(next: PageInfo, now = Date.now()) {
    this.finish(now, next);
    this.cur = {
      startedAt: now,
      fracStart: next.fraction,
      section: next.section,
      page: next.page,
      pages: next.pages,
      chars: next.chars,
      entry: next.entry,
      reread: next.fraction + 0.0005 < this.furthest,
    };
    this.acc = 0;
    this.lastInput = now;
    if (this.visibleSince !== null) this.visibleSince = now;
  }

  /** The book is closed. */
  close(now = Date.now()) {
    this.finish(now, null);
    this.cur = null;
  }

  private finish(now: number, next: PageInfo | null) {
    const c = this.cur;
    if (!c) return;
    this.tick(now);
    const active = Math.round(this.acc);
    // Reading forward from this page to the next one counts as progress.
    const forward = next?.entry === "next" && next.fraction > c.fracStart;
    const fracEnd = forward ? next!.fraction : c.fracStart;
    const progress = forward && !c.reread ? Math.round((fracEnd - c.fracStart) * this.textLength) : 0;
    if (forward) this.furthest = Math.max(this.furthest, fracEnd);
    if (active < MIN_ACTIVE_MS && progress === 0) return;
    const loc = (f: number) => (this.textLength > 0 ? Math.round(f * this.textLength) : null);
    const event = {
      kind: "page_span",
      id: crypto.randomUUID(),
      book_key: this.asin,
      session: this.session,
      reading_day: readingDay(c.startedAt),
      hour: new Date(c.startedAt).getHours(),
      started_at: c.startedAt,
      active_ms: active,
      loc_start: loc(c.fracStart),
      loc_end: loc(fracEnd),
      frac_start: c.fracStart,
      frac_end: fracEnd,
      section: c.section,
      page: c.page,
      pages: c.pages,
      chars: c.chars,
      entry: c.entry,
      reread: c.reread,
      progress,
      layout: this.layout(),
      tz: -new Date(c.startedAt).getTimezoneOffset(),
    };
    invoke("sync_enqueue", { events: [event] }).catch(() => undefined);
  }
}

/** Kind of a page move, from how far the fraction stepped. */
export function entryOf(step: number | null): Entry {
  if (step === null) return "open";
  if (step > 0 && step < 0.01) return "next";
  if (step < 0 && step > -0.01) return "prev";
  return "jump";
}
