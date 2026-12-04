/**
 * Creates additional real scenarios on a running server (for screenshots and
 * manual exploration). Every state shown is produced by the actual workflow:
 *  - Sam: qualified, shortlist waiting for human approval
 *  - Priya: makes an offer after the shortlist -> escalated to a human
 *  - Chris: 4-bed house on a £600k budget -> no match
 *  - Alex: viewing booked while the email API is down -> FAILED (retry pending)
 * Usage: npx tsx scripts/seed-scenarios.ts   (BASE_URL defaults to http://localhost:3000)
 */
import { client } from "./lib-client.js";
let n = 0;
let call: Awaited<ReturnType<typeof client>>;
const send = (from: string, fromName: string, body: string) =>
  call("POST", "/api/dev/simulate-inbound", { messageId: `<seed-${Date.now()}-${n++}@example.com>`, from, fromName, subject: "Property enquiry", body });
const FULL = "Either a flat or a house, ideally Roehampton Lane. Buying within 3 months, cash buyer. Saturdays or weekday evenings.";

async function approveFor(wfId: string) {
  const a = (await call("GET", "/api/approvals?status=pending")).find((x: any) => x.workflow_id === wfId);
  await call("POST", `/api/approvals/${a.id}/decision`, { decision: "approved" });
}

async function main() {
  call = await client();
  const sam = await send("sam.taylor@example.com", "Sam Taylor (fictional)", "Hi, we're looking for a 2 bed flat in Roehampton, up to £400k.");
  await send("sam.taylor@example.com", "Sam Taylor (fictional)", FULL);
  console.log("Sam ->", (await call("GET", `/api/workflows/${sam.workflowId}`)).workflow.state);

  const priya = await send("priya.shah@example.com", "Priya Shah (fictional)", "Looking to buy a two bedroom flat in Roehampton, budget £420,000.");
  await send("priya.shah@example.com", "Priya Shah (fictional)", FULL);
  await approveFor(priya.workflowId);
  await send("priya.shah@example.com", "Priya Shah (fictional)", "Thanks - I'd like to make an offer of £365,000 on the first one.");
  console.log("Priya ->", (await call("GET", `/api/workflows/${priya.workflowId}`)).workflow.state);

  const chris = await send("chris.obi@example.com", "Chris Obi (fictional)", "Looking for a 4 bedroom house in Roehampton, budget up to £600,000. Cash buyer, within 6 months. Saturdays.");
  console.log("Chris ->", chris.state);

  const alex = await send("alex.morgan@example.com", "Alex Morgan (fictional)", "2 bed property in Roehampton please, max £400,000.");
  await send("alex.morgan@example.com", "Alex Morgan (fictional)", FULL);
  await approveFor(alex.workflowId);
  await call("POST", "/api/dev/faults", { service: "email", count: 10 });
  await send("alex.morgan@example.com", "Alex Morgan (fictional)", "Option 2 please");
  await call("POST", "/api/dev/faults", { service: "email", count: 0 });
  console.log("Alex ->", (await call("GET", `/api/workflows/${alex.workflowId}`)).workflow.state, alex.workflowId);
}
main().catch((e) => { console.error(e); process.exit(1); });
