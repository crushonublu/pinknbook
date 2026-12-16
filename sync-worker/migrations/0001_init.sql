-- pntome sync: reading positions and history shared between a user's devices.
-- Every table but `layout` is keyed by user_id; the Worker takes user_id only
-- from the caller's token, never from what a device sends.

CREATE TABLE user (
  id                  TEXT PRIMARY KEY,           -- UUID, no name or email
  role                TEXT NOT NULL DEFAULT 'user', -- 'owner' | 'user'
  recovery_hash       TEXT UNIQUE,                -- SHA-256 of the recovery phrase
  recovery_rotated_at INTEGER,
  invited_by          TEXT,
  created_at          INTEGER NOT NULL,
  deleted_at          INTEGER
);

-- Invite codes: only their hash. Single use, with an expiry. Kept in D1 (not
-- KV) because "single use" needs strong consistency.
CREATE TABLE invite (
  id          TEXT PRIMARY KEY,
  code_hash   TEXT UNIQUE NOT NULL,
  note        TEXT,
  role        TEXT NOT NULL DEFAULT 'user',
  created_by  TEXT,                               -- NULL: created with wrangler (the first owner)
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_by     TEXT,
  used_at     INTEGER,
  revoked_at  INTEGER,
  failures    INTEGER NOT NULL DEFAULT 0
);

-- Pairing codes for adding a device: 10 minutes, single use. In D1 rather
-- than KV: a new KV key can take a minute or more to show up elsewhere.
CREATE TABLE pair_code (
  code_hash  TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL,
  by_device  TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);

CREATE TABLE device (
  id           TEXT PRIMARY KEY,                  -- UUID made by the server
  user_id      TEXT NOT NULL,
  name         TEXT,
  platform     TEXT,
  app_ver      TEXT,
  token_hash   TEXT UNIQUE NOT NULL,
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX device_user ON device(user_id);

-- Every event but page spans, append-only. seq is the sync cursor.
CREATE TABLE event (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,
  id          TEXT UNIQUE NOT NULL,               -- UUID made by the device
  user_id     TEXT NOT NULL,
  device_id   TEXT NOT NULL,
  kind        TEXT NOT NULL,                      -- position | session | manual | estimate | book_event | setting | legacy_day
  book_key    TEXT,
  reading_day INTEGER,                            -- 20261216
  at          INTEGER NOT NULL,                   -- ms since epoch, device clock
  body        TEXT NOT NULL,                      -- the event as JSON
  received_at INTEGER NOT NULL
);
CREATE INDEX event_user_seq ON event(user_id, seq);

-- Latest (by time) and furthest (by fraction) position per book.
CREATE TABLE book_position (
  user_id    TEXT NOT NULL,
  book_key   TEXT NOT NULL,
  latest     TEXT NOT NULL,                       -- JSON {at, loc, frac, cfi, build, device, source, amazon}
  furthest   TEXT NOT NULL,                       -- same shape
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, book_key)
);

CREATE TABLE book (
  id       INTEGER PRIMARY KEY,
  user_id  TEXT NOT NULL,
  book_key TEXT NOT NULL,                         -- 'EBOK:B0…', 'PDOC:328356…', 'local:<sha256>'
  UNIQUE (user_id, book_key)
);

-- Reader layouts (font size, flow, screen…): shared, no personal data.
CREATE TABLE layout (
  id   INTEGER PRIMARY KEY,
  spec TEXT UNIQUE NOT NULL
);

-- One row each time a page was on screen. Compact integer columns.
CREATE TABLE page_span (
  seq         INTEGER PRIMARY KEY AUTOINCREMENT,  -- sync cursor for this table
  id          TEXT UNIQUE NOT NULL,               -- UUID made by the device
  user_id     TEXT NOT NULL,
  device      INTEGER NOT NULL,                   -- device.rowid
  book        INTEGER NOT NULL,                   -- book.id
  session     TEXT,
  reading_day INTEGER NOT NULL,                   -- 20261216, the device's reading day (starts 04:00 local)
  hour        INTEGER NOT NULL,                   -- local hour the span started
  started_at  INTEGER NOT NULL,                   -- ms since epoch
  active_ms   INTEGER NOT NULL,
  loc_start   INTEGER,
  loc_end     INTEGER,
  frac_start  REAL,
  frac_end    REAL,
  section     INTEGER,
  page        INTEGER,
  pages       INTEGER,
  chars       INTEGER,
  entry       INTEGER,                            -- 0 next, 1 prev, 2 jump, 3 open, 4 resume
  reread      INTEGER NOT NULL DEFAULT 0,
  progress    INTEGER NOT NULL DEFAULT 0,         -- Kindle positions this span counts as read forward
  layout      INTEGER,                            -- layout.id
  tz          INTEGER                             -- minutes east of UTC
);
CREATE INDEX page_span_user_seq ON page_span(user_id, seq);

-- Totals per day, kept up to date in the same batch as the rows they sum.
CREATE TABLE daily_stat (
  user_id     TEXT NOT NULL,
  reading_day INTEGER NOT NULL,
  book        INTEGER NOT NULL,
  source      TEXT NOT NULL,                      -- app | kindle | kindle_phone | manual
  device      INTEGER NOT NULL,                   -- device.rowid; 0 for manual entries
  hour        TEXT NOT NULL,                      -- 'h14', or the slot an older row had ('day', 'kindle_est'…)
  seconds     INTEGER NOT NULL DEFAULT 0,
  pages       INTEGER NOT NULL DEFAULT 0,
  positions   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, reading_day, book, source, device, hour)
);
