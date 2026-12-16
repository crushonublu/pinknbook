import type { Caller, Env } from "./env";
import { HttpError, json, readingDay } from "./util";

interface DayRow {
  reading_day: number; book_key: string; source: string; device_id: string | null; hour: string;
  seconds: number; pages: number; positions: number;
}

function range(url: URL): [number, number] {
  const from = readingDay(url.searchParams.get("from") ?? "");
  const to = readingDay(url.searchParams.get("to") ?? "");
  if (from === null || to === null || from > to) throw new HttpError(400, "bad_range");
  return [from, to];
}

async function dayRows(env: Env, caller: Caller, from: number, to: number): Promise<DayRow[]> {
  const { results } = await env.DB.prepare(
    `SELECT s.reading_day, b.book_key, s.source, d.id AS device_id, s.hour, s.seconds, s.pages, s.positions
       FROM daily_stat s JOIN book b ON b.id = s.book LEFT JOIN device d ON d.rowid = s.device AND s.device > 0
      WHERE s.user_id = ?1 AND s.reading_day BETWEEN ?2 AND ?3`,
  ).bind(caller.userId, from, to).all<DayRow>();
  return dedupeEstimates(results);
}

/**
 * Minutes estimated from Kindle progress (reading outside the app) are
 * guessed by every device that saw the move, so for a day and book only the
 * device with the largest estimate counts; measured minutes always add up.
 */
export function dedupeEstimates(rows: DayRow[]): DayRow[] {
  const best = new Map<string, { device: string | null; seconds: number }>();
  const totals = new Map<string, number>();
  for (const r of rows) {
    if (r.source !== "kindle") continue;
    const k = `${r.reading_day}|${r.book_key}|${r.device_id}`;
    totals.set(k, (totals.get(k) ?? 0) + r.seconds);
  }
  for (const [k, seconds] of totals) {
    const [day, book, device] = k.split("|");
    const key = `${day}|${book}`;
    const cur = best.get(key);
    if (!cur || seconds > cur.seconds) best.set(key, { device: device === "null" ? null : device, seconds });
  }
  return rows.filter((r) => r.source !== "kindle" || best.get(`${r.reading_day}|${r.book_key}`)?.device === r.device_id);
}

/** GET /v1/stats/daily?from=&to=: rows per day, book, source, device and hour slot. */
export async function daily(env: Env, url: URL, caller: Caller): Promise<Response> {
  const [from, to] = range(url);
  return json({ rows: await dayRows(env, caller, from, to) });
}

/** GET /v1/stats/hours?from=&to=: minutes per weekday (0 = Monday) × hour. */
export async function hours(env: Env, url: URL, caller: Caller): Promise<Response> {
  const [from, to] = range(url);
  const grid = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (const r of await dayRows(env, caller, from, to)) {
    const m = /^h(\d\d)$/.exec(r.hour);
    if (!m) continue;
    const d = String(r.reading_day);
    const weekday = (new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))).getUTCDay() + 6) % 7;
    grid[weekday][+m[1]] += r.seconds / 60;
  }
  return json({ minutes: grid.map((row) => row.map((m) => Math.round(m))) });
}

/** GET /v1/stats/book/:book: time per section, speed, the slowest pages, sessions, devices. */
export async function book(env: Env, caller: Caller, bookKey: string): Promise<Response> {
  const id = await env.DB.prepare("SELECT id FROM book WHERE user_id = ?1 AND book_key = ?2").bind(caller.userId, bookKey).first<number>("id");
  if (id == null) return json({ sections: [], slowest: [], sessions: 0, devices: [], speed: null });
  const [sections, slowest, totals, devices] = await env.DB.batch([
    env.DB.prepare(
      `SELECT section, SUM(active_ms) AS ms, COUNT(*) AS pages, SUM(chars) AS chars, SUM(reread) AS reread
         FROM page_span WHERE user_id = ?1 AND book = ?2 GROUP BY section ORDER BY section`,
    ).bind(caller.userId, id),
    env.DB.prepare(
      `SELECT section, page, pages, active_ms, reading_day FROM page_span
        WHERE user_id = ?1 AND book = ?2 ORDER BY active_ms DESC LIMIT 5`,
    ).bind(caller.userId, id),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT session) AS sessions, SUM(active_ms) AS ms, SUM(chars) AS chars, SUM(progress) AS progress
         FROM page_span WHERE user_id = ?1 AND book = ?2 AND reread = 0`,
    ).bind(caller.userId, id),
    env.DB.prepare(
      `SELECT d.id AS device_id, d.name, d.platform, SUM(ps.active_ms) AS ms FROM page_span ps JOIN device d ON d.rowid = ps.device
        WHERE ps.user_id = ?1 AND ps.book = ?2 GROUP BY ps.device ORDER BY ms DESC`,
    ).bind(caller.userId, id),
  ]);
  const t = totals.results[0] as { sessions: number; ms: number | null; chars: number | null; progress: number | null };
  const minutes = (t.ms ?? 0) / 60_000;
  return json({
    sections: sections.results,
    slowest: slowest.results,
    sessions: t.sessions,
    devices: devices.results,
    speed: minutes > 0 ? { chars_per_min: Math.round((t.chars ?? 0) / minutes), positions_per_min: Math.round((t.progress ?? 0) / minutes) } : null,
  });
}
