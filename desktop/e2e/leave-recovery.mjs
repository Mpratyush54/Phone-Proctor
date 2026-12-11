/**
 * After the lockdown attack's apps forced to the front (lockdown-phase.mjs): each one held the
 * foreground until the lock pushed it back. When the laptop's leave detection (the 250 ms
 * workspace check) sampled that moment, it registered a leave: observation stops, the laptop
 * reports DEGRADED and the exam stays interrupted until an invigilator resumes it (EXAM_RESUME
 * with the current control generation, as the console's "Resume exam" does). Nothing resumes it
 * by itself: the server's automatic resume (#127) is only for a dropped connection.
 * Whether a short forced leave is sampled is timing, so the phase must handle both outcomes.
 */

const seqOf = (event) => event.seq_no ?? event.seq ?? 0;
const bodyOf = (event) => event.payload ?? event;

/** The server's event rows after sequence `seq` (the journal head when the attack started). */
export function sinceSeq(events, seq) {
  return events.filter((event) => seqOf(event) > seq);
}

/**
 * The next step for `session` (the server's view) given the laptop events since the attack.
 * `resumedGeneration`: the control generation the e2e already sent a resume for.
 */
export function leaveRecovery(session, events, resumedGeneration) {
  const leave = events.some((event) => bodyOf(event).event_type === "OBSERVATION_UNAVAILABLE" && bodyOf(event).capability === "workspace");
  if (session.desired !== "IN_EXAM") return { action: "wait", leave };
  if (session.observed === "IN_EXAM") return { action: "done", leave };
  if (session.observed === "DEGRADED" && leave && resumedGeneration !== session.controlGen) {
    return { action: "resume", leave, generation: session.controlGen };
  }
  return { action: "wait", leave };
}

/** The highest sequence among the server's event rows (0 when there are none). */
export function headSeq(events) {
  return events.reduce((high, event) => Math.max(high, seqOf(event)), 0);
}
