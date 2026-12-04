import { describe, expect, it } from "vitest";
import { makeApp, inbound, outbound, toShortlistSent, signedIn, auditActions, FIRST_ENQUIRY, FULL_REPLY } from "./helpers.js";
import { csvCell, LEAD_CSV_COLUMNS, scoreLead, timeframeMonths } from "../src/leads/service.js";
import { EMPTY_REQUIREMENTS } from "../src/shared/types.js";

describe("Lead scoring (deterministic, explainable)", () => {
  it("scores a ready cash buyer higher than a vague one, with reasons", () => {
    const strong = scoreLead({ requirements: { ...EMPTY_REQUIREMENTS, maxBudget: 400_000, propertyType: "flat", minBedrooms: 2, timeframe: "asap", mortgageStatus: "cash_buyer" }, hasPhone: true, inboundMessages: 2, viewingBooked: false, matchingStock: 3 });
    const weak = scoreLead({ requirements: { ...EMPTY_REQUIREMENTS }, hasPhone: false, inboundMessages: 1, viewingBooked: false, matchingStock: 0 });
    expect(strong.score).toBeGreaterThanOrEqual(75);
    expect(weak.score).toBeLessThan(20);
    expect(strong.explanation.join(" ")).toMatch(/cash buyer/);
    expect(weak.explanation.join(" ")).toMatch(/funding position not yet known/);
  });

  it("parses purchase timelines", () => {
    expect(timeframeMonths("within 3 months")).toBe(3);
    expect(timeframeMonths("asap")).toBe(1);
    expect(timeframeMonths("in the next two weeks")).toBe(1);
    expect(timeframeMonths(null)).toBeNull();
  });

  it("moves the lead through NEW -> CONTACTED -> QUALIFIED/HIGH_PRIORITY -> VIEWING_INTEREST -> VIEWING_BOOKED", async () => {
    const app = makeApp();
    const r = await inbound(app, "flow@example.com", FIRST_ENQUIRY, { fromName: "Flow Buyer" });
    const leadId = app.orchestrator.get(r.workflowId!).lead_id;
    expect(app.services.crm.getLead(leadId).status).toBe("CONTACTED");
    expect(app.services.crm.getLead(leadId).next_action).toMatch(/reminder scheduled/);
    await inbound(app, "flow@example.com", "Flat or house is fine, cash buyer, within 3 months, Saturdays. My number is 07700 900123.");
    const qualified = app.services.crm.getLead(leadId);
    expect(qualified.status).toBe("HIGH_PRIORITY");
    expect(qualified.score).toBeGreaterThanOrEqual(75);
    expect(qualified.next_action).toMatch(/Approve the shortlist/);
    const a = app.orchestrator.listApprovals("pending")[0];
    await app.orchestrator.decideApproval(a.id, "approved", "Mgr");
    expect(app.services.crm.getLead(leadId).status).toBe("VIEWING_INTEREST");
    await inbound(app, "flow@example.com", "Option 1");
    expect(app.services.crm.getLead(leadId).status).toBe("VIEWING_BOOKED");
    expect(auditActions(app, r.workflowId!)).toContain("lead_status_change");
  });

  it("a repeat enquiry from the same buyer attaches to the open lead instead of creating a duplicate", async () => {
    const app = makeApp();
    await inbound(app, "again@example.com", FIRST_ENQUIRY);
    await inbound(app, "AGAIN@example.com", "Hi again - any 2 bed flats? Budget £400,000");
    expect(app.services.crm.listLeads()).toHaveLength(1);
  });
});

