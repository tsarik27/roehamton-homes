/**
 * Small signed-in HTTP client for the demo scripts.
 * Credentials: RH_EMAIL / RH_PASSWORD, defaulting to the documented demo admin account
 * (only exists when the server runs in demo mode, never in production).
 */
export const BASE = process.env.BASE_URL ?? "http://localhost:3000";

export async function client() {
  const email = process.env.RH_EMAIL ?? "admin@roehampton-homes.test";
  const password = process.env.RH_PASSWORD ?? "RoehamptonDemo2026";
  const login = await fetch(BASE + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email, password }) });
  if (!login.ok) throw new Error(`Sign-in failed (${login.status}). Is the server running in demo mode? Otherwise set RH_EMAIL and RH_PASSWORD. ${await login.text()}`);
  const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0];
  return async function call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(BASE + path, { method, headers: { "content-type": "application/json", "x-requested-with": "rh-dashboard", cookie }, body: body ? JSON.stringify(body) : undefined });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(data)}`);
    return data;
  };
}
