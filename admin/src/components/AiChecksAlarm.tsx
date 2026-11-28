import { Icon } from "./ui";
import { aiAlarmText } from "../queue";

/**
 * Exam-wide alarm: the server-side AI checks stopped polling during a live exam (#118).
 * The visible text keeps its duration current; only a fixed sentence is announced, once, when the
 * alarm appears, so screen readers aren't interrupted on every refresh.
 */
export function AiChecksAlarm({ silentS }: { silentS?: number }) {
  return <div className="notice notice-error"><Icon name="alert"/><span>{aiAlarmText(silentS)}</span>
    <span className="sr-only" role="alert">Automatic checks have stopped. Watch candidates directly.</span></div>;
}