describe("CSV export and lead report", () => {
  it("escapes CSV cells and neutralises spreadsheet formulas", () => {
    expect(csvCell('He said "hi", ok')).toBe('"He said ""hi"", ok"');
    expect(csvCell("=HYPERLINK(\"http://evil\")")).toMatch(/^"'=HYPERLINK/);
    expect(csvCell("+44 7700")).toBe("'+44 7700");
    expect(csvCell(["a", "b"])).toBe("a; b");
  });

  it("exports every lead with the full profile columns (manager only)", async () => {
    const app = makeApp();
    await toShortlistSent(app, "csv@example.com");
    const http = await signedIn(app, "manager");
    const res = await http.get("/api/leads.csv");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/text\/csv/);
    const [header, row] = res.text.replace(/^﻿/, "").trim().split("\r\n");
    expect(header.split(",")).toEqual([...LEAD_CSV_COLUMNS]);
    expect(row).toMatch(/csv@example.com/);
    expect(row).toMatch(/VIEWING_INTEREST/);
  });

  it("lead report HTML escapes customer-supplied text", async () => {
    const app = makeApp();
    await inbound(app, "xss@example.com", "<script>alert(1)</script> 2 bed flat budget £400,000", { fromName: "<img src=x onerror=alert(1)>" });
    const lead = app.services.crm.listLeads()[0];
    const html = app.leads.reportHtml(lead.id, "Agency");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("&lt;script&gt;");
  });

  it("manager can assign a lead and the change is audited", async () => {
    const app = makeApp();
    await inbound(app, "assign@example.com", FIRST_ENQUIRY);
    const lead = app.services.crm.listLeads()[0];
    const http = await signedIn(app, "manager");
    const res = await http.patch(`/api/leads/${lead.id}`, { assignedManager: "Jo Manager", assignedNegotiatorId: "NEG-01" });
    expect(res.status).toBe(200);
    expect(res.body.assigned_manager).toBe("Jo Manager");
    expect(auditActions(app)).toContain("lead_updated");
  });
});

