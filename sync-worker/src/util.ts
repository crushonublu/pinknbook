import { WORDS } from "./words";

/** An error the client sees as `{error}` with an HTTP status. */
export class HttpError extends Error {
  constructor(public status: number, public code: string, message?: string) {
    super(message ?? code);
  }
}

export function json(data: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

/** Largest request body the Worker reads (a full batch of events is far smaller). */
export const MAX_BODY = 256 * 1024;

export async function readJson<T>(request: Request): Promise<T> {
  const len = Number(request.headers.get("content-length") ?? 0);
  if (len > MAX_BODY) throw new HttpError(413, "too_large");
  const text = await request.text();
  if (text.length > MAX_BODY) throw new HttpError(413, "too_large");
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, "bad_json");
  }
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Letters and digits that are hard to mix up when typed: no 0/O, 1/I/L. */
export const CODE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";

/** `n` characters from CODE_ALPHABET, without modulo bias. */
export function randomCode(n: number): string {
  const out: string[] = [];
  while (out.length < n) {
    for (const b of crypto.getRandomValues(new Uint8Array(n * 2))) {
      // 31 symbols: accept bytes below 248 (8 × 31) so every symbol is equally likely.
      if (b < 248 && out.length < n) out.push(CODE_ALPHABET[b % 31]);
    }
  }
  return out.join("");
}

/** Typed codes compare without spaces, dashes or case. */
export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^0-9A-Z]/g, "");
}

/** Invite code shown as `XXXX-XXXX-XX`. */
export function formatInvite(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}`;
}

/** Twelve words from the 256-word list: 96 random bits. */
export function randomPhrase(words = 12): string {
  const bytes = crypto.getRandomValues(new Uint8Array(words));
  return [...bytes].map((b) => WORDS[b]).join(" ");
}

export function normalizePhrase(phrase: string): string {
  return phrase.toLowerCase().split(/[^a-z]+/).filter(Boolean).join(" ");
}

export const now = () => Date.now();

/** A positive integer, or `fallback` when the value is missing or out of range. */
export function int(v: unknown, min: number, max: number, fallback: number | null = null): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return fallback;
  const n = Math.round(v);
  return n < min || n > max ? fallback : n;
}

export function num(v: unknown, min: number, max: number): number | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  return v < min || v > max ? null : v;
}

export function str(v: unknown, max: number): string | null {
  return typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function uuid(v: unknown): string | null {
  return typeof v === "string" && UUID.test(v) ? v.toLowerCase() : null;
}

/** `20261216` from `2026-12-16` or the number itself. */
export function readingDay(v: unknown): number | null {
  if (typeof v === "number") return int(v, 20000101, 21001231);
  if (typeof v === "string" && /^\d{4}-?\d{2}-?\d{2}$/.test(v)) return int(Number(v.replaceAll("-", "")), 20000101, 21001231);
  return null;
}

/**
 * Book keys are the app's own library keys: an Amazon ASIN (`B0…`, a 32-hex
 * personal document id), `local-…`, `paper:<slug>` (any letters, e.g.
 * `paper:sách-giấy`), `kindle:app`. No whitespace, control characters or slashes.
 */
export function bookKey(v: unknown): string | null {
  return typeof v === "string" && /^[^\s\u0000-\u001f/\\]{1,120}$/u.test(v) ? v : null;
}
