/**
 * The live desk's Alerts popup and its "Recent live signals" list (#145). Pure so it is unit tested.
 *
 * A live signal is something that just happened to a candidate's devices (a face missing, the phone
 * going quiet). Both the popup and the list show the same set: problems from the last two minutes the
 * invigilator has not dismissed. Recoveries ("restored", "reconnected", "responding again") are never
 * alerts: they would pop up as the "Latest alert" while the Alerts count reads 0. The tile footer
 * still shows them, as recovered, next to the candidate they belong to.
 */
import { RECOVERY_SIGNALS } from "./attention.ts";

export const ALERT_WINDOW_MS = 2 * 60_000;

export type LiveSignal<S> = { seat: S; observation: { label: string; at: number }; key: string };

/** `dismissed` maps a signal's key to the time of the signal that was dismissed (a new one shows again). */
export function wallSignals<S extends { id: string; observations?: { label: string; at: number }[] }>(seats: readonly S[],
  referenceTime: number | undefined, dismissed: Readonly<Record<string, number>>): { recent: LiveSignal<S>[]; latest?: LiveSignal<S> } {
  const recent = seats.flatMap((seat) => (seat.observations ?? []).map((observation) => ({ seat, observation, key: `${seat.id}:${observation.label}` })))
    .filter(({ observation, key }) => !RECOVERY_SIGNALS.test(observation.label)
      && (referenceTime == null || observation.at >= referenceTime - ALERT_WINDOW_MS) && dismissed[key] !== observation.at)
    .sort((a, b) => b.observation.at - a.observation.at);
  return { recent, latest: recent[0] };
}
