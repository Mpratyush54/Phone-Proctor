import { Icon } from "./ui";
import { mediaAlarmText } from "../queue";

/**
 * Exam-wide alarm: live video stopped for most candidates at once, a media server problem (#144 L1,
 * #152 F3). Their lost streams are not flagged one by one while it lasts, so staff watch directly.
 * As AiChecksAlarm, the visible text keeps its duration current and only a fixed sentence is
 * announced, once, when the alarm appears.
 */
export function MediaOutageAlarm({ since, now }: { since: number; now: number }) {
  return <div className="notice notice-error" data-testid="media-outage-alarm"><Icon name="alert"/><span>{mediaAlarmText(since, now)}</span>
    <span className="sr-only" role="alert">Live video stopped for most candidates. Watch candidates directly.</span></div>;
}
