import type { Caller, Env } from "./env";
import {
  HttpError, formatInvite, int, json, normalizeCode, normalizePhrase, now, randomCode, randomPhrase,
  randomToken, readJson, sha256Hex, str,
} from "./util";

const DAY = 86_400_000;
const PAIR_MS = 10 * 60_000;
const MAX_DEVICES = 10;
/** How long a token stays cached in KV (seconds). Revocation is checked in D1 on writes. */
const TOKEN_CACHE_S = 3600;

interface DeviceInfo {
  name?: unknown;
  platform?: unknown;
  app_ver?: unknown;
}

function deviceFields(d: DeviceInfo | undefined) {
  return {
    name: str(d?.name, 80) ?? "Device",
    platform: str(d?.platform, 20) ?? "unknown",
    appVer: str(d?.app_ver, 20),
  };
}

/** Slows down guessing of invite, recovery and pairing codes. */
async function limitGuesses(env: Env, request: Request) {
  const ip = request.headers.get("cf-connecting-ip") ?? "local";
  if (env.GUESS_LIMIT && !(await env.GUESS_LIMIT.limit({ key: ip })).success) {
    throw new HttpError(429, "too_many_attempts");
  }
}

function bearer(request: Request): string {
  const h = request.headers.get("authorization") ?? "";
  const m = /^Bearer\s+([A-Za-z0-9_-]{20,100})$/.exec(h);
  if (!m) throw new HttpError(401, "no_token");
  return m[1];
}

async function callerFromDb(env: Env, tokenHash: string): Promise<Caller | null> {
  const row = await env.DB.prepare(
    `SELECT d.id AS device_id, d.rowid AS device_num, u.id AS user_id, u.role AS role
       FROM device d JOIN user u ON u.id = d.user_id
      WHERE d.token_hash = ?1 AND d.revoked_at IS NULL AND u.deleted_at IS NULL`,
  ).bind(tokenHash).first<{ device_id: string; device_num: number; user_id: string; role: string }>();
  if (!row) return null;
  return { userId: row.user_id, role: row.role === "owner" ? "owner" : "user", deviceId: row.device_id, deviceNum: row.device_num };
}

/**
 * The caller behind the bearer token. Reads may use the KV cache (a revoked
 * device can keep reading for up to a minute); `strict` always asks D1, for
 * anything that writes.
 */
export async function authenticate(env: Env, request: Request, strict: boolean): Promise<Caller> {
  const tokenHash = await sha256Hex(bearer(request));
  const key = `tok:${tokenHash}`;
  let caller: Caller | null = null;
  if (!strict) caller = await env.CACHE.get<Caller>(key, { type: "json", cacheTtl: 60 });
  if (!caller) {
    caller = await callerFromDb(env, tokenHash);
    if (!caller) {
      if (!strict) await env.CACHE.delete(key);
      throw new HttpError(401, "bad_token");
    }
    if (!strict) await env.CACHE.put(key, JSON.stringify(caller), { expirationTtl: TOKEN_CACHE_S });
  }
  const claimed = request.headers.get("x-device-id");
  if (claimed && claimed !== caller.deviceId) throw new HttpError(400, "device_mismatch");
  if (env.USER_LIMIT && !(await env.USER_LIMIT.limit({ key: caller.userId })).success) {
    throw new HttpError(429, "slow_down");
  }
  return caller;
}

/** Statement that registers a device for `userId`; the token is returned to the caller once. */
function insertDevice(env: Env, userId: string, deviceId: string, tokenHash: string, d: ReturnType<typeof deviceFields>, t: number) {
  return env.DB.prepare(
    `INSERT INTO device (id, user_id, name, platform, app_ver, token_hash, created_at, last_seen_at)
     SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7 WHERE EXISTS (SELECT 1 FROM user WHERE id = ?2 AND deleted_at IS NULL)`,
  ).bind(deviceId, userId, d.name, d.platform, d.appVer, tokenHash, t);
}

async function deviceCount(env: Env, userId: string): Promise<number> {
  const r = await env.DB.prepare("SELECT COUNT(*) AS n FROM device WHERE user_id = ?1 AND revoked_at IS NULL").bind(userId).first<{ n: number }>();
  return r?.n ?? 0;
}

