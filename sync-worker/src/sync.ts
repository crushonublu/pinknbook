import type { Caller, Env } from "./env";
import { HttpError, bookKey, int, json, now, num, readJson, readingDay, str, uuid } from "./util";

/** Most events one POST may carry (D1 runs a batch as one transaction). */
export const MAX_EVENTS = 100;
/** Longest time one page can count for (the reader already drops idle time). */
const MAX_PAGE_MS = 10 * 60_000;
const ENTRY = { next: 0, prev: 1, jump: 2, open: 3, resume: 4 } as const;
const KINDS = new Set(["page_span", "position", "session", "manual", "estimate", "book_event", "setting", "legacy_day"]);
/** Sources a legacy (pre-sync) daily row may carry, as the app's reading_log names them. */
const LEGACY_SOURCES = new Set(["app", "kindle", "kindle_app", "manual"]);

type Raw = Record<string, unknown>;

interface Span {
  id: string; book: string; session: string | null; day: number; hour: number; startedAt: number; activeMs: number;
  locStart: number | null; locEnd: number | null; fracStart: number | null; fracEnd: number | null;
  section: number | null; page: number | null; pages: number | null; chars: number | null; entry: number | null;
  reread: number; progress: number; layout: string | null; tz: number | null;
}

interface Other {
  id: string; kind: string; book: string | null; day: number | null; at: number; body: string; raw: Raw;
}

function parseSpan(e: Raw): Span {
  const id = uuid(e.id);
  const book = bookKey(e.book_key);
  const day = readingDay(e.reading_day);
  const startedAt = int(e.started_at, 1_500_000_000_000, 4_000_000_000_000);
  const activeMs = int(e.active_ms, 0, 24 * 3_600_000);
  if (!id || !book || day === null || startedAt === null || activeMs === null) throw new HttpError(400, "bad_page_span");
  const layout = e.layout && typeof e.layout === "object" ? JSON.stringify(e.layout) : null;
  return {
    id, book, day, startedAt,
    session: uuid(e.session),
    hour: int(e.hour, 0, 23, 0) as number,
    activeMs: Math.min(activeMs, MAX_PAGE_MS),
    locStart: int(e.loc_start, 0, 1e9), locEnd: int(e.loc_end, 0, 1e9),
    fracStart: num(e.frac_start, 0, 1), fracEnd: num(e.frac_end, 0, 1),
    section: int(e.section, 0, 100_000), page: int(e.page, 0, 100_000), pages: int(e.pages, 0, 100_000),
    chars: int(e.chars, 0, 1_000_000),
    entry: typeof e.entry === "string" && e.entry in ENTRY ? ENTRY[e.entry as keyof typeof ENTRY] : null,
    reread: e.reread === true ? 1 : 0,
    progress: int(e.progress, 0, 1e7, 0) as number,
    layout: layout && layout.length <= 500 ? layout : null,
    tz: int(e.tz, -720, 840),
  };
}

function parseOther(e: Raw): Other {
  const id = uuid(e.id);
  const kind = str(e.kind, 20);
  const at = int(e.at, 1_500_000_000_000, 4_000_000_000_000);
  if (!id || !kind || !KINDS.has(kind) || at === null) throw new HttpError(400, "bad_event");
  const body = JSON.stringify(e);
  if (body.length > 4000) throw new HttpError(400, "event_too_large");
  return { id, kind, at, body, raw: e, book: bookKey(e.book_key), day: readingDay(e.reading_day) };
}

const bookId = "(SELECT id FROM book WHERE user_id = ?1 AND book_key = ?2)";

/**
 * POST /v1/events {events: [...]}: up to 100 events in one D1 transaction.
 * Every event carries a device-made UUID, so a batch sent twice (a lost
 * answer, a retry) changes nothing the second time; the daily totals only
 * move when a row is actually new (`changes() = 1` right after its insert).
 */
