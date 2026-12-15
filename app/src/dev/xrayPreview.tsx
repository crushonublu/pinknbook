// Dev-only page (xray-preview.html): the phone X-Ray on a made-up book
// (xrayFixture.ts), with the Tauri commands mocked. Open it through
// `npm run dev`, in a phone-sized window with an Android user agent (the
// X-Ray reads the platform from it):
//
//   /xray-preview.html [&lang=vi|en] [&at=0.45]   (the reader's place, 0–1)
//                      [&who=Mira Vance]           (open that person's page)
//                      [&map=1]                    (open the relationship map)
//                      [&ai=0]                     (no AI notes: rules only)
//                      [&whole=1]                  (the whole book, spoilers allowed)

import { useEffect, useMemo, useState } from "react";
import ReactDOM from "react-dom/client";
import { mockIPC } from "@tauri-apps/api/mocks";
import "../App.css";
import "../mobile/mobile.css";
import "../mobile/reader.css";
import "../mobile/xray.css";
import { installFonts } from "../fonts";
import { type Lang } from "../i18n";
import { MobileReaderSheet } from "../mobile/MobileReaderSheet";
import { useXray, XRayPanel } from "../XRay";
import { MobileRelationMap } from "../MobileRelationMap";
import { pairKey, type Mention } from "../xrayIndex";
import { chapterOf, fakeView } from "./xrayFixture";

const q = new URLSearchParams(location.search);
const lang: Lang = q.get("lang") === "en" ? "en" : "vi";
const at = Math.min(1, Math.max(0.01, Number(q.get("at") ?? "0.45") || 0.45));
const withAi = q.get("ai") !== "0";

document.documentElement.dataset.theme = "dark";
document.documentElement.classList.add("is-android");
installFonts();

/** What the AI would have said, up to 30% of the book. */
const upTo = 0.3;
const AI = {
  upTo,
  descriptions: {
    "Mira Vance": { text: "Người sáng lập Lumen, bỏ học ở Stanford để làm máy xét nghiệm máu. Cô thuyết phục mọi người bằng niềm tin của mình.", upTo },
    "Sam Kader": { text: "Giám đốc vận hành của Lumen, người góp vốn đầu tiên; quản lý nhân viên rất gắt.", upTo },
    "Ian Price": { text: "Nhà hoá học đầu tiên của Lumen, trầm lặng và cẩn thận.", upTo },
  },
  captions: {
    "Erin Cole": { text: "Nhà nghiên cứu ở Lumen", upTo },
    "Hana Ito": { text: "Giáo sư hoá sinh ở Stanford", upTo },
  },
  groups: {
    "Hana Ito": { text: "Đại học Stanford", upTo },
    "Carl Ober": { text: "Đại học Stanford", upTo },
  },
  roles: { "Lumen": { role: "not_a_character", upTo } },
  labels: {
    [pairKey("Daniel Vance", "Mira Vance")]: { label: "cha – con gái", detail: "Daniel là cha của Mira.", upTo },
    [pairKey("Mira Vance", "Ruth Vance")]: { label: "con gái – mẹ", detail: "Ruth là mẹ của Mira.", upTo },
    [pairKey("Mira Vance", "Owen Vance")]: { label: "chị – em trai", detail: "Owen là em trai của Mira.", upTo },
    [pairKey("Mira Vance", "Sam Kader")]: { label: "người yêu", detail: "Hai người yêu nhau mà không ai biết.", upTo },
    [pairKey("Hana Ito", "Mira Vance")]: { label: "cô giáo – học trò", detail: "Hana Ito dạy Mira ở Stanford.", upTo },
    [pairKey("Ian Price", "Mira Vance")]: { label: "nhân viên – sếp", detail: "Ian Price làm cho Mira.", upTo },
    [pairKey("George Brook", "Tyler Brook")]: { label: "ông – cháu", detail: "Tyler là cháu của George.", upTo },
    [pairKey("Sam Kader", "Tyler Brook")]: { label: "kẻ đe doạ – nạn nhân", detail: "Sam doạ Tyler.", upTo },
  },
};

/**
 * `&aitest=1`: a made-up model behind "Label with AI", to try the whole run
 * (names, people, pairs). The first pair of each batch quotes a sentence that
 * is not in its passages, so it is asked again alone, where it quotes its own.
 */
