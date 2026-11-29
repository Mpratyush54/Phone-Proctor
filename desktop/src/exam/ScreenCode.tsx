import React from "react";
import qrcode from "qrcode-generator";
import { invoke } from "../shared/ipc";

type Code = { code: string; valid_until: number; server_time: number };

/**
 * Rotating screen code (#96), as admin/src/components/ScreenCode.tsx, read through the app.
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
        const next = await invoke<Code>("candidate_call", { call: { op: "screen_code" } });
        if (typeof next?.code === "string" && /^[A-Z0-9]{1,16}$/i.test(next.code)) {
          setCode(next.code);
          delay = Math.min(15_000, Math.max(500, next.valid_until - next.server_time + 250));
        } else setCode(undefined);
      } catch { setCode(undefined); }
      if (!stopped) timer = window.setTimeout(load, delay);
    };
    void load();
    return () => { stopped = true; clearTimeout(timer); };
  }, []);
  const qr = React.useMemo(() => code ? screenCodeQr(code) : undefined, [code]);
  if (!code || !qr) return null;
  return <div aria-label={`Screen code ${code.split("").join(" ")}`} role="img" style={{
    position: "fixed", right: 12, bottom: 12, zIndex: 1000, display: "flex", flexDirection: "column", alignItems: "stretch",
    borderRadius: 6, overflow: "hidden", background: "#fff", border: "2px solid #000", outline: "2px solid #fff",
    pointerEvents: "none", userSelect: "none",
  }}>
    <svg width={qr.px} height={qr.px} viewBox={`0 0 ${qr.total} ${qr.total}`} shapeRendering="crispEdges" aria-hidden="true" style={{ display: "block" }}>
      <rect width={qr.total} height={qr.total} fill="#fff"/><path d={qr.path} fill="#000"/>
    </svg>
    <div style={{ padding: "6px 10px", textAlign: "center", background: "#000", color: "#fff",
      font: "700 20px/1 ui-monospace, SFMono-Regular, Consolas, monospace", letterSpacing: "0.18em" }}>{code}</div>
  </div>;
}

const QR_PREFIX = "PPSC1:";
const QR_QUIET_MODULES = 4;
const QR_TARGET_PX = 145;

export function screenCodeQr(code: string) {
  const qr = qrcode(0, "M");
  qr.addData(QR_PREFIX + code, "Byte");
  qr.make();
  const size = qr.getModuleCount();
  const total = size + QR_QUIET_MODULES * 2;
  let path = "";
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) {
    if (qr.isDark(r, c)) path += `M${c + QR_QUIET_MODULES} ${r + QR_QUIET_MODULES}h1v1h-1z`;
  }
  const px = Math.max(4, Math.round(QR_TARGET_PX / total)) * total;
  return { total, path, px };
}