export async function ingest(env: Env, request: Request, caller: Caller): Promise<Response> {
  const body = await readJson<{ events?: unknown }>(request);
  if (!Array.isArray(body.events)) throw new HttpError(400, "no_events");
  if (body.events.length > MAX_EVENTS) throw new HttpError(413, "too_many_events");
  const spans: Span[] = [];
  const others: Other[] = [];
  for (const e of body.events as Raw[]) {
    if (!e || typeof e !== "object") throw new HttpError(400, "bad_event");
    if (e.kind === "page_span") spans.push(parseSpan(e));
    else others.push(parseOther(e));
  }
  const t = now();
  const { userId: u, deviceId, deviceNum: dev } = caller;
  const db = env.DB;
  const stmts: D1PreparedStatement[] = [];

  // Books and layouts first, once each, so the rows below can point at them.
  const books = new Set<string>([...spans.map((s) => s.book), ...others.flatMap((o) => (o.book ? [o.book] : []))]);
  for (const b of books) stmts.push(db.prepare("INSERT INTO book (user_id, book_key) VALUES (?1, ?2) ON CONFLICT DO NOTHING").bind(u, b));
  const layouts = new Set(spans.flatMap((s) => (s.layout ? [s.layout] : [])));
  for (const l of layouts) stmts.push(db.prepare("INSERT INTO layout (spec) VALUES (?1) ON CONFLICT DO NOTHING").bind(l));

  const inserts: number[] = []; // index in stmts of each event's own insert
  for (const s of spans) {
    inserts.push(stmts.length);
    stmts.push(db.prepare(
      `INSERT INTO page_span (id, user_id, device, book, session, reading_day, hour, started_at, active_ms,
         loc_start, loc_end, frac_start, frac_end, section, page, pages, chars, entry, reread, progress, layout, tz)
       VALUES (?3, ?1, ?4, ${bookId}, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20,
         (SELECT id FROM layout WHERE spec = ?21), ?22)
       ON CONFLICT (id) DO NOTHING`,
    ).bind(u, s.book, s.id, dev, s.session, s.day, s.hour, s.startedAt, s.activeMs, s.locStart, s.locEnd, s.fracStart,
      s.fracEnd, s.section, s.page, s.pages, s.chars, s.entry, s.reread, s.progress, s.layout, s.tz));
    stmts.push(db.prepare(
      `INSERT INTO daily_stat (user_id, reading_day, book, source, device, hour, seconds, pages, positions)
       SELECT ?1, ?3, ${bookId}, 'app', ?4, ?5, ?6, 1, ?7 WHERE changes() = 1
       ON CONFLICT (user_id, reading_day, book, source, device, hour) DO UPDATE SET
         seconds = seconds + excluded.seconds, pages = pages + excluded.pages, positions = positions + excluded.positions`,
    ).bind(u, s.book, s.day, dev, `h${String(s.hour).padStart(2, "0")}`, Math.round(s.activeMs / 1000), s.progress));
  }

  for (const o of others) {
    inserts.push(stmts.length);
    stmts.push(db.prepare(
      `INSERT INTO event (id, user_id, device_id, kind, book_key, reading_day, at, body, received_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9) ON CONFLICT (id) DO NOTHING`,
    ).bind(o.id, u, deviceId, o.kind, o.book, o.day, o.at, o.body, t));
    const derived = derive(db, caller, o, t);
    if (derived) stmts.push(derived);
  }
  stmts.push(db.prepare("UPDATE device SET last_seen_at = ?2 WHERE id = ?1").bind(deviceId, t));

  const results = await db.batch(stmts);
  const accepted = inserts.filter((i) => results[i].meta.changes > 0).length;
  return json({ accepted, duplicate: inserts.length - accepted });
}

/** The daily total or position a stored event feeds, if any. Runs right after its insert. */
function derive(db: D1Database, caller: Caller, o: Other, t: number): D1PreparedStatement | null {
  const u = caller.userId;
  const e = o.raw;
  if (o.kind === "position" && o.book) {
    const frac = num(e.frac, 0, 1);
    if (frac === null) throw new HttpError(400, "bad_position");
    const pos = JSON.stringify({
      at: o.at, frac, loc: int(e.loc, 0, 1e9), cfi: str(e.cfi, 300), build: str(e.build, 80), device: caller.deviceId,
      source: str(e.source, 20), amazon: str(e.amazon, 80), amazon_at: int(e.amazon_at, 0, 4e12),
    });
    // Latest by the device's time; furthest by fraction (positions differ between builds of a book).
    return db.prepare(
      `INSERT INTO book_position (user_id, book_key, latest, furthest, updated_at) VALUES (?1, ?2, ?3, ?3, ?4)
       ON CONFLICT (user_id, book_key) DO UPDATE SET
         latest = CASE WHEN json_extract(excluded.latest, '$.at') >= json_extract(latest, '$.at') THEN excluded.latest ELSE latest END,
         furthest = CASE WHEN json_extract(excluded.furthest, '$.frac') > json_extract(furthest, '$.frac') THEN excluded.furthest ELSE furthest END,
         updated_at = excluded.updated_at`,
    ).bind(u, o.book, pos, t);
  }
  if (!o.book || o.day === null) return null;
  if (o.kind === "manual") {
    // A hand-written entry sets the minutes for its day and book (0 deletes it).
    const minutes = e.deleted === true ? 0 : (int(e.minutes, 0, 24 * 60) ?? 0);
    return db.prepare(
      `INSERT INTO daily_stat (user_id, reading_day, book, source, device, hour, seconds)
       SELECT ?1, ?3, ${bookId}, 'manual', 0, 'manual', ?4 WHERE changes() = 1
       ON CONFLICT (user_id, reading_day, book, source, device, hour) DO UPDATE SET seconds = excluded.seconds`,
    ).bind(u, o.book, o.day, minutes * 60);
  }
  if (o.kind === "estimate" || o.kind === "legacy_day") {
    let source = "kindle";
    if (o.kind === "legacy_day") {
      const s = str(e.source, 20);
      if (!s || !LEGACY_SOURCES.has(s)) throw new HttpError(400, "bad_source");
      source = s;
    }
    const slot = str(e.slot, 20) ?? "day";
    const seconds = int(e.seconds, 0, 24 * 3600, 0) as number;
    const positions = int(e.positions, 0, 1e8, 0) as number;
    const device = source === "manual" ? 0 : caller.deviceNum;
    return db.prepare(
      `INSERT INTO daily_stat (user_id, reading_day, book, source, device, hour, seconds, positions)
       SELECT ?1, ?3, ${bookId}, ?4, ?5, ?6, ?7, ?8 WHERE changes() = 1
       ON CONFLICT (user_id, reading_day, book, source, device, hour) DO UPDATE SET
         seconds = seconds + excluded.seconds, positions = positions + excluded.positions`,
    ).bind(u, o.book, o.day, source, device, slot, seconds, positions);
  }
  return null;
}

