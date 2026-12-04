import type { UserService } from "./auth.js";

/** Documented demo accounts for the assessment/demo build. Only ever created when cfg.demoAccounts is true (never in production). */
export const DEMO_ACCOUNTS = [
  { email: "admin@roehampton-homes.test", name: "Demo admin", role: "admin" as const },
  { email: "manager@roehampton-homes.test", name: "Demo manager", role: "manager" as const },
  { email: "negotiator@roehampton-homes.test", name: "Demo negotiator", role: "negotiator" as const },
];

export function ensureDemoAccounts(users: UserService, password: string): string[] {
  const existing = new Set(users.list().map((u) => u.email));
  const created: string[] = [];
  for (const a of DEMO_ACCOUNTS) {
    if (existing.has(a.email)) continue;
    users.create({ ...a, password });
    created.push(a.email);
  }
  return created;
}
