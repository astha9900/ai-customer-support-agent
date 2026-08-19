/**
 * LLM providers for the agent loop.
 *
 * `groq` runs any Groq-hosted model over its OpenAI-compatible endpoint (see
 * `groq.ts` for the message translation). `scripted` is a deterministic offline
 * planner that emits the same tool calls without an API key — it exists so the
 * whole app and its tests run with no credentials and no network. It is a test
 * double, never a silent substitute when a key is present.
 */
import OpenAI from "openai";
import { GroqProvider, groqModelId } from "./groq";
import type { AgentMessage, ContentBlock, ToolDefinition } from "./messages";
import { SYSTEM_PROMPT } from "./prompt";
import { scriptedTurn } from "./scripted";

export type ProviderId = "groq" | "scripted";

export type { AgentMessage, ContentBlock, ToolDefinition };

export interface TurnHandlers {
  onThinkingDelta?: (text: string) => void;
  onTextDelta?: (text: string) => void;
}

export interface LlmTurn {
  /** Assistant content to append verbatim to the conversation. */
  content: ContentBlock[];
  stopReason: string | null;
  thinking: string;
  text: string;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
  model: string;
}

export interface LlmProvider {
  id: ProviderId;
  model: string;
  next(
    messages: AgentMessage[],
    system: string,
    handlers: TurnHandlers,
  ): Promise<LlmTurn>;
}

/**
 * Provider selection: an explicit AGENT_PROVIDER wins, otherwise Groq when a key
 * is present, otherwise the offline planner.
 */
export function providerId(): ProviderId {
  const explicit = process.env.AGENT_PROVIDER?.trim().toLowerCase();
  if (explicit === "scripted" || explicit === "groq") return explicit;
  return process.env.GROQ_API_KEY ? "groq" : "scripted";
}

/** The model id for whichever provider is active — used by the UI and logs. */
export function modelId(): string {
  return providerId() === "groq" ? groqModelId() : "scripted-planner-v1 (offline)";
}

/** Errors worth retrying with backoff (network blips, 429s, 5xx). */
export function isRetryableApiError(error: unknown): boolean {
  return (
    error instanceof OpenAI.APIConnectionError ||
    error instanceof OpenAI.RateLimitError ||
    error instanceof OpenAI.InternalServerError
  );
}

class ScriptedProvider implements LlmProvider {
  id = "scripted" as const;
  model = "scripted-planner-v1 (offline, no API key)";

  async next(
    messages: AgentMessage[],
    _system: string,
    handlers: TurnHandlers,
  ): Promise<LlmTurn> {
    return scriptedTurn(messages, handlers);
  }
}

export function createProvider(tools: ToolDefinition[]): LlmProvider {
  return providerId() === "groq" ? new GroqProvider(tools) : new ScriptedProvider();
}

export { SYSTEM_PROMPT };
