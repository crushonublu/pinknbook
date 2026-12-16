//! Sync between a user's devices through the pntome sync Worker
//! (Cloudflare Workers + D1; see `sync-worker/` and
//! docs/ba-dong-bo-doc-cloudflare.md).
//!
//! Optional: without an account the app works as before. With one:
//! - everything worth sharing goes into `sync_outbox` first (page spans and
//!   positions from the reader, Kindle estimates, time in the phone's Kindle
//!   app, manual entries, goals), and is sent in batches of up to 100 about
//!   once a minute, or at once when the reader is left;
//! - what the user's *other* devices sent comes back into `remote_log` (the
//!   same shape as `reading_log`, which `stats::read_log` merges in) and
//!   `cloud_position` (latest and furthest place per book).
//!
//! Amazon is untouched: the reader still pushes its place to Kindle.

use std::time::Duration as StdDuration;

use chrono::{Local, Utc};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::db::Db;
use crate::stats::{set_setting, setting};

pub const DEFAULT_URL: &str = "https://pntome-sync.pnote-sync.workers.dev";
const TOKEN_SECRET: &str = "pntome-sync-token";
const BATCH: usize = 100;
/// Sent rows that the server refused as malformed are dropped after this many tries.
const MAX_TRIES: i64 = 5;

pub const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS sync_outbox (
    id         TEXT PRIMARY KEY,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    tries      INTEGER NOT NULL DEFAULT 0,
    last_error TEXT
);
-- Reading the user's other devices sent, shaped like reading_log.
CREATE TABLE IF NOT EXISTS remote_log (
    id        TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    day       TEXT NOT NULL,
    asin      TEXT NOT NULL,
    source    TEXT NOT NULL,
    slot      TEXT NOT NULL,
    seconds   INTEGER NOT NULL DEFAULT 0,
    positions INTEGER NOT NULL DEFAULT 0,
    at        INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS remote_log_book ON remote_log(asin, source, at);
-- Latest (by time) and furthest place per book, across devices.
CREATE TABLE IF NOT EXISTS cloud_position (
    asin          TEXT PRIMARY KEY,
    latest_frac   REAL,
    latest_cfi    TEXT,
    latest_at     INTEGER,
    latest_device TEXT,
    furthest_frac REAL
);
-- The account's devices (names for 'read on PC at 14:32'); `mine` marks
-- every id this installation has had, whose data is already here.
CREATE TABLE IF NOT EXISTS sync_device (
    id       TEXT PRIMARY KEY,
    name     TEXT,
    platform TEXT,
    mine     INTEGER NOT NULL DEFAULT 0
);
";

/// One push or pull at a time.
static NET: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

// ---- Config --------------------------------------------------------------------

#[derive(Clone)]
struct Conf {
    url: String,
    token: String,
    device: String,
}

fn url(db: &Db) -> String {
    setting(db, "sync_url").unwrap_or_else(|| DEFAULT_URL.to_string())
}

#[cfg(not(test))]
fn token_get(_db: &Db) -> Option<String> {
    crate::creds::secret_get(TOKEN_SECRET).ok().flatten()
}
#[cfg(not(test))]
fn token_put(_db: &Db, token: &str) -> Result<(), String> {
    crate::creds::secret_put(TOKEN_SECRET, token)
}
#[cfg(not(test))]
fn token_remove(_db: &Db) -> Result<(), String> {
    crate::creds::secret_remove(TOKEN_SECRET)
}
// Tests keep the token in the test database, never in the real keyring.
#[cfg(test)]
fn token_get(db: &Db) -> Option<String> {
    setting(db, "test_token").filter(|t| !t.is_empty())
}
#[cfg(test)]
fn token_put(db: &Db, token: &str) -> Result<(), String> {
    set_setting(db, "test_token", token)
}
#[cfg(test)]
fn token_remove(db: &Db) -> Result<(), String> {
    set_setting(db, "test_token", "")
}

/// Sync is on: a device id and its token.
fn conf(db: &Db) -> Option<Conf> {
    let device = setting(db, "sync_device")?;
    let token = token_get(db)?;
    Some(Conf { url: url(db), token, device })
}

/// Cheap check used by hooks that run often (no keyring access).
pub(crate) fn on(db: &Db) -> bool {
    setting(db, "sync_device").is_some()
}

/// A stable id for this installation, kept across turning sync off and on.
fn install_id(db: &Db) -> String {
    if let Some(id) = setting(db, "install_id") {
        return id;
    }
    let id = new_uuid();
    let _ = set_setting(db, "install_id", &id);
    id
}

pub(crate) fn new_uuid() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    fmt_uuid(&b)
}

/// The same id every time for the same `seed` (sent twice, counted once).
pub(crate) fn uuid_from(seed: &str) -> String {
    let h = Sha256::digest(seed.as_bytes());
    let mut b = [0u8; 16];
    b.copy_from_slice(&h[..16]);
    b[6] = (b[6] & 0x0f) | 0x50;
    b[8] = (b[8] & 0x3f) | 0x80;
    fmt_uuid(&b)
}

