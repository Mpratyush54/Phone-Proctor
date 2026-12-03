import { Icon } from "./ui";
import { aiAlarmText, aiBehindText, type AiWorkerStatus } from "../queue";

/**
 * Exam-wide alarm: the server-side AI checks stopped polling during a live exam (#118).
 * The visible text keeps its duration current; only a fixed sentence is announced, once, when the
 * alarm appears, so screen readers aren't interrupted on every refresh.
 */
export function AiChecksAlarm({ silentS }: { silentS?: number }) {
  return <div className="notice notice-error"><Icon name="alert"/><span>{aiAlarmText(silentS)}</span>
    <span className="sr-only" role="alert">Automatic checks have stopped. Watch candidates directly.</span></div>;
}

/** Exam-wide warning (#154): a worker shard cannot keep up. The checks run; flags may come late or be missed. */
export function AiChecksBehind({ status, now }: { status: AiWorkerStatus; now: number }) {
  return <div className="notice notice-warning"><Icon name="alert"/><span>{aiBehindText(status, now)}</span>
    <span className="sr-only" role="alert">Automatic checks are behind. Watch candidates directly.</span></div>;
}
