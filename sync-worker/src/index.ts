import * as auth from "./auth";
import type { Env } from "./env";
import * as stats from "./stats";
import * as sync from "./sync";
import { HttpError, bookKey, json } from "./util";

const API_VERSION = 1;

async function route(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const m = request.method;

  if (m === "GET" && path === "/v1/health") return json({ ok: true, api: API_VERSION });

  // Unauthenticated: each one spends a single-use code, and guesses are rate limited.
  if (m === "POST" && path === "/v1/register") return auth.register(env, request);
  if (m === "POST" && path === "/v1/recover") return auth.recover(env, request);
  if (m === "POST" && path === "/v1/pair/claim") return auth.pairClaim(env, request);

  const writes = m !== "GET";
  const caller = await auth.authenticate(env, request, writes);

  if (m === "POST" && path === "/v1/events") return sync.ingest(env, request, caller);
  if (m === "GET" && path === "/v1/changes") return sync.changes(env, url, caller);
  if (m === "GET" && path === "/v1/positions") return sync.positions(env, caller);
  const pos = /^\/v1\/positions\/(.+)$/.exec(path);
  if (m === "GET" && pos) {
    const key = bookKey(decodeURIComponent(pos[1]));
    if (!key) throw new HttpError(400, "bad_book");
    return sync.positions(env, caller, key);
  }

  if (m === "GET" && path === "/v1/stats/daily") return stats.daily(env, url, caller);
  if (m === "GET" && path === "/v1/stats/hours") return stats.hours(env, url, caller);
  const sb = /^\/v1\/stats\/book\/(.+)$/.exec(path);
  if (m === "GET" && sb) {
    const key = bookKey(decodeURIComponent(sb[1]));
    if (!key) throw new HttpError(400, "bad_book");
    return stats.book(env, caller, key);
  }

  if (m === "GET" && path === "/v1/me") return auth.me(env, caller);
  if (m === "POST" && path === "/v1/recovery/rotate") return auth.rotateRecovery(env, caller);
  if (m === "POST" && path === "/v1/pair/start") return auth.pairStart(env, caller);
  if (m === "GET" && path === "/v1/devices") return auth.listDevices(env, caller);
  const dev = /^\/v1\/devices\/([0-9a-f-]{36})$/.exec(path);
  if (m === "DELETE" && dev) return auth.revokeDevice(env, caller, dev[1]);
  if (m === "POST" && path === "/v1/invites") return auth.createInvite(env, request, caller);
  if (m === "GET" && path === "/v1/invites") return auth.listInvites(env, caller);
  const inv = /^\/v1\/invites\/([0-9a-f-]{36})$/.exec(path);
  if (m === "DELETE" && inv) return auth.revokeInvite(env, caller, inv[1]);
  if (m === "DELETE" && path === "/v1/account") return auth.deleteAccount(env, request, caller);

  throw new HttpError(404, "not_found");
}

export default {
  async fetch(request, env): Promise<Response> {
    try {
      return await route(request, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.code }, e.status);
      console.error("[sync]", e);
      return json({ error: "server_error" }, 500);
    }
  },
  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(auth.housekeeping(env));
  },
} satisfies ExportedHandler<Env>;