fn fmt_uuid(b: &[u8; 16]) -> String {
    let h = hex::encode(b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

fn now_ms() -> i64 {
    Utc::now().timestamp_millis()
}

// ---- Outbox ----------------------------------------------------------------------

/// Queue events (each with `id` and `kind`) to send. Does nothing while sync is off.
pub(crate) fn enqueue(db: &Db, events: &[Value]) {
    if events.is_empty() || !on(db) {
        return;
    }
    let conn = db.0.lock().unwrap();
    let t = now_ms();
    for e in events {
        let Some(id) = e.get("id").and_then(Value::as_str) else { continue };
        let _ = conn.execute(
            "INSERT INTO sync_outbox (id, body, created_at) VALUES (?1, ?2, ?3) ON CONFLICT(id) DO NOTHING",
            rusqlite::params![id, e.to_string(), t],
        );
    }
}

/// An event with a fresh id, stamped now.
pub(crate) fn event(kind: &str, fields: Value) -> Value {
    let mut e = json!({ "id": new_uuid(), "kind": kind, "at": now_ms() });
    if let (Some(m), Value::Object(f)) = (e.as_object_mut(), fields) {
        m.extend(f);
    }
    e
}

/// From the reader: page spans and positions.
#[tauri::command]
pub fn sync_enqueue(db: State<Db>, events: Vec<Value>) -> Result<(), String> {
    let ok: Vec<Value> = events
        .into_iter()
        .filter(|e| e.get("id").and_then(Value::as_str).is_some() && e.get("kind").and_then(Value::as_str).is_some())
        .collect();
    enqueue(&db, &ok);
    Ok(())
}

// ---- HTTP -------------------------------------------------------------------------

#[derive(Debug)]
struct ApiError {
    status: u16,
    code: String,
}

impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.code)
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(StdDuration::from_secs(25))
        .connect_timeout(StdDuration::from_secs(8))
        .build()
        .unwrap_or_default()
}

async fn api(base: &str, token: Option<(&str, &str)>, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value, ApiError> {
    let mut req = client().request(method, format!("{base}{path}"));
    if let Some((token, device)) = token {
        req = req.bearer_auth(token).header("x-device-id", device);
    }
    if let Some(b) = body {
        req = req.json(&b);
    }
    let res = req.send().await.map_err(|_| ApiError { status: 0, code: "offline".into() })?;
    let status = res.status().as_u16();
    let v: Value = res.json().await.unwrap_or(Value::Null);
    if status >= 400 {
        let code = v.get("error").and_then(Value::as_str).unwrap_or("server_error").to_string();
        return Err(ApiError { status, code });
    }
    Ok(v)
}

async fn call(c: &Conf, method: reqwest::Method, path: &str, body: Option<Value>) -> Result<Value, ApiError> {
    api(&c.url, Some((&c.token, &c.device)), method, path, body).await
}

fn note_error(db: &Db, e: &ApiError) {
    let _ = set_setting(db, "sync_error", &e.code);
}

// ---- Push --------------------------------------------------------------------------

/// Send the outbox in batches. A batch the server refuses as malformed is
/// retried one event at a time, so one bad event cannot block the rest.
async fn push(app: &AppHandle) -> Result<usize, String> {
    let db: State<Db> = app.state();
    push_db(&db).await
}

async fn push_db(db: &Db) -> Result<usize, String> {
    let Some(c) = conf(db) else { return Ok(0) };
    let mut sent = 0;
    for _ in 0..20 {
        let rows: Vec<(String, String)> = {
            let conn = db.0.lock().unwrap();
            let mut st = conn
                .prepare("SELECT id, body FROM sync_outbox ORDER BY created_at, rowid LIMIT ?1")
                .map_err(|e| e.to_string())?;
            let it = st
                .query_map([BATCH as i64], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| e.to_string())?;
            it.flatten().collect()
        };
        if rows.is_empty() {
            break;
        }
        let events: Vec<Value> = rows.iter().filter_map(|(_, b)| serde_json::from_str(b).ok()).collect();
        match call(&c, reqwest::Method::POST, "/v1/events", Some(json!({ "events": events }))).await {
            Ok(_) => {
                remove(&db, rows.iter().map(|(id, _)| id.as_str()));
                sent += rows.len();
            }
            Err(e) if e.status == 400 || e.status == 413 => {
                for (id, body) in &rows {
                    let one: Value = serde_json::from_str(body).unwrap_or(Value::Null);
                    match call(&c, reqwest::Method::POST, "/v1/events", Some(json!({ "events": [one] }))).await {
                        Ok(_) => {
                            remove(&db, [id.as_str()]);
                            sent += 1;
                        }
                        Err(e) if e.status == 400 || e.status == 413 => failed(&db, id, &e.code),
                        Err(e) => {
                            note_error(&db, &e);
                            return Err(e.code);
                        }
                    }
                }
            }
            Err(e) => {
                note_error(&db, &e);
                return Err(e.code);
            }
        }
    }
    let _ = set_setting(&db, "sync_last_push", &now_ms().to_string());
    let _ = set_setting(&db, "sync_error", "");
    Ok(sent)
}

fn remove<'a>(db: &Db, ids: impl IntoIterator<Item = &'a str>) {
    let conn = db.0.lock().unwrap();
    for id in ids {
        let _ = conn.execute("DELETE FROM sync_outbox WHERE id = ?1", [id]);
    }
}

fn failed(db: &Db, id: &str, code: &str) {
    let conn = db.0.lock().unwrap();
    let _ = conn.execute(
        "UPDATE sync_outbox SET tries = tries + 1, last_error = ?2 WHERE id = ?1",
        rusqlite::params![id, code],
    );
    let _ = conn.execute("DELETE FROM sync_outbox WHERE id = ?1 AND tries >= ?2", rusqlite::params![id, MAX_TRIES]);
}

/// Send what is waiting now (the reader calls this when it is left).
#[tauri::command]
pub async fn sync_flush(app: AppHandle) -> Result<usize, String> {
    let _guard = NET.lock().await;
    push(&app).await
}

