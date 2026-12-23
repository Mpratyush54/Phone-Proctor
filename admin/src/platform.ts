/** Rows for the Platform health service list (#120). Pure so it can be unit tested. */

const services: Record<string, { label: string; icon: string }> = {
  postgres: { label: "Database", icon: "database" },
  redis: { label: "Presence service", icon: "people" },
  object: { label: "Evidence storage", icon: "box" },
  livekit: { label: "Live observation", icon: "live" },
  fanout: { label: "Event delivery", icon: "broadcast" },
  source: { label: "Presence source", icon: "people" },
  redis_ttl_s: { label: "Presence lifetime", icon: "clock" },
};
/** Details of the presence service; meaningless while it is turned off. */
const PRESENCE_DETAILS = new Set(["source", "redis_ttl_s"]);

export type ServiceRow = { key: string; label: string; icon: string; value: unknown };

export function serviceRows(checks: Record<string, unknown>): ServiceRow[] {
  const presenceOff = checks.redis === "disabled";
  return Object.entries(checks)
    .filter(([key]) => !(presenceOff && PRESENCE_DETAILS.has(key)))
    .map(([key, value]) => ({ key, value, label: services[key]?.label ?? key.replaceAll("_", " "), icon: services[key]?.icon ?? "health" }));
}
