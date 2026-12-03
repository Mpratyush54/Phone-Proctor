import React from "react";
import qrcode from "qrcode-generator";
import { api } from "../api/client";
import { useAuth } from "../auth";
import { pairingUrl, publicApiOrigin } from "../pairing";
import { ConfirmDialog, EmptyState, ErrorNotice, Icon, Loading, Status, useResource } from "./ui";
type Thumbnail = { available: boolean; url?: string; received_at?: string; expires_s?: number };

/** QR rendered locally as SVG: the pairing code never leaves this browser. */
function PairingQr({ value }: { value: string }) {
  const svg = React.useMemo(() => {
    const qr = qrcode(0, "M"); qr.addData(value, "Byte"); qr.make();
    const size = qr.getModuleCount(); const margin = 4; const total = size + margin * 2;
    let path = "";
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (qr.isDark(r, c)) path += `M${c + margin} ${r + margin}h1v1h-1z`;
    return { total, path };
  }, [value]);
  return <svg viewBox={`0 0 ${svg.total} ${svg.total}`} role="img" aria-label="QR code for pairing the candidate's phone" shapeRendering="crispEdges">
    <rect width={svg.total} height={svg.total} fill="var(--qr-light)"/><path d={svg.path} fill="var(--qr-dark)"/>
  </svg>;
}

