import React from "react";
import qrcode from "qrcode-generator";
import { screenCodeReserve } from "../screen-code-layout";

type Code = { code: string; valid_until: number; server_time: number };

/**
 * Rotating screen code (#96). The server derives it from the session and a 12 s window, so a
 * recording of this corner (the phone's desk view, its front camera; screen stream) proves when and where it was taken.
 * Polling stops quietly on errors; the exam never depends on it.
 */
export function ScreenCodeBadge() {
  const [code, setCode] = React.useState<string>();
  React.useEffect(() => {
    let timer: number | undefined;
    let stopped = false;
    const load = async () => {
      let delay = 5_000;
      try {
        const response = await fetch("/api/v1/candidate/screen-code", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(5_000) });
        if (response.ok) {
          const next = await response.json() as Code;
          setCode(next.code);
          // Refresh just after the window turns over, measured on the server's clock.
          delay = Math.min(15_000, Math.max(500, next.valid_until - next.server_time + 250));
        } else setCode(undefined);
      } catch { setCode(undefined); }
      if (!stopped) timer = window.setTimeout(load, delay);
    };
    void load();
    return () => { stopped = true; clearTimeout(timer); };
  }, []);
  const qr = React.useMemo(() => code ? screenCodeQr(code) : undefined, [code]);
  useReservedSpace(qr ? qr.px + 4 : 0, qr ? qr.px + 4 + CODE_ROW_PX : 0);
  if (!code || !qr) return null;
  return <div aria-label={`Screen code ${code.split("").join(" ")}`} role="img" style={{
    position: "fixed", right: 12, bottom: 12, zIndex: 1000, display: "flex", flexDirection: "column", alignItems: "stretch",
    borderRadius: 6, overflow: "hidden", background: "#fff", border: "2px solid #000", outline: "2px solid #fff",
    pointerEvents: "none", userSelect: "none",
  }}>
    {/* Machine-readable copy for the server-side reader: 4-module quiet zone, pure black on white. */}
    <svg width={qr.px} height={qr.px} viewBox={`0 0 ${qr.total} ${qr.total}`} shapeRendering="crispEdges" aria-hidden="true" style={{ display: "block" }}>
      <rect width={qr.total} height={qr.total} fill="#fff"/><path d={qr.path} fill="#000"/>
    </svg>
    <div style={{ padding: "6px 10px", textAlign: "center", background: "#000", color: "#fff",
      font: "700 20px/1 ui-monospace, SFMono-Regular, Consolas, monospace", letterSpacing: "0.18em" }}>{code}</div>
  </div>;
}

/** Height of the text row under the QR (20 px type, 6 px padding above and below). */
const CODE_ROW_PX = 32;

/**
 * Reserve the badge's corner in the page layout (screen-code-layout.ts) so it never covers a
 * control: the exam column moves clear of it (candidate.css reads these variables).
 */
function useReservedSpace(width: number, height: number) {
  React.useLayoutEffect(() => {
    const root = document.documentElement;
    const apply = () => {
      const reserve = screenCodeReserve(window.innerWidth, width, height);
      root.style.setProperty("--screen-code-right", `${reserve.right}px`);
      root.style.setProperty("--screen-code-bottom", `${reserve.bottom}px`);
    };
    apply();
    window.addEventListener("resize", apply);
    return () => {
      window.removeEventListener("resize", apply);
      root.style.removeProperty("--screen-code-right");
      root.style.removeProperty("--screen-code-bottom");
    };
  }, [width, height]);
}

/** Payload the AI worker decodes from the phone's main view (its front camera): `PPSC1:<code>`. */
export const QR_PREFIX = "PPSC1:";
const QR_QUIET_MODULES = 4;
/** About 5 px per module (version 1, 29 modules with the quiet zone): readable from 1 to 1.5 m. */
const QR_TARGET_PX = 145;

/**
 * The screen-code QR as an SVG path (`PPSC1:<code>`, error correction M, 4-module quiet zone) and
 * its size in whole pixels per module near `targetPx`. The desktop app's checks screen draws the
 * same QR, larger, for the phone's placement check.
 */
export function screenCodeQr(code: string, targetPx = QR_TARGET_PX) {
  const qr = qrcode(0, "M");
  qr.addData(QR_PREFIX + code, "Byte");
  qr.make();
  const size = qr.getModuleCount();
  const total = size + QR_QUIET_MODULES * 2;
  let path = "";
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
    if (qr.isDark(r, c)) path += `M${c + QR_QUIET_MODULES} ${r + QR_QUIET_MODULES}h1v1h-1z`;
  }
  // Whole pixels per module keep module edges sharp for the decoder.
  const px = Math.max(4, Math.round(targetPx / total)) * total;
  return { total, path, px };
}
