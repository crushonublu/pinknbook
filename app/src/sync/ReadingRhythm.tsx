import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState } from "react";
import type { Lang } from "../i18n";
import { SYNC_STR } from "./strings";
import "./sync.css";

interface BookStats {
  sections: { section: number | null; ms: number; pages: number }[];
  slowest: { section: number | null; page: number | null; active_ms: number }[];
  sessions: number;
  devices: { device_id: string; name: string | null; platform: string | null; ms: number }[];
  speed: { chars_per_min: number; positions_per_min: number } | null;
}

const mins = (ms: number) => Math.max(1, Math.round(ms / 60_000));

/**
 * Time per part of the book, speed, the pages read longest and the devices,
 * from every device's page spans (sync). Nothing shows while sync is off or
 * before the book has been read page by page.
 */
export function ReadingRhythm({ asin, lang }: { asin: string; lang: Lang }) {
  const s = SYNC_STR[lang];
  const [data, setData] = useState<BookStats | null>(null);
  useEffect(() => {
    let live = true;
    invoke<BookStats | null>("sync_book_stats", { asin }).then((v) => live && setData(v), () => undefined);
    return () => {
      live = false;
    };
  }, [asin]);
  if (!data || !data.sections.length) return null;
  const top = Math.max(...data.sections.map((x) => x.ms), 1);
  const fmt = (ms: number) => s.minutes.replace("{0}", String(mins(ms)));
  return (
    <section className="detail__about rhythm">
      <div className="detail__about-head">
        <h3>{s.rhythm}</h3>
      </div>
      <div className="rhythm__facts">
        <span>{s.rhythmSessions.replace("{0}", String(data.sessions))}</span>
        {data.speed && <span>{s.rhythmSpeed.replace("{0}", data.speed.chars_per_min.toLocaleString(lang === "vi" ? "vi-VN" : "en-GB"))}</span>}
        {data.devices.length > 1 && <span>{data.devices.map((d) => `${d.name ?? d.platform ?? "?"} ${fmt(d.ms)}`).join(" · ")}</span>}
      </div>
      <div className="rhythm__bars" role="list">
        {data.sections.slice(0, 40).map((x) => (
          <div className="rhythm__bar" role="listitem" key={String(x.section)}>
            <span>{s.rhythmSection.replace("{0}", String((x.section ?? 0) + 1))}</span>
            <span style={{ width: `${Math.max(2, (x.ms / top) * 100)}%` }} />
            <span>{fmt(x.ms)}</span>
          </div>
        ))}
      </div>
      {data.slowest.length > 0 && (
        <div className="rhythm__facts">
          <span>{s.rhythmSlowest}:</span>
          {data.slowest.slice(0, 3).map((p, i) => (
            <span key={i}>
              {s.rhythmPage.replace("{0}", String((p.section ?? 0) + 1)).replace("{1}", String((p.page ?? 0) + 1))} ({fmt(p.active_ms)})
            </span>
          ))}
        </div>
      )}
    </section>
  );
}
