const $ = (s) => document.querySelector(s);
const key = crypto.randomUUID(); // idempotency: double-clicks / retries create one enquiry
$("#f").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const out = $("#out");
  if (!$("#privacy").checked) { out.textContent = "Please confirm you have read the privacy notice."; out.className = "err"; return; }
  const btn = ev.submitter; btn.disabled = true; out.className = "muted"; out.textContent = "Sending…";
  try {
    const res = await fetch("/public/enquiry", { method: "POST", headers: { "content-type": "application/json", "idempotency-key": key }, body: JSON.stringify({
      name: $("#name").value, email: $("#email").value, phone: $("#phone").value || undefined, preferredContactMethod: $("#pref").value,
      message: $("#msg").value, marketingConsent: $("#mkt").checked, privacyAck: true, website: $("#website").value || undefined,
    }) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || "Something went wrong - please try again.");
    out.className = ""; out.textContent = data.message; $("#f").reset();
  } catch (e) { out.className = "err"; out.textContent = e.message; btn.disabled = false; }
});