/// Every minute while the app runs: send the outbox.
pub fn start(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            tokio::time::sleep(StdDuration::from_secs(60)).await;
            let pending = {
                let db: State<Db> = app.state();
                on(&db) && db.0.lock().unwrap().query_row("SELECT EXISTS (SELECT 1 FROM sync_outbox)", [], |r| r.get::<_, bool>(0)).unwrap_or(false)
            };
            if pending {
                let _guard = NET.lock().await;
                let _ = push(&app).await;
            }
        }
    });
}

// ---- Pull --------------------------------------------------------------------------

fn day_str(v: &Value) -> Option<String> {
    let n = v.as_i64()?;
    Some(format!("{:04}-{:02}-{:02}", n / 10000, n / 100 % 100, n % 100))
}

fn mine(db: &Db) -> std::collections::HashSet<String> {
    let conn = db.0.lock().unwrap();
    let mut st = conn.prepare("SELECT id FROM sync_device WHERE mine = 1").unwrap();
    let ids = st.query_map([], |r| r.get::<_, String>(0)).unwrap().flatten().collect();
    ids
}

#[derive(serde::Serialize, Default)]
pub struct PullResult {
    /// Rows of reading time from other devices that arrived.
    pub rows: usize,
    pub positions: bool,
}

/// Store one change from another device. Returns whether reading time changed.
fn store_remote(conn: &rusqlite::Connection, device: &str, kind: &str, body: &Value) -> bool {
    let s = |k: &str| body.get(k).and_then(Value::as_str).map(str::to_string);
    let i = |k: &str| body.get(k).and_then(Value::as_i64).unwrap_or(0);
    let (Some(id), Some(asin)) = (s("id"), s("book_key")) else { return false };
    let Some(day) = body.get("reading_day").and_then(|v| day_str(v).or_else(|| v.as_str().map(str::to_string))) else { return false };
    let at = i("at");
    let row = |source: &str, slot: &str, seconds: i64, positions: i64, id: &str| {
        conn.execute(
            "INSERT INTO remote_log (id, device_id, day, asin, source, slot, seconds, positions, at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
             ON CONFLICT(id) DO UPDATE SET seconds = excluded.seconds, positions = excluded.positions, at = excluded.at
             WHERE excluded.at > remote_log.at",
            rusqlite::params![id, device, day, asin, source, slot, seconds, positions, at],
        )
        .map(|n| n > 0)
        .unwrap_or(false)
    };
    match kind {
        "estimate" => row("kindle", &s("slot").unwrap_or_else(|| "kindle_est".into()), i("seconds"), i("positions"), &id),
        "legacy_day" => {
            let source = s("source").unwrap_or_default();
            if !["app", "kindle", "kindle_app", "manual"].contains(&source.as_str()) {
                return false;
            }
            if let Some(title) = s("title") {
                let _ = conn.execute("INSERT OR IGNORE INTO paper_book (asin, title) VALUES (?1, ?2)", rusqlite::params![asin, title]);
            }
            row(&source, &s("slot").unwrap_or_else(|| "day".into()), i("seconds"), i("positions"), &id)
        }
        "manual" => {
            // Absolute minutes for a day and book; the newest entry wins.
            if let Some(title) = s("title") {
                let _ = conn.execute("INSERT OR IGNORE INTO paper_book (asin, title) VALUES (?1, ?2)", rusqlite::params![asin, title]);
            }
            let secs = if body.get("deleted").and_then(Value::as_bool) == Some(true) { 0 } else { i("minutes") * 60 };
            row("manual", "manual", secs, 0, &format!("manual:{day}:{asin}"))
        }
        _ => false,
    }
}

/// A setting another device changed (goals…), applied when newer than ours.
fn apply_setting(db: &Db, body: &Value) {
    const SHARED: [&str; 3] = ["goal_minutes", "goal_books_year", "kindle_estimates"];
    let (Some(key), Some(value), Some(at)) = (
        body.get("key").and_then(Value::as_str),
        body.get("value").and_then(Value::as_str),
        body.get("at").and_then(Value::as_i64),
    ) else {
        return;
    };
    if !SHARED.contains(&key) {
        return;
    }
    let mark = format!("sync_at:{key}");
    if setting(db, &mark).and_then(|v| v.parse::<i64>().ok()).is_some_and(|t| t >= at) {
        return;
    }
    let _ = set_setting(db, key, value);
    let _ = set_setting(db, &mark, &at.to_string());
}

async fn pull(app: &AppHandle) -> Result<PullResult, String> {
    let db: State<Db> = app.state();
    let out = pull_db(&db).await?;
    if out.positions {
        let _ = app.emit("library-changed", ());
    }
    Ok(out)
}