const ENTRY_NAMES = Object.keys(ENTRY);

/**
 * GET /v1/changes?events_after=&spans_after=&limit=: what any of the user's
 * devices sent after the two cursors (the device skips its own by id).
 */
export async function changes(env: Env, url: URL, caller: Caller): Promise<Response> {
  const ev = int(Number(url.searchParams.get("events_after") ?? 0), 0, Number.MAX_SAFE_INTEGER, 0) as number;
  const sp = int(Number(url.searchParams.get("spans_after") ?? 0), 0, Number.MAX_SAFE_INTEGER, 0) as number;
  const limit = int(Number(url.searchParams.get("limit") ?? 500), 1, 2000, 500) as number;
  const [events, spans] = await env.DB.batch([
    env.DB.prepare(
      `SELECT seq, id, device_id, kind, book_key, reading_day, at, body FROM event
        WHERE user_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3`,
    ).bind(caller.userId, ev, limit),
    env.DB.prepare(
      `SELECT ps.seq, ps.id, d.id AS device_id, b.book_key, ps.session, ps.reading_day, ps.hour, ps.started_at, ps.active_ms,
              ps.loc_start, ps.loc_end, ps.frac_start, ps.frac_end, ps.section, ps.page, ps.pages, ps.chars, ps.entry,
              ps.reread, ps.progress, l.spec AS layout, ps.tz
         FROM page_span ps JOIN book b ON b.id = ps.book JOIN device d ON d.rowid = ps.device
         LEFT JOIN layout l ON l.id = ps.layout
        WHERE ps.user_id = ?1 AND ps.seq > ?2 ORDER BY ps.seq LIMIT ?3`,
    ).bind(caller.userId, sp, limit),
  ]);
  const evRows = events.results as Record<string, unknown>[];
  const spRows = spans.results as Record<string, unknown>[];
  return json({
    events: evRows.map((r) => ({ ...r, body: JSON.parse(r.body as string) })),
    spans: spRows.map((r) => ({
      ...r,
      entry: r.entry === null ? null : ENTRY_NAMES[r.entry as number],
      reread: r.reread === 1,
      layout: r.layout ? JSON.parse(r.layout as string) : null,
    })),
    events_after: evRows.length ? evRows[evRows.length - 1].seq : ev,
    spans_after: spRows.length ? spRows[spRows.length - 1].seq : sp,
    more: evRows.length === limit || spRows.length === limit,
  });
}

/** GET /v1/positions[/:book]: latest and furthest place per book. */
export async function positions(env: Env, caller: Caller, book?: string): Promise<Response> {
  const q = book
    ? env.DB.prepare("SELECT book_key, latest, furthest, updated_at FROM book_position WHERE user_id = ?1 AND book_key = ?2").bind(caller.userId, book)
    : env.DB.prepare("SELECT book_key, latest, furthest, updated_at FROM book_position WHERE user_id = ?1").bind(caller.userId);
  const { results } = await q.all<{ book_key: string; latest: string; furthest: string; updated_at: number }>();
  const rows = results.map((r) => ({ ...r, latest: JSON.parse(r.latest), furthest: JSON.parse(r.furthest) }));
  return json(book ? { position: rows[0] ?? null } : { positions: rows });
}
