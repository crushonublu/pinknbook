// Dev-only page (sync-preview.html): the sync screens in a plain browser, with
// the Tauri commands answered here. Open it through `npm run dev`:
//
//   /sync-preview.html?state=off|on|owner &view=desktop|mobile &theme=dark|light &lang=vi|en [&fail=<code>]
//   /sync-preview.html?view=rhythm [&theme=...] [&lang=...]      (a book's reading rhythm)

import ReactDOM from "react-dom/client";
import { mockIPC } from "@tauri-apps/api/mocks";
import "../App.css";
import "../mobile/mobile.css";
import { installFonts } from "../fonts";
import type { Lang } from "../i18n";
import { ReadingRhythm } from "../sync/ReadingRhythm";
import { SyncDialog, SyncPanel } from "../sync/SyncPanel";

const q = new URLSearchParams(location.search);
const lang: Lang = q.get("lang") === "en" ? "en" : "vi";
const view = q.get("view") ?? "desktop";
let on = q.get("state") === "on" || q.get("state") === "owner";
const owner = q.get("state") === "owner";
const fail = q.get("fail");
document.documentElement.dataset.theme = q.get("theme") === "light" ? "light" : "dark";
if (view === "mobile") document.documentElement.classList.add("is-android");
installFonts();

const now = Date.now();
const phrase = "river lamp otter maple cobra quilt satin harbor bloom gecko pilot velvet";
mockIPC((cmd) => {
  if (fail && cmd !== "sync_status") throw fail;
  switch (cmd) {
    case "sync_status":
      return { on, user_id: on ? "u1" : null, device_id: on ? "d1" : null, role: on ? (owner ? "owner" : "user") : null, pending: on ? 3 : 0, last_push: now - 60_000, last_pull: now - 45_000, error: null, url: "" };
    case "sync_register":
      on = true;
      return { user_id: "u1", device_id: "d1", role: "owner", recovery: phrase };
    case "sync_pair_claim":
    case "sync_recover":
      on = true;
      return { user_id: "u1", device_id: "d1", role: "user", recovery: null };
    case "sync_devices":
      return { devices: [
        { id: "d1", name: "PC phòng làm việc", platform: "windows", last_seen_at: now - 30_000, revoked_at: null, this: true },
        { id: "d2", name: "Android", platform: "android", last_seen_at: now - 3_600_000, revoked_at: null, this: false },
      ] };
    case "sync_invites":
      return { invites: [
        { id: "i1", note: "Lan", expires_at: now + 5 * 86_400_000, state: "open" },
        { id: "i2", note: "Minh", expires_at: now - 86_400_000, state: "used" },
      ] };
    case "sync_create_invite":
      return { id: "i3", code: "K7QM-2XPA-9H", expires_at: now + 7 * 86_400_000 };
    case "sync_pair_start":
      return { code: "4KQX-7HMB", expires_at: now + 600_000 };
    case "sync_rotate_recovery":
      return phrase;
    case "sync_pull":
      return { rows: 0, positions: false };
    case "sync_book_stats":
      return {
        sections: Array.from({ length: 9 }, (_, i) => ({ section: i, ms: (4 + ((i * 7) % 11)) * 60_000, pages: 12 })),
        slowest: [{ section: 3, page: 11, active_ms: 340_000 }, { section: 6, page: 2, active_ms: 280_000 }],
        sessions: 14,
        devices: [{ device_id: "d1", name: "PC", platform: "windows", ms: 52 * 60_000 }, { device_id: "d2", name: "Android", platform: "android", ms: 31 * 60_000 }],
        speed: { chars_per_min: 1240, positions_per_min: 610 },
      };
    default:
      return null;
  }
});

const close = () => location.reload();
function Page() {
  if (view === "rhythm") {
    return <div className="pv"><div className="pv-desk" style={{ padding: 24 }}><ReadingRhythm asin="B0PREVIEW" lang={lang} /></div></div>;
  }
  if (view === "mobile") {
    return (
      <div className="pv">
        <div className="pv-phone app">
          <div className="mobile-settings-backdrop">
            <section className="mobile-settings-panel" role="dialog" aria-modal="true">
              <h2>Đồng bộ giữa các máy</h2>
              <SyncPanel lang={lang} onClose={close} />
            </section>
          </div>
        </div>
      </div>
    );
  }
  return <div className="pv"><div className="pv-desk app"><SyncDialog lang={lang} onClose={close} /></div></div>;
}
ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(<Page />);