async fn pull_db(db: &Db) -> Result<PullResult, String> {
    let Some(c) = conf(db) else { return Ok(PullResult::default()) };
    let mine = mine(&db);
    let mut out = PullResult::default();
    let mut unknown_device = false;
    for _ in 0..20 {
        let ev = setting(&db, "sync_events_after").unwrap_or_else(|| "0".into());
        let sp = setting(&db, "sync_spans_after").unwrap_or_else(|| "0".into());
        let v = call(&c, reqwest::Method::GET, &format!("/v1/changes?events_after={ev}&spans_after={sp}&limit=500"), None)
            .await
            .map_err(|e| {
                note_error(&db, &e);
                e.code
            })?;
        {
            let conn = db.0.lock().unwrap();
            let known: std::collections::HashSet<String> = {
                let mut st = conn.prepare("SELECT id FROM sync_device").unwrap();
                let ids = st.query_map([], |r| r.get::<_, String>(0)).unwrap().flatten().collect();
                ids
            };
            for s in v["spans"].as_array().into_iter().flatten() {
                let device = s["device_id"].as_str().unwrap_or("");
                if mine.contains(device) {
                    continue;
                }
                unknown_device |= !known.contains(device);
                let (Some(id), Some(asin), Some(day)) = (s["id"].as_str(), s["book_key"].as_str(), day_str(&s["reading_day"])) else { continue };
                let slot = format!("h{:02}", s["hour"].as_i64().unwrap_or(0));
                let secs = (s["active_ms"].as_i64().unwrap_or(0) + 500) / 1000;
                let n = conn
                    .execute(
                        "INSERT INTO remote_log (id, device_id, day, asin, source, slot, seconds, positions, at)
                         VALUES (?1, ?2, ?3, ?4, 'app', ?5, ?6, ?7, ?8) ON CONFLICT(id) DO NOTHING",
                        rusqlite::params![id, device, day, asin, slot, secs, s["progress"].as_i64().unwrap_or(0), s["started_at"].as_i64().unwrap_or(0)],
                    )
                    .unwrap_or(0);
                out.rows += n;
            }
            for e in v["events"].as_array().into_iter().flatten() {
                let device = e["device_id"].as_str().unwrap_or("");
                let kind = e["kind"].as_str().unwrap_or("");
                if kind == "position" {
                    out.positions = true;
                }
                if mine.contains(device) {
                    continue;
                }
                unknown_device |= !known.contains(device);
                if kind == "setting" {
                    continue; // applied below, outside the lock
                }
                if store_remote(&conn, device, kind, &e["body"]) {
                    out.rows += 1;
                }
            }
        }
        for e in v["events"].as_array().into_iter().flatten() {
            if e["kind"] == "setting" && !mine.contains(e["device_id"].as_str().unwrap_or("")) {
                apply_setting(&db, &e["body"]);
            }
        }
        let _ = set_setting(&db, "sync_events_after", &v["events_after"].to_string());
        let _ = set_setting(&db, "sync_spans_after", &v["spans_after"].to_string());
        if v["more"] != Value::Bool(true) {
            break;
        }
    }
    if out.positions || setting(&db, "sync_positions_at").is_none() {
        refresh_positions(&db, &c).await?;
        out.positions = true;
    }
    if unknown_device {
        let _ = refresh_devices(&db, &c).await;
    }
    let _ = set_setting(db, "sync_last_pull", &now_ms().to_string());
    let _ = set_setting(db, "sync_error", "");
    Ok(out)
}

async fn refresh_positions(db: &Db, c: &Conf) -> Result<(), String> {
    let v = call(c, reqwest::Method::GET, "/v1/positions", None).await.map_err(|e| e.code)?;
    let conn = db.0.lock().unwrap();
    let _ = conn.execute("DELETE FROM cloud_position", []);
    for p in v["positions"].as_array().into_iter().flatten() {
        let _ = conn.execute(
            "INSERT INTO cloud_position (asin, latest_frac, latest_cfi, latest_at, latest_device, furthest_frac)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            rusqlite::params![
                p["book_key"].as_str(),
                p["latest"]["frac"].as_f64(),
                p["latest"]["cfi"].as_str(),
                p["latest"]["at"].as_i64(),
                p["latest"]["device"].as_str(),
                p["furthest"]["frac"].as_f64(),
            ],
        );
    }
    drop(conn);
    let _ = set_setting(db, "sync_positions_at", &now_ms().to_string());
    Ok(())
}

async fn refresh_devices(db: &Db, c: &Conf) -> Result<Value, String> {
    let v = call(c, reqwest::Method::GET, "/v1/devices", None).await.map_err(|e| e.code)?;
    let conn = db.0.lock().unwrap();
    for d in v["devices"].as_array().into_iter().flatten() {
        let _ = conn.execute(
            "INSERT INTO sync_device (id, name, platform) VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, platform = excluded.platform",
            rusqlite::params![d["id"].as_str(), d["name"].as_str(), d["platform"].as_str()],
        );
    }
    Ok(v)
}

/// Bring in what the other devices sent (the app calls this about once a
/// minute while it is on screen), after sending what is waiting here.
#[tauri::command]
pub async fn sync_pull(app: AppHandle) -> Result<PullResult, String> {
    let _guard = NET.lock().await;
    let _ = push(&app).await;
    pull(&app).await
}

// ---- Joining and leaving ------------------------------------------------------------

#[derive(serde::Serialize)]
pub struct Joined {
    pub user_id: String,
    pub device_id: String,
    pub role: String,
    /// Only when a new account was made, or the phrase was renewed.
    pub recovery: Option<String>,
}

fn device_body(name: &str) -> Value {
    let platform = if cfg!(target_os = "android") { "android" } else if cfg!(windows) { "windows" } else { std::env::consts::OS };
    json!({ "name": name.trim().chars().take(60).collect::<String>(), "platform": platform, "app_ver": env!("CARGO_PKG_VERSION") })
}

