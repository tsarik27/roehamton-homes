import fs from "node:fs";
import path from "node:path";
import { createContainer } from "../app.js";
import type { LlmClient } from "../llm/claude.js";
import { qualification, receptionist } from "../agents/agents.js";
import { BuyerRequirements, EMPTY_REQUIREMENTS, type WorkflowState } from "../shared/types.js";
import { fixedClock } from "../shared/clock.js";

/**
 * AI evaluation harness. Runs each buyer message through the REAL agents
 * (Receptionist for intent, Qualification for extraction) in whichever mode
 * the container is in: live Claude or offline deterministic. Same cases, same
 * scoring, so the two modes can be compared honestly.
 */
export interface EvalCase { id: string; message: string; state?: WorkflowState; current?: Partial<BuyerRequirements>; expect: { intent?: string; requirements?: Record<string, unknown>; outOfArea?: string[] } }
export interface EvalResult { id: string; passed: boolean; checks: { field: string; expected: unknown; actual: unknown; ok: boolean }[]; mode: string; error?: string }

export function loadCases(file = path.resolve("evals/buyer-conversations.json")): EvalCase[] {
  return JSON.parse(fs.readFileSync(file, "utf8")).cases;
}

const same = (a: unknown, b: unknown) => {
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && [...a].map(String).sort().every((x, i) => x === [...b].map(String).sort()[i]);
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
};

export async function runEvals(cases: EvalCase[], llm: LlmClient | null): Promise<{ mode: string; results: EvalResult[]; passed: number; total: number; fieldAccuracy: number }> {
  const results: EvalResult[] = [];
  let mode = "offline-deterministic";
  for (const c of cases) {
    const app = createContainer({ llm, clock: fixedClock("2026-12-07T09:00:00Z"), retryDelayMs: 1, env: { NODE_ENV: "test" } });
    mode = app.runner.mode;
    const checks: EvalResult["checks"] = [];
    try {
      const email = { messageId: `<eval-${c.id}>`, from: `eval-${c.id}@example.com`, subject: "", body: c.message, channel: "email" as const };
      let existing: { contactId: string; state: WorkflowState } | null = null;
      if (c.state) {
        const contact = app.services.crm.createContact({ email: email.from, source: "email" });
        existing = { contactId: contact.id, state: c.state };
      }
      if (c.expect.intent) {
        const rec = await app.runner.run(receptionist, null, { email, existing });
        checks.push({ field: "intent", expected: c.expect.intent, actual: rec.output.intent.intent, ok: rec.output.intent.intent === c.expect.intent });
      }
      if (c.expect.requirements || c.expect.outOfArea) {
        const contact = app.services.crm.findContactByEmail(email.from) ?? app.services.crm.createContact({ email: email.from, source: "email" });
        const lead = app.services.crm.findOpenLead(contact.id) ?? app.services.crm.createLead(contact.id, "email");
        const current = BuyerRequirements.parse({ ...EMPTY_REQUIREMENTS, ...(c.current ?? {}) });
        const q = await app.runner.run(qualification, null, { leadId: lead.id, contactId: contact.id, current, message: c.message });
        for (const [k, v] of Object.entries(c.expect.requirements ?? {})) {
          const actual = (q.output.requirements as any)[k];
          checks.push({ field: k, expected: v, actual, ok: same(actual, v) });
        }
        if (c.expect.outOfArea) checks.push({ field: "outOfAreaMentions", expected: c.expect.outOfArea, actual: q.output.outOfAreaMentions, ok: c.expect.outOfArea.every((a) => q.output.outOfAreaMentions.includes(a)) });
      }
      results.push({ id: c.id, passed: checks.every((x) => x.ok), checks, mode });
    } catch (e) {
      results.push({ id: c.id, passed: false, checks, mode, error: (e as Error).message });
    } finally {
      app.db.close();
    }
  }
  const allChecks = results.flatMap((r) => r.checks);
  return { mode, results, passed: results.filter((r) => r.passed).length, total: results.length, fieldAccuracy: allChecks.length ? allChecks.filter((c) => c.ok).length / allChecks.length : 0 };
}
