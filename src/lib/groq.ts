/**
 * Groq provider.
 *
 * Groq exposes an OpenAI-compatible endpoint (https://api.groq.com/openai/v1)
 * with tool calling on every model, so it is driven with the official OpenAI SDK
 * pointed at Groq's base URL.
 *
 * The conversation is stored in the agent's own block format (see `messages.ts`),
 * which keeps prose and tool calls in one turn. This module is the adapter: it
 * translates that history into OpenAI chat messages on the way out, and the reply
 * back into content blocks on the way in, so `agent.ts` never learns which vendor
 * answered.
 *
 *   internal shape                        OpenAI / Groq shape
 *   ────────────────────────────────────  ─────────────────────────────────────
 *   assistant [text, tool_use]            assistant { content, tool_calls[] }
 *   user      [tool_result, tool_result]  tool, tool  (one message per result)
 *   thinking block                        dropped (not accepted on input)
 */
import OpenAI from "openai";
import type { AgentMessage, ContentBlock, ToolDefinition } from "./messages";
import type { LlmProvider, LlmTurn, TurnHandlers } from "./llm";

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";

/** Sensible default: a production Groq model with a large context and solid tool use. */
export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";

/**
 * Groq counts `max_completion_tokens` against the per-minute token budget *before*
 * the model writes anything, so a generous ceiling is charged whether or not it is
 * used. This agent's turns are short — a few sentences, or a tool call with small
 * JSON arguments — so the ceiling is deliberately tight. Raise GROQ_MAX_TOKENS if
 * you move to a paid tier.
 */
function maxCompletionTokens(): number {
  const raw = Number(process.env.GROQ_MAX_TOKENS);
  return Number.isFinite(raw) && raw > 0 ? raw : 768;
}

export function groqModelId(): string {
  return process.env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL;
}

let client: OpenAI | null = null;
function groqClient(): OpenAI {
  if (!client) {
    client = new OpenAI({
      apiKey: process.env.GROQ_API_KEY ?? "",
      baseURL: GROQ_BASE_URL,
      maxRetries: 0,
    });
  }
  return client;
}

/* ------------------------------------------------------------------ */
/* Translation: internal content blocks -> OpenAI chat messages        */
/* ------------------------------------------------------------------ */

function blockText(block: ContentBlock): string {
  return block.type === "text" ? block.text : "";
}

export function toOpenAiMessages(
  system: string,
  messages: AgentMessage[],
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const out: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
    { role: "system", content: system },
  ];

  for (const message of messages) {
    if (typeof message.content === "string") {
      out.push({ role: message.role, content: message.content });
      continue;
    }

    if (message.role === "assistant") {
      const text = message.content.map(blockText).join("");
      const toolCalls = message.content
        .filter((b): b is Extract<ContentBlock, { type: "tool_use" }> => b.type === "tool_use")
        .map((b) => ({
          id: b.id,
          type: "function" as const,
          function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
        }));

      // An assistant turn with neither text nor tool calls would be rejected.
      if (!text && toolCalls.length === 0) continue;

      out.push({
        role: "assistant",
        content: text || null,
        ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
      });
      continue;
    }

    // A user turn is either plain text or a batch of tool results; OpenAI wants
    // one `tool` message per result, in the same order the calls were made.
    const resultBlocks = message.content.filter(
      (b): b is Extract<ContentBlock, { type: "tool_result" }> => b.type === "tool_result",
    );
    if (resultBlocks.length > 0) {
      for (const block of resultBlocks) {
        out.push({
          role: "tool",
          tool_call_id: block.tool_use_id,
          content: block.content,
        });
      }
      continue;
    }

    const text = message.content.map(blockText).join("");
    if (text) out.push({ role: "user", content: text });
  }

  return out;
}

export function toOpenAiTools(
  tools: ToolDefinition[],
): OpenAI.Chat.Completions.ChatCompletionFunctionTool[] {
  return tools.map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description ?? "",
      parameters: tool.input_schema as Record<string, unknown>,
    },
  }));
}

/* ------------------------------------------------------------------ */
/* Provider                                                            */
/* ------------------------------------------------------------------ */

interface PartialToolCall {
  id: string;
  name: string;
  args: string;
}

export class GroqProvider implements LlmProvider {
  id = "groq" as const;
  model = groqModelId();

  constructor(private readonly tools: ToolDefinition[]) {}

  async next(
    messages: AgentMessage[],
    system: string,
    handlers: TurnHandlers,
  ): Promise<LlmTurn> {
    const stream = await groqClient().chat.completions.create({
      model: this.model,
      max_completion_tokens: maxCompletionTokens(),
      temperature: 0.2,
      tools: toOpenAiTools(this.tools),
      tool_choice: "auto",
      parallel_tool_calls: true,
      stream: true,
      stream_options: { include_usage: true },
      messages: toOpenAiMessages(system, messages),
    });

    let text = "";
    let thinking = "";
    let finishReason: string | null = null;
    const calls = new Map<number, PartialToolCall>();
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

    for await (const chunk of stream) {
      if (chunk.usage) {
        usage.inputTokens = chunk.usage.prompt_tokens ?? 0;
        usage.outputTokens = chunk.usage.completion_tokens ?? 0;
      }

      const choice = chunk.choices[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;

      const delta = choice.delta as typeof choice.delta & { reasoning?: string | null };

      // Some Groq models stream a `reasoning` field alongside content; surface it
      // as thinking so the admin dashboard shows the model's own words.
      if (delta.reasoning) {
        thinking += delta.reasoning;
        handlers.onThinkingDelta?.(delta.reasoning);
      }

      if (delta.content) {
        text += delta.content;
        handlers.onTextDelta?.(delta.content);
      }

      for (const part of delta.tool_calls ?? []) {
        const existing = calls.get(part.index) ?? { id: "", name: "", args: "" };
        if (part.id) existing.id = part.id;
        if (part.function?.name) existing.name = part.function.name;
        if (part.function?.arguments) existing.args += part.function.arguments;
        calls.set(part.index, existing);
      }
    }

    const content: ContentBlock[] = [];
    if (text) content.push({ type: "text", text });

    for (const [index, call] of [...calls.entries()].sort((a, b) => a[0] - b[0])) {
      content.push({
        type: "tool_use",
        id: call.id || `call_${index}`,
        name: call.name,
        // Arguments arrive as a JSON string assembled across many chunks; a model
        // can still emit something malformed, so a parse failure becomes an empty
        // input and the tool returns a validation error the model can recover from.
        input: safeParse(call.args),
      });
    }

    return {
      content,
      stopReason: calls.size > 0 ? "tool_use" : finishReason === "length" ? "max_tokens" : "end_turn",
      thinking,
      text,
      usage,
      model: this.model,
    };
  }
}

function safeParse(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * Model ids change often on Groq, so a "model not found" error is turned into a
 * message that lists what the key can actually reach.
 */
export async function describeGroqError(error: unknown): Promise<string | null> {
  if (!(error instanceof OpenAI.NotFoundError) && !(error instanceof OpenAI.BadRequestError)) {
    return null;
  }
  if (!/model/i.test(error.message)) return null;
  try {
    const models = await groqClient().models.list();
    const ids = models.data.map((m) => m.id).sort();
    return `Groq rejected the model "${groqModelId()}". Set GROQ_MODEL to one of: ${ids.join(", ")}`;
  } catch {
    return `Groq rejected the model "${groqModelId()}". Check GROQ_MODEL against https://console.groq.com/docs/models`;
  }
}
