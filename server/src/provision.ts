import { parseArgs } from "node:util";
import { loadConfig } from "./config.js";
import { Store, ROLE_PERMS, type Role } from "./store.js";
import { DurableStore } from "./db/checkpoint.js";
import { upsertOrganization } from "./db/persist.js";
import { closePool } from "./db/pool.js";

async function main() {
  const { values } = parseArgs({ options: {
    "org-name": { type: "string" }, "org-slug": { type: "string" },
    email: { type: "string" }, subject: { type: "string" }, name: { type: "string" },
    roles: { type: "string" },
  } });
  for (const key of ["org-name", "org-slug", "email", "subject", "name", "roles"] as const) {
    if (!values[key]?.trim()) throw new Error(`Missing --${key}`);
  }
  const roles = [...new Set(values.roles!.split(",").map((r) => r.trim()))] as Role[];
  if (!roles.length || roles.some((role) => !Object.hasOwn(ROLE_PERMS, role))) throw new Error("Unknown staff role");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(values["org-slug"]!)) throw new Error("Use a lowercase organization slug");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(values.email!)) throw new Error("Invalid staff email");
  const cfg = loadConfig();
  if (!cfg.DATABASE_URL) throw new Error("DATABASE_URL required");
  const store = new Store(cfg.TOKEN_PEPPER);
  const durable = new DurableStore(store, cfg.DATABASE_URL, cfg.SESSION_SECRET);
  await durable.initialize();
  try {
    const result = await durable.run(async () => {
      const org = [...store.orgs.values()].find((o) => o.slug === values["org-slug"])
        || store.createOrg(values["org-name"]!, values["org-slug"]!);
      await upsertOrganization(org);
      const user = store.upsertUser(values.email!, cfg.OIDC_ISSUER, values.subject!, values.name!);
      store.memberships.set(`${org.id}:${user.id}`, { orgId: org.id, userId: user.id });
      for (const role of roles) {
        if (!store.roles.some((r) => r.orgId === org.id && r.userId === user.id && r.role === role)) {
          store.roles.push({ orgId: org.id, userId: user.id, role });
        }
      }
      store.audit.push({ orgId: org.id, actorId: user.id, action: "operator.provision", payload: { roles } });
      return { organization_id: org.id, user_id: user.id, roles };
    });
    console.log(JSON.stringify(result));
  } finally { await durable.close(); await closePool(); }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
