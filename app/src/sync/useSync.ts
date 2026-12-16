import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useRef } from "react";

const PULL_MS = 60_000;

/**
 * While sync is on and the app is on screen: send what is waiting and bring
 * in the other devices' reading about once a minute, and when the app comes
 * back to the front. `onChanged` runs when anything new arrived (the library
 * reloads by itself on `library-changed`).
 */
export function useSync(onChanged: () => void) {
  const ref = useRef(onChanged);
  ref.current = onChanged;
  useEffect(() => {
    let stopped = false;
    let busy = false;
    const tick = async () => {
      if (busy || document.visibilityState !== "visible") return;
      busy = true;
      try {
        const st = await invoke<{ on: boolean }>("sync_status");
        if (!st.on) return;
        const r = await invoke<{ rows: number; positions: boolean }>("sync_pull");
        if (!stopped && r.rows > 0) ref.current();
      } catch {
        /* offline: next minute */
      } finally {
        busy = false;
      }
    };
    void tick();
    const id = window.setInterval(tick, PULL_MS);
    const onVis = () => {
      if (document.visibilityState === "visible") void tick();
    };
    document.addEventListener("visibilitychange", onVis);
    const off = listen("sync-changed", () => ref.current());
    return () => {
      stopped = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
      void off.then((f) => f());
    };
  }, []);
}