/// Keep the new token and ids, then queue this device's history (once per
/// installation: the ids are stable, so a second upload changes nothing).
fn joined(db: &Db, v: &Value) -> Result<Joined, String> {
    let s = |k: &str| v[k].as_str().map(str::to_string).ok_or_else(|| format!("missing {k}"));
    let (token, user, device, role) = (s("token")?, s("user_id")?, s("device_id")?, s("role")?);
    token_put(db, &token)?;
    if setting(db, "sync_user").as_deref() != Some(user.as_str()) {
        // Another account than before on this installation: start the cursors over.
        let conn = db.0.lock().unwrap();
        let _ = conn.execute_batch("DELETE FROM remote_log; DELETE FROM cloud_position; DELETE FROM sync_device;");
        drop(conn);
        for k in ["sync_events_after", "sync_spans_after", "sync_positions_at"] {
            let _ = set_setting(db, k, "0");
        }
    }
    set_setting(db, "sync_user", &user)?;
    set_setting(db, "sync_device", &device)?;
    set_setting(db, "sync_role", &role)?;
    set_setting(db, "sync_error", "")?;
    {
        let conn = db.0.lock().unwrap();
        let _ = conn.execute(
            "INSERT INTO sync_device (id, mine) VALUES (?1, 1) ON CONFLICT(id) DO UPDATE SET mine = 1",
            [&device],
        );
    }
    queue_history(db, &user);
    Ok(Joined { user_id: user, device_id: device, role, recovery: v["recovery"].as_str().map(str::to_string) })
}

/// This device's reading log so far, as one `legacy_day` event per row —
/// once per account: after joining, the reader sends page spans instead, so
/// joining again (recovery, pairing anew) must not send those days twice.
fn queue_history(db: &Db, user: &str) {
    let done = format!("sync_history:{user}");
    if setting(db, &done).is_some() {
        return;
    }
    let _ = set_setting(db, &done, &now_ms().to_string());
    let install = install_id(db);
    let rows: Vec<(String, String, String, String, i64, i64, Option<String>)> = {
        let conn = db.0.lock().unwrap();
        let Ok(mut st) = conn.prepare(
            "SELECT l.day, l.asin, l.source, l.slot, l.seconds, l.positions, p.title
               FROM reading_log l LEFT JOIN paper_book p ON p.asin = l.asin
              WHERE l.seconds > 0",
        ) else {
            return;
        };
        let it = st.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?)));
        match it {
            Ok(it) => it.flatten().collect(),
            Err(_) => return,
        }
    };
    let t = now_ms();
    let events: Vec<Value> = rows
        .into_iter()
        .map(|(day, asin, source, slot, seconds, positions, title)| {
            json!({
                "id": uuid_from(&format!("legacy|{install}|{day}|{asin}|{source}|{slot}")),
                "kind": "legacy_day", "at": t, "book_key": asin, "reading_day": day,
                "source": source, "slot": slot, "seconds": seconds, "positions": positions, "title": title,
            })
        })
        .collect();
    enqueue(db, &events);
}

#[tauri::command]
pub async fn sync_register(app: AppHandle, invite: String, device_name: String) -> Result<Joined, String> {
    let db: State<Db> = app.state();
    let v = api(&url(&db), None, reqwest::Method::POST, "/v1/register", Some(json!({ "invite": invite, "device": device_body(&device_name) })))
        .await
        .map_err(|e| e.code)?;
    let j = joined(&db, &v)?;
    after_join(app);
    Ok(j)
}

#[tauri::command]
pub async fn sync_recover(app: AppHandle, phrase: String, device_name: String, revoke_others: bool) -> Result<Joined, String> {
    let db: State<Db> = app.state();
    let v = api(
        &url(&db),
        None,
        reqwest::Method::POST,
        "/v1/recover",
        Some(json!({ "phrase": phrase, "device": device_body(&device_name), "revoke_others": revoke_others })),
    )
    .await
    .map_err(|e| e.code)?;
    let j = joined(&db, &v)?;
    after_join(app);
    Ok(j)
}

#[tauri::command]
pub async fn sync_pair_claim(app: AppHandle, code: String, device_name: String) -> Result<Joined, String> {
    let db: State<Db> = app.state();
    let v = api(&url(&db), None, reqwest::Method::POST, "/v1/pair/claim", Some(json!({ "code": code, "device": device_body(&device_name) })))
        .await
        .map_err(|e| e.code)?;
    let j = joined(&db, &v)?;
    after_join(app);
    Ok(j)
}

/// Right after joining: send the history and bring in the other devices'.
fn after_join(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let _guard = NET.lock().await;
        let _ = push(&app).await;
        let _ = pull(&app).await;
        let _ = app.emit("sync-changed", ());
    });
}

/// Stop syncing on this device. `forget` also signs the device out on the
/// server (its token stops working); otherwise only this copy forgets it.
#[tauri::command]
pub async fn sync_leave(app: AppHandle, forget: bool) -> Result<(), String> {
    let db: State<Db> = app.state();
    if forget {
        if let Some(c) = conf(&db) {
            let _ = call(&c, reqwest::Method::DELETE, &format!("/v1/devices/{}", c.device), None).await;
        }
    }
    token_remove(&db)?;
    let conn = db.0.lock().unwrap();
    let _ = conn.execute(
        "DELETE FROM app_setting WHERE key IN ('sync_device', 'sync_role', 'sync_error', 'sync_last_push', 'sync_last_pull')",
        [],
    );
    let _ = conn.execute("DELETE FROM sync_outbox", []);
    Ok(())
}

// ---- Account screen ------------------------------------------------------------------

#[derive(serde::Serialize)]
pub struct Status {
    pub on: bool,
    pub user_id: Option<String>,
    pub device_id: Option<String>,
    pub role: Option<String>,
    pub pending: i64,
    pub last_push: Option<i64>,
    pub last_pull: Option<i64>,
    pub error: Option<String>,
    pub url: String,
}