export function ObservationMedia({ id, terminal, pairingEnabled, canPair }: { id: string; terminal: boolean; pairingEnabled: boolean; canPair?: boolean }) {
  const auth = useAuth();
  const thumbnail = useResource<Thumbnail>(() => api(`/api/v1/sessions/${id}/thumbnail`), [id]);
  const [imageError, setImageError] = React.useState(false);
  const [busy, setBusy] = React.useState(""); const [error, setError] = React.useState<unknown>(null); const [notice, setNotice] = React.useState("");
  const [confirm, setConfirm] = React.useState<"pair" | "revoke" | null>(null);
  const [pairing, setPairing] = React.useState<{ token: string; expires: number } | null>(null); const [now, setNow] = React.useState(Date.now());
  const origin = publicApiOrigin(import.meta.env.VITE_PUBLIC_API_ORIGIN, window.location.origin);
  React.useEffect(() => { const timer = setInterval(() => { setNow(Date.now()); }, 1000); return () => clearInterval(timer); }, []);
  React.useEffect(() => { const timer = setInterval(thumbnail.refresh, 10000); return () => clearInterval(timer); }, [id]);
  React.useEffect(() => { setImageError(false); }, [thumbnail.data]);
  const remaining = pairing ? Math.max(0, Math.ceil((pairing.expires - now) / 1000)) : 0;
  React.useEffect(() => { if (pairing && remaining === 0) setPairing(null); }, [pairing, remaining]);
  async function perform() {
    setBusy(confirm || ""); setError(null); setNotice("");
    try {
      if (confirm === "revoke") { await api(`/api/v1/sessions/${id}/phone-pair/revoke`, { method: "POST", body: "{}" }); setPairing(null); setNotice("Phone access removed. Earlier pairing codes and the paired phone can no longer upload."); }
      else { const result = await api(`/api/v1/sessions/${id}/pairing-token`, { method: "POST", body: "{}" }); setPairing({ token: result.token, expires: Date.now() + result.expires_s * 1000 }); setNow(Date.now()); }
    } catch (e) { setError(e); } finally { setBusy(""); setConfirm(null); }
  }
  async function copy(value: string) { try { await navigator.clipboard.writeText(value); setNotice("Copied. Share it only with this candidate."); } catch { setError(new Error("Clipboard access is unavailable. Select and copy the value shown.")); } }
  const insecure = !origin.startsWith("https://");
  return <div className="observation-content"><ErrorNotice error={error}/>{notice && <div className="notice notice-success" role="status"><Icon name="check"/><span>{notice}</span></div>}
    <div className="panel-heading"><div><h2>Latest phone snapshot</h2><p>From the candidate's paired phone. Checks for a new one every 10 seconds.</p></div><button className="icon-button" aria-label="Refresh snapshot" disabled={thumbnail.loading} onClick={thumbnail.retry}><Icon name="refresh"/></button></div><ErrorNotice error={thumbnail.error} retry={thumbnail.retry}/>
    {thumbnail.loading && !thumbnail.data ? <Loading label="Checking for a snapshot…"/> : thumbnail.data?.available && thumbnail.data.url ? <div className="snapshot-view">{imageError ? <EmptyState icon="alert" title="Snapshot couldn't be shown" description="The evidence may be temporarily unavailable. Refresh to try again." action={<button onClick={thumbnail.retry}>Refresh snapshot</button>}/> : <img src={thumbnail.data.url + (thumbnail.data.url.includes("?") ? "&" : "?") + "received=" + encodeURIComponent(thumbnail.data.received_at || "")} alt="Latest verified snapshot from the candidate's paired phone" onError={() => setImageError(true)}/>}<div className="snapshot-caption"><Status value="verified"/><span>{thumbnail.data.received_at ? "Received " + new Date(thumbnail.data.received_at).toLocaleString() : "Time received unknown"}</span></div></div> : !thumbnail.error && <EmptyState title="No snapshot yet" description="Pair the candidate's phone and start their exam. Snapshots appear once the phone uploads one."/>}
    {(canPair ?? auth.can("session.command")) && <div className="pairing-panel"><div className="panel-heading"><div><h2>Candidate's phone</h2><p>Pair only this candidate's own phone. The phone asks for their consent before using the camera.{pairingEnabled ? "" : " Phone evidence is turned off in this exam's policy."}</p></div></div><div className="panel-body"><div className="control-actions pairing-actions"><button className="button-primary" disabled={!!busy || terminal || !pairingEnabled} onClick={() => setConfirm("pair")}>{busy === "pair" ? "Creating code…" : "Pair a phone"}</button><button className="button-danger-quiet" disabled={!!busy || terminal} onClick={() => setConfirm("revoke")}>{busy === "revoke" ? "Removing…" : "Remove phone access"}</button></div>
      {pairing && <div className="pairing-details">
        <div className="pairing-qr"><PairingQr value={pairingUrl(origin, id, pairing.token)}/><p>Scan with the Phone-Proctor app on the candidate's phone.</p></div>
        <div className="pairing-fields">
          <div className="pairing-expiry"><Status value="pending"/><span>Expires in {Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}</span><button className="button-small" onClick={() => { setPairing(null); setNotice("Pairing details hidden. The code still works until it expires or you remove phone access."); }}>Hide</button></div>
          <p className="field-help">Can't scan? Enter these three values in the app instead.</p>
          <label>Server address<div className="copy-field"><code>{origin}</code><button className="button-small" onClick={() => void copy(origin)}>Copy</button></div></label>
          {insecure && <p className="field-help">Phones need an HTTPS address they can reach. Set VITE_PUBLIC_API_ORIGIN when this console is served from a local address.</p>}
          <label>Session ID<div className="copy-field"><code>{id}</code><button className="button-small" onClick={() => void copy(id)}>Copy</button></div></label>
          <label>Pairing code<div className="copy-field"><code>{pairing.token}</code><button className="button-small" onClick={() => void copy(pairing.token)}>Copy</button></div></label>
          <p className="field-help">The code works once and isn't stored in this browser. It's hidden when you leave this page.</p>
        </div>
      </div>}</div></div>}
    {confirm && <ConfirmDialog title={confirm === "pair" ? "Create a pairing code?" : "Remove phone access?"} description={confirm === "pair" ? "The code works once and expires in five minutes. Share it only with this candidate." : "The paired phone and any unused pairing codes stop working. The candidate must pair again to send new snapshots."} confirmLabel={confirm === "pair" ? "Create code" : "Remove access"} busyLabel={confirm === "pair" ? "Creating…" : "Removing…"} danger={confirm === "revoke"} busy={!!busy} onConfirm={() => void perform()} onCancel={() => setConfirm(null)}/>}
  </div>;
}
