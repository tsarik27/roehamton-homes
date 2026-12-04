# Business Selection Report

**Project:** AI-powered business workflow automation (48-hour assessment)
**Decision:** a residential sales estate agency serving buyers in **Roehampton, London SW15** (simulated)

> **What is real and what is simulated.** The agency ("Roehampton Homes"), its staff, customers, listings and addresses are **fictional demonstration data**. Real-world facts (market context, regulation, software vendors) are cited at the end of this document and are used only as context. No real customer data is used and no claim is made that this is a real client.

## 1. Candidates evaluated

Each candidate was scored from 1 (weak) to 5 (strong) against the six selection criteria in the brief.

| Criterion | Real estate agency (Roehampton buyers) | Recruitment agency | Property management (lettings) | E-commerce support |
|---|---|---|---|---|
| 1. Clear manual processes | 5 - enquiry, qualification, matching, viewing booking are well-defined steps | 5 - sourcing, screening, interview scheduling | 4 - maintenance triage, rent chasing | 4 - ticket triage, returns |
| 2. Repetitive communication / admin | 5 - same questions to every buyer; diary juggling | 5 | 4 | 5 |
| 3. Multiple actors / departments | 5 - buyer, negotiator, sales manager, vendor, mortgage adviser, solicitor | 4 - candidate, recruiter, client hiring manager | 5 - tenant, landlord, contractor, PM | 3 - customer, agent, warehouse |
| 4. Several systems | 5 - CRM, listings DB/portals, diary, email, documents | 4 - ATS, job boards, calendar | 4 - PM software, accounting, contractors | 4 - store, helpdesk, OMS |
| 5. Agent / automation opportunities | 5 - NLU of free-text enquiries, matching, scheduling, follow-up | 4 - but screening decisions are high-risk (automated decisions about people) | 4 | 4 |
| 6. Convincing 48-hour prototype | 5 - bounded data model (properties, slots), clear success outcome (booked viewing) | 3 - CV parsing and fairness concerns need careful handling | 3 - many edge cases (legal notices, deposits) | 4 - but generic and widely demonstrated |
| **Total (/30)** | **30** | **25** | **24** | **24** |

### Why not the others

* **Recruitment agency** - strong fit for automation, but the core AI decision (screening candidates) is an automated decision about people with significant effects. Under UK GDPR rules on automated decision-making this needs particular safeguards [ICO-ADM]. That pushes most of the value behind human review and makes a 48-hour demo less convincing.
* **Property management** - many workflows involve legal notices, deposits and repairs liability, so a large share of steps would end in escalation.
* **E-commerce support** - easy to build but generic. It shows fewer distinct actors and systems.

## 2. Why the Roehampton estate agency wins

1. **The process is well defined.** Every buyer enquiry follows the same path: capture requirements, check funding position, search stock, offer viewings, book, confirm, follow up.
2. **Speed matters.** Published research on online leads found that firms contacting a lead within an hour were far more likely to qualify it than those that waited, and that average response times were measured in hours [HBR-LEADS]. Secondary sources disagree on the exact multipliers, so this report uses the finding only as a direction, not as a number.
3. **High-impact decisions are easy to fence off.** Offers, price negotiation and mortgage advice are clearly separate from routine admin. The automation can stop at those points and hand over to a person.
4. **The local market gives realistic data.** Roehampton (SW15, London Borough of Wandsworth) has a mix of flats on large post-war estates and houses in conservation areas. This lets one realistic demo show both in-budget and out-of-budget results [RM-ROE][FOX-ROE]. The Alton Estate is going through council-led regeneration, which is relevant information for buyers [WBC-ALTON].
5. **Regulation gives the design guardrails.** Agents must not withhold material information from buyers, and National Trading Standards guidance sets out what listings should include [NTS-MI]. Estate agency businesses are supervised by HMRC for anti-money-laundering, including customer due diligence on buyers [HMRC-AML]. Both points are reflected in the design (factual listing data only, human ownership of compliance steps).

## 3. Market context used (public facts, cited)

| Fact | Source | How it is used |
|---|---|---|
| Roehampton average price across all property types roughly £670k on a rolling year, with large variation by type | [RM-ROE] | Sets plausible ranges for demo houses vs flats |
| Foxtons reported a Roehampton flat average of £337,000 for October 2025, based on only 4 flat sales | [FOX-ROE] | Supports demo 2-bed flats in the £350k-£425k range. Small sample, treated as indicative only |
| SW15-wide flat average about £521k over three years (broader area including Putney) | [SW15-AVG] | Explains why some demo 2-bed flats are above £400k |
| Alton Estate renewal: resident ballot approved in September 2025, construction started on the first block in July 2026 | [WBC-ALTON] | Demo listings on the Alton Estate carry a "regeneration area" note |

None of these figures are presented as live listings. Every listing in the system is labelled **DEMO**.

## 4. Selected scope

Workflow automated end to end: **from first buyer enquiry (email or website form) to a confirmed, diary-booked accompanied viewing and post-viewing follow-up**. Offers, sales progression, conveyancing and AML checks stay with people and are outside automation (see [DECISIONS_AND_LIMITATIONS.md](DECISIONS_AND_LIMITATIONS.md)).

## References

* [HBR-LEADS] Oldroyd, McElheran and Elkington, "The Short Life of Online Sales Leads", Harvard Business Review, March 2011 (summarised via secondary sources, e.g. https://vendasta.com/blog/lead-response-time and https://revenue.io/blog/lead-response-time-5-minutes-not-fast-enough).
* [RM-ROE] Rightmove, House Prices in Roehampton - https://www.rightmove.co.uk/house-prices/Roehampton.html
* [FOX-ROE] Foxtons, Roehampton sold house prices - https://www.foxtons.co.uk/sold-house-prices/roehampton
* [SW15-AVG] SW15 sold price summaries - https://housesforsaletorent.co.uk/houses/for-sale/sw15.html ; https://resi.co.uk/house-prices/sw15
* [WBC-ALTON] Wandsworth Council, Alton Renewal Plan and news - https://www.wandsworth.gov.uk/alton ; https://wandsworth.gov.uk/news/news-october-2025/alton-estate-says-yes-to-better-future-in-ground-breaking-ballot ; https://wandsworth.gov.uk/news/news-july-2026/works-starts-on-first-alton-block/
* [NTS-MI] National Trading Standards Estate and Letting Agency Team, Material Information in Property Listings - https://www.nationaltradingstandards.uk/news/full-material-information-guidance-published/ ; Law Society summary https://lawsociety.org.uk/topics/property/estate-agents-required-to-share-property-information-by-ntselat
* [HMRC-AML] HMRC, Estate agency business guidance for money laundering supervision - https://www.gov.uk/government/publications/money-laundering-regulations-2007-supervision-of-estate-agency-businesses/estate-agency-guidance-for-money-laundering-supervision ; https://www.gov.uk/hmrc-internal-manuals/anti-money-laundering-guidance-for-supervised-businesses/amlg2200
* [ICO-ADM] Information Commissioner's Office, Automated decision-making and profiling - https://ico.org.uk/for-organisations/uk-gdpr-guidance-and-resources/individual-rights/automated-decision-making-and-profiling
