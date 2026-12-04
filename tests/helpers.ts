import request from "supertest";
import { createContainer, type AppContainer, type ContainerOptions } from "../src/app.js";
import { createServer } from "../src/api/server.js";
import { mutableClock, type MutableClock } from "../src/shared/clock.js";
import type { LlmClient } from "../src/llm/claude.js";

/** Monday 7 December 2026, 09:00 London time - pinned so calendar results are reproducible. */
export const TEST_NOW = "2026-12-07T09:00:00Z";

export type TestApp = AppContainer & { clock: MutableClock };

/** Isolated app: in-memory DB, fixed (movable) clock, test env only (machine env vars are ignored). */
export function makeApp(llm: LlmClient | null = null, extra: Partial<ContainerOptions> = {}): TestApp {
  return createContainer({ clock: mutableClock(TEST_NOW), llm, retryDelayMs: 1, env: { NODE_ENV: "test", ...(extra.env ?? {}) }, ...extra }) as TestApp;
}

let n = 0;
export function inbound(app: AppContainer, from: string, body: string, extra: Record<string, unknown> = {}) {
  n++;
  return app.orchestrator.handleInbound({ messageId: `<t-${n}-${Math.random()}@test>`, from, subject: "Enquiry", body, ...extra });
}

export const FIRST_ENQUIRY = "Hello, I'm looking to buy a two-bedroom property in Roehampton. My maximum budget is £400,000.\n\nThanks,\nJordan";
export const FULL_REPLY = "Either a flat or a house is fine, ideally near Roehampton Village. We'd like to buy within 3 months and we have a mortgage agreement in principle. Weekday evenings or Saturday mornings are best.";

/** Drive a customer to the point where the shortlist has been approved and sent. */
export async function toShortlistSent(app: AppContainer, email = "buyer@example.com") {
  const r = await inbound(app, email, FIRST_ENQUIRY, { fromName: "Jordan Ellis" });
  await inbound(app, email, FULL_REPLY);
  const approval = app.orchestrator.listApprovals("pending").find((a) => a.workflow_id === r.workflowId)!;
  await app.orchestrator.decideApproval(approval.id, "approved", "Test Negotiator");
  return r.workflowId!;
}

export function outbound(app: AppContainer, wfId: string) {
  return app.services.email.list({ workflowId: wfId }).filter((e) => e.direction === "outbound");
}

export function auditActions(app: AppContainer, wfId?: string): string[] {
  return (app.audit.list(wfId) as any[]).map((r) => r.action);
}

/** Signed-in HTTP agent for API tests (cookie session + CSRF header). */
export async function signedIn(app: AppContainer, role: "admin" | "manager" | "negotiator" | "viewer" = "admin") {
  const email = `${role}-${Math.random().toString(36).slice(2, 7)}@agency.test`;
  const password = "correct-horse-42-battery";
  app.users.create({ email, name: `Test ${role}`, role, password });
  const agent = request.agent(createServer(app));
  const res = await agent.post("/api/auth/login").send({ email, password });
  if (res.status !== 200) throw new Error(`login failed: ${res.status} ${JSON.stringify(res.body)}`);
  const h = { "x-requested-with": "rh-dashboard" };
  return {
    agent,
    get: (url: string) => agent.get(url).set(h),
    post: (url: string, body?: unknown) => agent.post(url).set(h).send(body as any),
    patch: (url: string, body?: unknown) => agent.patch(url).set(h).send(body as any),
    put: (url: string, body?: unknown) => agent.put(url).set(h).send(body as any),
  };
}
