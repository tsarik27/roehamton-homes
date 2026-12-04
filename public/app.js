/* Roehampton Homes buyer-lead platform - dashboard (vanilla JS module, no build step). */
import { PRESETS, buildPreset, deriveEmail, randomIdentity } from "./presets.js?v=2.1.1";

const $ = (s, el = document) => el.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const money = (n) => (n == null ? "-" : "£" + Number(n).toLocaleString("en-GB"));
const time = (iso) => (iso ? new Date(iso).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }) : "");
const when = (local) => {
  if (!local) return "";
  const [d, t] = local.split("T");
  const dt = new Date(d + "T12:00:00Z");
  return `${dt.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" })}${t ? ", " + t : ""}`;
};
const store = {
  get: (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem(k, v); } catch { /* storage unavailable */ } },
};
const ROLE_ORDER = ["viewer", "negotiator", "manager", "admin"];
let ME = null; // { user, aiMode, aiStatus, devTools }
const can = (role) => ME && ROLE_ORDER.indexOf(ME.user.role) >= ROLE_ORDER.indexOf(role);

async function api(method, path, body) {
  const res = await fetch(path, { method, headers: { "content-type": "application/json", "x-requested-with": "rh-dashboard" }, body: body ? JSON.stringify(body) : undefined, credentials: "same-origin" });
  if (res.status === 401 && !path.startsWith("/api/auth/login")) { showLogin(); throw new Error("Please sign in"); }
  const ct = res.headers.get("content-type") ?? "";
  const data = ct.includes("json") ? await res.json().catch(() => ({})) : await res.text();
  if (!res.ok) throw new Error(data?.error?.message || `Request failed (${res.status})`);
  return data;
}
function toast(msg, bad = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (bad ? " bad" : "");
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (t.className = ""), 4200);
}
/** Run an action with a loading state on the clicked button, then re-render. */
async function act(btn, fn, ok) {
  if (btn) { btn.disabled = true; btn.dataset.label = btn.textContent; btn.textContent = "Working…"; }
  try { const r = await fn(); if (ok) toast(typeof ok === "function" ? ok(r) : ok); }
  catch (e) { toast(e.message, true); }
  finally { if (btn) { btn.disabled = false; btn.textContent = btn.dataset.label; } }
  await render();
}

/* ------------------------------ labels ------------------------------ */
const AGENTS = { receptionist: "Receptionist", qualification: "Qualification", matching: "Matching", scheduling: "Scheduling", followup: "Communications", orchestrator: "Orchestrator", customer: "Customer", integration: "Integration", system: "System" };
const STATE_LABEL = {
  NEW: "New enquiry", AWAITING_CUSTOMER_INFO: "Waiting for buyer", QUALIFIED: "Qualified", AWAITING_APPROVAL: "Needs approval",
  SHORTLIST_SENT: "Shortlist sent", VIEWING_BOOKED: "Viewing booked", FOLLOW_UP_SENT: "Followed up", NO_MATCH: "No match yet",
  ESCALATED: "With a person", FAILED: "Failed - retry", CLOSED: "Closed",
};
const LEAD_STATUSES = ["NEW", "CONTACTED", "QUALIFYING", "QUALIFIED", "HIGH_PRIORITY", "VIEWING_INTEREST", "VIEWING_BOOKED", "FOLLOW_UP", "NURTURE", "ESCALATED", "CLOSED"];
const LEAD_LABEL = { NEW: "New", CONTACTED: "Contacted", QUALIFYING: "Qualifying", QUALIFIED: "Qualified", HIGH_PRIORITY: "High priority", VIEWING_INTEREST: "Viewing interest", VIEWING_BOOKED: "Viewing booked", FOLLOW_UP: "Follow up", NURTURE: "Nurture", ESCALATED: "Escalated", CLOSED: "Closed" };
function stateChip(s) {
  const cls = { AWAITING_APPROVAL: "human", ESCALATED: "human", NO_MATCH: "human", FAILED: "bad", VIEWING_BOOKED: "done", FOLLOW_UP_SENT: "done", CLOSED: "" }[s] ?? "ai";
  return `<span class="chip ${cls}">${esc(STATE_LABEL[s] ?? s)}</span>`;
}
function leadChip(s) {
  const cls = { HIGH_PRIORITY: "done", ESCALATED: "human", NURTURE: "human", VIEWING_BOOKED: "done", CLOSED: "", FOLLOW_UP: "human" }[s] ?? "ai";
  return `<span class="chip ${cls}">${esc(LEAD_LABEL[s] ?? s)}</span>`;
}
const scoreBadge = (n) => `<span class="score ${n >= 75 ? "hi" : n < 40 ? "lo" : ""}" title="Lead score out of 100">${esc(n)}</span>`;
/** Shorten text at a word boundary with an ellipsis. */
const clip = (t, n) => { t = String(t ?? ""); if (t.length <= n) return t; const cut = t.slice(0, n); return cut.slice(0, Math.max(cut.lastIndexOf(" "), n - 20)).replace(/[,.;:]$/, "") + "…"; };
const demoFlag = (p) => (p.is_demo ? ` <span class="demo-flag">DEMO DATA</span>` : "");

/* ------------------------------ auth ------------------------------ */
function showLogin() {
  $("#shell").hidden = true; $("#login").hidden = false; $("#l-email").focus();
  fetch("/public/config").then((r) => r.json()).then((c) => {
    if (!c.demoLogin) return;
    const h = $("#demo-hint");
    h.hidden = false;
    h.innerHTML = `<span><b>Demo mode.</b> Sign in as ${c.demoLogin.accounts.map((a) => `<code>${esc(a)}</code>`).join(", ")} - password: ${esc(c.demoLogin.passwordHint)}. Demo accounts are never created in production.</span>`;
  }).catch(() => {});
}
$("#login-form").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  $("#login-error").textContent = "";
  try {
    await api("POST", "/api/auth/login", { email: $("#l-email").value, password: $("#l-pass").value });
    $("#l-pass").value = "";
    await boot();
  } catch (e) { $("#login-error").textContent = e.message; }
});
$("#logout").addEventListener("click", async () => { await api("POST", "/api/auth/logout").catch(() => {}); ME = null; showLogin(); });

async function boot() {
  try { ME = await api("GET", "/api/auth/me"); } catch { return; }
  $("#login").hidden = true; $("#shell").hidden = false;
  document.querySelectorAll("[data-min-role]").forEach((el) => { el.hidden = !can(el.dataset.minRole); });
  document.querySelectorAll("[data-dev]").forEach((el) => { el.hidden = !ME.devTools || (el.dataset.minRole && !can(el.dataset.minRole)); });
  $("#me").innerHTML = `${esc(ME.user.name)}<br><span>${esc(ME.user.role)}</span>`;
  const live = ME.aiStatus.mode === "live";
  $("#modebar").innerHTML = `<span class="${live ? "live" : "offline"}">${live ? "LIVE AI MODE" : "OFFLINE DETERMINISTIC MODE"}</span><span class="muted">${esc(ME.aiStatus.notes)}</span>${ME.environment !== "production" ? `<span class="chip human">${esc(ME.environment)} environment</span>` : ""}`;
  if (!location.hash) location.hash = "#/overview";
  render();
}

