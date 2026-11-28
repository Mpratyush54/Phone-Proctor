import { Icon } from "./ui";
import { aiAlarmText } from "../queue";

/** Exam-wide alarm: the server-side AI checks stopped polling during a live exam (#118). */
export function AiChecksAlarm({ silentS }: { silentS?: number }) {
  return <div className="notice notice-error" role="alert"><Icon name="alert"/><span>{aiAlarmText(silentS)}</span></div>;
}