/** POST /v1/register {invite, device}: a new account from an invite code. */
export async function register(env: Env, request: Request): Promise<Response> {
  await limitGuesses(env, request);
  const body = await readJson<{ invite?: unknown; device?: DeviceInfo }>(request);
  const code = normalizeCode(String(body.invite ?? ""));
  if (code.length !== 10) throw new HttpError(400, "bad_invite");
  const inviteHash = await sha256Hex(code);
  const t = now();
  const userId = crypto.randomUUID();
  const deviceId = crypto.randomUUID();
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const phrase = randomPhrase();
  const recoveryHash = await sha256Hex(normalizePhrase(phrase));
  const dev = deviceFields(body.device);
  // One transaction: the invite is spent and the user created together, or neither.
  const results = await env.DB.batch([
    env.DB.prepare(
      `UPDATE invite SET used_by = ?1, used_at = ?2
        WHERE code_hash = ?3 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?2`,
    ).bind(userId, t, inviteHash),
    env.DB.prepare(
      `INSERT INTO user (id, role, recovery_hash, recovery_rotated_at, invited_by, created_at)
       SELECT ?1, i.role, ?2, ?3, i.created_by, ?3 FROM invite i WHERE i.code_hash = ?4 AND i.used_by = ?1`,
    ).bind(userId, recoveryHash, t, inviteHash),
    insertDevice(env, userId, deviceId, tokenHash, dev, t),
  ]);
  if (!results[0].meta.changes || !results[1].meta.changes) throw new HttpError(403, "bad_invite");
  const role = await env.DB.prepare("SELECT role FROM user WHERE id = ?1").bind(userId).first<string>("role");
  return json({ user_id: userId, device_id: deviceId, role, token, recovery: phrase }, 201);
}

/** POST /v1/recover {phrase, device, revoke_others}: a device for an account whose devices are gone. */
export async function recover(env: Env, request: Request): Promise<Response> {
  await limitGuesses(env, request);
  const body = await readJson<{ phrase?: unknown; device?: DeviceInfo; revoke_others?: unknown }>(request);
  const phrase = normalizePhrase(String(body.phrase ?? ""));
  if (phrase.split(" ").length !== 12) throw new HttpError(400, "bad_phrase");
  const user = await env.DB.prepare("SELECT id, role FROM user WHERE recovery_hash = ?1 AND deleted_at IS NULL")
    .bind(await sha256Hex(phrase)).first<{ id: string; role: string }>();
  if (!user) throw new HttpError(403, "bad_phrase");
  const t = now();
  const deviceId = crypto.randomUUID();
  const token = randomToken();
  const stmts = [];
  if (body.revoke_others === true) {
    stmts.push(env.DB.prepare("UPDATE device SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL").bind(user.id, t));
  } else if ((await deviceCount(env, user.id)) >= MAX_DEVICES) {
    throw new HttpError(409, "too_many_devices");
  }
  stmts.push(insertDevice(env, user.id, deviceId, await sha256Hex(token), deviceFields(body.device), t));
  await env.DB.batch(stmts);
  return json({ user_id: user.id, device_id: deviceId, role: user.role, token }, 201);
}

/** POST /v1/recovery/rotate: a new recovery phrase; the old one stops working. */
export async function rotateRecovery(env: Env, caller: Caller): Promise<Response> {
  const phrase = randomPhrase();
  await env.DB.prepare("UPDATE user SET recovery_hash = ?2, recovery_rotated_at = ?3 WHERE id = ?1")
    .bind(caller.userId, await sha256Hex(normalizePhrase(phrase)), now()).run();
  return json({ recovery: phrase });
}

/** POST /v1/pair/start: a code another device enters within 10 minutes. */
export async function pairStart(env: Env, caller: Caller): Promise<Response> {
  if ((await deviceCount(env, caller.userId)) >= MAX_DEVICES) throw new HttpError(409, "too_many_devices");
  const code = randomCode(8);
  const expires = now() + PAIR_MS;
  await env.DB.prepare("INSERT INTO pair_code (code_hash, user_id, by_device, expires_at) VALUES (?1, ?2, ?3, ?4)")
    .bind(await sha256Hex(code), caller.userId, caller.deviceId, expires).run();
  return json({ code: `${code.slice(0, 4)}-${code.slice(4)}`, expires_at: expires });
}

