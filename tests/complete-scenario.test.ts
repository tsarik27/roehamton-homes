import { describe, expect, it } from "vitest";
import request from "supertest";
import { makeApp, signedIn, auditActions } from "./helpers.js";
import { createServer } from "../src/api/server.js";
import { loadCases, runEvals } from "../src/evals/evaluate.js";
import { validateComposedQuestions } from "../src/agents/agents.js";
import type { LlmClient, LlmMessage } from "../src/llm/claude.js";

/**
 * The complete commercial scenario from the brief, driven only through public
 * and authenticated HTTP endpoints plus the background job runner.
 */
describe("Complete scenario: enquiry -> qualified lead -> viewing -> follow-up (HTTP)", () => {
  it("delivers a qualified, scheduled, followed-up buyer to the manager", async () => {
    const app = makeApp();
    const pub = request(createServer(app));
    const manager = await signedIn(app, "manager");

    // 1. A new buyer contacts the agency through the website form
    const e1 = await pub.post("/public/enquiry").send({ name: "Morgan Reid (fictional)", email: "morgan.reid@example.com", phone: "07700 900321",
      message: "Hello, I'm looking to buy a two-bedroom property in Roehampton. My maximum budget is £400,000.", privacyAck: true });
    expect(e1.status).toBe(202);
    await manager.post("/api/dev/run-jobs");
    let leads = (await manager.get("/api/leads")).body;
    expect(leads).toHaveLength(1);
    const leadId = leads[0].id;
    expect(leads[0].status).toBe("CONTACTED");

    // 2. The AI qualifies the buyer (the buyer answers the questions by email)
    await manager.post("/api/dev/simulate-inbound", { messageId: "<cs-2>", from: "morgan.reid@example.com", subject: "Re: questions",
      body: "Either a flat or a house, ideally Roehampton Village. Cash buyer, buying within 3 months. Saturdays please. A balcony would be nice." });

    // 3. The buyer profile is stored and scored
    let profile = (await manager.get(`/api/leads/${leadId}`)).body;
    expect(profile.profile).toMatchObject({ fullName: "Morgan Reid (fictional)", email: "morgan.reid@example.com", phone: "07700 900321", maxBudget: 400000, minBedrooms: 2,
      propertyType: "either", fundingPosition: "cash_buyer", purchaseTimeline: "within 3 months", location: "Roehampton, London SW15" });
    expect(profile.lead.status).toBe("HIGH_PRIORITY");
    expect(profile.lead.score_explanation.join(" ")).toMatch(/cash buyer/);

    // 4. Suitable properties found (strictly within budget, DEMO data labelled)
    expect(profile.matches.length).toBeGreaterThan(0);
    expect(profile.matches.every((m: any) => m.price <= 400000 && m.isDemo)).toBe(true);

    // 5. The manager approves the shortlist
    const approvals = (await manager.get("/api/approvals?status=pending")).body;
    expect((await manager.post(`/api/approvals/${approvals[0].id}/decision`, { decision: "approved", note: "Lovely homes - see you there." })).status).toBe(200);

    // 6. The buyer chooses a property / viewing
    const wfId = profile.workflow.id;
    await manager.post("/api/dev/simulate-inbound", { messageId: "<cs-3>", from: "morgan.reid@example.com", subject: "Re: properties", body: "Option 1 please" });

    // 7-8. Viewing scheduled and calendar updated
    const journey = (await manager.get(`/api/workflows/${wfId}`)).body;
    expect(journey.workflow.state).toBe("VIEWING_BOOKED");
    expect(journey.events).toHaveLength(1);
    const cal = (await manager.get("/api/calendar/events")).body.filter((e: any) => e.workflow_id === wfId);
    expect(cal).toHaveLength(1);

    // 9. The buyer receives confirmation (delivered by the outbox)
    await manager.post("/api/dev/run-jobs");
    const msgs = (await manager.get(`/api/workflows/${wfId}`)).body.emails.filter((m: any) => m.direction === "outbound");
    const confirmation = msgs.find((m: any) => m.subject.startsWith("Viewing confirmed"));
    expect(confirmation.status).toBe("simulated") // local demo provider: never reported as "sent";
    expect(confirmation.body).toMatch(/DEMO DATA/);

    // 10. The manager sees the updated CRM record
    profile = (await manager.get(`/api/leads/${leadId}`)).body;
    expect(profile.lead.status).toBe("VIEWING_BOOKED");
    expect(profile.lead.next_action).toMatch(/Attend viewing/);
    expect(profile.viewings).toHaveLength(1);
    const csv = (await manager.get("/api/leads.csv")).text;
    expect(csv).toMatch(/morgan.reid@example.com/);

    // 11. A post-viewing follow-up is scheduled and then sent automatically
    const fu = journey.jobs.find((j: any) => j.kind === "followup_post_viewing");
    expect(fu.status).toBe("pending");
    app.clock.set(new Date(new Date(fu.run_at).getTime() + 60_000).toISOString());
    expect((await manager.get("/api/leads")).status).toBe(401); // sessions expire (12 h) - sign in again
    const mgr2 = await signedIn(app, "manager");
    await mgr2.post("/api/dev/run-jobs");
    const after = (await mgr2.get(`/api/workflows/${wfId}`)).body;
    expect(after.workflow.state).toBe("FOLLOW_UP_SENT");
    expect(after.emails.filter((m: any) => m.direction === "outbound").at(-1)).toMatchObject({ status: "simulated" });
    expect((await mgr2.get(`/api/leads/${leadId}`)).body.lead.status).toBe("FOLLOW_UP");
    expect(auditActions(app, wfId)).toEqual(expect.arrayContaining(["approval_approved", "lead_status_change", "state_change"]));
  });
});

