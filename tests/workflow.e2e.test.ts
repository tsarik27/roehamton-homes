import { describe, expect, it } from "vitest";
import request from "supertest";
import { makeApp, inbound, outbound, auditActions, toShortlistSent, signedIn, FIRST_ENQUIRY, FULL_REPLY } from "./helpers.js";

describe("Scenario 1 - successful Roehampton customer journey (2 bed, max £400,000)", () => {
  it("runs enquiry -> questions -> qualification -> match -> approval -> booking -> confirmation -> follow-up", async () => {
    const app = makeApp();
    const o = app.orchestrator;
    const email = "jordan.ellis@example.com";

    // 1. Enquiry understood, CRM record created, missing info requested
    const r1 = await inbound(app, email, FIRST_ENQUIRY, { fromName: "Jordan Ellis" });
    expect(r1.state).toBe("AWAITING_CUSTOMER_INFO");
    const wfId = r1.workflowId!;
    const contact = app.services.crm.findContactByEmail(email)!;
    expect(contact.name).toBe("Jordan Ellis");
    let wf = o.get(wfId);
    expect(wf.requirements.maxBudget).toBe(400_000);
    expect(wf.requirements.minBedrooms).toBe(2);
    expect(wf.missing).toEqual(["propertyType", "timeframe", "mortgageStatus"]);
    expect(outbound(app, wfId)[0].body).toMatch(/flat\/apartment, a house, or would you consider either/);

    // 2. Customer supplies missing info -> qualified -> matched -> approval gate
    const r2 = await inbound(app, email, FULL_REPLY);
    expect(r2.state).toBe("AWAITING_APPROVAL");
    wf = o.get(wfId);
    // Strict budget: only homes at or below £400,000 are shortlisted; RH-004 (£410k) is held back as a stretch option.
    expect(wf.shortlist.map((s) => s.propertyId)).toEqual(["RH-001", "RH-002", "RH-003"]);
    expect(wf.shortlist.every((s) => s.withinBudget)).toBe(true);
    expect(wf.stretch_options.map((s) => s.propertyId)).toContain("RH-004");
    expect(app.services.crm.getLead(wf.lead_id).status).toMatch(/QUALIFIED|HIGH_PRIORITY/);
    expect(wf.proposed_slots.length).toBeGreaterThan(0);
    expect(outbound(app, wfId)).toHaveLength(1); // nothing sent to customer before human approval
    const approval = o.listApprovals("pending")[0];
    expect(approval.payload.draft.body).toMatch(/Asking price: £375,000/);
    expect(approval.payload.draft.body).toMatch(/DEMO DATA/);
    expect(approval.payload.draft.body).not.toMatch(/£410,000/);
    expect(approval.payload.draft.body).toMatch(/slightly above your budget/);

    // 3. Human approves -> shortlist with prices and viewing slots sent
    await o.decideApproval(approval.id, "approved", "Amelia Hart", "Happy to meet you at the property.");
    expect(o.get(wfId).state).toBe("SHORTLIST_SENT");
    const shortlistMail = outbound(app, wfId).at(-1)!;
    expect(shortlistMail.body).toMatch(/Option 1:/);
    expect(shortlistMail.body).toMatch(/Happy to meet you at the property/);

    // 4. Customer picks a slot -> calendar + CRM updated, negotiator notified, customer confirmed
    const chosen = o.get(wfId).proposed_slots[0];
    const r3 = await inbound(app, email, "Option 1 please");
    expect(r3.state).toBe("VIEWING_BOOKED");
    const events = app.services.calendar.listEvents({ workflowId: wfId });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ property_id: chosen.propertyId, start: chosen.start, negotiator_id: chosen.negotiatorId, kind: "viewing" });
    const lead = app.services.crm.getLead(o.get(wfId).lead_id);
    expect(lead.status).toBe("VIEWING_BOOKED");
    expect(lead.assigned_negotiator_id).toBe(chosen.negotiatorId);
    expect(lead.next_action).toMatch(/Attend viewing/);
    expect(outbound(app, wfId).at(-1)!.subject).toMatch(/^Viewing confirmed/);
    expect((app.services.notifications.list() as any[]).some((n) => n.title.startsWith("New viewing booked"))).toBe(true);
    expect((app.services.documents.list({ workflowId: wfId }) as any[]).map((d) => d.kind)).toEqual(expect.arrayContaining(["property_shortlist", "viewing_confirmation"]));

    // 5. Post-viewing follow-up is SCHEDULED as a background job and sent after the viewing
    const fu = app.jobs.list({ workflowId: wfId, kind: "followup_post_viewing" });
    expect(fu).toHaveLength(1);
    expect(fu[0].status).toBe("pending");
    await app.jobs.runDue();
    expect(o.get(wfId).state).toBe("VIEWING_BOOKED"); // not yet due
    app.clock.set(new Date(new Date(fu[0].run_at).getTime() + 60_000).toISOString());
    await app.jobs.runDue();
    expect(o.get(wfId).state).toBe("FOLLOW_UP_SENT");
    expect(outbound(app, wfId).at(-1)!.subject).toMatch(/How was your viewing/);
    expect(app.services.crm.getLead(lead.id).status).toBe("FOLLOW_UP");
    // Every queued message went through the outbox; with the local demo provider it is "simulated", never "sent"
    expect(outbound(app, wfId).every((m) => m.status === "simulated")).toBe(true);

    // Full audit trail exists
    const actions = auditActions(app, wfId);
    expect(actions).toEqual(expect.arrayContaining(["workflow_created", "agent_start", "tool_call", "approval_requested", "approval_approved", "state_change"]));
  });
});

