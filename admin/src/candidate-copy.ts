import { plural } from "./labels";

/** How an attempt was finalized (server `receipt.reason`). `removed`: staff removed the candidate (#118). */
export type ReceiptReason = "submitted" | "time_limit" | "session_ended" | "exam_closed" | "removed";
export type PauseView = { pauseReason?: "staff" | "phone_lost" | "rescan_required"; clockCapMinutes?: number; clockCapReached?: boolean };

/** What the paused page says, truthfully: why it is paused and how much paused time can come back (#118). */
export function pausedMessage(view: PauseView): [string, string] {
  const cap = view.clockCapMinutes;
  const limit = cap === undefined ? "" : cap === 0 ? " Paused time is not added back in this exam."
    : ` Paused time is added back, up to ${plural(cap, "minute")} in total for the whole exam.`;
  if (view.clockCapReached) {
    return ["Your exam is paused", `Your answers are saved. The time added back has reached the ${plural(cap ?? 0, "minute")} limit, so no more paused time is added back. Your invigilator will decide how to continue.`];
  }
  if (view.pauseReason === "phone_lost") {
    return ["Your exam is paused: your phone is not connected", `Your answers are saved and the clock is stopped. Put your phone back in place with the Phone-Proctor app open; your invigilator will check its view and let you continue.${limit}`];
  }
  if (view.pauseReason === "rescan_required") {
    return ["Your exam is paused: scan your room again", `Your laptop was offline for a while. Your answers are saved and the clock is stopped. Scan your room and place your phone again with the Phone-Proctor app to continue.${limit}`];
  }
  return ["Your exam is paused", `Your answers are saved and the clock is stopped. Your invigilator will resume your exam.${limit}`];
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