#[tauri::command]
pub fn sync_status(db: State<Db>) -> Status {
    let n = |k: &str| setting(&db, k).and_then(|v| v.parse().ok());
    let pending = db.0.lock().unwrap().query_row("SELECT COUNT(*) FROM sync_outbox", [], |r| r.get(0)).unwrap_or(0);
    Status {
        on: conf(&db).is_some(),
        user_id: setting(&db, "sync_user"),
        device_id: setting(&db, "sync_device"),
        role: setting(&db, "sync_role"),
        pending,
        last_push: n("sync_last_push"),
        last_pull: n("sync_last_pull"),
        error: setting(&db, "sync_error").filter(|e| !e.is_empty()),
        url: url(&db),
    }
}

async fn with_conf(app: &AppHandle) -> Result<Conf, String> {
    let db: State<Db> = app.state();
    conf(&db).ok_or_else(|| "sync_off".to_string())
}

#[tauri::command]
pub async fn sync_devices(app: AppHandle) -> Result<Value, String> {
    let c = with_conf(&app).await?;
    let db: State<Db> = app.state();
    refresh_devices(&db, &c).await
}

#[tauri::command]
pub async fn sync_revoke_device(app: AppHandle, id: String) -> Result<(), String> {
    let c = with_conf(&app).await?;
    call(&c, reqwest::Method::DELETE, &format!("/v1/devices/{id}"), None).await.map_err(|e| e.code)?;
    Ok(())
}

#[tauri::command]
pub async fn sync_pair_start(app: AppHandle) -> Result<Value, String> {
    let c = with_conf(&app).await?;
    call(&c, reqwest::Method::POST, "/v1/pair/start", None).await.map_err(|e| e.code)
}

#[tauri::command]
pub async fn sync_rotate_recovery(app: AppHandle) -> Result<String, String> {
    let c = with_conf(&app).await?;
    let v = call(&c, reqwest::Method::POST, "/v1/recovery/rotate", None).await.map_err(|e| e.code)?;
    v["recovery"].as_str().map(str::to_string).ok_or_else(|| "server_error".into())
}

#[tauri::command]
pub async fn sync_invites(app: AppHandle) -> Result<Value, String> {
    let c = with_conf(&app).await?;
    call(&c, reqwest::Method::GET, "/v1/invites", None).await.map_err(|e| e.code)
}

#[tauri::command]
pub async fn sync_create_invite(app: AppHandle, note: Option<String>, days: Option<i64>) -> Result<Value, String> {
    let c = with_conf(&app).await?;
    call(&c, reqwest::Method::POST, "/v1/invites", Some(json!({ "note": note, "days": days }))).await.map_err(|e| e.code)
}

#[tauri::command]
pub async fn sync_revoke_invite(app: AppHandle, id: String) -> Result<(), String> {
    let c = with_conf(&app).await?;
    call(&c, reqwest::Method::DELETE, &format!("/v1/invites/{id}"), None).await.map_err(|e| e.code)?;
    Ok(())
}

/// Everything the server holds for this account, written as JSON to `path`.
#[tauri::command]
pub async fn sync_export(app: AppHandle, path: String) -> Result<usize, String> {
    let c = with_conf(&app).await?;
    let me = call(&c, reqwest::Method::GET, "/v1/me", None).await.map_err(|e| e.code)?;
    let devices = call(&c, reqwest::Method::GET, "/v1/devices", None).await.map_err(|e| e.code)?;
    let positions = call(&c, reqwest::Method::GET, "/v1/positions", None).await.map_err(|e| e.code)?;
    let (mut events, mut spans) = (vec![], vec![]);
    let (mut ev, mut sp) = (Value::from(0), Value::from(0));
    for _ in 0..1000 {
        let v = call(&c, reqwest::Method::GET, &format!("/v1/changes?events_after={ev}&spans_after={sp}&limit=2000"), None)
            .await
            .map_err(|e| e.code)?;
        events.extend(v["events"].as_array().cloned().unwrap_or_default());
        spans.extend(v["spans"].as_array().cloned().unwrap_or_default());
        ev = v["events_after"].clone();
        sp = v["spans_after"].clone();
        if v["more"] != Value::Bool(true) {
            break;
        }
    }
    let n = events.len() + spans.len();
    let doc = json!({
        "exported_at": Local::now().to_rfc3339(), "account": me, "devices": devices["devices"],
        "positions": positions["positions"], "events": events, "page_spans": spans,
    });
    std::fs::write(&path, serde_json::to_vec_pretty(&doc).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    Ok(n)
}

/// Delete the account and everything on the server (needs the recovery
/// phrase). The data on this device stays.
#[tauri::command]
pub async fn sync_delete_account(app: AppHandle, phrase: String) -> Result<(), String> {
    let c = with_conf(&app).await?;
    call(&c, reqwest::Method::DELETE, "/v1/account", Some(json!({ "phrase": phrase }))).await.map_err(|e| e.code)?;
    let db: State<Db> = app.state();
    {
        let conn = db.0.lock().unwrap();
        let _ = conn.execute_batch("DELETE FROM remote_log; DELETE FROM cloud_position; DELETE FROM sync_device;");
    }
    let _ = set_setting(&db, "sync_user", "");
    sync_leave(app, false).await
}

// ---- Reader ---------------------------------------------------------------------------

#[derive(serde::Serialize)]
pub struct CloudPlace {
    pub frac: f64,
    pub cfi: Option<String>,
    pub at: i64,
    pub device: Option<String>,
    pub device_name: Option<String>,
}

/// Where another device last was in a book, when that is newer than this
/// device's own place. Asks the server (2 s at most), else uses the last pull.
#[tauri::command]
pub async fn sync_newer_place(app: AppHandle, asin: String) -> Result<Option<CloudPlace>, String> {
    let db: State<Db> = app.state();
    let Some(c) = conf(&db) else { return Ok(None) };
    let path = format!("/v1/positions/{}", urlencode(&asin));
    if let Ok(Ok(v)) = tokio::time::timeout(StdDuration::from_secs(2), call(&c, reqwest::Method::GET, &path, None)).await {
        let p = &v["position"];
        if p.is_object() {
            let conn = db.0.lock().unwrap();
            let _ = conn.execute(
                "INSERT INTO cloud_position (asin, latest_frac, latest_cfi, latest_at, latest_device, furthest_frac)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6)
                 ON CONFLICT(asin) DO UPDATE SET latest_frac = excluded.latest_frac, latest_cfi = excluded.latest_cfi,
                   latest_at = excluded.latest_at, latest_device = excluded.latest_device, furthest_frac = excluded.furthest_frac",
                rusqlite::params![asin, p["latest"]["frac"].as_f64(), p["latest"]["cfi"].as_str(), p["latest"]["at"].as_i64(),
                    p["latest"]["device"].as_str(), p["furthest"]["frac"].as_f64()],
            );
        }
    }
    let mine = mine(&db);
    let conn = db.0.lock().unwrap();
    let row = conn.query_row(
        "SELECT cp.latest_frac, cp.latest_cfi, cp.latest_at, cp.latest_device, d.name,
                CAST(strftime('%s', rp.updated_at) AS INTEGER) * 1000
           FROM cloud_position cp LEFT JOIN sync_device d ON d.id = cp.latest_device
           LEFT JOIN reader_position rp ON rp.asin = cp.asin
          WHERE cp.asin = ?1",
        [&asin],
        |r| Ok((r.get::<_, Option<f64>>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, Option<i64>>(2)?, r.get::<_, Option<String>>(3)?, r.get::<_, Option<String>>(4)?, r.get::<_, Option<i64>>(5)?)),
    );
    let Ok((Some(frac), cfi, Some(at), device, name, local_at)) = row else { return Ok(None) };
    if device.as_ref().is_some_and(|d| mine.contains(d)) || local_at.is_some_and(|l| l >= at) {
        return Ok(None);
    }
    Ok(Some(CloudPlace { frac, cfi, at, device, device_name: name }))
}

fn urlencode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect::<String>().replace('+', "%20")
}

