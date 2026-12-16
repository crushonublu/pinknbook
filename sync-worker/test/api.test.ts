import { createExecutionContext, createScheduledController, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import worker from "../src/index";
import { sha256Hex } from "../src/util";

const BASE = "https://sync.test";
let ipSeq = 0;

async function call(method: string, path: string, opts: { token?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { "cf-connecting-ip": `10.0.0.${++ipSeq % 250}`, ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const res = await (exports as unknown as { default: Fetcher }).default.fetch(`${BASE}${path}`, {
    method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  return { status: res.status, data: (await res.json()) as any };
}

/** An invite inserted the way the first one is (wrangler d1 execute). */
async function seedInvite(code: string, role = "owner", expiresIn = 86_400_000) {
  await env.DB.prepare("INSERT INTO invite (id, code_hash, role, created_at, expires_at) VALUES (?1, ?2, ?3, ?4, ?5)")
    .bind(crypto.randomUUID(), await sha256Hex(code.replace(/-/g, "")), role, Date.now(), Date.now() + expiresIn).run();
}

async function owner() {
  const code = Array.from(crypto.getRandomValues(new Uint8Array(10)), (b) => "23456789ABCDEFGHJKMNPQRSTUVWXYZ"[b % 31]).join("");
  await seedInvite(code);
  const r = await call("POST", "/v1/register", { body: { invite: code, device: { name: "PC", platform: "windows" } } });
  expect(r.status).toBe(201);
  return r.data as { token: string; user_id: string; device_id: string; recovery: string; role: string };
}

async function invited(ownerToken: string) {
  const inv = await call("POST", "/v1/invites", { token: ownerToken, body: { note: "friend" } });
  expect(inv.status).toBe(201);
  const r = await call("POST", "/v1/register", { body: { invite: inv.data.code, device: { name: "Phone", platform: "android" } } });
  expect(r.status).toBe(201);
  return r.data as { token: string; user_id: string; device_id: string; recovery: string; role: string };
}

const uuid = () => crypto.randomUUID();
function span(book: string, over: Record<string, unknown> = {}) {
  return {
    kind: "page_span", id: uuid(), book_key: book, session: uuid(), reading_day: "2026-12-16", hour: 14,
    started_at: Date.UTC(2026, 11, 16, 7), active_ms: 40_000, loc_start: 100, loc_end: 900, frac_start: 0.1, frac_end: 0.11,
    section: 3, page: 4, pages: 20, chars: 1800, entry: "next", reread: false, progress: 800, layout: { font: 18 }, tz: 420, ...over,
  };
}

beforeEach(() => {
  ipSeq += 7;
});

describe("accounts", () => {
  it("an invite creates an account once, and only once", async () => {
    await seedInvite("ABCD-EFGH-JK");
    const first = await call("POST", "/v1/register", { body: { invite: "abcd efgh jk", device: { name: "PC" } } });
    expect(first.status).toBe(201);
    expect(first.data.role).toBe("owner");
    expect(first.data.recovery.split(" ")).toHaveLength(12);
    const again = await call("POST", "/v1/register", { body: { invite: "ABCDEFGHJK" } });
    expect(again.status).toBe(403);
    const users = await env.DB.prepare("SELECT COUNT(*) AS n FROM user").first<number>("n");
    expect(users).toBe(1);
  });

  it("expired and revoked invites are refused", async () => {
    await seedInvite("EXPD2345XY", "user", -1000);
    expect((await call("POST", "/v1/register", { body: { invite: "EXPD2345XY" } })).status).toBe(403);
    const o = await owner();
    const inv = await call("POST", "/v1/invites", { token: o.token, body: {} });
    expect((await call("DELETE", `/v1/invites/${inv.data.id}`, { token: o.token })).status).toBe(200);
    expect((await call("POST", "/v1/register", { body: { invite: inv.data.code } })).status).toBe(403);
  });

  it("only the owner creates invites", async () => {
    const o = await owner();
    const friend = await invited(o.token);
    expect(friend.role).toBe("user");
    expect((await call("POST", "/v1/invites", { token: friend.token, body: {} })).status).toBe(403);
  });

  it("the recovery phrase brings an account back; rotating it retires the old one", async () => {
    const o = await owner();
    const back = await call("POST", "/v1/recover", { body: { phrase: o.recovery.toUpperCase(), device: { name: "New PC" } } });
    expect(back.status).toBe(201);
    expect(back.data.user_id).toBe(o.user_id);
    const rotated = await call("POST", "/v1/recovery/rotate", { token: back.data.token });
    expect((await call("POST", "/v1/recover", { body: { phrase: o.recovery } })).status).toBe(403);
    expect((await call("POST", "/v1/recover", { body: { phrase: rotated.data.recovery } })).status).toBe(201);
  });

  it("recovering can sign every other device out", async () => {
    const o = await owner();
    const back = await call("POST", "/v1/recover", { body: { phrase: o.recovery, revoke_others: true } });
    expect((await call("POST", "/v1/events", { token: o.token, body: { events: [] } })).status).toBe(401);
    expect((await call("POST", "/v1/events", { token: back.data.token, body: { events: [] } })).status).toBe(200);
  });

  it("a pairing code adds a device to the same account, once", async () => {
    const o = await owner();
    const start = await call("POST", "/v1/pair/start", { token: o.token });
    expect(start.data.code).toMatch(/^[2-9A-Z]{4}-[2-9A-Z]{4}$/);
    const claim = await call("POST", "/v1/pair/claim", { body: { code: start.data.code.toLowerCase(), device: { name: "Phone", platform: "android" } } });
    expect(claim.status).toBe(201);
    expect(claim.data.user_id).toBe(o.user_id);
    expect((await call("POST", "/v1/pair/claim", { body: { code: start.data.code } })).status).toBe(403);
    const devices = await call("GET", "/v1/devices", { token: o.token });
    expect(devices.data.devices.map((d: any) => d.name).sort()).toEqual(["PC", "Phone"]);
  });

  it("a revoked device cannot write", async () => {
    const o = await owner();
    const start = await call("POST", "/v1/pair/start", { token: o.token });
    const phone = (await call("POST", "/v1/pair/claim", { body: { code: start.data.code } })).data;
    expect((await call("DELETE", `/v1/devices/${phone.device_id}`, { token: o.token })).status).toBe(200);
    expect((await call("POST", "/v1/events", { token: phone.token, body: { events: [span("PDOC:X")] } })).status).toBe(401);
  });

  it("a token for another device id is refused", async () => {
    const o = await owner();
    const r = await call("POST", "/v1/events", { token: o.token, headers: { "x-device-id": uuid() }, body: { events: [] } });
    expect(r.status).toBe(400);
  });
});

describe("events", () => {
  it("a batch sent twice counts once", async () => {
    const o = await owner();
    const batch = { events: [span("PDOC:BOOK1"), span("PDOC:BOOK1", { hour: 15 }), span("EBOK:B0TWO")] };
    const a = await call("POST", "/v1/events", { token: o.token, body: batch });
    expect(a.data).toEqual({ accepted: 3, duplicate: 0 });
    const b = await call("POST", "/v1/events", { token: o.token, body: batch });
    expect(b.data).toEqual({ accepted: 0, duplicate: 3 });
    const daily = await call("GET", "/v1/stats/daily?from=2026-12-01&to=2026-12-31", { token: o.token });
    const total = daily.data.rows.reduce((s: number, r: any) => s + r.seconds, 0);
    expect(total).toBe(120);
    expect(daily.data.rows.find((r: any) => r.book_key === "PDOC:BOOK1" && r.hour === "h15").pages).toBe(1);
  });

  it("changes come back in order, for every device of the account", async () => {
    const o = await owner();
    const start = await call("POST", "/v1/pair/start", { token: o.token });
    const phone = (await call("POST", "/v1/pair/claim", { body: { code: start.data.code } })).data;
    await call("POST", "/v1/events", { token: o.token, body: { events: [span("PDOC:A"), { kind: "position", id: uuid(), at: Date.now(), book_key: "PDOC:A", frac: 0.3, loc: 1000 }] } });
    await call("POST", "/v1/events", { token: phone.token, body: { events: [span("PDOC:A", { section: 4 })] } });
    const page1 = await call("GET", "/v1/changes?limit=1", { token: phone.token });
    expect(page1.data.spans).toHaveLength(1);
    expect(page1.data.more).toBe(true);
    const page2 = await call("GET", `/v1/changes?events_after=${page1.data.events_after}&spans_after=${page1.data.spans_after}`, { token: phone.token });
    expect(page2.data.spans).toHaveLength(1);
    expect(page2.data.spans[0].device_id).toBe(phone.device_id);
    expect(page2.data.spans[0].entry).toBe("next");
    expect(page2.data.spans[0].layout).toEqual({ font: 18 });
    expect(page1.data.events[0].body.frac).toBe(0.3);
  });

  it("positions keep the latest by time and the furthest by fraction", async () => {
    const o = await owner();
    const t = Date.now();
    const pos = (at: number, frac: number) => ({ kind: "position", id: uuid(), at, book_key: "PDOC:P", frac, loc: Math.round(frac * 1000) });
    await call("POST", "/v1/events", { token: o.token, body: { events: [pos(t, 0.5), pos(t + 1000, 0.2), pos(t - 5000, 0.9)] } });
    const r = await call("GET", "/v1/positions/PDOC%3AP", { token: o.token });
    expect(r.data.position.latest.frac).toBe(0.2);
    expect(r.data.position.furthest.frac).toBe(0.9);
  });

  it("Kindle estimates from two devices count once, the larger one", async () => {
    const o = await owner();
    const start = await call("POST", "/v1/pair/start", { token: o.token });
    const phone = (await call("POST", "/v1/pair/claim", { body: { code: start.data.code } })).data;
    const est = (seconds: number) => ({ kind: "estimate", id: uuid(), at: Date.now(), book_key: "PDOC:K", reading_day: 20261127, seconds, slot: "kindle_est" });
    await call("POST", "/v1/events", { token: o.token, body: { events: [est(1500)] } });
    await call("POST", "/v1/events", { token: phone.token, body: { events: [est(1800), span("PDOC:K", { reading_day: 20261127 })] } });
    const r = await call("GET", "/v1/stats/daily?from=20261127&to=20261127", { token: o.token });
    const bySource = (s: string) => r.data.rows.filter((x: any) => x.source === s).reduce((a: number, x: any) => a + x.seconds, 0);
    expect(bySource("kindle")).toBe(1800);
    expect(bySource("app")).toBe(40);
  });

  it("a manual entry sets its day's minutes, and deleting sets them to zero", async () => {
    const o = await owner();
    const manual = (extra: Record<string, unknown>) => ({ kind: "manual", id: uuid(), at: Date.now(), book_key: "paper:sach-giay", reading_day: 20261210, ...extra });
    await call("POST", "/v1/events", { token: o.token, body: { events: [manual({ minutes: 30 })] } });
    await call("POST", "/v1/events", { token: o.token, body: { events: [manual({ minutes: 45 })] } });
    let r = await call("GET", "/v1/stats/daily?from=20261210&to=20261210", { token: o.token });
    expect(r.data.rows[0].seconds).toBe(2700);
    await call("POST", "/v1/events", { token: o.token, body: { events: [manual({ deleted: true })] } });
    r = await call("GET", "/v1/stats/daily?from=20261210&to=20261210", { token: o.token });
    expect(r.data.rows[0].seconds).toBe(0);
  });

  it("refuses malformed events and oversized batches", async () => {
    const o = await owner();
    expect((await call("POST", "/v1/events", { token: o.token, body: { events: [{ kind: "page_span", id: "nope" }] } })).status).toBe(400);
    expect((await call("POST", "/v1/events", { token: o.token, body: { events: [{ kind: "virus", id: uuid(), at: Date.now() }] } })).status).toBe(400);
    const many = Array.from({ length: 101 }, () => span("PDOC:M"));
    expect((await call("POST", "/v1/events", { token: o.token, body: { events: many } })).status).toBe(413);
  });

  it("book keys are the app's library keys, accents included", async () => {
    const o = await owner();
    const keys = ["B0ABCDEFGH", "328356BAC9B54A0D8AD0EFAD68B8ACDB", "paper:sách-giấy", "kindle:app", "local-1f2e3d"];
    const r = await call("POST", "/v1/events", { token: o.token, body: { events: keys.map((k) => span(k)) } });
    expect(r.data.accepted).toBe(5);
    const bad = await call("POST", "/v1/events", { token: o.token, body: { events: [span("a b")] } });
    expect(bad.status).toBe(400);
    const pos = await call("GET", `/v1/positions/${encodeURIComponent("paper:sách-giấy")}`, { token: o.token });
    expect(pos.status).toBe(200);
  });

  it("a full batch of 100 page spans goes in", async () => {
    const o = await owner();
    const many = Array.from({ length: 100 }, (_, i) => span(`PDOC:B${i % 7}`, { layout: { font: 16 + (i % 3) } }));
    const r = await call("POST", "/v1/events", { token: o.token, body: { events: many } });
    expect(r.data).toEqual({ accepted: 100, duplicate: 0 });
  });

  it("per-book stats come from the page spans", async () => {
    const o = await owner();
    await call("POST", "/v1/events", {
      token: o.token,
      body: { events: [span("PDOC:S", { section: 1, active_ms: 60_000 }), span("PDOC:S", { section: 2, active_ms: 120_000 })] },
    });
    const r = await call("GET", "/v1/stats/book/PDOC%3AS", { token: o.token });
    expect(r.data.sections.map((s: any) => s.ms)).toEqual([60_000, 120_000]);
    expect(r.data.slowest[0].active_ms).toBe(120_000);
    expect(r.data.speed.chars_per_min).toBe(1200);
  });
});

describe("isolation between users", () => {
  it("one user never sees or changes another's data", async () => {
    const a = await owner();
    const b = await invited(a.token);
    const shared = span("PDOC:SAME");
    await call("POST", "/v1/events", { token: a.token, body: { events: [shared, { kind: "position", id: uuid(), at: Date.now(), book_key: "PDOC:SAME", frac: 0.7 }] } });
    // B sends an event with A's id: it must not land on A's account or count anywhere.
    const clash = await call("POST", "/v1/events", { token: b.token, body: { events: [shared] } });
    expect(clash.data.accepted).toBe(0);
    for (const path of ["/v1/changes", "/v1/positions", "/v1/stats/daily?from=20260101&to=20261231", "/v1/stats/book/PDOC%3ASAME"]) {
      const r = await call("GET", path, { token: b.token });
      expect(r.status).toBe(200);
      const text = JSON.stringify(r.data);
      expect(text).not.toContain(shared.id);
      expect(text).not.toContain("0.7");
    }
    const bDevices = await call("GET", "/v1/devices", { token: b.token });
    expect(bDevices.data.devices).toHaveLength(1);
    // B cannot revoke A's device.
    expect((await call("DELETE", `/v1/devices/${a.device_id}`, { token: b.token })).status).toBe(404);
  });
});

describe("daily job", () => {
  it("drops page spans older than two years but keeps their minutes", async () => {
    const o = await owner();
    const old = Date.now() - 3 * 365 * 86_400_000;
    await call("POST", "/v1/events", { token: o.token, body: { events: [span("PDOC:OLD", { started_at: old, reading_day: 20231201 }), span("PDOC:OLD")] } });
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);
    const spans = await env.DB.prepare("SELECT COUNT(*) AS n FROM page_span WHERE user_id = ?1").bind(o.user_id).first<number>("n");
    expect(spans).toBe(1);
    const r = await call("GET", "/v1/stats/daily?from=20231201&to=20231201", { token: o.token });
    expect(r.data.rows[0].seconds).toBe(40);
  });
});

describe("deleting an account", () => {
  it("stops every device at once, and the daily job removes the rows", async () => {
    const o = await owner();
    await call("POST", "/v1/events", { token: o.token, body: { events: [span("PDOC:D"), span("PDOC:D")] } });
    expect((await call("DELETE", "/v1/account", { token: o.token, body: { phrase: "wrong words" } })).status).toBe(403);
    expect((await call("DELETE", "/v1/account", { token: o.token, body: { phrase: o.recovery } })).status).toBe(202);
    expect((await call("GET", "/v1/me", { token: o.token })).status).toBe(401);
    const ctx = createExecutionContext();
    await worker.scheduled(createScheduledController(), env, ctx);
    await waitOnExecutionContext(ctx);
    for (const table of ["page_span", "daily_stat", "device", "book"]) {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE user_id = ?1`).bind(o.user_id).first<number>("n");
      expect(n, table).toBe(0);
    }
    expect(await env.DB.prepare("SELECT id FROM user WHERE id = ?1").bind(o.user_id).first()).toBeNull();
  });
});
