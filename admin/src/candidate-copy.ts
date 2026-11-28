import { plural } from "./labels";

/** How an attempt was finalized (server `receipt.reason`). `removed`: staff removed the candidate (#118). */
export type ReceiptReason = "submitted" | "time_limit" | "session_ended" | "exam_closed" | "removed";
export type PauseView = { pauseReason?: "staff" | "phone_lost" | "rescan_required"; clockCapMinutes?: number; clockCapReached?: boolean };

/**
 * What the paused page says, truthfully: why it is paused and how much paused time can come back (#118).
 * The page puts the autosave note (autosave.savedNote, #117) in front: whether everything is saved.
 */
export function pausedMessage(view: PauseView): [string, string] {
  const cap = view.clockCapMinutes;
  const limit = cap === undefined ? "" : cap === 0 ? " Paused time is not added back in this exam."
    : ` Paused time is added back, up to ${plural(cap, "minute")} in total for the whole exam.`;
  if (view.clockCapReached) {
    return ["Your exam is paused", `The time added back has reached the ${plural(cap ?? 0, "minute")} limit, so no more paused time is added back. Your invigilator will decide how to continue.`];
  }
  if (view.pauseReason === "phone_lost") {
    return ["Your exam is paused: your phone is not connected", `The clock is stopped. Put your phone back in place with the Phone-Proctor app open; your invigilator will check its view and let you continue.${limit}`];
  }
  if (view.pauseReason === "rescan_required") {
    return ["Your exam is paused: scan your room again", `Your laptop was offline for a while. The clock is stopped. Scan your room and place your phone again with the Phone-Proctor app to continue.${limit}`];
  }
  return ["Your exam is paused", `The clock is stopped. Your invigilator will resume your exam.${limit}`];
}

/**
 * What the page says while live supervision is lost (#117, #121). It is the server's doing, not the
 * candidate's: the clock stays stopped and nobody is submitted while it lasts, even past the
 * time-back limit. Past the limit no more time comes back, so time that ran out before supervision
 * returns ends the exam then: say so.
 */
export function supervisionMessage(view: Pick<PauseView, "clockCapMinutes" | "clockCapReached"> & { started?: boolean }): [string, string] {
  const cap = view.clockCapMinutes;
  const why = "Live supervision is not available right now. This is a problem on our side, not something you did.";
  const open = "Keep this page and the Phone-Proctor app open.";
  if (view.started === false) return ["Waiting for your invigilator", `${why} Your exam starts once supervision is back; your time has not started. ${open}`];
  if (view.clockCapReached) {
    return ["Waiting for your invigilator", `${why} You won't be submitted while you wait, but the time added back has reached the ${plural(cap ?? 0, "minute")} limit, so no more waiting time is added back. Your invigilator will decide how to continue. If supervision returns after your time is used up, your saved answers are submitted. ${open}`];
  }
  const limit = cap === undefined ? "Time lost is added back." : cap === 0 ? "Time lost is not added back in this exam."
    : `Time lost is added back, up to ${plural(cap, "minute")} in total for the whole exam.`;
  return ["Waiting for your invigilator", `${why} The clock is stopped and you won't be submitted while you wait. ${limit} ${open}`];
}

/** The receipt card's heading and sentence for each way an attempt is finalized (#118). */
export function receiptMessage(reason: ReceiptReason, saved: number, total: number): [string, string] {
  const answers = `${saved} of ${plural(total, "answer")}`;
  if (reason === "removed") return ["You were removed from the exam", `Your invigilator removed you from this exam. ${answers} saved until then ${saved === 1 ? "was" : "were"} recorded and can't be changed.`];
  return ["Your exam has been submitted", `${answers} saved. ${reason === "time_limit" ? "Time ran out, so your saved answers were submitted for you."
    : reason === "session_ended" ? "Your invigilator ended the exam, so your saved answers were submitted."
    : reason === "exam_closed" ? "The exam was closed, so your saved answers were submitted."
    : "Your answers are now locked."}`];
}
