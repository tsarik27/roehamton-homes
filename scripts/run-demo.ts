/**
 * Runs the mandatory demonstration scenario end-to-end against the running
 * HTTP API (default http://localhost:3000), exactly as an email provider
 * webhook and a human negotiator would drive it:
 *   1. Fictional customer emails: 2-bed in Roehampton, max £400,000.
 *   2. AI asks for missing information; customer replies.
 *   3. AI qualifies, matches Roehampton DEMO listings, proposes viewing slots.
 *   4. Human negotiator approves the shortlist (human-in-the-loop).
 *   5. Customer replies "Option 1"; AI books, updates calendar + CRM,
 *      notifies the negotiator and confirms to the customer.
 */
import { client } from "./lib-client.js";
const CUSTOMER = "jordan.ellis@example.com"; // fictional customer (example.com is a reserved domain)

let call: Awaited<ReturnType<typeof client>>;
const log = (title: string, v?: unknown) => console.log(`\n=== ${title} ===${v !== undefined ? "\n" + (typeof v === "string" ? v : JSON.stringify(v, null, 2)) : ""}`);

async function main() {
  call = await client();
  if (process.argv.includes("--reset")) await call("POST", "/api/dev/reset");
  const run = Date.now().toString(36);

  log("1. Customer enquiry received");
  const r1 = await call("POST", "/api/dev/simulate-inbound", {
    messageId: `<demo-1-${run}@example.com>`, from: CUSTOMER, fromName: "Jordan Ellis (fictional)",
    subject: "Looking to buy in Roehampton",
    body: "Hello,\n\nI'm looking to buy a two-bedroom property in Roehampton. My maximum budget is £400,000. Could you let me know what you have?\n\nThanks,\nJordan",
  });
  log("Orchestrator result", r1);
  const wfId = r1.workflowId;
  let d = await call("GET", `/api/workflows/${wfId}`);
  log("AI question email to customer", d.emails.filter((e: any) => e.direction === "outbound").at(-1)?.body);

  log("2. Customer replies with missing information");
  const r2 = await call("POST", "/api/dev/simulate-inbound", {
    messageId: `<demo-2-${run}@example.com>`, from: CUSTOMER, fromName: "Jordan Ellis (fictional)", subject: "Re: A few quick questions",
    body: "Either a flat or a house is fine, ideally near Roehampton Village or Richmond Park. We'd like to buy within 3 months and we have a mortgage agreement in principle. Weekday evenings or Saturday mornings are best for viewings. A balcony would be nice.",
  });
  log("Orchestrator result", r2);

  const approvals = await call("GET", "/api/approvals?status=pending");
  const approval = approvals.find((a: any) => a.workflow_id === wfId);
  log("3. Pending human approval (shortlist + slots)", approval.summary);
  log("Draft shortlist email", approval.payload.draft.body);

  log("4. Negotiator approves");
  const after = await call("POST", `/api/approvals/${approval.id}/decision`, { decision: "approved" });
  log("Workflow state", after.state);

  log("5. Customer chooses Option 1");
  const r3 = await call("POST", "/api/dev/simulate-inbound", {
    messageId: `<demo-3-${run}@example.com>`, from: CUSTOMER, subject: "Re: Properties in Roehampton", body: "Option 1 please - thank you!",
  });
  log("Orchestrator result", r3);

  d = await call("GET", `/api/workflows/${wfId}`);
  log("Booking", d.workflow.booking);
  log("Calendar event", d.events);
  log("CRM lead", { status: d.lead.status, score: d.lead.score, nextAction: d.lead.next_action, assigned: d.lead.assigned_negotiator_id });
  await call("POST", "/api/dev/run-jobs");
  log("Scheduled follow-up tasks", (await call("GET", `/api/workflows/${wfId}`)).jobs.map((j: any) => `${j.kind} ${j.status} ${j.run_at}`));
  log("Confirmation email", d.emails.filter((e: any) => e.direction === "outbound").at(-1)?.body);
  log("Audit entries", d.audit.length);
}

main().catch((e) => { console.error(e); process.exit(1); });