/** POST /v1/pair/claim {code, device}: the new device gets its own token. */
export async function pairClaim(env: Env, request: Request): Promise<Response> {
  await limitGuesses(env, request);
  const body = await readJson<{ code?: unknown; device?: DeviceInfo }>(request);
  const code = normalizeCode(String(body.code ?? ""));
  if (code.length !== 8) throw new HttpError(400, "bad_code");
  const codeHash = await sha256Hex(code);
  const t = now();
  const deviceId = crypto.randomUUID();
  const token = randomToken();
  const results = await env.DB.batch([
    env.DB.prepare("UPDATE pair_code SET used_at = ?2 WHERE code_hash = ?1 AND used_at IS NULL AND expires_at > ?2").bind(codeHash, t),
    env.DB.prepare(
      `INSERT INTO device (id, user_id, name, platform, app_ver, token_hash, created_at, last_seen_at)
       SELECT ?1, p.user_id, ?2, ?3, ?4, ?5, ?6, ?6 FROM pair_code p JOIN user u ON u.id = p.user_id
        WHERE p.code_hash = ?7 AND p.used_at = ?6 AND u.deleted_at IS NULL`,
    ).bind(deviceId, ...Object.values(deviceFields(body.device)), await sha256Hex(token), t, codeHash),
  ]);
  if (!results[0].meta.changes || !results[1].meta.changes) throw new HttpError(403, "bad_code");
  const user = await env.DB.prepare("SELECT u.id, u.role FROM device d JOIN user u ON u.id = d.user_id WHERE d.id = ?1")
    .bind(deviceId).first<{ id: string; role: string }>();
  return json({ user_id: user?.id, device_id: deviceId, role: user?.role, token }, 201);
}

/** GET /v1/me */
export async function me(env: Env, caller: Caller): Promise<Response> {
  const u = await env.DB.prepare("SELECT role, created_at, recovery_rotated_at FROM user WHERE id = ?1").bind(caller.userId)
    .first<{ role: string; created_at: number; recovery_rotated_at: number | null }>();
  return json({ user_id: caller.userId, device_id: caller.deviceId, ...u, devices: await deviceCount(env, caller.userId) });
}

/** GET /v1/devices */
export async function listDevices(env: Env, caller: Caller): Promise<Response> {
  const { results } = await env.DB.prepare(
    `SELECT id, name, platform, app_ver, created_at, last_seen_at, revoked_at FROM device
      WHERE user_id = ?1 ORDER BY revoked_at IS NOT NULL, last_seen_at DESC`,
  ).bind(caller.userId).all();
  return json({ devices: results.map((d) => ({ ...d, this: d.id === caller.deviceId })) });
}

/** DELETE /v1/devices/:id: the device's token stops working (reads: within a minute). */
export async function revokeDevice(env: Env, caller: Caller, id: string): Promise<Response> {
  const row = await env.DB.prepare("SELECT token_hash FROM device WHERE id = ?1 AND user_id = ?2 AND revoked_at IS NULL")
    .bind(id, caller.userId).first<{ token_hash: string }>();
  if (!row) throw new HttpError(404, "no_device");
  await env.DB.prepare("UPDATE device SET revoked_at = ?2 WHERE id = ?1").bind(id, now()).run();
  await env.CACHE.delete(`tok:${row.token_hash}`);
  return json({ revoked: id });
}

function requireOwner(caller: Caller) {
  if (caller.role !== "owner") throw new HttpError(403, "owner_only");
}

/** POST /v1/invites {note, days}: owner only. The code is shown once. */
export async function createInvite(env: Env, request: Request, caller: Caller): Promise<Response> {
  requireOwner(caller);
  const body = await readJson<{ note?: unknown; days?: unknown }>(request);
  const code = randomCode(10);
  const t = now();
  const id = crypto.randomUUID();
  const expires = t + (int(body.days, 1, 30, 7) as number) * DAY;
  await env.DB.prepare(
    "INSERT INTO invite (id, code_hash, note, role, created_by, created_at, expires_at) VALUES (?1, ?2, ?3, 'user', ?4, ?5, ?6)",
  ).bind(id, await sha256Hex(code), str(body.note, 80), caller.userId, t, expires).run();
  return json({ id, code: formatInvite(code), expires_at: expires }, 201);
}