describe("Scenario 2 - missing customer information", () => {
  it("asks once, follows up once, then escalates to a human", async () => {
    const app = makeApp();
    const r = await inbound(app, "vague@example.com", "Hi, I want to buy somewhere in Roehampton.");
    expect(r.state).toBe("AWAITING_CUSTOMER_INFO");
    await inbound(app, "vague@example.com", "Not sure yet really.");
    expect(app.orchestrator.get(r.workflowId!).state).toBe("AWAITING_CUSTOMER_INFO");
    await inbound(app, "vague@example.com", "Still thinking about it.");
    const wf = app.orchestrator.get(r.workflowId!);
    expect(wf.state).toBe("ESCALATED");
    expect(wf.human_control).toBe(1);
    expect(outbound(app, wf.id)).toHaveLength(3); // 2 questions + "we'll be in touch"
  });
});

describe("Scenario 3 - invalid input", () => {
  it("rejects malformed inbound payloads with VALIDATION_ERROR", async () => {
    const app = makeApp();
    await expect(app.orchestrator.handleInbound({ messageId: "<x1>", from: "not-an-email", body: "hi" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(app.orchestrator.handleInbound({ messageId: "<x2>", from: "a@example.com", body: "" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(app.services.crm.searchContacts("")).toHaveLength(0);
  });

  it("re-asks when the budget is implausible instead of searching", async () => {
    const app = makeApp();
    const r = await inbound(app, "typo@example.com", "2 bed flat, budget £40, cash buyer, buying within 2 months");
    const wf = app.orchestrator.get(r.workflowId!);
    expect(wf.state).toBe("AWAITING_CUSTOMER_INFO");
    expect(wf.requirements.maxBudget).toBeNull();
    expect(outbound(app, wf.id)[0].body).toMatch(/outside a plausible range/);
  });
});

describe("Scenario 4 - no matching properties", () => {
  it("tells the customer honestly, alerts staff with alternatives, and re-matches when criteria change", async () => {
    const app = makeApp();
    const r = await inbound(app, "bighouse@example.com", "Looking for a 4 bedroom house in Roehampton, budget up to £600,000. Cash buyer, within 6 months. Saturdays.");
    const wf = app.orchestrator.get(r.workflowId!);
    expect(wf.state).toBe("NO_MATCH");
    expect(outbound(app, wf.id)[0].body).toMatch(/don't currently have an available property/);
    expect((app.services.notifications.list() as any[]).some((n) => n.title === "No matching property")).toBe(true);
    expect(app.services.crm.getLead(wf.lead_id).status).toBe("NURTURE");
    // Customer relaxes criteria -> new match
    await inbound(app, "bighouse@example.com", "Actually a 3 bed house up to £850k would work.");
    expect(app.orchestrator.get(wf.id).state).toBe("AWAITING_APPROVAL");
  });
});

describe("Scenario 5 - calendar conflicts", () => {
  it("re-plans with fresh slots when the chosen slot is taken between offer and booking", async () => {
    const app = makeApp();
    const wfId = await toShortlistSent(app);
    const s1 = app.orchestrator.get(wfId).proposed_slots[0];
    // Another negotiator action books the same diary slot first
    app.services.calendar.createEvent({ negotiatorId: s1.negotiatorId, start: s1.start, end: s1.end, title: "Walk-in viewing", kind: "viewing" });
    await inbound(app, "buyer@example.com", "Option 1 please");
    const wf = app.orchestrator.get(wfId);
    expect(wf.state).toBe("SHORTLIST_SENT");
    expect(outbound(app, wfId).at(-1)!.subject).toBe("Updated viewing times");
    expect(wf.proposed_slots.some((s) => s.propertyId === s1.propertyId && s.start === s1.start)).toBe(false);
    expect(auditActions(app, wfId)).toContain("slot_conflict_replanning");
    await inbound(app, "buyer@example.com", "Option 1 then");
    expect(app.orchestrator.get(wfId).state).toBe("VIEWING_BOOKED");
  });

  it("handles a slot id that does not exist", async () => {
    const app = makeApp();
    const wfId = await toShortlistSent(app);
    await inbound(app, "buyer@example.com", "Option 9");
    expect(app.orchestrator.get(wfId).state).toBe("SHORTLIST_SENT");
    expect(auditActions(app, wfId)).toContain("invalid_slot_choice");
  });
});

describe("Scenario 6 - external API failures", () => {
  it("transient calendar failure is retried transparently", async () => {
    const app = makeApp();
    const wfId = await toShortlistSent(app);
    app.faults.set("calendar", 2);
    await inbound(app, "buyer@example.com", "Option 2");
    expect(app.orchestrator.get(wfId).state).toBe("VIEWING_BOOKED");
    expect(auditActions(app, wfId).filter((a) => a === "tool_retry").length).toBeGreaterThanOrEqual(2);
  });

  it("persistent email outage fails the step without losing the booking", async () => {
    const app = makeApp();
    const wfId = await toShortlistSent(app);
    app.faults.set("email", 10);
    await inbound(app, "buyer@example.com", "Option 1");
    const wf = app.orchestrator.get(wfId);
    expect(wf.state).toBe("FAILED");
    expect(wf.pending_step?.step).toBe("confirm");
    expect(wf.booking).not.toBeNull();
    expect(app.services.calendar.listEvents({ workflowId: wfId })).toHaveLength(1);
  });
});

describe("Scenario 7 - duplicate requests", () => {
  it("ignores a redelivered message and never duplicates contacts or workflows", async () => {
    const app = makeApp();
    const msg = { messageId: "<dup-1@example.com>", from: "dup@example.com", subject: "Enquiry", body: FIRST_ENQUIRY };
    const a = await app.orchestrator.handleInbound(msg);
    const b = await app.orchestrator.handleInbound(msg);
    expect(b.status).toBe("duplicate");
    await inbound(app, "DUP@example.com", "Also - I'm a cash buyer"); // same person, different case, new message
    expect(app.services.crm.searchContacts("dup@")).toHaveLength(1);
    expect(app.orchestrator.list()).toHaveLength(1);
    expect(outbound(app, a.workflowId!).length).toBe(2); // original question + one follow-up, not 3
  });

  it("concurrent messages from the same sender are serialised", async () => {
    const app = makeApp();
    await Promise.all([inbound(app, "race@example.com", FIRST_ENQUIRY), inbound(app, "race@example.com", FULL_REPLY)]);
    expect(app.orchestrator.list()).toHaveLength(1);
    expect(app.services.crm.searchContacts("race@")).toHaveLength(1);
  });
});

describe("Scenario 8 - human escalation and control", () => {
  it.each([
    ["I'd like to make an offer of £370,000 on RH-001", "offer"],
    ["Which mortgage would you recommend for me?", "mortgage"],
    ["I want to complain about how my enquiry was handled", "complain"],
  ])("escalates high-impact request: %s", async (text) => {
    const app = makeApp();
    const wfId = await toShortlistSent(app);
    await inbound(app, "buyer@example.com", text);
    const wf = app.orchestrator.get(wfId);
    expect(wf.state).toBe("ESCALATED");
    expect(wf.human_control).toBe(1);
    expect(outbound(app, wfId).at(-1)!.subject).toBe("We'll be in touch shortly");
    expect(app.services.crm.getLead(wf.lead_id).status).toBe("ESCALATED");
  });

  it("an offer in the very first message is escalated before any automation", async () => {
    const app = makeApp();
    const r = await inbound(app, "offer@example.com", "I want to put in an offer on the flat at Heathview Court");
    expect(r.state).toBe("ESCALATED");
  });

  it("when a human takes control, AI stops acting on customer replies", async () => {
    const app = makeApp();
    const wfId = await toShortlistSent(app);
    await app.orchestrator.takeOver(wfId, "Amelia Hart");
    const before = outbound(app, wfId).length;
    const r = await inbound(app, "buyer@example.com", "Option 1");
    expect(r.status).toBe("human_control");
    expect(outbound(app, wfId).length).toBe(before);
    expect(app.services.calendar.listEvents({ workflowId: wfId })).toHaveLength(0);
    await app.orchestrator.staffMessage(wfId, "Amelia Hart", "Re: viewing", "I'll call you to arrange.");
    await app.orchestrator.release(wfId, "Amelia Hart");
    await inbound(app, "buyer@example.com", "Option 1");
    expect(app.orchestrator.get(wfId).state).toBe("VIEWING_BOOKED");
  });

  it("rejected approval hands the workflow to a human; decisions cannot be repeated", async () => {
    const app = makeApp();
    const r = await inbound(app, "rej@example.com", FIRST_ENQUIRY);
    await inbound(app, "rej@example.com", FULL_REPLY);
    const a = app.orchestrator.listApprovals("pending")[0];
    await app.orchestrator.decideApproval(a.id, "rejected", "Manager", "Prices need checking");
    expect(app.orchestrator.get(r.workflowId!).state).toBe("ESCALATED");
    expect(outbound(app, r.workflowId!)).toHaveLength(1); // shortlist never sent
    await expect(app.orchestrator.decideApproval(a.id, "approved", "Manager")).rejects.toMatchObject({ code: "INVALID_STATE" });
  });
});

describe("Scenario 9 - workflow recovery", () => {
  it("retry resumes the failed step without double-booking", async () => {
    const app = makeApp();
    const wfId = await toShortlistSent(app);
    app.faults.set("email", 10);
    await inbound(app, "buyer@example.com", "Option 1");
    expect(app.orchestrator.get(wfId).state).toBe("FAILED");
    app.faults.clear();
    const wf = await app.orchestrator.retry(wfId);
    expect(wf.state).toBe("VIEWING_BOOKED");
    expect(wf.pending_step).toBeNull();
    expect(app.services.calendar.listEvents({ workflowId: wfId })).toHaveLength(1);
    expect(outbound(app, wfId).at(-1)!.subject).toMatch(/^Viewing confirmed/);
    await expect(app.orchestrator.retry(wfId)).rejects.toMatchObject({ code: "INVALID_STATE" });
  });

  it("recovers from a failure during matching", async () => {
    const app = makeApp();
    const r = await inbound(app, "m@example.com", FIRST_ENQUIRY);
    app.faults.set("properties", 5);
    await inbound(app, "m@example.com", FULL_REPLY);
    expect(app.orchestrator.get(r.workflowId!).state).toBe("FAILED");
    app.faults.clear();
    expect((await app.orchestrator.retry(r.workflowId!)).state).toBe("AWAITING_APPROVAL");
  });

  it("intake failure (CRM down) allows the webhook redelivery to be processed", async () => {
    const app = makeApp();
    app.faults.set("crm", 5);
    const msg = { messageId: "<redeliver@example.com>", from: "r@example.com", subject: "Enquiry", body: FIRST_ENQUIRY };
    await expect(app.orchestrator.handleInbound(msg)).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
    app.faults.clear();
    const second = await app.orchestrator.handleInbound(msg);
    expect(second.status).toBe("processed");
    expect(second.state).toBe("AWAITING_CUSTOMER_INFO");
  });
});

describe("HTTP API (signed in)", () => {
  it("drives the demo through REST endpoints including the booking link", async () => {
    const app = makeApp();
    const http = await signedIn(app, "negotiator");
    expect((await http.get("/readyz")).body.ok).toBe(true);
    const bad = await http.post("/api/dev/simulate-inbound", { from: "x" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe("VALIDATION_ERROR");
    const r1 = await http.post("/api/dev/simulate-inbound", { messageId: "<h1>", from: "web@example.com", body: FIRST_ENQUIRY, channel: "website_form" });
    expect(r1.status).toBe(202);
    await http.post("/api/dev/simulate-inbound", { messageId: "<h2>", from: "web@example.com", body: FULL_REPLY });
    const approvals = (await http.get("/api/approvals?status=pending")).body;
    expect(approvals).toHaveLength(1);
    const decided = await http.post(`/api/approvals/${approvals[0].id}/decision`, { decision: "approved" });
    expect(decided.status).toBe(200);
    expect(app.orchestrator.listApprovals()[0].decided_by).toBe("Test negotiator"); // identity comes from the session, not the request
    const wfId = r1.body.workflowId;
    const booked = await http.post(`/api/workflows/${wfId}/select-slot`, { slotId: "S2" });
    expect(booked.body.state).toBe("VIEWING_BOOKED");
    const detail = (await http.get(`/api/workflows/${wfId}`)).body;
    expect(detail.events).toHaveLength(1);
    expect(detail.audit.length).toBeGreaterThan(10);
    expect((await http.get("/api/workflows/WF-nope")).status).toBe(404);
    expect((await http.post(`/api/workflows/${wfId}/select-slot`, { slotId: "S1" })).status).toBe(409);
    const ov = (await http.get("/api/overview")).body;
    expect(ov.viewingsBooked).toBe(1);
    expect(ov.aiMode).toBe("offline-deterministic");
  });
});
