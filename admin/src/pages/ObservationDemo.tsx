import React from "react";
import { Link } from "react-router-dom";
import { Icon } from "../components/ui";
import { ProctorWall, type WallSeat } from "../components/ProctorWall";
import type { TileSize } from "../navigation";
import "./observation-demo.css";

const sampleNames = ["Amira Rao", "Jamie Chen", "Sam Morgan", "Noah Hassan", "Maya Patel", "Alex Rivera"];

function samplePhoto(view: "webcams" | "phones", index: number) {
  return <div className={`obs-sample-photo is-${view}`} role="img" aria-label={view === "webcams" ? "Simulated candidate webcam" : "Simulated phone view of the desk"}
    style={{ backgroundPosition: `${index % 3 * 50}% ${index < 3 ? 0 : 100}%` }}/>;
}

function sampleScreen(index: number) {
  return <div className="obs-sample-screen" role="img" aria-label="Simulated candidate exam screen">
    <div><span><Icon name="shield" size={10}/> Practice exam</span><small>Question {index + 2} of 12</small></div>
    <div className="obs-sample-paper"><strong>Numerical reasoning</strong><i/><i/><i/></div>
  </div>;
}

export function ObservationDemo() {
  const [signal, setSignal] = React.useState(() => Date.now());
  const [size, setSize] = React.useState<TileSize>("m"); const [attentionOnly, setAttentionOnly] = React.useState(false);
  const [rail, setRail] = React.useState(true); const [selected, setSelected] = React.useState<string>();
  React.useEffect(() => {
    const previous = document.title;
    document.title = "Observation wall demo · Phone-Proctor";
    return () => { document.title = previous; };
  }, []);
  const seats: WallSeat[] = sampleNames.map((name, index) => ({
    id: String(index + 1), name, connection: "online", state: "In exam",
    screen: { message: "Screen preview", preview: sampleScreen(index), badge: "Demo" },
    webcam: { message: "Webcam preview", preview: samplePhoto("webcams", index), badge: "Demo" },
    phone: index === 5 ? { message: "Phone unpaired" } :
      { message: "Phone snapshot", preview: samplePhoto("phones", index), badge: index === 3 ? "Stale · 21s" : `${3 + index}s ago`, tone: index === 3 ? "attention" : undefined },
    observations: index === 3 ? [{ label: "Phone snapshot has stopped updating", at: signal }] : undefined,
  }));

  return <div className="obs-demo">
    <a className="skip-link" href="#obs-content">Skip to candidate wall</a>
    <header className="obs-demo-header"><div className="obs-demo-width">
      <Link className="obs-demo-brand" to="/"><span><Icon name="shield" size={20}/></span>Phone-Proctor</Link>
      <Link className="button" to="/exams">Staff sign in <Icon name="arrow" size={15}/></Link>
    </div></header>
    <main id="obs-content" className="obs-demo-main obs-demo-width">
      <Link className="back-link" to="/"><Icon name="back" size={14}/>Product</Link>
      <div className="obs-demo-title"><div><h1>Observation wall demo</h1><p>Six simulated candidates. All three views stay together when you open a review alert.</p></div><span>Simulated data</span></div>
      <ProctorWall seats={seats} status="Practice room" referenceTime={Date.now()} size={size} onSize={setSize} attentionOnly={attentionOnly} onAttentionOnly={setAttentionOnly} railOpen={rail} onRail={setRail} selected={selected} onSelect={setSelected}
        actions={<button className="button-small" onClick={() => setSignal((current) => Math.max(Date.now(), current + 1))}>Replay sample alert</button>}/>
    </main>
  </div>;
}
