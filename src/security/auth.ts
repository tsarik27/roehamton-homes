import crypto from "node:crypto";
import type { Request, Response, NextFunction } from "express";
import { z } from "zod";
import { type DB, newId } from "../db/database.js";
import { AppError } from "../shared/errors.js";
import type { Clock } from "../shared/clock.js";

/* ============================ Passwords ============================ */
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${hash.toString("base64")}`;
}
export function verifyPassword(password: string, stored: string): boolean {
  const [alg, N, r, p, salt, hash] = stored.split("$");
  if (alg !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "base64");
  const got = crypto.scryptSync(password, Buffer.from(salt, "base64"), expected.length, { N: +N, r: +r, p: +p });
  return got.length === expected.length && crypto.timingSafeEqual(got, expected);
}
export const PasswordPolicy = z.string().min(12, "Password must be at least 12 characters").max(200)
  .refine((s) => /[a-zA-Z]/.test(s) && /\d/.test(s), "Password must contain letters and numbers");

/* ============================== Roles ============================== */
export const ROLES = ["viewer", "negotiator", "manager", "admin"] as const;
export type Role = (typeof ROLES)[number];
export const roleAtLeast = (have: Role, need: Role) => ROLES.indexOf(have) >= ROLES.indexOf(need);

export interface User { id: string; email: string; name: string; role: Role; active: number; negotiator_id: string | null; created_at: string; last_login_at: string | null }
export interface SessionInfo { user: User; sessionId: string }
const hashToken = (t: string) => crypto.createHash("sha256").update(t).digest("hex");

const NewUser = z.object({
  email: z.string().email().transform((e) => e.toLowerCase()),
  name: z.string().trim().min(1).max(120),
  role: z.enum(ROLES),
  password: PasswordPolicy,
  negotiatorId: z.string().optional(),
});

export class UserService {
  constructor(private db: DB, private clock: Clock, private sessionTtlHours: number) {}
  private now() { return this.clock.now().toISOString(); }
  private strip(u: any): User { if (!u) return u; const { password_hash: _p, failed_logins: _f, locked_until: _l, ...rest } = u; return rest as User; }

  count() { return (this.db.prepare("SELECT COUNT(*) AS n FROM users").get() as { n: number }).n; }
  list(): User[] { return (this.db.prepare("SELECT * FROM users ORDER BY created_at").all() as any[]).map((u) => this.strip(u)); }
  get(id: string): User {
    const u = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id);
    if (!u) throw new AppError("NOT_FOUND", "User not found");
    return this.strip(u);
  }

  create(input: unknown): User {
    const v = NewUser.safeParse(input);
    if (!v.success) throw new AppError("VALIDATION_ERROR", v.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
    if (this.db.prepare("SELECT 1 FROM users WHERE email = ?").get(v.data.email)) throw new AppError("DUPLICATE", "A user with this email already exists");
    const id = newId("USR");
    this.db.prepare("INSERT INTO users (id,email,name,role,password_hash,active,negotiator_id,created_at) VALUES (?,?,?,?,?,1,?,?)")
      .run(id, v.data.email, v.data.name, v.data.role, hashPassword(v.data.password), v.data.negotiatorId ?? null, this.now());
    return this.get(id);
  }

  update(id: string, patch: { name?: string; role?: Role; active?: boolean; negotiatorId?: string | null }, actingUserId: string): User {
    const u = this.get(id);
    if (id === actingUserId && (patch.active === false || (patch.role && patch.role !== u.role))) throw new AppError("VALIDATION_ERROR", "You cannot deactivate yourself or change your own role");
    if (u.role === "admin" && (patch.active === false || (patch.role && patch.role !== "admin"))) {
      const admins = (this.db.prepare("SELECT COUNT(*) AS n FROM users WHERE role='admin' AND active=1").get() as { n: number }).n;
      if (admins <= 1) throw new AppError("VALIDATION_ERROR", "At least one active admin must remain");
    }
    this.db.prepare("UPDATE users SET name=?, role=?, active=?, negotiator_id=? WHERE id=?")
      .run(patch.name ?? u.name, patch.role ?? u.role, patch.active === undefined ? u.active : patch.active ? 1 : 0, patch.negotiatorId === undefined ? u.negotiator_id : patch.negotiatorId, id);
    if (patch.active === false || patch.role) this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    return this.get(id);
  }

  setPassword(id: string, password: string) {
    const v = PasswordPolicy.safeParse(password);
    if (!v.success) throw new AppError("VALIDATION_ERROR", v.error.issues[0].message);
    this.get(id);
    this.db.prepare("UPDATE users SET password_hash=?, failed_logins=0, locked_until=NULL WHERE id=?").run(hashPassword(password), id);
    this.db.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
  }

  /** Returns a session token (only ever sent to the browser as an HttpOnly cookie). */
  login(email: string, password: string, meta: { ip?: string; userAgent?: string }): { token: string; user: User; expiresAt: string } {
    const row = this.db.prepare("SELECT * FROM users WHERE email = ?").get(email.toLowerCase()) as any;
    const fail = () => new AppError("UNAUTHORIZED", "Email or password is incorrect");
    if (!row) { hashPassword(password); throw fail(); } // equalise timing for unknown users
    if (row.locked_until && row.locked_until > this.now()) throw new AppError("RATE_LIMITED", "Too many failed attempts. Try again in 15 minutes.");
    if (!row.active || !verifyPassword(password, row.password_hash)) {
      const fails = (row.failed_logins ?? 0) + 1;
      this.db.prepare("UPDATE users SET failed_logins=?, locked_until=? WHERE id=?").run(fails >= 5 ? 0 : fails, fails >= 5 ? new Date(this.clock.now().getTime() + 15 * 60_000).toISOString() : null, row.id);
      throw fail();
    }
    const token = crypto.randomBytes(32).toString("base64url");
    const expiresAt = new Date(this.clock.now().getTime() + this.sessionTtlHours * 3600_000).toISOString();
    this.db.prepare("INSERT INTO sessions (id,user_id,expires_at,created_at,ip,user_agent) VALUES (?,?,?,?,?,?)").run(hashToken(token), row.id, expiresAt, this.now(), meta.ip ?? null, (meta.userAgent ?? "").slice(0, 200));
    this.db.prepare("UPDATE users SET failed_logins=0, locked_until=NULL, last_login_at=? WHERE id=?").run(this.now(), row.id);
    return { token, user: this.strip(row), expiresAt };
  }

  session(token: string | undefined): SessionInfo | null {
    if (!token) return null;
    const s = this.db.prepare("SELECT * FROM sessions WHERE id = ?").get(hashToken(token)) as any;
    if (!s || s.expires_at <= this.now()) return null;
    const u = this.db.prepare("SELECT * FROM users WHERE id = ? AND active = 1").get(s.user_id);
    return u ? { user: this.strip(u), sessionId: s.id } : null;
  }

  logout(token: string | undefined) { if (token) this.db.prepare("DELETE FROM sessions WHERE id = ?").run(hashToken(token)); }
}

/* ============================ Middleware ============================ */
export const SESSION_COOKIE = "rh_session";
export function readCookie(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie ?? "";
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}
export function sessionCookie(token: string, maxAgeSec: number, secure: boolean) {
  return `${SESSION_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSec}${secure ? "; Secure" : ""}`;
}

declare module "express-serve-static-core" {
  interface Request { auth?: SessionInfo; rawBody?: Buffer }
}

export function authenticate(users: UserService) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const info = users.session(readCookie(req, SESSION_COOKIE));
    if (info) req.auth = info;
    next();
  };
}

export function requireRole(role: Role) {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.auth) return next(new AppError("UNAUTHORIZED", "Please sign in"));
    if (!roleAtLeast(req.auth.user.role, role)) return next(new AppError("FORBIDDEN", `This action needs the ${role} role`));
    next();
  };
}

/**
 * CSRF defence for the cookie-authenticated API: state-changing requests must
 * carry a custom header (cross-site forms cannot set it without a CORS
 * preflight, which this server never approves) and the cookie is SameSite=Strict.
 */
export function requireCsrfHeader(req: Request, _res: Response, next: NextFunction) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (req.get("x-requested-with") !== "rh-dashboard") return next(new AppError("FORBIDDEN", "Missing CSRF header"));
  next();
}

/** In-memory fixed-window rate limiter (per process; use a shared store if running several instances). */
export function rateLimit(opts: { windowMs: number; max: number; key?: (req: Request) => string; name: string }) {
  const hits = new Map<string, { n: number; reset: number }>();
  return (req: Request, res: Response, next: NextFunction) => {
    const k = `${opts.name}:${opts.key ? opts.key(req) : req.ip}`;
    const now = Date.now();
    let h = hits.get(k);
    if (!h || h.reset <= now) { h = { n: 0, reset: now + opts.windowMs }; hits.set(k, h); }
    h.n++;
    if (hits.size > 10_000) for (const [key, v] of hits) if (v.reset <= now) hits.delete(key);
    if (h.n > opts.max) {
      res.setHeader("Retry-After", String(Math.ceil((h.reset - now) / 1000)));
      return next(new AppError("RATE_LIMITED", "Too many requests, please slow down"));
    }
    next();
  };
}

export function securityHeaders(production: boolean) {
  return (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    res.setHeader("Content-Security-Policy", "default-src 'self'; script-src 'self'; style-src 'self' https://fonts.googleapis.com 'unsafe-inline'; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (production) res.setHeader("Strict-Transport-Security", "max-age=31536000; includeSubDomains");
    next();
  };
}

/** Verifies inbound webhooks signed with HMAC-SHA256 over "<timestamp>.<raw body>" (5 minute replay window). */
export function verifySignedWebhook(secret: string | undefined, req: Request, nowMs: number): void {
  if (!secret) throw new AppError("NOT_CONFIGURED", "WEBHOOK_SIGNING_SECRET is not configured");
  const ts = req.get("x-rh-timestamp");
  const sig = req.get("x-rh-signature");
  if (!ts || !sig || !req.rawBody) throw new AppError("UNAUTHORIZED", "Missing webhook signature");
  if (Math.abs(nowMs / 1000 - Number(ts)) > 300) throw new AppError("UNAUTHORIZED", "Webhook timestamp outside the allowed window");
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(`${ts}.${req.rawBody.toString("utf8")}`).digest("hex");
  const a = Buffer.from(expected), b = Buffer.from(sig);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new AppError("UNAUTHORIZED", "Invalid webhook signature");
}

/** Signed, non-expiring unsubscribe links (PECR: an easy way to opt out in every message). */
export function unsubscribeToken(secret: string, contactId: string) {
  return `${contactId}.${crypto.createHmac("sha256", secret).update(`unsub:${contactId}`).digest("base64url").slice(0, 32)}`;
}
export function verifyUnsubscribeToken(secret: string, token: string): string | null {
  const [id, mac] = token.split(".");
  if (!id || !mac) return null;
  const expected = unsubscribeToken(secret, id).split(".")[1];
  const a = Buffer.from(expected), b = Buffer.from(mac);
  return a.length === b.length && crypto.timingSafeEqual(a, b) ? id : null;
}
