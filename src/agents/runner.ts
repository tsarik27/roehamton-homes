import { z } from "zod";
import type Anthropic from "@anthropic-ai/sdk";
import type { AgentName, AuditLog, ToolGateway } from "./gateway.js";
import type { LlmClient } from "../llm/claude.js";
import { AppError } from "../shared/errors.js";

/**
 * An agent = a purpose, a system prompt, a tool allow-list (enforced by the
 * gateway), a structured output schema, and a deterministic policy.
 *
 * - LLM mode: Claude runs a tool-use loop over the agent's permitted tools and
 *   must finish by calling `submit_result`, whose input is validated against
 *   the output schema. Invalid tool inputs / outputs are returned to the model
 *   as is_error tool results so it can self-correct.
 * - Offline mode (or LLM failure): the deterministic policy calls the same
 *   tools through the same gateway, so permissions, validation, retries and
 *   audit logging are identical in both modes.
 */
export interface AgentHarness {
  call<T = any>(tool: string, input: unknown): Promise<T>;
}

export interface AgentSpec<In, Out> {
  name: AgentName;
  purpose: string;
  systemPrompt: string;
  output: z.ZodType<Out>;
  /** Whether this agent uses the LLM when one is configured. */
  usesLlm: boolean;
  userPrompt(input: In): string;
  policy(input: In, h: AgentHarness): Promise<Out>;
}

export interface AgentRunResult<Out> { output: Out; mode: "llm" | "deterministic" | "deterministic_fallback" }

/** Records Claude token usage per agent/workflow (cost tracking). */
export type UsageRecorder = (u: { workflowId: string | null; agent: string; model: string; inputTokens: number; outputTokens: number; durationMs: number; status: "ok" | "error"; error?: string }) => void;

export class AgentRunner {
  constructor(private gateway: ToolGateway, private audit: AuditLog, private llm: LlmClient | null, private maxTurns = 8, private usage?: UsageRecorder) {}

  /** "live:<model>" only when a real Claude client is configured; never claims Claude otherwise. */
  get mode(): string {
    if (!this.llm) return "offline-deterministic";
    return this.llm.live ? `live:${this.llm.model}` : `test-double:${this.llm.label}`;
  }
  get llmClient(): LlmClient | null { return this.llm; }

  /** One LLM call with usage + error accounting (used by the tool loop and by the composer). */
  async callLlm(agent: string, workflowId: string | null, params: Parameters<LlmClient["createMessage"]>[0]) {
    if (!this.llm) throw new AppError("NOT_CONFIGURED", "No LLM configured");
    const t0 = Date.now();
    try {
      const res = await this.llm.createMessage(params);
      this.usage?.({ workflowId, agent, model: res.model ?? this.llm.model, inputTokens: res.usage?.input_tokens ?? 0, outputTokens: res.usage?.output_tokens ?? 0, durationMs: Date.now() - t0, status: "ok" });
      return res;
    } catch (e) {
      this.usage?.({ workflowId, agent, model: this.llm.model, inputTokens: 0, outputTokens: 0, durationMs: Date.now() - t0, status: "error", error: (e as Error).message });
      throw e;
    }
  }

  async run<In, Out>(spec: AgentSpec<In, Out>, workflowId: string | null, input: In): Promise<AgentRunResult<Out>> {
    const harness: AgentHarness = { call: (tool, args) => this.gateway.call(spec.name, workflowId, tool, args) };
    this.audit.record({ workflowId, actor: spec.name, action: "agent_start", input, status: "info" });
    if (this.llm && spec.usesLlm) {
      try {
        const output = await this.runLlm(spec, workflowId, input, harness);
        this.audit.record({ workflowId, actor: spec.name, action: "agent_done", output: { mode: "llm", output }, status: "ok" });
        return { output, mode: "llm" };
      } catch (err) {
        this.audit.record({ workflowId, actor: spec.name, action: "llm_failed_fallback", output: { message: (err as Error).message }, status: "error" });
        const output = await this.runPolicy(spec, workflowId, input, harness);
        return { output, mode: "deterministic_fallback" };
      }
    }
    const output = await this.runPolicy(spec, workflowId, input, harness);
    return { output, mode: "deterministic" };
  }

  private async runPolicy<In, Out>(spec: AgentSpec<In, Out>, workflowId: string | null, input: In, h: AgentHarness): Promise<Out> {
    const raw = await spec.policy(input, h);
    const parsed = spec.output.safeParse(raw);
    if (!parsed.success) {
      this.audit.record({ workflowId, actor: spec.name, action: "agent_output_invalid", output: parsed.error.issues, status: "error" });
      throw new AppError("AGENT_ERROR", `${spec.name} produced invalid output`);
    }
    this.audit.record({ workflowId, actor: spec.name, action: "agent_done", output: { mode: "deterministic", output: parsed.data }, status: "ok" });
    return parsed.data;
  }

  private async runLlm<In, Out>(spec: AgentSpec<In, Out>, workflowId: string | null, input: In, h: AgentHarness): Promise<Out> {
    const submitSchema = z.toJSONSchema(spec.output, { io: "input" }) as Record<string, unknown>;
    delete submitSchema.$schema;
    const tools = [
      ...this.gateway.anthropicToolsFor(spec.name),
      { name: "submit_result", description: "Call exactly once when finished, with your final structured result.", input_schema: submitSchema },
    ];
    const messages: Anthropic.MessageParam[] = [{ role: "user", content: spec.userPrompt(input) }];
    for (let turn = 0; turn < this.maxTurns; turn++) {
      const res = await this.callLlm(spec.name, workflowId, { system: spec.systemPrompt, messages, tools, maxTokens: 4000 });
      if (res.stop_reason === "refusal") throw new AppError("AGENT_ERROR", "Model refused the request");
      messages.push({ role: "assistant", content: res.content as any });
      const uses = res.content.filter((b) => b.type === "tool_use");
      if (!uses.length) {
        messages.push({ role: "user", content: "Please finish by calling submit_result with your structured result." });
        continue;
      }
      const results: Anthropic.ToolResultBlockParam[] = [];
      let final: Out | undefined;
      for (const u of uses) {
        if (u.name === "submit_result") {
          const parsed = spec.output.safeParse(u.input);
          if (parsed.success) { final = parsed.data; results.push({ type: "tool_result", tool_use_id: u.id!, content: "accepted" }); }
          else {
            this.audit.record({ workflowId, actor: spec.name, action: "llm_output_invalid", output: parsed.error.issues, status: "error" });
            results.push({ type: "tool_result", tool_use_id: u.id!, is_error: true, content: `Invalid result: ${JSON.stringify(parsed.error.issues).slice(0, 1500)}` });
          }
          continue;
        }
        try {
          const out = await h.call(u.name!, u.input);
          results.push({ type: "tool_result", tool_use_id: u.id!, content: JSON.stringify(out ?? null).slice(0, 12000) });
        } catch (e) {
          const err = e as AppError;
          results.push({ type: "tool_result", tool_use_id: u.id!, is_error: true, content: `${err.code ?? "ERROR"}: ${err.message}` });
        }
      }
      if (final !== undefined) return final;
      messages.push({ role: "user", content: results });
    }
    throw new AppError("AGENT_ERROR", `${spec.name} did not finish within ${this.maxTurns} turns`);
  }
}
