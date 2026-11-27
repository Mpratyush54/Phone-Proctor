import React from "react";
import { Link } from "react-router-dom";
import { Icon } from "../components/ui";
import "./product-home.css";

const observationDemo = "/demo/observation";
const workspaces = [
  { to: "/exams", icon: "exams", title: "Exams", detail: "Question papers, candidate enrollment, and the live proctor desk." },
  { to: "/review", icon: "review", title: "Evidence review", detail: "Session observations and the evidence that needs a closer look." },
  { to: "/appeals", icon: "appeals", title: "Appeals", detail: "Independent review and the record of a contested finding." },
  { to: "/platform", icon: "health", title: "System health", detail: "Service availability and the state of your exam infrastructure." },
];

function ProductMark() {
  return <Link to="/" className="product-mark" aria-label="Phone-Proctor home"><span><Icon name="shield" size={21}/></span>Phone-Proctor</Link>;
}

function SampleScreen({ number }: { number: number }) {
  return <div className="product-seat-screen">
    <div className="product-mini-browser"><span/><span/><span/><i>Practice assessment</i></div>
    <div className="product-mini-assessment"><div><b>Reasoning</b><span>Question {number + 1} of 12</span></div><p>Which number continues the sequence?</p><strong>4 <span>8</span> 12 <span>16</span> ?</strong><div className="product-mini-options"><i>18</i><i className="chosen">20 <Icon name="check" size={7}/></i><i>22</i><i>24</i></div><div className="product-mini-saved"><Icon name="check" size={7}/>Sample answer saved</div></div>
    <span className="product-feed-label">Screen</span>
  </div>;
}

function SampleCamera({ index, type }: { index: number; type: "Webcam" | "Phone" }) {
  return <div className={type === "Webcam" ? "product-seat-camera" : "product-seat-phone"} style={{ backgroundPosition: `${index % 3 * 50}% ${Math.floor(index / 3) * 100}%` }}>
    <span className="product-feed-label">{type}</span>
  </div>;
}

function RoomPreview() {
  return <Link className="product-preview-link" to={observationDemo} aria-label="Explore the synthetic exam room in the observation demo">
    <div className="product-room" aria-hidden="true">
      <div className="product-room-topbar"><div className="product-room-brand"><span><Icon name="shield" size={14}/></span>Phone-Proctor<span className="product-room-slash">/</span><span>Exam room</span></div><span className="product-room-demo"><i/>Synthetic preview</span></div>
      <div className="product-room-heading"><div><span>APPLIED REASONING</span><strong>One room. Every perspective.</strong></div><div className="product-room-context"><span><Icon name="people" size={13}/>6 sample candidates</span><span>Room view<Icon name="exams" size={12}/></span></div></div>
      <div className="product-room-grid">{Array.from({ length: 6 }, (_, index) => <div className={`product-room-seat ${index === 3 ? "product-room-seat-review" : ""}`} key={index}>
        <div className="product-seat-heading"><span className="product-seat-order">{String(index + 1).padStart(2, "0")}</span><strong>Candidate {String(index + 1).padStart(2, "0")}</strong>{index === 3 ? <span className="product-seat-review">Review</span> : <span className="product-seat-state"><i/>In exam</span>}</div>
        <div className="product-seat-feeds"><SampleScreen number={index}/><div className="product-seat-secondary"><SampleCamera index={index} type="Webcam"/><SampleCamera index={index} type="Phone"/></div></div>
        <div className="product-seat-footer"><span>Display · webcam · phone</span><span>Sample session<Icon name="arrow" size={9}/></span></div>
      </div>)}</div>
      <div className="product-room-review"><span className="product-review-symbol"><Icon name="alert" size={16}/></span><div><strong>Candidate 04</strong><p>Phone snapshot has stopped updating</p></div><span className="product-review-link">View candidate<Icon name="arrow" size={13}/></span></div>
    </div>
    <span className="product-preview-open">Explore the observation demo<Icon name="arrow" size={15}/></span>
  </Link>;
}

