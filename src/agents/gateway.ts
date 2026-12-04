import { z } from "zod";
import type { DB } from "../db/database.js";
import { AppError } from "../shared/errors.js";
import type { Clock } from "../shared/clock.js";
import type { CrmPort } from "../core/crm.js";
import type { CalendarPort, DocumentPort, EmailPort, NotificationPort, PropertyPort } from "../core/systems.js";
import type { Integrations } from "../integrations/registry.js";

/**
 * The ports every agent tool talks to. The local components are the platform's
 * system of record; `integrations` holds the external providers (email,
 * calendar, CRM, telephony...) used for delivery and synchronisation.
 */
export interface Services {
  crm: CrmPort;
  properties: PropertyPort;
  calendar: CalendarPort;
  email: EmailPort;
  notifications: NotificationPort;
  documents: DocumentPort;
  integrations?: Integrations;
}

export type AgentName = "receptionist" | "qualification" | "matching" | "scheduling" | "followup" | "orchestrator" | "human";

/* ----------------------------- Audit log ----------------------------- */
export class AuditLog {
  constructor(private db: DB, private clock: Clock) {}
  record(e: { workflowId?: string | null; actor: string; action: string; tool?: string; input?: unknown; output?: unknown; status: "ok" | "error" | "retry" | "skipped" | "info"; durationMs?: number }) {
    const trunc = (v: unknown) => (v === undefined ? null : JSON.stringify(v).slice(0, 8000));
    this.db.prepare("INSERT INTO audit_log (ts,workflow_id,actor,action,tool,input,output,status,duration_ms) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(this.clock.now().toISOString(), e.workflowId ?? null, e.actor, e.action, e.tool ?? null, trunc(e.input), trunc(e.output), e.status, e.durationMs ?? null);
  }
  list(workflowId?: string, limit = 500) {
    const rows = workflowId
      ? this.db.prepare("SELECT * FROM audit_log WHERE workflow_id = ? ORDER BY id").all(workflowId)
      : this.db.prepare("SELECT * FROM audit_log ORDER BY id DESC LIMIT ?").all(limit);
    return rows;
  }
}

/* ---------------------------- Tool gateway ---------------------------- */
export interface ToolContext { workflowId: string | null; agent: AgentName; services: Services }

export interface ToolDef<I = any, O = any> {
  name: string;
  description: string;
  input: z.ZodType<I>;
  /** Least privilege: only these agents may call the tool. */
  agents: AgentName[];
  run: (input: I, ctx: ToolContext) => O | Promise<O>;
}

export function defineTool<I, O>(t: ToolDef<I, O>): ToolDef<I, O> {
  return t;
}

export interface RetryPolicy { attempts: number; baseDelayMs: number }

/**
 * Every agent action on an external system goes through this gateway, which
 * enforces: (1) per-agent tool permissions, (2) Zod validation of inputs,
 * (3) retry with exponential backoff for transient failures, (4) audit logging.
 */
export class ToolGateway {
  private tools = new Map<string, ToolDef>();
  constructor(private services: Services, private audit: AuditLog, private retry: RetryPolicy = { attempts: 3, baseDelayMs: 200 }) {}

  register(...defs: ToolDef[]) {
    for (const d of defs) this.tools.set(d.name, d);
  }

  toolsFor(agent: AgentName): ToolDef[] {
    return [...this.tools.values()].filter((t) => t.agents.includes(agent));
  }

  /** JSON-schema tool definitions for the Claude Messages API. */
  anthropicToolsFor(agent: AgentName) {
    return this.toolsFor(agent).map((t) => {
      const schema = z.toJSONSchema(t.input, { io: "input" }) as Record<string, unknown>;
      delete schema.$schema;
      return { name: t.name, description: t.description, input_schema: schema as any };
    });
  }

  async call<O = any>(agent: AgentName, workflowId: string | null, name: string, rawInput: unknown): Promise<O> {
    const tool = this.tools.get(name);
    if (!tool) throw new AppError("AGENT_ERROR", `Unknown tool ${name}`);
    if (!tool.agents.includes(agent)) {
      this.audit.record({ workflowId, actor: agent, action: "tool_denied", tool: name, input: rawInput, status: "error" });
      throw new AppError("FORBIDDEN_TOOL", `Agent ${agent} is not permitted to use ${name}`);
    }
    const parsed = tool.input.safeParse(rawInput);
    if (!parsed.success) {
      this.audit.record({ workflowId, actor: agent, action: "tool_validation_failed", tool: name, input: rawInput, output: parsed.error.issues, status: "error" });
      throw new AppError("VALIDATION_ERROR", `Invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    }
    for (let attempt = 1; ; attempt++) {
      const t0 = Date.now();
      try {
        const out = await tool.run(parsed.data, { workflowId, agent, services: this.services });
        this.audit.record({ workflowId, actor: agent, action: "tool_call", tool: name, input: parsed.data, output: out, status: "ok", durationMs: Date.now() - t0 });
        return out as O;
      } catch (err) {
        const e = err instanceof AppError ? err : new AppError("AGENT_ERROR", (err as Error).message);
        const willRetry = e.transient && attempt < this.retry.attempts;
        this.audit.record({ workflowId, actor: agent, action: willRetry ? "tool_retry" : "tool_error", tool: name, input: parsed.data,
          output: { code: e.code, message: e.message, attempt }, status: willRetry ? "retry" : "error", durationMs: Date.now() - t0 });
        if (!willRetry) throw e;
        await new Promise((r) => setTimeout(r, this.retry.baseDelayMs * 2 ** (attempt - 1)));
      }
    }
  }
}