/* ------------------------------ router ------------------------------ */
function route() { return location.hash.replace(/^#\/?/, "").split("/"); }
let rendering = false;
async function render() {
  if (!ME) return;
  const [view = "overview", id, sub] = route();
  document.querySelectorAll(".rail a").forEach((a) => a.classList.toggle("active", a.dataset.view === view));
  const main = $("#main");
  if (rendering) return;
  rendering = true;
  main.classList.add("loading");
  try {
    const html = await (VIEWS[view] ?? VIEWS.overview)(id, sub);
    if (html !== undefined) main.innerHTML = html;
    VIEWS_AFTER[view]?.(id, sub);
  } catch (e) {
    main.innerHTML = `<div class="panel"><h2>Could not load this page</h2><p>${esc(e.message)}</p><p class="muted">Check that the server is running and that your role allows this page.</p></div>`;
  } finally { main.classList.remove("loading"); rendering = false; }
  refreshRail();
}
async function refreshRail() {
  try {
    const ov = await api("GET", "/api/overview");
    const set = (sel, n) => { const c = $(sel); c.hidden = !n; c.textContent = n; };
    set("#approvalCount", ov.pendingApprovals);
    set("#prioCount", ov.highPriority);
  } catch { /* offline */ }
}
window.addEventListener("hashchange", render);
window.addEventListener("load", () => {
  boot();
  // Pages with forms are never auto-refreshed, so nothing a person is typing can be lost.
  const NO_AUTO = new Set(["customer", "settings", "users", "matching", "dev"]);
  setInterval(() => {
    const [view, id] = route();
    if (!ME || NO_AUTO.has(view) || (view === "leads" && id) || document.visibilityState !== "visible" || document.activeElement?.matches("input,textarea,select") || store.get("autorefresh", "1") !== "1") return;
    if (document.querySelector("details[open] textarea, textarea")?.value) return;
    render();
  }, 8000);
});

const VIEWS = {};
const VIEWS_AFTER = {};

/* ------------------------------ overview ------------------------------ */
VIEWS.overview = async () => {
  const [ov, prio, appr, jobs] = await Promise.all([api("GET", "/api/overview"), api("GET", "/api/leads?status=HIGH_PRIORITY"), api("GET", "/api/approvals?status=pending"), api("GET", "/api/jobs?status=failed")]);
  const stat = (n, label, attn) => `<div class="stat ${attn && n ? "attn" : ""}"><b>${esc(n)}</b><span>${esc(label)}</span></div>`;
  const byStatus = Object.fromEntries(ov.leadsByStatus.map((r) => [r.status, r.n]));
  return `<div class="page-head"><div><h1>Overview</h1><p class="muted">Qualified buyer leads for Roehampton (London SW15). Signed in as ${esc(ME.user.name)}.</p></div>
    <div class="btn-row">${can("manager") ? `<a class="btn quiet" href="/api/leads.csv">Export leads (CSV)</a>` : ""}</div></div>
    <div class="stats kpi-row">${stat(ov.highPriority, "High-priority leads", true)}${stat(ov.pendingApprovals, "Shortlists to approve", true)}${stat(ov.viewingsBooked, "Viewings booked")}${stat(ov.escalated, "Waiting for a person", true)}${stat(ov.failed, "Failed steps", true)}${stat(ov.messagesSent, "Messages delivered by a provider")}${stat(ov.messagesSimulated, "Messages simulated (demo, not delivered)")}${stat(ov.messagesQueued, "Messages queued")}${stat(ov.messagesFailed, "Delivery failures", true)}</div>
    <div class="grid3">
      <div class="panel"><h2>Call these buyers first</h2>${prio.length ? `<ul class="plain">${prio.slice(0, 8).map((l) => `<li><a href="#/leads/${esc(l.id)}">${esc(l.contact_name ?? l.contact_email)}</a> ${scoreBadge(l.score)}<br><span class="muted small">${esc(l.next_action ?? "")}</span></li>`).join("")}</ul>` : `<p class="muted">No high-priority leads right now.</p>`}</div>
      <div class="panel"><h2>Needs your decision</h2>${appr.length ? `<ul class="plain">${appr.slice(0, 8).map((a) => `<li><a href="#/approvals">${esc(clip(a.summary, 120))}</a></li>`).join("")}</ul>` : `<p class="muted">Nothing waiting for approval.</p>`}
        ${ov.escalated ? `<p style="margin-top:10px"><a class="btn warn" href="#/journeys">${ov.escalated} journey(s) handed to a person</a></p>` : ""}</div>
      <div class="panel"><h2>Pipeline</h2><table><tbody>${LEAD_STATUSES.map((s) => `<tr><td>${leadChip(s)}</td><td class="num">${byStatus[s] ?? 0}</td></tr>`).join("")}</tbody></table></div>
    </div>
    ${jobs.jobs.length ? `<div class="banner bad" style="margin-top:16px"><span><b>${jobs.jobs.length} background task(s) failed</b> (for example message delivery or CRM sync).</span><a class="btn danger" href="#/followups">Review tasks</a></div>` : ""}`;
};

/* ------------------------------ leads ------------------------------ */
function leadsTable(list) {
  if (!list.length) return `<div class="panel empty"><h2>No leads match</h2><p>New enquiries appear here as soon as the Receptionist agent opens a lead.</p></div>`;
  return `<div class="panel table-wrap"><table><thead><tr><th>Buyer</th><th>Score</th><th>Status</th><th>Budget</th><th>Wants</th><th>Funding</th><th>Next action</th><th>Updated</th></tr></thead><tbody>${list.map((l) => {
    const r = l.requirements ?? {};
    return `<tr><td><a href="#/leads/${esc(l.id)}"><b>${esc(l.contact_name ?? "(no name)")}</b></a><br><span class="muted small">${esc(l.contact_email)}</span></td><td>${scoreBadge(l.score)}</td><td>${leadChip(l.status)}</td>
      <td class="num">${money(r.maxBudget)}</td><td>${esc([r.minBedrooms != null ? r.minBedrooms + "+ bed" : "", r.propertyType ?? ""].filter(Boolean).join(" "))}</td><td>${esc((r.mortgageStatus ?? "unknown").replace(/_/g, " "))}</td>
      <td class="small">${esc(l.next_action ?? "")}${l.follow_up_at ? `<br><span class="muted">due ${esc(l.follow_up_at.includes("Z") ? time(l.follow_up_at) : when(l.follow_up_at))}</span>` : ""}</td><td class="small">${time(l.updated_at)}</td></tr>`;
  }).join("")}</tbody></table></div>`;
}
VIEWS.leads = async (id) => {
  if (id) return leadDetail(id);
  const status = store.get("lf-status", ""), qtext = store.get("lf-q", ""), min = store.get("lf-min", "");
  const qs = new URLSearchParams(Object.entries({ status, q: qtext, minScore: min }).filter(([, v]) => v)).toString();
  const list = await api("GET", `/api/leads${qs ? "?" + qs : ""}`);
  return `<div class="page-head"><div><h1>All leads</h1><p class="muted">Every buyer, scored and ready for a negotiator. Sorted by score.</p></div>${can("manager") ? `<a class="btn" href="/api/leads.csv${status ? "?status=" + encodeURIComponent(status) : ""}">Export CSV</a>` : ""}</div>
    <div class="filters"><div><label for="lf-status">Status</label><select id="lf-status"><option value="">All statuses</option>${LEAD_STATUSES.map((s) => `<option value="${s}" ${s === status ? "selected" : ""}>${esc(LEAD_LABEL[s])}</option>`).join("")}</select></div>
      <div><label for="lf-min">Minimum score</label><input id="lf-min" type="number" min="0" max="100" value="${esc(min)}"></div>
      <div style="flex:1"><label for="lf-q">Search name or email</label><input id="lf-q" value="${esc(qtext)}"></div>
      <button class="btn quiet" id="lf-apply">Apply</button></div>${leadsTable(list)}`;
};
VIEWS_AFTER.leads = (id) => {
  if (id) return leadDetailAfter(id);
  $("#lf-apply").onclick = () => { store.set("lf-status", $("#lf-status").value); store.set("lf-min", $("#lf-min").value); store.set("lf-q", $("#lf-q").value); render(); };
};
VIEWS.priority = async () => {
  const list = await api("GET", "/api/leads?status=HIGH_PRIORITY");
  return `<div class="page-head"><div><h1>High-priority leads</h1><p class="muted">Qualified buyers with a strong score (funding position, timeline, budget that matches current stock). Call them first.</p></div></div>${leadsTable(list)}`;
};

async function leadDetail(id) {
  const [p, negs] = await Promise.all([api("GET", `/api/leads/${id}`), api("GET", "/api/calendar/negotiators")]);
  const pr = p.profile, l = p.lead;
  const row = (k, v) => `<dt>${esc(k)}</dt><dd>${v}</dd>`;
  const wf = p.workflow;
  return `<div class="page-head"><div><p class="muted"><a href="#/leads">All leads</a></p><h1>${esc(pr.fullName ?? pr.email)}</h1><p class="muted">${leadChip(l.status)} ${scoreBadge(l.score)} Lead ${esc(l.id)}${wf ? `, journey <a href="#/journeys/${esc(wf.id)}">${esc(wf.id)}</a>` : ""}</p></div>
    <div class="btn-row"><a class="btn quiet" href="/api/leads/${esc(l.id)}/report" target="_blank" rel="noopener">Printable lead report</a>${wf && !wf.humanControl && can("negotiator") ? `<button class="btn quiet" data-act="takeover" data-wf="${esc(wf.id)}">Take control</button>` : ""}${wf && wf.humanControl && wf.state !== "CLOSED" && can("negotiator") ? `<button class="btn quiet" data-act="release" data-wf="${esc(wf.id)}">Hand back to AI</button>` : ""}</div></div>
    ${pr.optedOut ? `<div class="banner bad"><b>This buyer opted out.</b> No automated messages will be sent.</div>` : ""}
    <div class="panel" style="margin-bottom:16px"><b>Next action:</b> ${esc(l.next_action ?? "None")} ${l.follow_up_at ? `<span class="muted">(due ${esc(l.follow_up_at.includes("Z") ? time(l.follow_up_at) : when(l.follow_up_at))})</span>` : ""}</div>
    <div class="grid2">
      <div class="panel"><h2>Buyer profile</h2><dl class="kv">
        ${row("Name", esc(pr.fullName ?? "-"))}${row("Email", esc(pr.email))}${row("Phone", esc(pr.phone ?? "-"))}${row("Preferred contact", esc(pr.preferredContactMethod))}
        ${row("Location", esc(pr.location))}${row("Areas", esc(pr.preferredAreas.join(", ") || "Anywhere in the market"))}${row("Property type", esc(pr.propertyType ?? "-"))}
        ${row("Bedrooms (min)", esc(pr.minBedrooms ?? "-"))}${row("Max budget", money(pr.maxBudget))}${row("Features", esc(pr.preferredFeatures.join(", ") || "-"))}
        ${row("Timeline", esc(pr.purchaseTimeline ?? "-"))}${row("Funding (stated)", esc(pr.fundingPosition.replace(/_/g, " ")))}${row("Mortgage AIP", esc(pr.mortgageAip))}
        ${row("Deposit", esc(pr.depositInfo ?? "Not volunteered"))}${row("Viewings", esc(pr.viewingPreferences.join(", ").replace(/_/g, " ") || "-"))}${row("Above-budget homes", pr.stretchConsent ? "Buyer agreed to see them" : "Not shown (no permission)")}
        ${row("Marketing consent", pr.marketingConsent ? "Yes" : "No")}</dl>
        <p class="muted small" style="margin-top:10px">Funding information is as stated by the buyer and has not been verified. The agency gives no mortgage or financial advice.</p></div>
      <div class="panel"><h2>Why this score (${esc(l.score)}/100)</h2><ul class="plain">${l.score_explanation.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>
        ${can("manager") ? `<h3 style="margin-top:16px">Assignment</h3><div class="grid2"><div><label for="ld-manager">Assigned manager</label><input id="ld-manager" value="${esc(l.assigned_manager ?? "")}"></div>
        <div><label for="ld-neg">Negotiator</label><select id="ld-neg"><option value="">Not assigned</option>${negs.map((n) => `<option value="${esc(n.id)}" ${n.id === l.assigned_negotiator_id ? "selected" : ""}>${esc(n.name)}</option>`).join("")}</select></div>
        <div><label for="ld-status">Status</label><select id="ld-status">${LEAD_STATUSES.filter((s) => s !== "CLOSED").map((s) => `<option value="${s}" ${s === l.status ? "selected" : ""}>${esc(LEAD_LABEL[s])}</option>`).join("")}</select></div>
        <div><label for="ld-fu">Follow-up date</label><input id="ld-fu" type="date" value="${esc((l.follow_up_at ?? "").slice(0, 10))}"></div></div>
        <div class="btn-row" style="margin-top:10px"><button class="btn" id="ld-save">Save assignment</button>${wf && wf.state !== "CLOSED" ? `<button class="btn danger" id="ld-close">Close lead</button>` : ""}</div>` : ""}</div>
    </div>
    <h2 style="margin-top:20px">Property matches</h2>
    ${p.matches.length ? `<div class="props">${p.matches.map((m) => `<div class="prop"><div class="price">${money(m.price)}</div><b>${esc(m.title)}</b>${m.isDemo ? ` <span class="demo-flag">DEMO DATA</span>` : ""}<p class="addr">${esc(m.address)}</p><p class="small">${esc(m.propertyId)}, ${esc(m.status)}, source ${esc(m.source)} (${esc(m.verification)})</p><p class="muted small">${esc((m.reasons ?? []).join("; "))}</p></div>`).join("")}</div>` : `<p class="muted">No shortlist yet.</p>`}
    <div class="grid2" style="margin-top:16px">
      <div class="panel"><h2>Conversation (${p.conversation.length})</h2>${p.conversation.map((m) => `<details ${m === p.conversation.at(-1) ? "open" : ""}><summary><b>${m.direction === "inbound" ? "Buyer" : "Agency"}</b> via ${esc(m.channel)} <span class="muted small">${time(m.created_at)}${m.generated_by ? `, ${esc(m.generated_by)}` : ""}${m.direction === "outbound" ? `, ${esc(m.status)}` : ""}</span><br>${esc(m.subject)}</summary><pre class="mail">${esc(m.body)}</pre></details>`).join("") || `<p class="muted">No messages.</p>`}</div>
      <div class="panel"><h2>Viewings</h2>${p.viewings.map((v) => `<p><b>${esc(when(v.start))}</b> ${esc(v.title)} <span class="chip">${esc(v.status)}</span> <span class="muted small">calendar: ${esc(v.sync_status)}</span></p>`).join("") || `<p class="muted">None booked.</p>`}
        <h2 style="margin-top:16px">Notes</h2>${p.notes.map((n) => `<p class="small"><b>${esc(n.author)}</b> <span class="muted">${time(n.created_at)}</span><br>${esc(n.body)}</p>`).join("") || `<p class="muted">None</p>`}
        ${can("negotiator") ? `<label for="ld-note">Add a note</label><textarea id="ld-note" style="min-height:70px"></textarea><button class="btn quiet" id="ld-addnote" style="margin-top:8px">Add note</button>` : ""}
        <h2 style="margin-top:16px">Consent records</h2>${p.consents.map((c) => `<p class="small">${esc(c.purpose)}: <b>${c.granted ? "granted" : "withdrawn/declined"}</b> via ${esc(c.source)} (${esc(c.wording_version)}) <span class="muted">${time(c.created_at)}</span></p>`).join("") || `<p class="muted small">None recorded.</p>`}
        ${can("manager") ? `<h2 style="margin-top:16px">Privacy</h2><div class="btn-row"><a class="btn quiet" href="/api/contacts/${esc(p.contact.id)}/export">Export data (subject access)</a>${wf && !pr.optedOut ? `<button class="btn quiet" data-act="opt-out" data-wf="${esc(wf.id)}">Record opt-out</button>` : ""}<button class="btn danger" id="ld-erase">Erase personal data</button></div>` : ""}</div>
    </div>`;
}
function leadDetailAfter(id) {
  const main = $("#main");
  main.onclick = (ev) => {
    const t = ev.target.closest("button");
    if (!t) return;
    if (t.dataset.act) return wfAction(t, t.dataset.act, t.dataset.wf);
    if (t.id === "ld-save") return act(t, () => api("PATCH", `/api/leads/${id}`, { assignedManager: $("#ld-manager").value || null, assignedNegotiatorId: $("#ld-neg").value || null, status: $("#ld-status").value, followUpAt: $("#ld-fu").value || null }), "Lead updated");
    if (t.id === "ld-addnote") return act(t, () => api("POST", `/api/leads/${id}/notes`, { body: $("#ld-note").value }), "Note added");
    if (t.id === "ld-close") { const reason = prompt("Why is this lead being closed? (e.g. bought elsewhere)"); if (reason) return act(t, async () => { const p = await api("GET", `/api/leads/${id}`); return api("POST", `/api/workflows/${p.workflow.id}/close`, { reason }); }, "Lead closed; scheduled follow-ups cancelled"); }
    if (t.id === "ld-erase") {
      const typed = prompt("This permanently anonymises this person's data (name, email, phone, messages, notes). It cannot be undone. Type ERASE to confirm.");
      if (typed === "ERASE") { const reason = prompt("Reason (e.g. erasure request received on <date>)") || "erasure request"; return act(t, async () => { const p = await api("GET", `/api/leads/${id}`); return api("POST", `/api/contacts/${p.contact.id}/erase`, { reason, confirm: "ERASE" }); }, "Personal data erased"); }
    }
  };
}
async function wfAction(btn, a, wf) {
  if (a === "retry") return act(btn, () => api("POST", `/api/workflows/${wf}/retry`), "Step retried");
  if (a === "takeover") return act(btn, () => api("POST", `/api/workflows/${wf}/takeover`), "You are now in control of this customer");
  if (a === "release") return act(btn, () => api("POST", `/api/workflows/${wf}/release`), "Handed back to the AI agents");
  if (a === "follow-up") return act(btn, () => api("POST", `/api/workflows/${wf}/follow-up`), "Follow-up sent");
  if (a === "opt-out" && confirm("Record that this buyer asked not to be contacted? All automated messages stop.")) return act(btn, () => api("POST", `/api/workflows/${wf}/opt-out`), "Opt-out recorded");
  if (a === "message") return act(btn, () => api("POST", `/api/workflows/${wf}/message`, { subject: $("#se-sub").value, body: $("#se-body").value }), "Message queued for delivery");
}

/* ----------------------------- journeys ----------------------------- */
const STOPS = [["NEW", "Enquiry"], ["AWAITING_CUSTOMER_INFO", "Questions"], ["QUALIFIED", "Qualified"], ["AWAITING_APPROVAL", "Approval"], ["SHORTLIST_SENT", "Shortlist sent"], ["VIEWING_BOOKED", "Viewing booked"], ["FOLLOW_UP_SENT", "Follow-up"]];
function routeLine(wf, audit) {
  const idx = (s) => STOPS.findIndex(([k]) => k === s);
  let reached = 0;
  for (const a of audit) if (a.action === "state_change") reached = Math.max(reached, idx(a.output?.to), idx(a.input?.from));
  const curIdx = idx(wf.state);
  const at = curIdx >= 0 ? curIdx : reached;
  const flag = ["ESCALATED", "NO_MATCH"].includes(wf.state) ? "human" : wf.state === "FAILED" ? "bad" : "";
  return `<div class="route" role="list" aria-label="Customer journey">${STOPS.map(([, label], i) => {
    const cls = i < at ? "passed" : i === at ? `current ${flag}` : "";
    const lbl = i === at && flag ? `${label}<br><span class="chip ${flag}">${esc(STATE_LABEL[wf.state])}</span>` : esc(label);
    return `<div class="stop ${cls}" role="listitem"${i === at ? ' aria-current="step"' : ""}><i></i>${lbl}</div>`;
  }).join("")}</div>`;
}
function describe(a) {
  const tool = a.tool ? `<code>${esc(a.tool)}</code>` : "";
  const out = a.output || {};
  switch (a.action) {
    case "agent_done": return `Finished (${esc(out.mode)})`;
    case "tool_call": return `Called ${tool}`;
    case "tool_retry": return `<span class="err">${tool} failed (${esc(out.message)}), retrying - attempt ${esc(out.attempt)}</span>`;
    case "tool_error": return `<span class="err">${tool} failed: ${esc(out.message)}</span>`;
    case "tool_denied": return `<span class="err">Blocked: not permitted to use ${tool}</span>`;
    case "tool_validation_failed": return `<span class="err">Rejected invalid input for ${tool}</span>`;
    case "state_change": return `Journey moved to <b>${esc(STATE_LABEL[out.to] ?? out.to)}</b>`;
    case "lead_status_change": return `Lead status <b>${esc(LEAD_LABEL[out.to] ?? out.to)}</b> (score ${esc(out.score)})`;
    case "approval_requested": return `Asked a person to approve: ${esc(out.summary)}`;
    case "escalated_to_human": return `Handed to a person: ${esc(out.reason)}`;
    case "step_failed": return `<span class="err">Step "${esc(a.input?.step)}" failed: ${esc(out.message)}</span>`;
    case "slot_conflict_replanning": return `Chosen slot was taken - finding new times`;
    case "guardrail_removed_property": return `Guardrail removed ${esc(a.input?.propertyId)} from the shortlist`;
    case "llm_failed_fallback": return `<span class="err">Claude unavailable - deterministic policy used</span>`;
    case "llm_message_composed": return `Message wording written by Claude (validated)`;
    case "llm_message_rejected_template_used": return `Claude wording rejected by validation - template used`;
    default: return esc(a.action.replace(/_/g, " "));
  }
}
const whoClass = (actor) => (actor.startsWith("human") ? "human" : actor === "orchestrator" ? "sys" : "ai");
const whoLabel = (actor) => (actor.startsWith("human:") ? actor.slice(6) : AGENTS[actor] ?? actor);
function timelineHtml(audit, withDetails = true) {
  audit = audit.filter((a) => a.action !== "agent_start");
  if (!audit.length) return `<p class="empty">No activity yet.</p>`;
  return `<ul class="timeline">${audit.map((a) => `<li><time>${time(a.ts)}</time><span class="who ${whoClass(a.actor)}">${esc(whoLabel(a.actor))}</span><div>${describe(a)}${withDetails && (a.input || a.output) && a.tool
    ? `<details><summary class="muted">Data</summary><pre>${esc(JSON.stringify({ input: a.input, output: a.output }, null, 2))}</pre></details>` : ""}</div></li>`).join("")}</ul>`;
}

let detailTab = store.get("tab", "timeline");
VIEWS.journeys = async (id, tab) => {
  const list = await api("GET", "/api/workflows");
  const head = `<div class="page-head"><div><h1>Customer journeys</h1><p class="muted">Each enquiry from first message to booked viewing, with every agent and human step.</p></div>${ME.devTools ? `<a class="btn quiet" href="#/customer">Send a test enquiry</a>` : ""}</div>`;
  if (!list.length) return head + `<div class="panel empty"><h2>No enquiries yet</h2><p>Enquiries arrive from the website form, email, web chat or phone.${ME.devTools ? " Use the customer simulator to send one." : ""}</p></div>`;
  const sel = id ?? list[0].id;
  if (tab) detailTab = tab;
  const items = list.map((w) => `<a class="wf-item ${w.id === sel ? "sel" : ""}" href="#/journeys/${esc(w.id)}">
    <div class="top"><strong>${esc(w.contact_name ?? w.contact_email)}</strong>${stateChip(w.state)}</div>
    <small>${esc(w.requirements.minBedrooms != null ? w.requirements.minBedrooms + " bed, " : "")}${w.requirements.maxBudget ? "up to " + money(w.requirements.maxBudget) : "budget unknown"} · ${esc(w.channel)}</small><br>
    <small>${leadChip(w.lead_status)} score ${esc(w.lead_score)}${w.human_control ? ", person in control" : ""}</small></a>`).join("");
  return head + `<div class="md"><div class="wf-list" aria-label="Journeys">${items}</div><div id="detail">${await journeyDetail(sel)}</div></div>`;
};
async function journeyDetail(id) {
  const d = await api("GET", `/api/workflows/${id}`);
  const w = d.workflow, r = w.requirements;
  const banners = [];
  if (w.state === "FAILED") banners.push(`<div class="banner bad"><span><b>Step "${esc(w.pending_step?.step)}" failed.</b> ${esc(w.last_error)}</span>${can("negotiator") ? `<button class="btn danger" data-act="retry">Retry step</button>` : ""}</div>`);
  if (w.human_control && w.state !== "CLOSED") banners.push(`<div class="banner human"><span><b>A person is handling this customer.</b> Agents will not reply or book until control is handed back.</span>${can("negotiator") ? `<button class="btn quiet" data-act="release">Hand back to AI</button>` : ""}</div>`);
  const pending = d.approvals.find((a) => a.status === "pending");
  if (pending) banners.push(`<div class="banner human"><span><b>Shortlist waiting for approval.</b> Nothing has been sent to the customer yet.</span><a class="btn warn" href="#/approvals">Review shortlist</a></div>`);
  const tabs = [["timeline", "Agent timeline"], ["messages", `Messages (${d.emails.length})`], ["match", "Requirements & shortlist"], ["records", "CRM, calendar & documents"], ["tasks", `Scheduled tasks (${d.jobs.filter((j) => j.status === "pending").length})`]];
  const panes = {
    timeline: () => timelineHtml(d.audit),
    messages: () => d.emails.length ? d.emails.map((e) => `<div class="panel" style="margin-bottom:10px"><div style="display:flex;justify-content:space-between;gap:8px"><b>${esc(e.subject)}</b><span class="chip ${e.direction === "inbound" ? "" : "ai"}">${e.direction === "inbound" ? "From customer" : "To customer"} · ${esc(e.channel)}</span></div><p class="muted small">${esc(e.from_addr)} to ${esc(e.to_addr)}, ${time(e.created_at)}${e.direction === "outbound" ? `, <b>${esc(e.status)}</b>${e.generated_by ? `, written by ${esc(e.generated_by)}` : ""}${e.last_error ? `, ${esc(e.last_error)}` : ""}` : ""}</p><pre class="mail">${esc(e.body)}</pre></div>`).join("") : `<p class="empty">No messages.</p>`,
    match: () => `<div class="grid2"><div class="panel"><h3>What the buyer wants</h3><dl class="kv">
        <dt>Budget</dt><dd>${money(r.maxBudget)}</dd><dt>Type</dt><dd>${esc(r.propertyType ?? "-")}</dd><dt>Bedrooms</dt><dd>${r.minBedrooms ?? "-"}</dd>
        <dt>Areas</dt><dd>${esc(r.preferredAreas.join(", ") || "Anywhere in Roehampton")}</dd><dt>Timeframe</dt><dd>${esc(r.timeframe ?? "-")}</dd>
        <dt>Funding</dt><dd>${esc(r.mortgageStatus.replace(/_/g, " "))}</dd><dt>Viewings</dt><dd>${esc(r.viewingPreferences.join(", ").replace(/_/g, " ") || "-")}</dd>
        <dt>Still missing</dt><dd>${w.missing.length ? w.missing.map((m) => `<span class="chip human">${esc(m)}</span>`).join(" ") : "Nothing"}</dd>
        <dt>Stretch options</dt><dd>${w.stretch_options.length ? `${w.stretch_options.length} above budget ${r.stretchConsent ? "(buyer agreed)" : "(held back, no permission)"}` : "None"}</dd></dl></div>
      <div class="panel"><h3>Viewing slots offered</h3>${w.proposed_slots.length ? `<ul class="slots">${w.proposed_slots.map((s) => `<li><span><b>Option ${s.slotId.slice(1)}</b> ${esc(when(s.start))} at ${esc(s.propertyId)}</span>${w.state === "SHORTLIST_SENT" && !w.human_control && can("negotiator") ? `<button class="btn quiet" data-slot="${s.slotId}">Book for customer</button>` : ""}</li>`).join("")}</ul>` : `<p class="muted">No slots offered yet.</p>`}
      ${w.booking ? `<p style="margin-top:12px"><span class="chip done">Booked</span> ${esc(when(w.booking.slot.start))}, ${esc(w.booking.slot.propertyId)} with ${esc(w.booking.slot.negotiatorId)}</p>` : ""}</div></div>
      <h3 style="margin-top:18px">Shortlisted properties</h3>
      ${d.properties.length ? `<div class="props">${d.properties.map((p) => { const s = w.shortlist.find((x) => x.propertyId === p.id); return `<div class="prop"><div class="price">${money(p.price)}</div><b>${esc(p.title)}</b>${demoFlag(p)}<p class="addr">${esc(p.address)}</p><p>${p.bedrooms} bed, ${p.bathrooms} bath ${esc(p.type)} in ${esc(p.area)}</p>${s ? `<p class="muted small">Score ${s.score}. ${esc(s.reasons.join("; "))}</p>` : ""}</div>`; }).join("")}</div>` : `<p class="muted">No shortlist yet.</p>`}`,
    records: () => `<div class="grid2"><div class="panel"><h3>CRM</h3><dl class="kv"><dt>Contact</dt><dd>${esc(d.contact.name ?? "-")}<br><span class="muted">${esc(d.contact.email)}</span></dd><dt>Phone</dt><dd>${esc(d.contact.phone ?? "-")}</dd><dt>Lead</dt><dd><a href="#/leads/${esc(d.lead.id)}">${leadChip(d.lead.status)} score ${esc(d.lead.score)}</a></dd><dt>Negotiator</dt><dd>${esc(d.lead.assigned_negotiator_id ?? "Not assigned")}</dd></dl>
        <h3 style="margin-top:14px">Notes</h3>${d.notes.map((n) => `<p class="small"><b>${esc(n.author)}</b> <span class="muted">${time(n.created_at)}</span><br>${esc(n.body)}</p>`).join("") || `<p class="muted">None</p>`}</div>
      <div class="panel"><h3>Calendar</h3>${d.events.map((e) => `<p><b>${esc(when(e.start))}</b> to ${esc(e.end.slice(11))}<br>${esc(e.title)} <span class="muted">(${esc(e.negotiator_id)}, sync: ${esc(e.sync_status)})</span></p>`).join("") || `<p class="muted">No viewing booked.</p>`}
        <h3 style="margin-top:14px">Documents</h3>${d.documents.map((x) => `<details><summary>${esc(x.title)} <span class="chip">${esc(x.kind.replace(/_/g, " "))}</span></summary><pre class="mail">${esc(x.content)}</pre></details>`).join("") || `<p class="muted">None</p>`}</div></div>`,
    tasks: () => jobsTable(d.jobs, false),
  };
  return `<div class="panel">
    <div class="page-head" style="margin-bottom:0"><div><h2 style="margin:0">${esc(d.contact.name ?? d.contact.email)}</h2><p class="muted" style="margin:0">${esc(d.contact.email)}, journey ${esc(w.id)}, via ${esc(w.channel)}</p></div>
      <div class="btn-row"><a class="btn quiet" href="#/leads/${esc(d.lead.id)}">Lead profile</a>${!w.human_control && can("negotiator") ? `<button class="btn quiet" data-act="takeover">Take control</button>` : ""}${w.state === "VIEWING_BOOKED" && can("negotiator") ? `<button class="btn" data-act="follow-up">Send follow-up now</button>` : ""}</div></div>
    ${routeLine(w, d.audit)}${banners.join("")}
    ${w.human_control && w.state !== "CLOSED" && can("negotiator") ? `<details class="panel" style="margin-top:10px"><summary><b>Message the customer yourself</b></summary><label for="se-sub">Subject</label><input id="se-sub" value="Re: your property search"><label for="se-body">Message</label><textarea id="se-body"></textarea><p><button class="btn" data-act="message" style="margin-top:8px">Send message</button></p></details>` : ""}
    <div class="tabs" role="tablist">${tabs.map(([k, l]) => `<button role="tab" aria-selected="${detailTab === k}" data-tab="${k}">${esc(l)}</button>`).join("")}</div>
    <div>${(panes[detailTab] ?? panes.timeline)()}</div></div>`.replace(/data-act="/g, `data-wf="${esc(w.id)}" data-act="`);
}
VIEWS_AFTER.journeys = () => {
  const detail = $("#detail");
  if (!detail) return;
  detail.onclick = (ev) => {
    const t = ev.target.closest("button");
    if (!t) return;
    if (t.dataset.tab) { detailTab = t.dataset.tab; store.set("tab", detailTab); render(); return; }
    const wf = t.dataset.wf ?? detail.querySelector("[data-wf]")?.dataset.wf;
    if (t.dataset.slot) return act(t, () => api("POST", `/api/workflows/${wf}/select-slot`, { slotId: t.dataset.slot }), "Viewing booked");
    if (t.dataset.act) wfAction(t, t.dataset.act, wf);
  };
};

/* --------------------------- conversations --------------------------- */
VIEWS.conversations = async () => {
  const list = await api("GET", "/api/workflows");
  return `<div class="page-head"><div><h1>Conversations</h1><p class="muted">All buyer conversations across email, website form, web chat, SMS and phone.</p></div></div>
    <div class="panel table-wrap"><table><thead><tr><th>Buyer</th><th>Channel</th><th>Journey</th><th>Who is replying</th><th>Updated</th></tr></thead><tbody>${list.map((w) => `<tr><td><a href="#/journeys/${esc(w.id)}/messages"><b>${esc(w.contact_name ?? w.contact_email)}</b></a><br><span class="muted small">${esc(w.contact_email)}</span></td><td>${esc(w.channel)}</td><td>${stateChip(w.state)}</td><td>${w.human_control ? `<span class="chip human">A person</span>` : `<span class="chip ai">AI agents</span>`}</td><td class="small">${time(w.updated_at)}</td></tr>`).join("") || `<tr><td colspan="5" class="empty">No conversations yet</td></tr>`}</tbody></table></div>`;
};

/* ----------------------------- approvals ----------------------------- */
VIEWS.approvals = async () => {
  const all = await api("GET", "/api/approvals");
  const pending = all.filter((a) => a.status === "pending");
  const decided = all.filter((a) => a.status !== "pending").slice(0, 12);
  const head = `<div class="page-head"><div><h1>Approvals</h1><p class="muted">Agents never send prices or listings to a buyer until a person approves them. You are approving as <b>${esc(ME.user.name)}</b>.</p></div></div>`;
  const cards = pending.map((a) => `<div class="panel approval"><div>
      <h2>Shortlist for ${esc(a.payload.draft.body.match(/^Dear (.*),/)?.[1] ?? "customer")}</h2><p>${esc(a.summary)}</p>
      <table><thead><tr><th>Property</th><th class="num">Price</th><th>Fit</th></tr></thead><tbody>${a.payload.shortlist.map((s) => `<tr><td>${esc(s.propertyId)}</td><td class="num">${esc(s.reasons[0].split(" - ")[0])}</td><td>${s.withinBudget ? `<span class="chip">Within budget</span>` : `<span class="chip human">Above budget (buyer agreed)</span>`}</td></tr>`).join("")}</tbody></table>
      ${a.payload.stretchHeldBack ? `<p class="muted small">${a.payload.stretchHeldBack} above-budget home(s) held back until the buyer agrees.</p>` : ""}
      ${can("negotiator") ? `<label for="note-${a.id}">Note to add to the message (optional)</label><textarea id="note-${a.id}" style="min-height:70px"></textarea>
      <div class="btn-row" style="margin-top:10px"><button class="btn" data-approve="${a.id}">Approve and send</button><button class="btn danger" data-reject="${a.id}">Reject and take over</button><a class="btn quiet" href="#/journeys/${a.workflow_id}">Open journey</a></div>` : `<p class="muted">Your role can view but not approve.</p>`}</div>
    <div><h3>Message the buyer will receive</h3><pre class="mail">${esc(a.payload.draft.body)}</pre></div></div>`).join("");
  const hist = decided.length ? `<h2 style="margin-top:24px">Recent decisions</h2><div class="panel table-wrap"><table><thead><tr><th>Journey</th><th>Decision</th><th>By</th><th>Note</th></tr></thead><tbody>${decided.map((a) => `<tr><td><a href="#/journeys/${a.workflow_id}">${esc(a.workflow_id)}</a></td><td>${a.status === "approved" ? `<span class="chip done">Approved</span>` : `<span class="chip bad">Rejected</span>`}</td><td>${esc(a.decided_by)}</td><td>${esc(a.decision_note ?? "")}</td></tr>`).join("")}</tbody></table></div>` : "";
  return head + (cards || `<div class="panel empty"><h2>Nothing to approve</h2><p>New shortlists appear here as soon as the Matching agent finds homes for a qualified buyer.</p></div>`) + hist;
};
VIEWS_AFTER.approvals = () => {
  $("#main").onclick = (ev) => {
    const t = ev.target.closest("button");
    if (!t) return;
    const id = t.dataset.approve || t.dataset.reject;
    if (!id) return;
    const note = $(`#note-${id}`)?.value.trim() || undefined;
    act(t, () => api("POST", `/api/approvals/${id}/decision`, { decision: t.dataset.approve ? "approved" : "rejected", note }), t.dataset.approve ? "Approved - shortlist queued for delivery" : "Rejected - the journey is now with a person");
  };
};

/* ---------------------------- follow-ups ---------------------------- */
const JOB_LABEL = { deliver_message: "Deliver message", crm_sync: "Sync to external CRM", calendar_sync: "Add viewing to external calendar", followup_unanswered: "Reminder: unanswered questions", followup_post_viewing: "Post-viewing feedback request", viewing_reminder: "Viewing reminder", property_sync: "Property inventory sync", retention_purge: "Data retention clean-up", staff_alert: "Staff alert (Slack/Teams/email)", inbound_poll: "Check mailbox", integration_maintenance: "Integration maintenance" };
function jobsTable(jobs, withActions = true) {
  if (!jobs.length) return `<p class="empty">No tasks.</p>`;
  return `<div class="table-wrap"><table><thead><tr><th>Task</th><th>Due</th><th>Status</th><th>Attempts</th><th>Last error</th>${withActions ? "<th></th>" : ""}</tr></thead><tbody>${jobs.map((j) => `<tr><td>${esc(JOB_LABEL[j.kind] ?? j.kind)}${j.workflow_id ? `<br><a class="small" href="#/journeys/${esc(j.workflow_id)}">${esc(j.workflow_id)}</a>` : ""}</td><td class="small">${time(j.run_at)}</td><td><span class="chip ${j.status === "failed" ? "bad" : j.status === "pending" ? "human" : j.status === "done" ? "done" : ""}">${esc(j.status)}</span></td><td class="num">${j.attempts}/${j.max_attempts}</td><td class="small">${esc(j.last_error ?? "")}</td>${withActions ? `<td><div class="btn-row">${["pending", "failed"].includes(j.status) && can("manager") ? `<button class="btn quiet" data-runjob="${esc(j.id)}">Run now</button>` : ""}${j.status === "pending" && can("manager") ? `<button class="btn danger" data-canceljob="${esc(j.id)}">Cancel</button>` : ""}</div></td>` : ""}</tr>`).join("")}</tbody></table></div>`;
}
VIEWS.followups = async () => {
  const status = store.get("jf-status", "pending");
  const d = await api("GET", `/api/jobs${status ? "?status=" + status : ""}`);
  return `<div class="page-head"><div><h1>Follow-up tasks</h1><p class="muted">Scheduled reminders, feedback requests, message delivery and synchronisation. Tasks re-check the journey before running, respect quiet hours and are cancelled automatically on opt-out or takeover.</p></div></div>
    <div class="filters"><div><label for="jf-status">Show</label><select id="jf-status">${["pending", "failed", "done", "cancelled", ""].map((s) => `<option value="${s}" ${s === status ? "selected" : ""}>${s || "All"}</option>`).join("")}</select></div>
    <p class="muted small">${d.stats.map((s) => `${esc(s.status)}: ${s.n}`).join(" · ")}</p></div><div class="panel">${jobsTable(d.jobs)}</div>`;
};
VIEWS_AFTER.followups = () => {
  $("#jf-status").onchange = (e) => { store.set("jf-status", e.target.value); render(); };
  $("#main").onclick = (ev) => {
    const t = ev.target.closest("button");
    if (!t) return;
    if (t.dataset.runjob) act(t, () => api("POST", `/api/jobs/${t.dataset.runjob}/run-now`), (r) => `Ran ${r.ran}, retried ${r.retried}, failed ${r.failed}`);
    if (t.dataset.canceljob && confirm("Cancel this scheduled task?")) act(t, () => api("POST", `/api/jobs/${t.dataset.canceljob}/cancel`), "Task cancelled");
  };
};

/* ---------------------------- properties ---------------------------- */
VIEWS.properties = async () => {
  const [ps, integ] = await Promise.all([api("GET", "/api/properties"), api("GET", "/api/integrations")]);
  const prov = integ.providers.find((p) => p.kind === "properties");
  return `<div class="page-head"><div><h1>Property inventory</h1><p class="muted">Source: <b>${esc(prov.label)}</b> (${esc(prov.mode)}). ${ps.some((p) => p.is_demo) ? "Listings marked DEMO DATA are fictional and must not be presented as live properties." : ""}</p></div>${can("manager") && prov.mode !== "local" ? `<button class="btn" id="p-sync">Sync now</button>` : ""}</div>
    <div class="panel table-wrap"><table><thead><tr><th>ID</th><th>Property</th><th>Area</th><th class="num">Price</th><th>Beds</th><th>Source</th><th>Status</th></tr></thead><tbody>${ps.map((p) => `<tr><td>${esc(p.id)}</td><td><b>${esc(p.title)}</b>${demoFlag(p)}<br><span class="muted small">${esc(p.address)}</span></td><td>${esc(p.area)} <span class="muted">${esc(p.postcode_district)}</span></td><td class="num">${money(p.price)}</td><td>${p.bedrooms}</td><td class="small">${esc(p.source)}<br><span class="muted">${esc(p.verification_status.replace(/_/g, " "))}</span></td>
      <td>${can("manager") ? `<select data-pstatus="${esc(p.id)}">${["available", "under_offer", "sold_stc", "withdrawn"].map((s) => `<option value="${s}" ${s === p.status ? "selected" : ""}>${s.replace(/_/g, " ")}</option>`).join("")}</select>` : `<span class="chip ${p.status === "available" ? "" : "human"}">${esc(p.status.replace(/_/g, " "))}</span>`}</td></tr>`).join("")}</tbody></table></div>`;
};
VIEWS_AFTER.properties = () => {
  $("#p-sync")?.addEventListener("click", (e) => act(e.target, () => api("POST", "/api/properties/sync"), "Sync queued"));
  $("#main").onchange = (ev) => { const t = ev.target; if (t.dataset.pstatus) act(null, () => api("PATCH", `/api/properties/${t.dataset.pstatus}/status`, { status: t.value }), "Status updated"); };
};

VIEWS.matching = async () => `<div class="page-head"><div><h1>Property matching</h1><p class="muted">Check what the Matching agent would offer for a set of requirements. Only homes at or below the budget are offered; above-budget homes are listed separately and need the buyer's permission.</p></div></div>
  <div class="panel"><div class="filters"><div><label for="m-budget">Max budget (£)</label><input id="m-budget" type="number" value="400000" min="50000" step="5000"></div>
  <div><label for="m-beds">Min bedrooms</label><input id="m-beds" type="number" value="2" min="0" max="10"></div>
  <div><label for="m-type">Type</label><select id="m-type"><option value="either">Flat or house</option><option value="flat">Flat / maisonette</option><option value="house">House</option></select></div>
  <div style="flex:1"><label for="m-feat">Wanted features (comma separated)</label><input id="m-feat" placeholder="balcony, parking"></div>
  <button class="btn" id="m-run">Find matches</button></div><div id="m-out"></div></div>`;
VIEWS_AFTER.matching = () => {
  $("#m-run").onclick = async (e) => {
    e.target.disabled = true;
    try {
      const r = await api("POST", "/api/matching/preview", { maxBudget: +$("#m-budget").value, minBedrooms: +$("#m-beds").value, propertyType: $("#m-type").value, mustHaves: $("#m-feat").value.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean) });
      const rows = (list) => list.length ? `<table><thead><tr><th>Property</th><th>Score</th><th>Why</th></tr></thead><tbody>${list.map((x) => `<tr><td>${esc(x.propertyId)}</td><td>${scoreBadge(x.score)}</td><td class="small">${esc(x.reasons.join("; "))}</td></tr>`).join("")}</tbody></table>` : `<p class="muted">None.</p>`;
      $("#m-out").innerHTML = `<h2 style="margin-top:14px">Within budget</h2>${rows(r.withinBudget)}<h2 style="margin-top:14px">Stretch options (up to ${r.stretchPercent}% above, only with permission)</h2>${rows(r.stretchOptions)}`;
    } catch (err) { toast(err.message, true); } finally { e.target.disabled = false; }
  };
};

VIEWS.calendar = async () => {
  const [ns, evs] = await Promise.all([api("GET", "/api/calendar/negotiators"), api("GET", "/api/calendar/events")]);
  const days = [...new Set(evs.map((e) => e.start.slice(0, 10)))].slice(0, 21);
  return `<div class="page-head"><div><h1>Viewing calendar</h1><p class="muted">Negotiator diaries. Viewings booked by the agents are highlighted; the sync column shows whether the external calendar was updated.</p></div></div>
    <div class="panel table-wrap"><table><thead><tr><th>Day</th>${ns.map((n) => `<th>${esc(n.name)}<br><span class="muted small">${esc(n.calendar_id ?? "no external calendar")}</span></th>`).join("")}</tr></thead><tbody>${days.map((d) => `<tr><td><b>${esc(when(d))}</b></td>${ns.map((n) => `<td>${evs.filter((e) => e.negotiator_id === n.id && e.start.startsWith(d)).map((e) => `<div style="margin-bottom:4px">${e.workflow_id ? `<a href="#/journeys/${esc(e.workflow_id)}"><span class="chip ai">${esc(e.start.slice(11))}-${esc(e.end.slice(11))}</span></a> ${esc(e.title)} <span class="muted small">(${esc(e.sync_status)})</span>` : `<span class="muted">${esc(e.start.slice(11))}-${esc(e.end.slice(11))} ${esc(e.title)}</span>`}</div>`).join("")}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="9" class="empty">No events</td></tr>`}</tbody></table></div>`;
};

/* ------------------------------- CRM ------------------------------- */
VIEWS.crm = async () => {
  const qtext = store.get("crm-q", "");
  const cs = await api("GET", `/api/contacts?q=${encodeURIComponent(qtext)}`);
  return `<div class="page-head"><div><h1>CRM contacts</h1><p class="muted">The platform's built-in CRM. Contacts are de-duplicated by email (and checked by phone).</p></div></div>
    <div class="filters"><div style="flex:1"><label for="crm-q">Search name, email or phone</label><input id="crm-q" value="${esc(qtext)}"></div><button class="btn quiet" id="crm-go">Search</button></div>
    <div class="panel table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>Preferred contact</th><th>Source</th><th>Opted out</th><th>Created</th></tr></thead><tbody>${cs.map((c) => `<tr><td>${esc(c.name ?? "-")}</td><td>${esc(c.email)}</td><td>${esc(c.phone ?? "-")}</td><td>${esc(c.preferred_contact_method)}</td><td>${esc(c.source)}</td><td>${c.opted_out_at ? `<span class="chip bad">Yes</span>` : "No"}</td><td class="small">${time(c.created_at)}</td></tr>`).join("") || `<tr><td colspan="7" class="empty">No contacts</td></tr>`}</tbody></table></div>`;
};
VIEWS_AFTER.crm = () => { $("#crm-go").onclick = () => { store.set("crm-q", $("#crm-q").value); render(); }; };

/* ------------------------------ activity ------------------------------ */
VIEWS.activity = async () => {
  const [audit, agents, usage] = await Promise.all([api("GET", "/api/audit"), api("GET", "/api/agents"), api("GET", "/api/ai/usage")]);
  return `<div class="page-head"><div><h1>Agent activity</h1><p class="muted">Every agent action, tool call, retry and human decision is written to the audit log.</p></div></div>
    <div class="grid2" style="margin-bottom:16px"><div class="panel"><h2>Which tools each agent may use</h2><table><tbody>${agents.map((a) => `<tr><td><b>${esc(AGENTS[a.name])}</b></td><td class="small">${a.tools.map((t) => `<code>${esc(t)}</code>`).join(", ")}</td></tr>`).join("")}</tbody></table></div>
    <div class="panel"><h2>Claude usage</h2><p class="muted small">Mode: <b>${esc(usage.mode)}</b>. ${esc(usage.status.notes)}</p>${usage.totals.length ? `<table><thead><tr><th>Agent</th><th class="num">Calls</th><th class="num">Input tokens</th><th class="num">Output tokens</th><th class="num">Errors</th></tr></thead><tbody>${usage.totals.map((t) => `<tr><td>${esc(AGENTS[t.agent] ?? t.agent)}</td><td class="num">${t.calls}</td><td class="num">${t.input_tokens}</td><td class="num">${t.output_tokens}</td><td class="num">${t.errors}</td></tr>`).join("")}</tbody></table>` : `<p class="muted">No Claude calls recorded.</p>`}</div></div>
    <div class="panel"><h2>Latest 300 audit entries</h2>${timelineHtml(audit, true)}</div>`;
};

/* ---------------------------- integrations ---------------------------- */
const MODE_LABEL = { live: "Live", dry_run: "Configured - dry run (nothing sent)", local: "Built-in / local", not_configured: "Selected but NOT configured", disabled: "Off" };
const VERIFY_LABEL = { local_only: "No external system", tested_with_fake_server: "Contract tested against a local stand-in (not yet a real account)", unverified_mapping: "Mapping must be validated in the provider sandbox", tested_with_real_provider: "Tested with the real provider" };
let healthCache = null;
VIEWS.integrations = async () => {
  const [d, events] = await Promise.all([api("GET", "/api/integrations"), api("GET", "/api/integrations/events")]);
  const health = healthCache ? Object.fromEntries(healthCache.map((h) => [h.id, h.health])) : {};
  return `<div class="page-head"><div><h1>Integrations</h1><p class="muted">What each capability is connected to. Credentials are set as environment variables on the server and are never shown here.</p></div>
    <div class="btn-row"><button class="btn" id="i-health">Run health checks</button>${can("admin") ? `<button class="btn quiet" id="i-alert">Send test alert</button>` : ""}</div></div>
    <div class="panel table-wrap"><table><thead><tr><th>Capability</th><th>Provider</th><th>Status</th><th>Verification</th><th>Health</th></tr></thead><tbody>${d.providers.map((p) => {
      const h = health[p.id];
      return `<tr><td>${esc(p.kind)}</td><td><b>${esc(p.label)}</b><br><span class="muted small">${esc(p.notes)}</span>${p.docs.length ? `<br>${p.docs.map((u) => `<a class="small" href="${esc(u)}" target="_blank" rel="noopener noreferrer">docs</a>`).join(" ")}` : ""}</td>
        <td><span class="chip ${p.mode === "live" ? "done" : p.mode === "not_configured" ? "bad" : p.mode === "dry_run" ? "human" : ""}">${esc(MODE_LABEL[p.mode] ?? p.mode)}</span>${p.missing.length ? `<br><span class="small err">Missing: ${p.missing.map(esc).join(", ")}</span>` : ""}</td>
        <td class="small">${esc(VERIFY_LABEL[p.verification] ?? p.verification)}</td><td class="small">${h ? `<span class="chip ${h.ok ? "done" : "bad"}">${h.ok ? "OK" : "Failed"}</span> ${esc(h.message)}` : `<span class="muted">Not checked</span>`}</td></tr>`;
    }).join("")}</tbody></table></div>
    <h2 style="margin-top:20px">Recent external calls</h2><div class="panel table-wrap">${events.length ? `<table><thead><tr><th>When</th><th>Provider</th><th>Operation</th><th>Result</th><th>HTTP</th><th>ms</th><th>Error</th></tr></thead><tbody>${events.slice(0, 60).map((e) => `<tr><td class="small">${time(e.ts)}</td><td>${esc(e.provider)}</td><td>${esc(e.operation)}</td><td><span class="chip ${e.status === "ok" ? "done" : e.status === "error" ? "bad" : "human"}">${esc(e.status)}</span></td><td>${esc(e.http_status ?? "")}</td><td class="num">${esc(e.duration_ms ?? "")}</td><td class="small">${esc(e.error ?? "")}</td></tr>`).join("")}</tbody></table>` : `<p class="muted">No external calls yet.</p>`}</div>`;
};
VIEWS_AFTER.integrations = () => {
  $("#i-health").onclick = async (e) => { e.target.disabled = true; try { healthCache = await api("POST", "/api/integrations/health"); toast("Health checks finished"); } catch (err) { toast(err.message, true); } e.target.disabled = false; render(); };
  $("#i-alert")?.addEventListener("click", (e) => act(e.target, () => api("POST", "/api/integrations/test-alert"), (r) => r.length ? r.map((x) => `${x.id}: ${x.ok ? "sent" : x.error}`).join("; ") : "No external alert channels configured (STAFF_ALERTS)"));
};

/* ------------------------------ system ------------------------------ */
VIEWS.system = async () => {
  const [h, ready] = await Promise.all([api("GET", "/api/system/health"), fetch("/readyz").then((r) => r.json())]);
  return `<div class="page-head"><div><h1>System health</h1><p class="muted">Database, background tasks, configuration and backups.</p></div>${can("admin") ? `<button class="btn" id="s-backup">Back up database now</button>` : ""}</div>
    <div class="grid3"><div class="panel"><h2>Service</h2><dl class="kv"><dt>Ready</dt><dd>${ready.ok ? `<span class="chip done">Yes</span>` : `<span class="chip bad">No</span>`}</dd><dt>Environment</dt><dd>${esc(h.config.environment)}</dd><dt>AI mode</dt><dd>${esc(h.aiMode)}</dd><dt>Public URL</dt><dd>${esc(h.config.publicBaseUrl)}</dd><dt>Dev tools</dt><dd>${h.config.devTools ? `<span class="chip human">Enabled</span>` : "Disabled"}</dd><dt>Background tasks</dt><dd>${h.config.jobsEnabled ? "Running" : "Off"}</dd></dl></div>
      <div class="panel"><h2>Data</h2><dl class="kv"><dt>Contacts</dt><dd>${h.counts.contacts}</dd><dt>Leads</dt><dd>${h.counts.leads}</dd><dt>Messages</dt><dd>${h.counts.messages}</dd><dt>Audit entries</dt><dd>${h.counts.audit_entries}</dd><dt>Schema version</dt><dd>${h.schema.at(-1)?.version} (${esc(h.schema.at(-1)?.name)})</dd></dl>
        <h3 style="margin-top:12px">Tasks</h3><p class="small">${h.jobs.map((j) => `${esc(j.status)}: ${j.n}`).join(" · ") || "none"}</p></div>
      <div class="panel"><h2>Backups</h2>${h.backups.length ? `<ul class="plain small">${h.backups.map((b) => `<li>${esc(b)}</li>`).join("")}</ul>` : `<p class="muted">No backups in the backup folder yet.</p>`}</div></div>
    <div class="panel" style="margin-top:16px"><h2>Secrets present (values are never shown)</h2><p class="small">${Object.entries(h.config.secretsPresent).map(([k, v]) => `<span class="chip ${v ? "done" : ""}">${esc(k)}: ${v ? "set" : "not set"}</span>`).join(" ")}</p></div>`;
};
VIEWS_AFTER.system = () => { $("#s-backup")?.addEventListener("click", (e) => act(e.target, () => api("POST", "/api/system/backup"), (r) => `Backup written: ${r.file}`)); };

/* ------------------------------ settings ------------------------------ */
VIEWS.settings = async () => {
  const s = await api("GET", "/api/settings");
  return `<div class="page-head"><div><h1>Settings</h1><p class="muted">Agency-specific business rules. ${can("admin") ? "Changes apply immediately and are audited." : "Only admins can change settings."}</p></div><label class="small"><input type="checkbox" id="autoref" ${store.get("autorefresh", "1") === "1" ? "checked" : ""} style="width:auto"> Auto-refresh pages</label></div>
    <div class="panel table-wrap"><table><thead><tr><th>Setting</th><th>Value</th>${can("admin") ? "<th></th>" : ""}</tr></thead><tbody>${s.map((x) => `<tr><td><b>${esc(x.label)}</b><br><code class="small">${esc(x.key)}</code></td>
      <td>${typeof x.value === "boolean" ? `<select data-skey="${esc(x.key)}" ${can("admin") ? "" : "disabled"}><option value="true" ${x.value ? "selected" : ""}>Yes</option><option value="false" ${!x.value ? "selected" : ""}>No</option></select>` : `<input data-skey="${esc(x.key)}" data-num="${typeof x.value === "number"}" value="${esc(x.value)}" ${can("admin") ? "" : "disabled"}>`}</td>
      ${can("admin") ? `<td><button class="btn quiet" data-save="${esc(x.key)}">Save</button></td>` : ""}</tr>`).join("")}</tbody></table></div>`;
};
VIEWS_AFTER.settings = () => {
  $("#autoref").onchange = (e) => store.set("autorefresh", e.target.checked ? "1" : "0");
  $("#main").onclick = (ev) => {
    const t = ev.target.closest("button[data-save]");
    if (!t) return;
    const el = $(`[data-skey="${t.dataset.save}"]`);
    let value = el.value;
    if (el.tagName === "SELECT") value = value === "true";
    else if (el.dataset.num === "true") value = Number(value);
    act(t, () => api("PUT", `/api/settings/${encodeURIComponent(t.dataset.save)}`, { value }), "Setting saved");
  };
};

/* ------------------------------- users ------------------------------- */
VIEWS.users = async () => {
  const [us, negs, allNegs] = await Promise.all([api("GET", "/api/users"), api("GET", "/api/calendar/negotiators"), api("GET", "/api/calendar/negotiators/all")]);
  return `<div class="page-head"><div><h1>Users</h1><p class="muted">Viewer: read only. Negotiator: approve shortlists, take over, message buyers. Manager: also assign/close leads, export, privacy actions. Admin: also users, settings, backups.</p></div></div>
    <div class="grid2"><div class="panel table-wrap"><table><thead><tr><th>User</th><th>Role</th><th>Active</th><th>Last sign-in</th><th></th></tr></thead><tbody>${us.map((u) => `<tr><td><b>${esc(u.name)}</b><br><span class="muted small">${esc(u.email)}</span></td>
      <td><select data-urole="${esc(u.id)}">${["viewer", "negotiator", "manager", "admin"].map((r) => `<option ${r === u.role ? "selected" : ""}>${r}</option>`).join("")}</select></td>
      <td>${u.active ? "Yes" : "No"}</td><td class="small">${time(u.last_login_at)}</td>
      <td><div class="btn-row"><button class="btn quiet" data-utoggle="${esc(u.id)}" data-active="${u.active}">${u.active ? "Deactivate" : "Activate"}</button><button class="btn quiet" data-upass="${esc(u.id)}">Reset password</button></div></td></tr>`).join("")}</tbody></table></div>
    <div class="panel"><h2>Add a user</h2><label for="u-name">Name</label><input id="u-name"><label for="u-email">Email</label><input id="u-email" type="email">
      <label for="u-role">Role</label><select id="u-role"><option>negotiator</option><option>manager</option><option>viewer</option><option>admin</option></select>
      <label for="u-neg">Linked negotiator (optional)</label><select id="u-neg"><option value="">None</option>${negs.map((n) => `<option value="${esc(n.id)}">${esc(n.name)}</option>`).join("")}</select>
      <label for="u-pass">Temporary password (12+ characters, letters and numbers)</label><input id="u-pass" type="password" autocomplete="new-password">
      <button class="btn" id="u-add" style="margin-top:12px">Create user</button></div></div>
    <h2 style="margin-top:24px">Negotiators (diaries the agents book into)</h2>
    <div class="panel table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Phone</th><th>External calendar id</th><th>Active</th><th></th></tr></thead><tbody>${allNegs.map((n) => `<tr>
      <td><input data-nf="name" data-nid="${esc(n.id)}" value="${esc(n.name)}"></td><td><input data-nf="email" data-nid="${esc(n.id)}" value="${esc(n.email)}"></td>
      <td><input data-nf="phone" data-nid="${esc(n.id)}" value="${esc(n.phone)}"></td><td><input data-nf="calendarId" data-nid="${esc(n.id)}" value="${esc(n.calendar_id ?? "")}" placeholder="their Outlook / Google calendar address"></td>
      <td><select data-nf="active" data-nid="${esc(n.id)}"><option value="1" ${n.active ? "selected" : ""}>Yes</option><option value="0" ${n.active ? "" : "selected"}>No</option></select></td>
      <td><button class="btn quiet" data-nsave="${esc(n.id)}">Save</button></td></tr>`).join("")}
      <tr><td><input id="n-name" placeholder="Full name"></td><td><input id="n-email" placeholder="email"></td><td><input id="n-phone" placeholder="phone"></td><td><input id="n-cal" placeholder="calendar address (optional)"></td><td></td><td><button class="btn" id="n-add">Add negotiator</button></td></tr></tbody></table></div>`;
};
VIEWS_AFTER.users = () => {
  $("#u-add").onclick = (e) => act(e.target, () => api("POST", "/api/users", { name: $("#u-name").value, email: $("#u-email").value, role: $("#u-role").value, password: $("#u-pass").value, negotiatorId: $("#u-neg").value || undefined }), "User created");
  $("#main").onchange = (ev) => { const t = ev.target; if (t.dataset.nf) return; if (t.dataset.urole) act(null, () => api("PATCH", `/api/users/${t.dataset.urole}`, { role: t.value }), "Role changed (their sessions were signed out)"); };
  $("#main").onclick = (ev) => {
    const t = ev.target.closest("button");
    if (!t) return;
    if (t.dataset.utoggle) act(t, () => api("PATCH", `/api/users/${t.dataset.utoggle}`, { active: t.dataset.active !== "1" }), "User updated");
    if (t.dataset.upass) { const pw = prompt("New password (12+ characters with letters and numbers):"); if (pw) act(t, () => api("POST", `/api/users/${t.dataset.upass}/password`, { password: pw }), "Password reset; their sessions were signed out"); }
    if (t.dataset.nsave) {
      const f = (k) => $(`[data-nid="${t.dataset.nsave}"][data-nf="${k}"]`).value;
      act(t, () => api("PATCH", `/api/calendar/negotiators/${t.dataset.nsave}`, { name: f("name"), email: f("email"), phone: f("phone"), calendarId: f("calendarId") || null, active: f("active") === "1" }), "Negotiator saved");
    }
    if (t.id === "n-add") act(t, () => api("POST", "/api/calendar/negotiators", { name: $("#n-name").value, email: $("#n-email").value, phone: $("#n-phone").value, calendarId: $("#n-cal").value || null }), "Negotiator added");
  };
};

/* ------------------------- customer simulator ------------------------- */
let lastSent = null;
function identity() { return { name: store.get("custName", "Jordan Ellis (fictional)"), email: store.get("cust", "jordan.ellis@example.com") }; }
VIEWS.customer = async () => {
  if (!ME.devTools) return `<div class="panel"><h2>Not available</h2><p>The customer simulator is a development tool and is disabled in this environment.</p></div>`;
  const id = identity();
  return `<div class="page-head"><div><h1>Customer simulator</h1><p class="muted">Write as a fictional buyer. Messages go through the same inbound pipeline as real email. Every example uses the identity selected here.</p></div></div>
  <div class="grid2"><div class="panel"><h2>Buyer identity</h2>
    <div class="grid2"><div><label for="c-name">Customer name</label><input id="c-name" value="${esc(id.name)}"></div><div><label for="c-email">Customer email</label><input id="c-email" value="${esc(id.email)}"></div></div>
    <p class="muted small">Changing the name updates the email to match (unless you typed an email yourself), so the CRM record, signature and conversation stay consistent.</p>
    <div class="btn-row"><button class="btn quiet" id="c-new">New fictional buyer</button></div>
    <h2 style="margin-top:16px">Write a message to the agency</h2>
    <label>Start from an example</label><div class="btn-row">${PRESETS.map((p, i) => `<button class="btn quiet" data-preset="${i}">${esc(p.label)}</button>`).join("")}</div>
    <label for="c-chan">Channel</label><select id="c-chan"><option value="email">Email</option><option value="website_form">Website form</option><option value="web_chat">Web chat</option></select>
    <label for="c-sub">Subject</label><input id="c-sub">
    <label for="c-body">Message</label><textarea id="c-body" style="min-height:170px"></textarea>
    <div class="btn-row" style="margin-top:12px"><button class="btn" id="c-send">Send to agency</button><button class="btn quiet" id="c-dup" ${lastSent ? "" : "disabled"}>Resend last message (duplicate test)</button><button class="btn quiet" id="c-jobs">Run due background tasks</button></div>
    <p id="c-result" class="muted" style="margin-top:10px"></p></div>
  <div class="panel" id="c-mailbox">${await mailboxHtml(id)}</div></div>`;
};
async function mailboxHtml(id) {
  const mails = await api("GET", `/api/dev/messages?address=${encodeURIComponent(id.email)}`);
  return `<h2>${esc(id.name)}'s mailbox</h2>${mails.length ? mails.slice().reverse().map((e) => `<details ${e === mails.at(-1) ? "open" : ""}><summary><b>${esc(e.subject)}</b> <span class="chip ${e.direction === "inbound" ? "" : "ai"}">${e.direction === "inbound" ? "Sent" : "Received"}</span> <span class="muted">${time(e.created_at)}${e.direction === "outbound" ? `, ${esc(e.status)}` : ""}</span></summary><pre class="mail">${esc(e.body)}</pre></details>`).join("") : `<p class="empty">No messages for ${esc(id.email)} yet.</p>`}`;
}
VIEWS_AFTER.customer = () => {
  if (!ME.devTools) return;
  const main = $("#main");
  const nameEl = $("#c-name"), emailEl = $("#c-email");
  let emailEdited = store.get("custEmailEdited", "0") === "1";
  nameEl.addEventListener("input", () => { if (!emailEdited) emailEl.value = deriveEmail(nameEl.value); });
  emailEl.addEventListener("input", () => { emailEdited = true; });
  const saveIdentity = () => {
    const changed = nameEl.value.trim() !== identity().name || emailEl.value.trim() !== identity().email;
    store.set("custName", nameEl.value.trim()); store.set("cust", emailEl.value.trim()); store.set("custEmailEdited", emailEdited ? "1" : "0");
    if (changed) lastSent = null; // a resend must never cross identities
    return changed;
  };
  // Only the mailbox panel refreshes, so a click on an example button is never swallowed by a re-render.
  const refreshMailbox = async () => { if (saveIdentity()) $("#c-mailbox").innerHTML = await mailboxHtml(identity()); };
  nameEl.addEventListener("change", refreshMailbox);
  emailEl.addEventListener("change", refreshMailbox);
  main.onclick = async (ev) => {
    const t = ev.target.closest("button");
    if (!t) return;
    if (t.id === "c-new") { const idn = randomIdentity(); emailEdited = false; store.set("custName", idn.name); store.set("cust", idn.email); store.set("custEmailEdited", "0"); lastSent = null; render(); return; }
    if (t.dataset.preset) { saveIdentity(); const p = buildPreset(+t.dataset.preset, identity()); $("#c-sub").value = p.subject; $("#c-body").value = p.body; $("#c-body").focus(); return; }
    if (t.id === "c-jobs") return act(t, () => api("POST", "/api/dev/run-jobs"), (r) => `Background tasks: ran ${r.ran}, retried ${r.retried}, failed ${r.failed}, skipped ${r.skipped}`);
    saveIdentity();
    const id = identity();
    let payload;
    if (t.id === "c-send") payload = { messageId: `<sim-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.com>`, from: id.email, fromName: id.name || undefined, subject: $("#c-sub").value, body: $("#c-body").value, channel: $("#c-chan").value };
    else if (t.id === "c-dup") payload = lastSent;
    else return;
    t.disabled = true;
    try {
      const r = await api("POST", "/api/dev/simulate-inbound", payload);
      lastSent = payload;
      await api("POST", "/api/dev/run-jobs").catch(() => null); // deliver queued replies straight away in the simulator
      toast(r.status === "duplicate" ? "Duplicate ignored - already processed" : `Agency processed it: ${STATE_LABEL[r.state] ?? r.state}`);
      await render();
      $("#c-result").innerHTML = `${esc(r.message)}${r.workflowId ? ` <a href="#/journeys/${esc(r.workflowId)}">See what the agents did</a>` : ""}`;
    } catch (e) { toast(e.message, true); t.disabled = false; }
  };
};

/* ------------------------------ dev tools ------------------------------ */
VIEWS.dev = async () => {
  if (!ME.devTools) return `<div class="panel"><h2>Not available</h2><p>Development tools are disabled in this environment.</p></div>`;
  const f = await api("GET", "/api/dev/faults");
  const svc = ["crm", "email", "calendar", "properties", "documents"];
  return `<div class="page-head"><div><h1>Faults and reset</h1><p class="muted">Development only. Make a built-in component fail to watch retries, failures and recovery.</p></div></div>
    <div class="grid2"><div class="panel"><h2>Simulate an outage</h2><p class="muted">The next N calls to the chosen component fail with "503 service unavailable". Agents retry each call up to 3 times.</p>
      <table><thead><tr><th>Component</th><th>Failing calls left</th><th></th></tr></thead><tbody>${svc.map((s) => `<tr><td>${esc(s)}</td><td class="num">${f[s] ?? 0}</td><td><div class="btn-row"><button class="btn quiet" data-fault="${s}" data-n="2">Fail next 2</button><button class="btn danger" data-fault="${s}" data-n="10">Fail next 10</button><button class="btn quiet" data-fault="${s}" data-n="0">Clear</button></div></td></tr>`).join("")}</tbody></table></div>
    <div class="panel"><h2>Reset demo data</h2><p>Deletes all journeys, messages, CRM records and bookings, then reloads the 16 DEMO listings and negotiator diaries. Users and settings are kept.</p><button class="btn danger" id="reset">Reset all demo data</button></div></div>`;
};
VIEWS_AFTER.dev = () => {
  $("#main").onclick = (ev) => {
    const t = ev.target.closest("button");
    if (!t) return;
    if (t.dataset.fault) act(t, () => api("POST", "/api/dev/faults", { service: t.dataset.fault, count: +t.dataset.n }), +t.dataset.n ? `${t.dataset.fault} will fail the next ${t.dataset.n} calls` : `${t.dataset.fault} fault cleared`);
    if (t.id === "reset" && confirm("Reset all demo data? This cannot be undone.")) act(t, () => api("POST", "/api/dev/reset"), "Demo data reset");
  };
};
