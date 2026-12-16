export interface Env {
  DB: D1Database;
  /** Pairing codes and the token cache (read-mostly, written rarely). */
  CACHE: KVNamespace;
  /** Unauthenticated endpoints, keyed by IP. Optional so local tools run without it. */
  GUESS_LIMIT?: RateLimit;
  /** Authenticated endpoints, keyed by user id. */
  USER_LIMIT?: RateLimit;
}

/** Who is calling, taken from the bearer token. */
export interface Caller {
  userId: string;
  role: "owner" | "user";
  deviceId: string;
  /** device.rowid, the compact id page spans and daily totals use. */
  deviceNum: number;
}
