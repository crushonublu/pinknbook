import { invoke } from "@tauri-apps/api/core";
import { ask, save } from "@tauri-apps/plugin-dialog";
import { useEffect, useMemo, useState } from "react";
import type { Lang } from "../i18n";
import { isAndroid } from "../platform";
import { SYNC_STR, syncError } from "./strings";
import "./sync.css";

interface Status {
  on: boolean;
  user_id: string | null;
  device_id: string | null;
  role: string | null;
  pending: number;
  last_push: number | null;
  last_pull: number | null;
  error: string | null;
}
interface Device { id: string; name: string | null; platform: string | null; last_seen_at: number | null; revoked_at: number | null; this: boolean }
interface Invite { id: string; note: string | null; expires_at: number; state: string }
type Mode = "invite" | "pair" | "recover";

const fmtTime = (ms: number | null, lang: Lang) =>
  ms ? new Date(ms).toLocaleString(lang === "vi" ? "vi-VN" : "en-GB", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" }) : null;

/** Turning sync on (invite, pairing, recovery), and the account once it is on. */
export function SyncPanel({ lang, onClose }: { lang: Lang; onClose: () => void }) {
  const s = SYNC_STR[lang];
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<Mode | null>(null);
  const [agreed, setAgreed] = useState(false);
  const [code, setCode] = useState("");
  const [name, setName] = useState(isAndroid ? "Android" : "PC");
  const [revokeOthers, setRevokeOthers] = useState(false);
  const [phrase, setPhrase] = useState<string | null>(null);
  const [devices, setDevices] = useState<Device[]>([]);
  const [pair, setPair] = useState<{ code: string; expires_at: number } | null>(null);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [newInvite, setNewInvite] = useState<{ code: string; expires_at: number } | null>(null);
  const [note, setNote] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deletePhrase, setDeletePhrase] = useState("");
  const [message, setMessage] = useState<string | null>(null);

  const refresh = async () => {
    const st = await invoke<Status>("sync_status");
    setStatus(st);
    if (!st.on) return;
    invoke<{ devices: Device[] }>("sync_devices").then((v) => setDevices(v.devices), (e) => setError(syncError(lang, e)));
    if (st.role === "owner") invoke<{ invites: Invite[] }>("sync_invites").then((v) => setInvites(v.invites), () => undefined);
  };
  useEffect(() => {
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      await f();
    } catch (e) {
      setError(syncError(lang, e));
    } finally {
      setBusy(false);
    }
  };

  const join = () =>
    run(async () => {
      const r =
        mode === "invite"
          ? await invoke<{ recovery: string | null }>("sync_register", { invite: code, deviceName: name })
          : mode === "pair"
            ? await invoke<{ recovery: string | null }>("sync_pair_claim", { code, deviceName: name })
            : await invoke<{ recovery: string | null }>("sync_recover", { phrase: code, deviceName: name, revokeOthers });
      setCode("");
      setMode(null);
      if (r.recovery) setPhrase(r.recovery);
      await refresh();
    });

  if (phrase) return <RecoveryPhrase lang={lang} phrase={phrase} onDone={() => setPhrase(null)} />;
  if (!status) return <p className="muted">…</p>;

  if (!status.on) {
    return (
      <div className="syncp">
        <p className="syncp__intro">{s.intro}</p>
        {!mode ? (
          <>
            <div className="syncp__consent">
              <b>{s.consentTitle}</b>
              <p>{s.consent}</p>
              <label className="syncp__check">
                <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
                {s.agree}
              </label>
            </div>
            <div className="syncp__choices">
              <button className="btn btn--primary" disabled={!agreed} onClick={() => setMode("invite")}>{s.haveInvite}</button>
              <button className="btn" disabled={!agreed} onClick={() => setMode("pair")}>{s.havePair}</button>
              <button className="btn" disabled={!agreed} onClick={() => setMode("recover")}>{s.haveRecovery}</button>
            </div>
          </>
        ) : (
          <form
            className="syncp__form"
            onSubmit={(e) => {
              e.preventDefault();
              void join();
            }}
          >
            <label>
              <span>{mode === "invite" ? s.invite : mode === "pair" ? s.pairCode : s.phrase}</span>
              {mode === "recover" ? (
                <textarea value={code} rows={3} placeholder={s.phrasePh} autoFocus spellCheck={false} autoCapitalize="none" onChange={(e) => setCode(e.target.value)} />
              ) : (
                <input value={code} placeholder={mode === "invite" ? s.invitePh : s.pairPh} autoFocus spellCheck={false} autoCapitalize="characters" onChange={(e) => setCode(e.target.value.toUpperCase())} />
              )}
            </label>
            <label>
              <span>{s.deviceName}</span>
              <input value={name} maxLength={60} onChange={(e) => setName(e.target.value)} />
            </label>
            {mode === "recover" && (
              <label className="syncp__check">
                <input type="checkbox" checked={revokeOthers} onChange={(e) => setRevokeOthers(e.target.checked)} />
                {s.revokeOthers}
              </label>
            )}
            {error && <p className="syncp__error" role="alert">{error}</p>}
            <div className="syncp__row">
              <button type="button" className="btn" disabled={busy} onClick={() => { setMode(null); setError(null); }}>{s.back}</button>
              <button type="submit" className="btn btn--primary" disabled={busy || !code.trim() || !name.trim()}>{busy ? s.joining : s.join}</button>
            </div>
          </form>
        )}
        {!mode && error && <p className="syncp__error" role="alert">{error}</p>}
        {!mode && <div className="syncp__row syncp__row--end"><button className="btn" onClick={onClose}>{s.close}</button></div>}
      </div>
    );
  }

  const other = devices.filter((d) => !d.this && !d.revoked_at);
  return (
    <div className="syncp">
      <div className="syncp__status">
        <span className="syncp__dot" aria-hidden="true" />
        <div>
          <b>{s.on}</b>
          <p className="muted">
            {s.lastSync.replace("{0}", fmtTime(status.last_pull ?? status.last_push, lang) ?? s.never)}
            {status.pending > 0 && ` · ${s.pending.replace("{0}", String(status.pending))}`}
          </p>
          {status.error && <p className="syncp__error">{syncError(lang, status.error)}</p>}
        </div>
        <button
          className="btn"
          disabled={busy}
          onClick={() => run(async () => {
            await invoke("sync_pull");
            await refresh();
          })}
        >
          {busy ? s.syncing : s.syncNow}
        </button>
      </div>

      <section>
        <h3>{s.devices}</h3>
        <ul className="syncp__list">
          {devices.filter((d) => !d.revoked_at).map((d) => (
            <li key={d.id}>
              <span>
                {d.name ?? "—"} {d.this && <em>({s.thisDevice})</em>}
                <small className="muted"> {d.platform} · {fmtTime(d.last_seen_at, lang)}</small>
              </span>
              {!d.this && (
                <button
                  className="btn btn--small"
                  disabled={busy}
                  onClick={async () => {
                    if (!(await ask(s.revokeQ.replace("{0}", d.name ?? ""), { kind: "warning" }))) return;
                    void run(async () => {
                      await invoke("sync_revoke_device", { id: d.id });
                      await refresh();
                    });
                  }}
                >
                  {s.revoke}
                </button>
              )}
            </li>
          ))}
        </ul>
        {pair ? (
          <p className="syncp__code">{s.pairShow} <b>{pair.code}</b></p>
        ) : (
          <button className="btn" disabled={busy || other.length >= 9} onClick={() => run(async () => setPair(await invoke("sync_pair_start")))}>{s.addDevice}</button>
        )}
      </section>

      {status.role === "owner" && (
        <section>
          <h3>{s.invites}</h3>
          <div className="syncp__row">
            <input value={note} placeholder={s.inviteNote} maxLength={80} onChange={(e) => setNote(e.target.value)} />
            <button
              className="btn"
              disabled={busy}
              onClick={() => run(async () => {
                setNewInvite(await invoke("sync_create_invite", { note: note.trim() || null, days: 7 }));
                setNote("");
                await refresh();
              })}
            >
              {s.inviteCreate}
            </button>
          </div>
          {newInvite && <p className="syncp__code">{s.inviteShow.replace("{0}", fmtTime(newInvite.expires_at, lang) ?? "")} <b>{newInvite.code}</b></p>}
          {invites.length > 0 && (
            <ul className="syncp__list">
              {invites.slice(0, 20).map((i) => (
                <li key={i.id}>
                  <span>{i.note || "—"} <small className="muted">{s.inviteState[i.state] ?? i.state}</small></span>
                  {i.state === "open" && (
                    <button className="btn btn--small" disabled={busy} onClick={() => run(async () => { await invoke("sync_revoke_invite", { id: i.id }); await refresh(); })}>
                      {s.inviteRevoke}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className="syncp__more">
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            if (!(await ask(s.newRecoveryQ, { kind: "warning" }))) return;
            void run(async () => setPhrase(await invoke<string>("sync_rotate_recovery")));
          }}
        >
          {s.newRecovery}
        </button>
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            const path = await save({ defaultPath: "pntome-sync-export.json", filters: [{ name: "JSON", extensions: ["json"] }] });
            if (!path) return;
            void run(async () => setMessage(s.exported.replace("{0}", String(await invoke<number>("sync_export", { path })))));
          }}
        >
          {s.exportData}
        </button>
        <button
          className="btn"
          disabled={busy}
          onClick={async () => {
            if (!(await ask(s.leaveQ, { kind: "warning" }))) return;
            void run(async () => {
              await invoke("sync_leave", { forget: true });
              await refresh();
            });
          }}
        >
          {s.leave}
        </button>
        {!deleting ? (
          <button className="btn btn--danger" disabled={busy} onClick={() => setDeleting(true)}>{s.deleteAccount}</button>
        ) : (
          <div className="syncp__delete">
            <p>{s.deleteBody}</p>
            <textarea rows={2} value={deletePhrase} placeholder={s.phrasePh} spellCheck={false} autoCapitalize="none" onChange={(e) => setDeletePhrase(e.target.value)} />
            <div className="syncp__row">
              <button className="btn" onClick={() => { setDeleting(false); setDeletePhrase(""); }}>{s.back}</button>
              <button
                className="btn btn--danger"
                disabled={busy || deletePhrase.trim().split(/\s+/).length !== 12}
                onClick={() => run(async () => {
                  await invoke("sync_delete_account", { phrase: deletePhrase });
                  setDeleting(false);
                  setDeletePhrase("");
                  await refresh();
                })}
              >
                {s.deleteConfirm}
              </button>
            </div>
          </div>
        )}
      </section>
      {message && <p className="syncp__ok" role="status">{message}</p>}
      {error && <p className="syncp__error" role="alert">{error}</p>}
      <div className="syncp__row syncp__row--end"><button className="btn" onClick={onClose}>{s.close}</button></div>
    </div>
  );
}

/** Shown once: the phrase, a copy button, and a check that it was kept. */
function RecoveryPhrase({ lang, phrase, onDone }: { lang: Lang; phrase: string; onDone: () => void }) {
  const s = SYNC_STR[lang];
  const words = phrase.split(" ");
  const [a, b] = useMemo(() => {
    const i = Math.floor(Math.random() * words.length);
    let j = Math.floor(Math.random() * (words.length - 1));
    if (j >= i) j += 1;
    return i < j ? [i, j] : [j, i];
  }, [words.length]);
  const [wa, setWa] = useState("");
  const [wb, setWb] = useState("");
  const [copied, setCopied] = useState(false);
  const [wrong, setWrong] = useState(false);
  const ok = wa.trim().toLowerCase() === words[a] && wb.trim().toLowerCase() === words[b];
  return (
    <div className="syncp">
      <h3>{s.recoveryTitle}</h3>
      <p>{s.recoveryBody}</p>
      <ol className="syncp__phrase">
        {words.map((w, i) => <li key={i}>{w}</li>)}
      </ol>
      <button
        className="btn"
        onClick={() => navigator.clipboard.writeText(phrase).then(() => setCopied(true), () => undefined)}
      >
        {copied ? s.copied : s.copy}
      </button>
      <p>{s.confirmWords.replace("{0}", String(a + 1)).replace("{1}", String(b + 1))}</p>
      <div className="syncp__row">
        <input value={wa} placeholder={s.wordN.replace("{0}", String(a + 1))} autoCapitalize="none" spellCheck={false} onChange={(e) => { setWa(e.target.value); setWrong(false); }} />
        <input value={wb} placeholder={s.wordN.replace("{0}", String(b + 1))} autoCapitalize="none" spellCheck={false} onChange={(e) => { setWb(e.target.value); setWrong(false); }} />
      </div>
      {wrong && <p className="syncp__error">{s.wrongWords}</p>}
      <div className="syncp__row syncp__row--end">
        <button className="btn btn--primary" onClick={() => (ok ? onDone() : setWrong(true))}>{s.saved}</button>
      </div>
    </div>
  );
}

/** Desktop: the panel in a dialog. */
export function SyncDialog({ lang, onClose }: { lang: Lang; onClose: () => void }) {
  return (
    <div className="modal" onMouseDown={onClose}>
      <div className="kpush syncd" role="dialog" aria-modal="true" aria-label={SYNC_STR[lang].title} onMouseDown={(e) => e.stopPropagation()}>
        <h2 className="kpush__title">{SYNC_STR[lang].title}</h2>
        <SyncPanel lang={lang} onClose={onClose} />
      </div>
    </div>
  );
}
