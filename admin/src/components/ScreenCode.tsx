import React from "react";

type Code = { code: string; valid_until: number; server_time: number };

/**
 * Rotating screen code (#96). The server derives it from the session and a 12 s window, so a
 * recording of this corner (phone back camera, screen stream) proves when and where it was taken.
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
  if (!code) return null;
  return <div aria-label={`Screen code ${code.split("").join(" ")}`} role="img" style={{
    position: "fixed", right: 12, bottom: 12, zIndex: 1000, padding: "6px 10px", borderRadius: 6,
    background: "#000", color: "#fff", border: "2px solid #fff", outline: "2px solid #000",
    font: "700 20px/1 ui-monospace, SFMono-Regular, Consolas, monospace", letterSpacing: "0.18em", pointerEvents: "none", userSelect: "none",
  }}>{code}</div>;
}
