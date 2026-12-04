import Anthropic from "@anthropic-ai/sdk";
import type { AppConfig } from "../config/env.js";
import type { ProviderStatus } from "../integrations/types.js";

/**
 * LLM client interface so the agent loop runs against the real Claude API or
 * a scripted test double. The application ALWAYS knows which one it is using:
 * `mode` is "live" only for a real, configured Claude client.
 */
export interface LlmUsage { input_tokens?: number; output_tokens?: number }
export interface LlmMessage {
  content: Array<{ type: string; id?: string; name?: string; input?: unknown; text?: string }>;
  stop_reason: string | null;
  usage?: LlmUsage;
  model?: string;
}
export interface LlmClient {
  readonly label: string;
  readonly model: string;
  readonly live: boolean;
  createMessage(params: {
    system: string;
    messages: Anthropic.MessageParam[];
    tools?: { name: string; description: string; input_schema: any }[];
    maxTokens: number;
  }): Promise<LlmMessage>;
}

/**
 * Claude client (official Anthropic TypeScript SDK).
 *  - API key read from ANTHROPIC_API_KEY only (never logged, never stored)
 *  - timeout + automatic retries (the SDK retries 408/409/429/5xx with backoff
 *    and honours retry-after headers)
 *  - server-side refusal fallback enabled
 */
export class ClaudeClient implements LlmClient {
  readonly label: string;
  readonly live = true;
  private client: Anthropic;
  constructor(readonly model: string, private effort: "low" | "medium" | "high" = "low", opts: { apiKey?: string; timeoutMs?: number; maxRetries?: number } = {}) {
    this.client = new Anthropic({ apiKey: opts.apiKey, maxRetries: opts.maxRetries ?? 3, timeout: opts.timeoutMs ?? 60_000 });
    this.label = `claude:${model}`;
  }

  async createMessage(p: { system: string; messages: Anthropic.MessageParam[]; tools?: { name: string; description: string; input_schema: any }[]; maxTokens: number }): Promise<LlmMessage> {
    const res = await this.client.beta.messages.create({
      model: this.model,
      max_tokens: p.maxTokens,
      system: p.system,
      messages: p.messages as any,
      ...(p.tools?.length ? { tools: p.tools as any, tool_choice: { type: "auto" } } : {}),
      output_config: { effort: this.effort },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    } as any);
    return res as unknown as LlmMessage;
  }
}

export interface LlmSetup { client: LlmClient | null; status: ProviderStatus }

export function createLlm(cfg: AppConfig): LlmSetup {
  const docs = ["https://docs.claude.com/en/api/overview", "https://console.anthropic.com/"];
  const base = { id: "anthropic", kind: "ai" as const, label: "Anthropic Claude API", docs };
  if (cfg.LLM_MODE === "offline") {
    return { client: null, status: { ...base, mode: "disabled", missing: [], verification: "local_only", notes: "OFFLINE DETERMINISTIC MODE (forced by LLM_MODE=offline). Rule-based agents and templates; no Claude calls." } };
  }
  if (!cfg.ANTHROPIC_API_KEY) {
    const requested = cfg.LLM_MODE === "claude";
    return { client: null, status: { ...base, mode: "not_configured", missing: ["ANTHROPIC_API_KEY"], verification: "local_only",
      notes: `OFFLINE DETERMINISTIC MODE: live AI is unavailable because ANTHROPIC_API_KEY is not set${requested ? " (LLM_MODE=claude was requested)" : ""}. Rule-based agents and templates are used instead.` } };
  }
  const client = new ClaudeClient(cfg.CLAUDE_MODEL, cfg.CLAUDE_EFFORT, { apiKey: cfg.ANTHROPIC_API_KEY, timeoutMs: cfg.CLAUDE_TIMEOUT_MS, maxRetries: cfg.CLAUDE_MAX_RETRIES });
  return { client, status: { ...base, mode: "live", missing: [], verification: "unverified_mapping",
    notes: `LIVE AI MODE: ${cfg.CLAUDE_MODEL} (effort ${cfg.CLAUDE_EFFORT}). If a call fails the step falls back to the deterministic policy and the fallback is recorded in the audit log.` } };
}