export function ProductHome() {
  React.useEffect(() => {
    const previous = document.title;
    document.title = "Phone-Proctor · Exam operations";
    return () => { document.title = previous; };
  }, []);

  return <div className="product-home">
    <a className="skip-link" href="#product-content">Skip to content</a>
    <header className="product-header"><div className="product-width product-header-inner"><ProductMark/><nav aria-label="Product navigation"><a href="#workflow">How it works</a><Link to={observationDemo}>Observation demo</Link><a href="#workspaces">Workspaces</a></nav><Link className="product-staff-link" to="/exams">Staff sign in<Icon name="arrow" size={14}/></Link></div></header>
    <main className="product-main" id="product-content">
      <section className="product-hero product-width">
        <div className="product-hero-heading"><div className="product-intro"><p className="product-kicker"><Icon name="shield" size={13}/>Exam proctoring for institutions</p><h1>The exam room,<br/><span>in one workspace.</span></h1></div><div className="product-hero-description"><p>Monitor candidate screens, webcams, and phone snapshots side by side. Open a review alert without leaving the room.</p><div className="product-actions"><Link className="product-action product-action-main" to={observationDemo}>Explore the demo<Icon name="arrow" size={15}/></Link><a className="product-action product-action-quiet" href="#workspaces">Find your workspace</a></div><span className="product-demo-caption">Sample exam room. No sign-in required.</span></div></div>
        <RoomPreview/>
        <div className="product-preview-caption"><span><Icon name="lock" size={12}/>Real observation requires consent and authorized staff access.</span><span>Sample screens and fictional candidates</span></div>
      </section>

      <section className="product-width product-section" id="workflow" aria-labelledby="workflow-heading">
        <div className="product-section-heading"><div><span className="product-eyebrow">ONE CONNECTED WORKFLOW</span><h2 id="workflow-heading">From the first setup<br/>to the final review.</h2></div><p>A dedicated candidate app.<br/> A shared workspace for the people overseeing it.</p></div>
        <ol className="product-steps"><li><div><span className="product-step-icon"><Icon name="exams" size={18}/></span><span>BEFORE THE EXAM</span></div><h3>Prepare the session</h3><p>Set the paper and observation policy. Enroll candidates on the devices approved by your institution.</p></li><li><div><span className="product-step-icon"><Icon name="people" size={18}/></span><span>DURING THE EXAM</span></div><h3>Keep the room in view</h3><p>Follow session states and consented previews. Open the candidate context when an observation needs attention.</p></li><li><div><span className="product-step-icon"><Icon name="review" size={18}/></span><span>AFTER THE EXAM</span></div><h3>Review with context</h3><p>Return to the timeline and available evidence. Record findings and support an independent appeal.</p></li></ol>
      </section>

      <section className="product-workspace-band" id="workspaces" aria-labelledby="workspaces-heading"><div className="product-width product-section product-entry-grid"><div className="product-entry-intro"><span className="product-eyebrow">STAFF DIRECTORY</span><h2 id="workspaces-heading">Your workspaces.</h2><p>Go straight to the tools you need.<br/>Access follows your institution and assigned role.</p><Link className="product-demo-text" to={observationDemo}>Looking around? Open the demo<Icon name="arrow" size={14}/></Link></div><div className="product-workspaces">{workspaces.map(({ to, icon, title, detail }) => <Link className="product-workspace-row" to={to} key={to}><span className="product-entry-icon"><Icon name={icon} size={18}/></span><span><strong>{title}</strong><small>{detail}</small></span><Icon name="arrow" size={15}/></Link>)}</div></div></section>

      <section className="product-width product-candidate" id="candidate-app" aria-labelledby="candidate-app-heading"><span className="product-entry-icon"><Icon name="lock" size={20}/></span><div><h2 id="candidate-app-heading">Here to take an exam?</h2><p>Open the Phone-Proctor desktop app supplied by your institution. Your invigilator will provide your enrollment details.</p></div><span className="product-candidate-label">Candidate access</span></section>
    </main>
    <footer className="product-footer"><div className="product-width product-footer-inner"><ProductMark/><span>Exam operations, with care.</span><nav aria-label="Footer navigation"><Link to={observationDemo}>Observation demo</Link><a href="#candidate-app">Candidate app</a><Link to="/exams">Staff workspace</Link></nav></div></footer>
  </div>;
}


