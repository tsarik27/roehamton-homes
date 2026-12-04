# Business Process Analysis

Simulated business: **Roehampton Homes**, a small residential sales agency serving buyers in Roehampton, London SW15. All people, listings and figures in this document are **fictional demo data** unless a citation is given. Business selection is covered in [BUSINESS_SELECTION_REPORT.md](BUSINESS_SELECTION_REPORT.md).

## 1. Business objectives

| Objective | Measure (how it would be tracked) |
|---|---|
| Respond to every buyer enquiry quickly, including evenings and weekends | Time from enquiry to first reply (audit log timestamps) |
| Qualify buyers consistently before spending negotiator time | % of leads with budget, type, bedrooms, timeframe and funding captured |
| Turn qualified buyers into booked viewings | Enquiry-to-viewing conversion |
| Keep negotiators on high-value work (viewings, offers, vendor relationships) | Hours of admin per week (estimate, see section 7) |
| Stay compliant: accurate listing information, no unauthorised advice, human ownership of offers and AML | Escalation log, approval log |

## 2. Current operational problems (typical of small agencies, assumed for the simulation)

1. **Slow first response.** Enquiries arrive by email, portal and website form at all hours. They are answered in batches between viewings.
2. **Repetitive qualification.** Negotiators ask the same five or six questions (budget, type, bedrooms, timeframe, funding position, viewing availability), often over several emails.
3. **Manual matching.** Negotiators search the CRM by memory or filters and copy details into emails, where errors in prices or tenure can creep in.
4. **Diary ping-pong.** Finding a time that suits the buyer, the property's access arrangements and the negotiator's diary takes several messages.
5. **Inconsistent CRM hygiene.** Notes, stages and requirements are updated late or not at all, so the pipeline is unreliable.
6. **Escalations are ad hoc.** Offers and complaints can sit in a shared inbox.

## 3. Actors

| Actor | Type | Responsibilities | Inputs | Outputs | Interacts with |
|---|---|---|---|---|---|
| Buyer (customer) | External person | States requirements, chooses viewing, attends | Emails from agency, shortlist, slot options | Enquiry, replies, slot choice, offers | Receptionist (via email), negotiator |
| Negotiator | Employee | Approves shortlists, conducts viewings, handles offers and escalations, can take over any journey | Approval requests, notifications, dashboard | Approvals or rejections, notes, emails | Dashboard, calendar, buyer |
| Sales manager | Manager | Oversees pipeline, handles complaints and failures, owns compliance | Escalations, failure alerts, audit log | Decisions, reassignment | Dashboard |
| Administrator | Employee or IT | Configures systems, monitors outages, resets demo data | Fault and health status | Configuration, retries | Admin page, API |
| Vendor (seller) | External person | Provides access and viewing windows | Viewing bookings | Availability | Negotiator (outside automation) |
| Mortgage adviser | External provider | Gives regulated mortgage advice | Referral from negotiator | Advice to buyer | Negotiator (outside automation) |
| Solicitor / conveyancer | External provider | Legal work after an offer is accepted | Memorandum of sale | Conveyancing | Outside automation |
| AI Receptionist | AI agent | Intake, CRM identity and de-duplication, opening the lead, intent classification | Inbound email | Contact, lead, intent | CRM |
| AI Qualification Agent | AI agent | Extracts and merges requirements, finds what is missing | Customer text, current requirements | Validated requirements, missing fields | CRM |
| AI Matching Agent | AI agent | Searches Roehampton stock, ranks with reasons | Requirements | Shortlist, alternatives | Property DB, CRM, documents |
| AI Scheduling Agent | AI agent | Finds free viewing slots, books the diary | Shortlist, preferences | Slots, calendar event | Calendar, property DB, CRM |
| AI Communications Agent | AI agent | The only agent that emails customers. Uses approved templates; notifies staff | Workflow events | Emails, notifications, documents | Email, notifications, documents, CRM |
| Orchestrator | System component | Runs the state machine, guardrails, approvals, escalation, retries | Events | State changes, agent invocations | All agents, audit log |

## 4. Current-state workflow (AS-IS)

```mermaid
flowchart TD
  A[Buyer emails / fills web form] --> B[Shared inbox]
  B -->|hours later, between viewings| C[Negotiator reads enquiry]
  C --> D{Enough detail?}
  D -- No --> E[Negotiator writes questions by hand]
  E --> F[Buyer replies, sometimes days later]
  F --> C
  D -- Yes --> G[Negotiator searches CRM manually]
  G --> H[Copies listing details into email]
  H --> I[Proposes times from memory of the diary]
  I --> J{Time suits buyer?}
  J -- No --> I
  J -- Yes --> K[Negotiator adds diary entry]
  K --> L[Sends confirmation manually]
  L --> M[CRM updated later or not at all]
  M --> N[Viewing]
  N --> O[Follow-up depends on workload]
```