/* ----------------------------- AI behaviour ----------------------------- */
class ScriptedLlm implements LlmClient {
  label = "scripted"; model = "scripted"; live = false; calls = 0;
  constructor(private reply: (n: number, p: any) => LlmMessage) {}
  async createMessage(p: any) { this.calls++; return this.reply(this.calls, p); }
}

describe("AI integration behaviour", () => {
  it("when the AI API fails mid-journey the deterministic fallback completes the step and the failure is visible", async () => {
    const llm = new ScriptedLlm(() => { throw new Error("529 overloaded"); });
    const app = makeApp(llm);
    const r = await app.orchestrator.handleInbound({ messageId: "<ai-1>", from: "aifail@example.com", subject: "", body: "2 bed flat in Roehampton, budget £400,000" });
    expect(r.state).toBe("AWAITING_CUSTOMER_INFO");
    expect(auditActions(app, r.workflowId!)).toContain("llm_failed_fallback");
    const usage = app.db.prepare("SELECT status, error FROM llm_usage").all() as any[];
    expect(usage.length).toBeGreaterThan(0);
    expect(usage.every((u) => u.status === "error")).toBe(true);
    // The message was written from the template, and says so
    expect(app.services.email.list({ workflowId: r.workflowId! }).find((m) => m.direction === "outbound")!.generated_by).toBe("template");
  });

  it("records token usage for successful Claude calls (test double reporting usage)", async () => {
    const llm = new ScriptedLlm((n) => n === 1
      ? { stop_reason: "tool_use", usage: { input_tokens: 120, output_tokens: 30 }, content: [{ type: "tool_use", id: "t1", name: "submit_result", input: { intent: { intent: "buyer_enquiry", confidence: 0.9, reason: "x" }, contactId: "C", leadId: null, isNewContact: false, customerName: null } }] }
      : { stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 }, content: [] });
    const app = makeApp(llm);
    const { receptionist } = await import("../src/agents/agents.js");
    await app.runner.run(receptionist, "WF-u", { email: { messageId: "<u>", from: "u@example.com", subject: "", body: "hi", channel: "email" }, existing: null });
    const row = app.db.prepare("SELECT agent, input_tokens, output_tokens, status FROM llm_usage").get() as any;
    expect(row).toMatchObject({ agent: "receptionist", input_tokens: 120, output_tokens: 30, status: "ok" });
  });

  it("Claude-written question emails are accepted only if they add no facts, prices, links or advice", () => {
    const qs = ["What is your maximum purchase budget?", "When are you hoping to buy?"];
    expect(validateComposedQuestions("Dear Sam,\n\nThanks for getting in touch! Could you tell us:\n1. What is your maximum budget?\n2. When are you hoping to buy?", qs)).not.toBeNull();
    expect(validateComposedQuestions("Dear Sam, we have RH-001 at £375,000 - interested? When are you buying?", qs)).toBeNull();
    expect(validateComposedQuestions("Dear Sam, we recommend a mortgage from X. What budget? When?", qs)).toBeNull();
    expect(validateComposedQuestions("Dear Sam, see https://evil.example for more. Budget? When?", qs)).toBeNull();
  });

  it("the overview and /auth/me state OFFLINE DETERMINISTIC MODE when no API key is configured", async () => {
    const app = makeApp(null, { llm: undefined, env: { LLM_MODE: "auto" } });
    expect(app.runner.mode).toBe("offline-deterministic");
    expect(app.aiStatus.mode).toBe("not_configured");
    expect(app.aiStatus.notes).toMatch(/OFFLINE DETERMINISTIC MODE: live AI is unavailable because ANTHROPIC_API_KEY is not set/);
    const http = await signedIn(app, "viewer");
    expect((await http.get("/api/auth/me")).body.aiStatus.mode).toBe("not_configured");
  });
});

describe("AI evaluation suite (offline baseline)", () => {
  it("runs every case through the real agents; records the known offline limitation honestly", async () => {
    const out = await runEvals(loadCases(), null);
    expect(out.mode).toBe("offline-deterministic");
    expect(out.total).toBeGreaterThanOrEqual(19);
    const failed = out.results.filter((r) => !r.passed).map((r) => r.id);
    // Known limitation of the rule-based mode (documented): numbers written as words.
    expect(failed).toEqual(["words-number-budget"]);
  });
});
