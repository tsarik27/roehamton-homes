/* Web chat: the conversation is stored server-side; the browser keeps only an opaque token so a reload or a later visit recovers it. */
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
let token = sessionStorage.getItem("rh_chat") || localStorage.getItem("rh_chat");
async function call(method, url, body) {
  const res = await fetch(url, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || "Something went wrong");
  return data;
}
function show(data) {
  $("#start").hidden = true; $("#chat").hidden = false;
  $("#who").textContent = data.humanInControl ? "A member of our team is handling your conversation." : "Automated assistant (a person can take over at any time).";
  $("#log").innerHTML = data.messages.map((m) => `<div class="chat-msg ${m.from}">${m.from === "agency" && m.humanWritten ? "<b>Our team:</b> " : ""}${esc(m.text)}</div>`).join("");
  $("#log").scrollTop = $("#log").scrollHeight;
}
async function refresh() {
  if (!token) return;
  try { show(await call("GET", `/public/chat/${encodeURIComponent(token)}/messages`)); }
  catch { localStorage.removeItem("rh_chat"); token = null; }
}
$("#start").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  try {
    const r = await call("POST", "/public/chat/start", { name: $("#name").value, email: $("#email").value, message: $("#first").value, privacyAck: $("#privacy").checked });
    token = r.token; localStorage.setItem("rh_chat", token); await refresh();
  } catch (e) { $("#err").textContent = e.message; }
});
$("#send").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const text = $("#msg").value.trim(); if (!text) return;
  $("#msg").value = "";
  try { show({ ...(await call("POST", `/public/chat/${encodeURIComponent(token)}/messages`, { message: text })), humanInControl: false }); await refresh(); }
  catch (e) { alert(e.message); }
});
$("#forget").addEventListener("click", () => { localStorage.removeItem("rh_chat"); token = null; location.reload(); });
refresh();
setInterval(refresh, 5000);