**Bottlenecks:** first response (B to C), question loops (D-E-F), manual copying (H, risk of errors in material information), diary ping-pong (I-J), late CRM updates (M), inconsistent follow-up (O).

## 5. Proposed automated workflow (TO-BE)

```mermaid
flowchart TD
  A[Buyer email or web form] --> R[AI Receptionist: find or create CRM contact, open lead, classify intent]
  R --> X{High-impact intent? offer, mortgage advice, complaint, asks for a person}
  X -- Yes --> H[Escalate: human takes control, customer told a person will reply]
  X -- No --> Q[AI Qualification: extract and merge requirements]
  Q --> M1{All required fields?}
  M1 -- No, asked fewer than 2 times --> C1[AI Communications: ask only the missing questions]
  C1 --> W[Wait for reply] --> R
  M1 -- No, after 2 requests --> H
  M1 -- Yes --> MA[AI Matching: search Roehampton stock, rank with reasons]
  MA --> G{Guardrail re-check: available, SW15, at most 5% over budget, beds, type}
  G -- Nothing left --> NM[No match: honest email, register buyer, alert negotiator with alternatives]
  G -- Shortlist --> S1[AI Scheduling: find free slots in property windows, buyer preferences and diaries]
  S1 --> AP[Approval request to negotiator]
  AP -- Rejected --> H
  AP -- Approved --> C2[AI Communications: send shortlist and viewing options]
  C2 --> W2[Buyer replies 'Option N' or uses booking link]
  W2 --> B1[AI Scheduling: book, re-checking for conflicts]
  B1 -- Slot taken --> S2[Offer new slots] --> W2
  B1 -- Booked --> C3[Confirm to buyer, notify negotiator, store confirmation, update CRM]
  C3 --> F[After viewing: AI Communications sends feedback request]
  F --> O{Buyer wants to offer?}
  O -- Yes --> H
```

Every arrow above is a real code path in `src/orchestrator/orchestrator.ts` and is covered by an automated test (see [TESTING_REPORT.md](TESTING_REPORT.md)).

## 6. Actor interaction (demo scenario)

```mermaid
sequenceDiagram
  autonumber
  participant B as Buyer (fictional)
  participant E as Mock Email API
  participant O as Orchestrator
  participant RQ as Receptionist and Qualification
  participant MS as Matching and Scheduling
  participant N as Negotiator
  participant C as Communications
  B->>E: 2 bed in Roehampton, max £400,000
  E->>O: inbound webhook
  O->>RQ: identify, open lead, extract requirements
  RQ-->>O: missing: type, timeframe, funding
  O->>C: ask missing questions
  C->>B: questions email
  B->>E: either type, 3 months, mortgage in principle, evenings or Saturdays
  E->>O: inbound webhook
  O->>RQ: merge requirements (qualified)
  O->>MS: search and rank, then find slots
  MS-->>O: 4 properties, 6 slots
  O->>N: approval request
  N->>O: approve
  O->>C: send shortlist
  C->>B: shortlist with prices and options
  B->>E: Option 1
  E->>O: inbound webhook
  O->>MS: book slot (conflict-checked)
  MS-->>O: calendar event created
  O->>C: confirm
  C->>B: viewing confirmed
  C->>N: new viewing notification
```

## 7. Expected benefits (projections, not measurements)

The figures below are **projections for discussion**. Nothing here was measured in a live agency.

| Area | Assumption | Projected effect |
|---|---|---|
| First response time | Enquiries currently answered between appointments | Seconds, around the clock. Observed in the recorded demo run (offline mode): enquiry receipt to the question email was logged within the same second. LLM mode adds model latency, which was not measured (no API key was available) |
| Qualification admin | Assume 5-10 minutes per enquiry spent on questions and copying | Most of this removed; negotiator spends about 1 minute reviewing the shortlist |
| Diary coordination | Assume 2-4 messages per booking | One message with options and a one-step reply |
| Data quality | CRM updated by hand | Every step writes to CRM and the audit log automatically |
| Compliance | Ad hoc | Offers, advice and complaints always escalated; listing facts come only from the database; every outbound shortlist approved by a person |

## 8. Opportunities not automated (deliberately)

Offer handling and negotiation, AML customer due diligence and ID checks, mortgage advice and referrals, vendor communication, sales progression and conveyancing. Each has legal or financial consequences and stays with qualified people. See [DECISIONS_AND_LIMITATIONS.md](DECISIONS_AND_LIMITATIONS.md).
