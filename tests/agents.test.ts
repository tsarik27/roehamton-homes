import { describe, expect, it } from "vitest";
import { makeApp, auditActions } from "./helpers.js";
import { findSlots } from "../src/agents/tools.js";
import { rankProperties, computeMissing, mergeRequirements } from "../src/agents/agents.js";
import { EMPTY_REQUIREMENTS } from "../src/shared/types.js";
import { matching } from "../src/agents/agents.js";
import type { LlmClient, LlmMessage } from "../src/llm/claude.js";

describe("Tool gateway (least privilege, validation, retry, audit)", () => {
  it("denies tools outside an agent's allow-list", async () => {
    const app = makeApp();
    await expect(app.gateway.call("receptionist", null, "email_send", { to: "a@example.com", subject: "s", body: "b" })).rejects.toMatchObject({ code: "FORBIDDEN_TOOL" });
    await expect(app.gateway.call("matching", null, "calendar_book_viewing", {})).rejects.toMatchObject({ code: "FORBIDDEN_TOOL" });
    expect(auditActions(app)).toContain("tool_denied");
  });

  it("validates tool input before touching the mock system", async () => {
    const app = makeApp();
    await expect(app.gateway.call("matching", null, "property_get", { propertyId: "DROP TABLE" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(auditActions(app)).toContain("tool_validation_failed");
  });

  it("retries transient failures with backoff and succeeds", async () => {
    const app = makeApp();
    app.faults.set("properties", 2);
    const p = await app.gateway.call("matching", null, "property_get", { propertyId: "RH-001" });
    expect(p.id).toBe("RH-001");
    expect(auditActions(app).filter((a) => a === "tool_retry")).toHaveLength(2);
  });

  it("gives up after 3 attempts and surfaces SERVICE_UNAVAILABLE", async () => {
    const app = makeApp();
    app.faults.set("properties", 3);
    await expect(app.gateway.call("matching", null, "property_get", { propertyId: "RH-001" })).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    expect(auditActions(app)).toContain("tool_error");
  });

  it("does not retry non-transient errors", async () => {
    const app = makeApp();
    await expect(app.gateway.call("matching", null, "property_get", { propertyId: "RH-999" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(auditActions(app).filter((a) => a === "tool_retry")).toHaveLength(0);
  });

  it("exposes JSON-schema tool definitions to the LLM per agent", () => {
    const tools = makeApp().gateway.anthropicToolsFor("matching").map((t) => t.name);
    expect(tools).toEqual(expect.arrayContaining(["property_search", "property_get", "crm_update_lead", "document_create"]));
    expect(tools).not.toContain("email_send");
  });
});

describe("Scheduling logic", () => {
  const app = makeApp();
  const props = ["RH-001", "RH-002"].map((id) => app.services.properties.get(id));
  const isFree = (n: string, s: string, e: string) => app.services.calendar.isFree(n, s, e);

  it("respects property windows, customer preferences and negotiator diaries", () => {
    const slots = findSlots({ properties: props, prefs: ["weekday_evening"], nowLocal: "2026-12-07T09:00", days: 14, maxSlots: 6, perProperty: 2, negotiators: ["NEG-01", "NEG-02"], isFree });
    expect(slots.length).toBeGreaterThan(0);
    for (const s of slots) {
      expect(s.start.slice(11) >= "17:00").toBe(true);
      expect(isFree(s.negotiatorId, s.start, s.end)).toBe(true);
    }
    expect(new Set(slots.map((s) => s.start)).size).toBe(slots.length); // distinct times
    expect(slots[0].slotId).toBe("S1");
  });

  it("returns nothing when preferences cannot be met", () => {
    const slots = findSlots({ properties: [app.services.properties.get("RH-006")], prefs: ["weekday_evening"], nowLocal: "2026-12-07T09:00", days: 14, maxSlots: 6, perProperty: 2, negotiators: ["NEG-01"], isFree });
    expect(slots).toEqual([]); // RH-006 is Saturday-only
  });
});

describe("Matching and qualification helpers", () => {
  it("ranks within-budget and preferred-area listings first", () => {
    const app = makeApp();
    const props = ["RH-001", "RH-004", "RH-003"].map((id) => app.services.properties.get(id));
    const req = { ...EMPTY_REQUIREMENTS, maxBudget: 400_000, minBedrooms: 2, propertyType: "either" as const, preferredAreas: ["Roehampton Village"] };
    const ranked = rankProperties(props, req);
    expect(ranked[0].propertyId).toBe("RH-001");
    expect(ranked.at(-1)!.propertyId).toBe("RH-004");
    expect(ranked.at(-1)!.withinBudget).toBe(false);
  });

  it("computes missing required fields and merges without losing known facts", () => {
    const a = mergeRequirements(EMPTY_REQUIREMENTS, { maxBudget: 400_000, minBedrooms: 2 });
    expect(computeMissing(a)).toEqual(["propertyType", "timeframe", "mortgageStatus"]);
    const b = mergeRequirements(a, { propertyType: "flat", mortgageStatus: "unknown" });
    expect(b.maxBudget).toBe(400_000);
    expect(computeMissing(b)).toEqual(["timeframe", "mortgageStatus"]);
  });
});

/** Scripted LLM test double: returns pre-programmed tool_use turns. */
class ScriptedLlm implements LlmClient {
  label = "scripted-test-llm";
  model = "scripted";
  live = false;
  calls: any[] = [];
  constructor(private turns: Array<(p: any) => LlmMessage>) {}
  async createMessage(p: any): Promise<LlmMessage> {
    this.calls.push(JSON.parse(JSON.stringify(p)));
    const t = this.turns.shift();
    if (!t) throw new Error("script exhausted");
    return t(p);
  }
}
const toolUse = (id: string, name: string, input: unknown): LlmMessage => ({ stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] });

describe("LLM agent loop (tool calling, self-correction, fallback)", () => {
  const req = { ...EMPTY_REQUIREMENTS, maxBudget: 400_000, minBedrooms: 2, propertyType: "either" as const, timeframe: "3 months", mortgageStatus: "cash_buyer" as const };

  it("executes real tool calls, returns tool errors to the model and accepts a valid result", async () => {
    const llm = new ScriptedLlm([
      () => toolUse("t1", "property_search", { maxPrice: "lots" }), // invalid input -> is_error
      () => toolUse("t2", "property_search", { maxPrice: 420_000, minBedrooms: 2 }),
      () => toolUse("t3", "submit_result", { shortlist: [{ propertyId: "RH-001", score: 90, reasons: ["within budget"], withinBudget: true }], alternatives: [], searchSummary: "ok" }),
    ]);
    const app = makeApp(llm);
    const res = await app.runner.run(matching, "WF-test", { leadId: "L", contactId: "C", requirements: req, maxResults: 4, stretchPercent: 10 });
    expect(res.mode).toBe("llm");
    expect(res.output.shortlist[0].propertyId).toBe("RH-001");
    const secondCallMessages = llm.calls[1].messages;
    const toolResult = secondCallMessages.at(-1).content[0];
    expect(toolResult.is_error).toBe(true);
    expect(toolResult.content).toMatch(/VALIDATION_ERROR/);
    // only the matching agent's tools + submit_result were offered
    expect(llm.calls[0].tools.map((t: any) => t.name)).not.toContain("email_send");
  });

  it("rejects an invalid structured result and lets the model correct it", async () => {
    const llm = new ScriptedLlm([
      () => toolUse("a", "submit_result", { shortlist: "none" }),
      () => toolUse("b", "submit_result", { shortlist: [], alternatives: [], searchSummary: "nothing" }),
    ]);
    const app = makeApp(llm);
    const res = await app.runner.run(matching, "WF-test", { leadId: "L", contactId: "C", requirements: req, maxResults: 4, stretchPercent: 10 });
    expect(res.output.searchSummary).toBe("nothing");
    expect(auditActions(app, "WF-test")).toContain("llm_output_invalid");
  });

  it("denies a forbidden tool requested by the model", async () => {
    const llm = new ScriptedLlm([
      () => toolUse("a", "email_send", { to: "x@example.com", subject: "hi", body: "spam" }),
      () => toolUse("b", "submit_result", { shortlist: [], alternatives: [], searchSummary: "x" }),
    ]);
    const app = makeApp(llm);
    await app.runner.run(matching, "WF-test", { leadId: "L", contactId: "C", requirements: req, maxResults: 4, stretchPercent: 10 });
    expect(llm.calls[1].messages.at(-1).content[0].content).toMatch(/FORBIDDEN_TOOL/);
    expect(app.services.email.list({})).toHaveLength(0);
  });

  it("falls back to the deterministic policy when the LLM fails or refuses", async () => {
    for (const turn of [() => { throw new Error("API down"); }, () => ({ stop_reason: "refusal", content: [] })]) {
      const app = makeApp(new ScriptedLlm([turn as any]));
      const lead = app.services.crm.createLead(app.services.crm.createContact({ email: `f${Math.random()}@example.com`, source: "email" }).id, "email");
      const res = await app.runner.run(matching, "WF-x", { leadId: lead.id, contactId: lead.contact_id, requirements: req, maxResults: 4, stretchPercent: 10 });
      expect(res.mode).toBe("deterministic_fallback");
      expect(res.output.shortlist.length).toBeGreaterThan(0);
      expect(auditActions(app, "WF-x")).toContain("llm_failed_fallback");
    }
  });
});