const aiTest = q.get("aitest") === "1";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fakeRun(job: any) {
  return {
    result: {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      names: job.names.map((n: any) => ({ id: n.id, type: n.name === "Lumen" ? "org" : "person" })),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      people: job.people.map((p: any) => ({ id: p.id, description: `(thử) ${p.name} trong truyện.`, same_as: "", role: "supporting", caption: "", group: "" })),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      pairs: job.pairs.map((p: any, i: number) => ({
        id: p.id,
        a: p.a,
        b: p.b,
        kind: "work",
        label: "đồng nghiệp (thử)",
        detail: "",
        evidence: i === 0 && job.pairs.length > 1 ? "một câu không hề có trong sách" : p.passages[0].replace(/^…/, "").slice(0, 40),
      })),
    },
    input_tokens: 0,
    output_tokens: 0,
    cost_usd: 0.001,
    model: "fake",
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
mockIPC((cmd: string, args: any): any => {
  // Lumen is a company (the offline finder files it as a term).
  if (cmd === "xray_load") return { idx: null, edits: JSON.stringify({ types: { Lumen: "org" } }), ai: withAi ? JSON.stringify(AI) : null };
  if (aiTest && cmd === "ai_key_status") return { anthropic: "…test", deepseek: "…test" };
  if (aiTest && cmd === "xray_ai_estimate") return { input_tokens: 1000, output_tokens: 200, cost_usd: 0.001, exact_input: false, model: "fake" };
  if (aiTest && cmd === "xray_ai_run") return fakeRun(args.job);
  return null;
});

function Preview() {
  const [log, setLog] = useState<string[]>([]);
  const view = useMemo(() => fakeView((w) => setLog((l) => [w, ...l].slice(0, 3))), []);
  const x = useXray(view, "PREVIEW", true, true, at, ["Nam Phong"]);
  const [sel, setSel] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [graph, setGraph] = useState(q.get("map") === "1");
  const [mapFocus, setMapFocus] = useState<string | null>(null);
  useEffect(() => {
    if (q.get("whole") === "1") x.setWholeBook(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const who = q.get("who");
    if (!x.ready || !who) return;
    const e = [...x.byKey.values()].find((v) => v.name === who || v.forms.includes(who));
    if (e) setSel(e.key);
  }, [x.ready, x.byKey]);

  const fmt = (f: number) => `${Math.round(f * 100)}%`;
  return (
    <div className="pv-phones">
      <div className="pv-phone">
        <div className="reader" style={{ position: "relative", height: "100%", background: "#f4efe4" }}>
          <p style={{ margin: 0, padding: "40px 24px", color: "#5c6370", fontSize: 15, lineHeight: 1.6 }}>
            {log.length ? `→ ${log[0]}` : "…"}
          </p>
          <MobileReaderSheet title="X-Ray" closeLabel="Đóng" onClose={() => undefined}>
            {/* The same boxes ReaderSidebar puts X-Ray in on Android. */}
            <aside className="rside">
            <div className="rside__body rside__body--search">
            <XRayPanel
              lang={lang}
              x={x}
              view={view}
              bookTitle="Ánh Sáng Giả"
              selected={sel}
              onSelect={(k) => {
                setSel(k);
                setOpen(null);
              }}
              onOpenGraph={() => {
                setMapFocus(null);
                setGraph(true);
              }}
              onFocus={(k) => {
                setMapFocus(k);
                setGraph(true);
              }}
              formatPos={fmt}
              onGo={(m: Mention) => setLog((l) => [`mention ${m[0]}:${m[1]} (${fmt(m[4])})`, ...l])}
              chapterOf={chapterOf}
              openMention={open}
              onOpenMention={setOpen}
            />
            </div>
            </aside>
          </MobileReaderSheet>
          {graph && x.ready && (
            <MobileRelationMap
              lang={lang}
              x={x}
              view={view}
              title="Ánh Sáng Giả"
              provider="anthropic"
              initialFocus={mapFocus}
              onClose={() => setGraph(false)}
              onOpenEntity={(k) => {
                setGraph(false);
                setSel(k);
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(<Preview />);