describe("Background jobs and follow-ups", () => {
  it("deduplicates, retries transient failures with backoff, and gives up after max attempts", async () => {
    const app = makeApp();
    let calls = 0;
    app.jobs.register("staff_alert", async () => { calls++; throw Object.assign(new Error("down"), {}); });
    const a = app.jobs.enqueue("staff_alert", { dedupeKey: "x", maxAttempts: 2 });
    const b = app.jobs.enqueue("staff_alert", { dedupeKey: "x" });
    expect(b).toEqual({ id: a.id, created: false });
    expect((await app.jobs.runDue()).retried).toBe(1);
    expect(app.jobs.get(a.id).status).toBe("pending");
    app.clock.advanceMinutes(5);
    expect((await app.jobs.runDue()).failed).toBe(1);
    expect(app.jobs.get(a.id).status).toBe("failed");
    expect(calls).toBe(2);
  });

  it("recovers jobs left running by a crashed process", async () => {
    const app = makeApp();
    const j = app.jobs.enqueue("retention_purge");
    app.db.prepare("UPDATE jobs SET status='running', locked_at=? WHERE id=?").run("2026-12-07T08:00:00.000Z", j.id);
    expect(app.jobs.recoverStale()).toBe(1);
    expect(app.jobs.get(j.id).status).toBe("pending");
  });

  it("sends one reminder when the buyer does not answer, respecting quiet hours, and cancels it if they reply", async () => {
    const app = makeApp();
    const r = await inbound(app, "quiet@example.com", FIRST_ENQUIRY);
    const job = app.jobs.list({ workflowId: r.workflowId!, kind: "followup_unanswered" })[0];
    // 48h after Monday 09:00 is Wednesday 09:00 London - outside quiet hours (21:00-08:00)
    expect(job.run_at).toBe("2026-12-09T09:00:00.000Z");
    app.clock.set("2026-12-09T09:05:00Z");
    await app.jobs.runDue();
    expect(outbound(app, r.workflowId!).at(-1)!.body).toMatch(/gentle reminder/);
    expect(app.orchestrator.nextAllowedTime(new Date("2026-12-09T22:30:00Z")).toISOString()).toBe("2026-12-10T08:00:00.000Z");

    const r2 = await inbound(app, "replies@example.com", FIRST_ENQUIRY);
    await inbound(app, "replies@example.com", FULL_REPLY);
    expect(app.jobs.list({ workflowId: r2.workflowId!, kind: "followup_unanswered" })[0].status).toBe("cancelled");
  });

  it("schedules a viewing reminder and a post-viewing follow-up; a person in control pauses them", async () => {
    const app = makeApp();
    const wfId = await toShortlistSent(app);
    await inbound(app, "buyer@example.com", "Option 1");
    const kinds = app.jobs.list({ workflowId: wfId, status: "pending" }).map((j) => j.kind);
    expect(kinds).toEqual(expect.arrayContaining(["followup_post_viewing"]));
    await app.orchestrator.takeOver(wfId, "Amelia");
    app.clock.advanceMinutes(60 * 24 * 30);
    await app.jobs.runDue();
    expect(app.orchestrator.get(wfId).state).toBe("VIEWING_BOOKED"); // follow-up skipped: a person is handling it
    expect(app.jobs.list({ workflowId: wfId, kind: "followup_post_viewing" })[0].last_error).toMatch(/person in control/);
  });

  it("opt-out stops everything: jobs cancelled, lead CLOSED, further messages blocked", async () => {
    const app = makeApp();
    const r = await inbound(app, "optout@example.com", FIRST_ENQUIRY);
    expect(app.jobs.list({ workflowId: r.workflowId!, status: "pending" }).length).toBeGreaterThan(0);
    await inbound(app, "optout@example.com", "Please stop emailing me, unsubscribe.");
    const wf = app.orchestrator.get(r.workflowId!);
    expect(wf.state).toBe("CLOSED");
    expect(app.services.crm.getLead(wf.lead_id).status).toBe("CLOSED");
    expect(app.jobs.list({ workflowId: r.workflowId!, kind: "followup_unanswered" })[0].status).toBe("cancelled");
    expect(outbound(app, r.workflowId!).at(-1)!.subject).toBe("You have been unsubscribed");
    expect(() => app.services.email.send({ to: "optout@example.com", subject: "New homes", body: "..." })).toThrow(/opted out/);
    const consents = app.db.prepare("SELECT * FROM consents WHERE contact_id = ?").all(wf.contact_id) as any[];
    expect(consents.some((c) => c.granted === 0)).toBe(true);
  });

  it("closing a lead cancels its scheduled follow-ups", async () => {
    const app = makeApp();
    const r = await inbound(app, "close@example.com", FIRST_ENQUIRY);
    await app.orchestrator.close(r.workflowId!, "Mgr", "Bought elsewhere");
    expect(app.jobs.list({ workflowId: r.workflowId!, status: "pending" })).toHaveLength(0);
    expect(app.services.crm.getLead(app.orchestrator.get(r.workflowId!).lead_id).status).toBe("CLOSED");
  });
});

describe("Strict budget and stretch options", () => {
  it("never offers above-budget homes without permission; after the buyer agrees they are added and re-approved", async () => {
    const app = makeApp();
    const wfId = await toShortlistSent(app, "stretch@example.com");
    const sent = outbound(app, wfId).at(-1)!.body;
    expect(sent).not.toMatch(/RH-004/);
    expect(sent).toMatch(/reply "show stretch options"/);
    await inbound(app, "stretch@example.com", "Yes please, show me the stretch options - happy to go slightly over budget.");
    const wf = app.orchestrator.get(wfId);
    expect(wf.state).toBe("AWAITING_APPROVAL");
    expect(wf.requirements.stretchConsent).toBe(true);
    expect(wf.shortlist.some((s) => s.propertyId === "RH-004" && !s.withinBudget)).toBe(true);
    expect(auditActions(app, wfId)).toContain("stretch_options_permitted");
  });

  it("a budget correction after the shortlist re-matches instead of escalating", async () => {
    const app = makeApp();
    const wfId = await toShortlistSent(app, "change@example.com");
    await inbound(app, "change@example.com", "Actually, my budget is now £450,000 and I'd like 3 bedrooms.");
    const wf = app.orchestrator.get(wfId);
    expect(wf.requirements.maxBudget).toBe(450_000);
    expect(wf.requirements.minBedrooms).toBe(3);
    expect(wf.state).toMatch(/AWAITING_APPROVAL|NO_MATCH/);
  });
});