/** GET /v1/invites: owner only. */
export async function listInvites(env: Env, caller: Caller): Promise<Response> {
  requireOwner(caller);
  const { results } = await env.DB.prepare(
    "SELECT id, note, created_at, expires_at, used_at, revoked_at FROM invite ORDER BY created_at DESC LIMIT 200",
  ).all<{ id: string; note: string | null; created_at: number; expires_at: number; used_at: number | null; revoked_at: number | null }>();
  const t = now();
  return json({
    invites: results.map((i) => ({
      ...i,
      state: i.used_at ? "used" : i.revoked_at ? "revoked" : i.expires_at <= t ? "expired" : "open",
    })),
  });
}

/** DELETE /v1/invites/:id: owner only. */
export async function revokeInvite(env: Env, caller: Caller, id: string): Promise<Response> {
  requireOwner(caller);
  const r = await env.DB.prepare("UPDATE invite SET revoked_at = ?2 WHERE id = ?1 AND used_at IS NULL AND revoked_at IS NULL")
    .bind(id, now()).run();
  if (!r.meta.changes) throw new HttpError(404, "no_invite");
  return json({ revoked: id });
}

/**
 * DELETE /v1/account {phrase}: the account and every device stop working at
 * once; the daily job removes the rows (in chunks, as D1 advises).
 */
export async function deleteAccount(env: Env, request: Request, caller: Caller): Promise<Response> {
  const body = await readJson<{ phrase?: unknown }>(request);
  const hash = await sha256Hex(normalizePhrase(String(body.phrase ?? "")));
  const t = now();
  const r = await env.DB.prepare("UPDATE user SET deleted_at = ?3 WHERE id = ?1 AND recovery_hash = ?2 AND deleted_at IS NULL")
    .bind(caller.userId, hash, t).run();
  if (!r.meta.changes) throw new HttpError(403, "bad_phrase");
  const { results } = await env.DB.prepare("SELECT token_hash FROM device WHERE user_id = ?1").bind(caller.userId).all<{ token_hash: string }>();
  await env.DB.prepare("UPDATE device SET revoked_at = ?2 WHERE user_id = ?1 AND revoked_at IS NULL").bind(caller.userId, t).run();
  await Promise.all(results.map((d) => env.CACHE.delete(`tok:${d.token_hash}`)));
  return json({ deleted: true }, 202);
}

/** Tables holding a user's rows, purged in this order. */
const USER_TABLES = ["page_span", "daily_stat", "event", "book_position", "book", "pair_code", "device"] as const;

/** Page spans older than this are dropped; their minutes stay in daily_stat. */
export const SPAN_KEEP_MS = 2 * 365 * DAY;

/**
 * Daily job: old codes go, page spans older than two years are compacted
 * away (the daily totals keep their minutes), deleted accounts are purged.
 * Everything a chunk at a time, as D1 advises.
 */
export async function housekeeping(env: Env): Promise<void> {
  const t = now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM pair_code WHERE expires_at < ?1").bind(t - DAY),
    env.DB.prepare("DELETE FROM invite WHERE (used_at IS NULL OR revoked_at IS NOT NULL) AND expires_at < ?1").bind(t - 30 * DAY),
  ]);
  let budget = 40; // queries left in this invocation (50 on the Free plan)
  for (let i = 0; i < 10; i++) {
    budget--;
    const r = await env.DB.prepare("DELETE FROM page_span WHERE rowid IN (SELECT rowid FROM page_span WHERE started_at < ?1 LIMIT 5000)")
      .bind(t - SPAN_KEEP_MS).run();
    if (!r.meta.changes) break;
  }
  const { results } = await env.DB.prepare("SELECT id FROM user WHERE deleted_at IS NOT NULL LIMIT 5").all<{ id: string }>();
  for (const { id } of results) {
    for (const table of USER_TABLES) {
      for (;;) {
        if (budget-- <= 0) return;
        const r = await env.DB.prepare(`DELETE FROM ${table} WHERE rowid IN (SELECT rowid FROM ${table} WHERE user_id = ?1 LIMIT 5000)`)
          .bind(id).run();
        if (!r.meta.changes) break;
      }
    }
    if (budget-- <= 0) return;
    await env.DB.prepare("DELETE FROM user WHERE id = ?1").bind(id).run();
  }
}