/// Per-book reading rhythm from every device's page spans.
#[tauri::command]
pub async fn sync_book_stats(app: AppHandle, asin: String) -> Result<Option<Value>, String> {
    let db: State<Db> = app.state();
    let Some(c) = conf(&db) else { return Ok(None) };
    call(&c, reqwest::Method::GET, &format!("/v1/stats/book/{}", urlencode(&asin)), None)
        .await
        .map(Some)
        .map_err(|e| e.code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids_have_uuid_shape() {
        let re = |s: &str| s.len() == 36 && s.chars().filter(|c| *c == '-').count() == 4;
        assert!(re(&new_uuid()));
        assert_eq!(uuid_from("a"), uuid_from("a"));
        assert_ne!(uuid_from("a"), uuid_from("b"));
        assert_eq!(&uuid_from("a")[14..15], "5");
    }

    use crate::stats::testing::{d, TempDb};
    use crate::stats::{per_day, read_log, Sources};

    fn remote(t: &TempDb, id: &str, device: &str, day: &str, asin: &str, source: &str, seconds: i64) {
        t.db().0.lock().unwrap().execute(
            "INSERT INTO remote_log (id, device_id, day, asin, source, slot, seconds) VALUES (?1, ?2, ?3, ?4, ?5, 'h10', ?6)",
            rusqlite::params![id, device, day, asin, source, seconds],
        ).unwrap();
    }

    #[test]
    fn other_devices_reading_adds_up_and_kindle_estimates_count_once() {
        let t = TempDb::new("sync-merge");
        t.log("2026-11-27", "B", "app", "h20", 600);
        t.log("2026-11-27", "B", "kindle", "h21", 1500);
        remote(&t, "r1", "phone", "2026-11-27", "B", "app", 300);
        remote(&t, "r2", "phone", "2026-11-27", "B", "kindle", 1800);
        remote(&t, "r3", "tablet", "2026-11-27", "B", "kindle", 900);
        remote(&t, "r4", "phone", "2026-11-28", "C", "manual", 1200);
        let conn = t.db().0.lock().unwrap();
        let days = per_day(&read_log(&conn, Sources { kindle: true, kindle_app: true }).unwrap());
        let day = &days[&d("2026-11-27")];
        assert_eq!(day.app, 900, "measured time on both devices adds up");
        assert_eq!(day.kindle, 1800, "one Kindle estimate: the largest");
        assert_eq!(days[&d("2026-11-28")].manual, 1200);
        let off = per_day(&read_log(&conn, Sources { kindle: false, kindle_app: true }).unwrap());
        assert_eq!(off[&d("2026-11-27")].kindle, 0);
    }

    #[test]
    fn changes_from_another_device_are_stored_once() {
        let t = TempDb::new("sync-store");
        let conn = t.db().0.lock().unwrap();
        let est = json!({ "id": "e1", "book_key": "B", "reading_day": 20261127, "seconds": 600, "slot": "kindle_est", "at": 1 });
        assert!(store_remote(&conn, "phone", "estimate", &est));
        assert!(!store_remote(&conn, "phone", "estimate", &est));
        let manual = |minutes: i64, at: i64| json!({ "id": format!("m{at}"), "book_key": "paper:sách", "reading_day": "2026-11-28", "minutes": minutes, "at": at, "title": "Sách" });
        store_remote(&conn, "phone", "manual", &manual(30, 10));
        store_remote(&conn, "phone", "manual", &manual(45, 20));
        store_remote(&conn, "phone", "manual", &manual(5, 15)); // older: ignored
        let secs: i64 = conn.query_row("SELECT seconds FROM remote_log WHERE source = 'manual'", [], |r| r.get(0)).unwrap();
        assert_eq!(secs, 45 * 60);
        let title: String = conn.query_row("SELECT title FROM paper_book WHERE asin = 'paper:sách'", [], |r| r.get(0)).unwrap();
        assert_eq!(title, "Sách");
        assert!(!store_remote(&conn, "phone", "legacy_day", &json!({ "id": "x", "book_key": "B", "reading_day": 20261127, "source": "evil", "at": 1 })));
    }

    /// Two devices of one account against a running Worker (local `wrangler
    /// dev` or the deployed one): SYNC_TEST_URL and a fresh SYNC_TEST_INVITE.
    #[test]
    #[ignore]
    fn end_to_end_against_a_worker() {
        let url = std::env::var("SYNC_TEST_URL").expect("SYNC_TEST_URL");
        let invite = std::env::var("SYNC_TEST_INVITE").expect("SYNC_TEST_INVITE");
        macro_rules! run {
            ($e:expr) => {
                tauri::async_runtime::block_on($e)
            };
        }

        // Device A: some history from before sync, then reading after joining.
        let a = TempDb::new("e2e-a");
        set_setting(a.db(), "sync_url", &url).unwrap();
        a.log("2026-12-10", "B0TESTBOOK", "app", "h20", 900);
        let v = run!(api(&url, None, reqwest::Method::POST, "/v1/register", Some(json!({ "invite": invite, "device": device_body("Test A") })))).unwrap();
        let ja = joined(a.db(), &v).unwrap();
        let phrase = ja.recovery.clone().expect("a new account has a recovery phrase");
        enqueue(a.db(), &[
            json!({ "kind": "page_span", "id": new_uuid(), "book_key": "B0TESTBOOK", "session": new_uuid(), "reading_day": "2026-12-16",
                    "hour": 14, "started_at": now_ms() - 60_000, "active_ms": 60_000, "loc_start": 1000, "loc_end": 1800,
                    "frac_start": 0.41, "frac_end": 0.42, "section": 3, "page": 5, "pages": 20, "chars": 1500, "entry": "next",
                    "reread": false, "progress": 800, "layout": { "font": "book" }, "tz": 420 }),
            event("position", json!({ "book_key": "B0TESTBOOK", "frac": 0.42, "loc": 1800, "cfi": "epubcfi(/6/8!/4/2)", "source": "reader", "amazon": "ok" })),
            event("estimate", json!({ "book_key": "B0TESTBOOK", "reading_day": "2026-12-15", "slot": "kindle_est", "seconds": 1200, "positions": 2000 })),
        ]);
        let sent = run!(push_db(a.db())).unwrap();
        assert_eq!(sent, 4, "history row + span + position + estimate");
        assert_eq!(run!(push_db(a.db())).unwrap(), 0, "nothing left to send");

        // Device B joins with a pairing code from A.
        let ca = conf(a.db()).unwrap();
        let pair = run!(call(&ca, reqwest::Method::POST, "/v1/pair/start", None)).unwrap();
        let b = TempDb::new("e2e-b");
        set_setting(b.db(), "sync_url", &url).unwrap();
        let vb = run!(api(&url, None, reqwest::Method::POST, "/v1/pair/claim", Some(json!({ "code": pair["code"], "device": device_body("Test B") })))).unwrap();
        let jb = joined(b.db(), &vb).unwrap();
        assert_eq!(jb.user_id, ja.user_id);
        assert!(jb.recovery.is_none());

        let got = run!(pull_db(b.db())).unwrap();
        assert_eq!(got.rows, 3, "A's history row, page span and estimate");
        assert!(got.positions);
        {
            let conn = b.db().0.lock().unwrap();
            let days = per_day(&read_log(&conn, Sources { kindle: true, kindle_app: true }).unwrap());
            assert_eq!(days[&d("2026-12-10")].app, 900);
            assert_eq!(days[&d("2026-12-16")].app, 60);
            assert_eq!(days[&d("2026-12-15")].kindle, 1200);
            let (frac, cfi, device): (f64, String, String) = conn
                .query_row("SELECT latest_frac, latest_cfi, latest_device FROM cloud_position WHERE asin = 'B0TESTBOOK'", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
                .unwrap();
            assert_eq!((frac, cfi.as_str(), device.as_str()), (0.42, "epubcfi(/6/8!/4/2)", ja.device_id.as_str()));
            let name: String = conn.query_row("SELECT name FROM sync_device WHERE id = ?1", [&ja.device_id], |r| r.get(0)).unwrap();
            assert_eq!(name, "Test A");
        }
        assert_eq!(run!(pull_db(b.db())).unwrap().rows, 0, "a second pull brings nothing new");

        // A does not get its own reading back.
        assert_eq!(run!(pull_db(a.db())).unwrap().rows, 0);

        // Leave nothing behind.
        run!(call(&ca, reqwest::Method::DELETE, "/v1/account", Some(json!({ "phrase": phrase })))).unwrap();
        assert_eq!(run!(call(&ca, reqwest::Method::GET, "/v1/me", None)).unwrap_err().status, 401);
    }

    #[test]
    fn reading_days_from_the_server() {
        assert_eq!(day_str(&json!(20261216)).as_deref(), Some("2026-12-16"));
    }
}
