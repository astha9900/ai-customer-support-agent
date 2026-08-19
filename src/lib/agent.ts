/**
 * The agent loop.
 *
 * A hand-written function-calling loop (no framework): ask the model, execute
 * whatever tools it asked for, feed the results back, repeat until it stops
 * calling tools. Every stage publishes a trace event, which is what the admin
 * dashboard renders in real time.
 *
 *   user turn
 *      -> [step 1] model  --tool_use-->  run tools  --tool_result-->
 *      -> [step 2] model  --tool_use-->  run tools  --tool_result-->
 *      -> [step n] model  --end_turn-->  reply to the customer
 *
 * Failure handling lives here too: transient API errors are retried with
 * exponential backoff, tool failures are returned to the model as `is_error`
 * results so it can decide whether to retry or escalate, and a hard step limit
 * stops a runaway loop by forcing a final tool-free turn.
 */
import OpenAI from "openai";
import { describeGroqError } from "./groq";
import { createProvider, isRetryableApiError, providerId, type LlmProvider } from "./llm";
import type { ContentBlock } from "./messages";
import { SYSTEM_PROMPT, VOICE_SUFFIX } from "./prompt";
import { getSession } from "./sessions";
import { runTool, TOOL_DEFINITIONS, type ToolContext } from "./tools";
import { emitTrace } from "./trace";
import type { TraceEvent } from "./types";

/** Hard ceiling on model turns in a single run. */
const MAX_STEPS = 12;
/** Attempts per model call before the run fails. */
const MAX_API_ATTEMPTS = 3;

export interface RunAgentInput {
  sessionId: string;
  userMessage: string;
  /** Marks the turn as spoken input so the reply is tuned for text-to-speech. */
  voice?: boolean;
  onEvent?: (event: TraceEvent) => void;
  onToken?: (token: string) => void;
  signal?: AbortSignal;
}

export interface RunAgentResult {
  runId: string;
  reply: string;
  steps: number;
  toolCalls: number;
  decision: string | null;
  provider: string;
  model: string;
  durationMs: number;
  usage: { inputTokens: number; outputTokens: number; cacheReadTokens: number };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Cap on how long a single rate-limit wait may block a run. */
const MAX_RETRY_WAIT_MS = 65_000;

/**
 * How long to wait before retrying.
 *
 * Rate limits are per-minute windows, so a blind exponential backoff of a couple
 * of seconds just burns attempts. Both SDKs surface the provider's own advice in
 * the `retry-after` header (Groq also names the delay in the message body), and
 * honouring it is the difference between a run that finishes and one that fails.
 */
function retryDelayMs(error: unknown, attempt: number): number {
  const headers = (error as { headers?: Headers | Record<string, string> }).headers;
  const raw =
    headers instanceof Headers
      ? headers.get("retry-after")
      : typeof headers === "object" && headers !== null
        ? (headers["retry-after"] ?? headers["Retry-After"])
        : null;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(seconds * 1000 + 250, MAX_RETRY_WAIT_MS);
  }

  // Fall back to the delay named in the message ("Please try again in 19.5675s").
  const message = error instanceof Error ? error.message : "";
  const parsed = message.match(/try again in ([\d.]+)s/i);
  if (parsed) {
    return Math.min(Number(parsed[1]) * 1000 + 250, MAX_RETRY_WAIT_MS);
  }

  return 500 * 2 ** (attempt - 1);
}

function newRunId(): string {
  return `RUN-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
}

function describeApiError(error: unknown): string {
  if (error instanceof OpenAI.AuthenticationError)
    return "Groq rejected the credentials (401). Check GROQ_API_KEY in .env.local.";
  if (error instanceof OpenAI.RateLimitError)
    return `Rate limited (429): ${error.message}`;
  if (error instanceof OpenAI.APIConnectionError)
    return `Network error reaching the API: ${error.message}`;
  if (error instanceof OpenAI.APIError)
    return `Groq API error ${error.status ?? ""}: ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export async function runAgent(input: RunAgentInput): Promise<RunAgentResult> {
  const runId = newRunId();
  const startedAt = Date.now();
  const session = getSession(input.sessionId);
  session.runCount += 1;

  const provider: LlmProvider = createProvider(TOOL_DEFINITIONS);
  const system = input.voice ? SYSTEM_PROMPT + VOICE_SUFFIX : SYSTEM_PROMPT;

  let step = 0;
  const emit = (
    args: Omit<Parameters<typeof emitTrace>[0], "runId" | "sessionId" | "step"> & {
      step?: number;
    },
  ) => {
    const event = emitTrace({
      runId,
      sessionId: input.sessionId,
      step: args.step ?? step,
      ...args,
    });
    input.onEvent?.(event);
    return event;
  };

  emit({
    type: "run_started",
    label: `Run started (${provider.id})`,
    detail: input.userMessage,
    data: { provider: provider.id, model: provider.model, voice: Boolean(input.voice) },
    step: 0,
  });

  session.messages.push({ role: "user", content: input.userMessage });

  let reply = "";
  let toolCalls = 0;
  let decision: string | null = null;
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };

  try {
    while (step < MAX_STEPS) {
      step += 1;
      if (input.signal?.aborted) throw new Error("Run aborted by the client.");

      /* ---- model turn, with retry on transient API failures ---------- */
      const turnStarted = Date.now();
      emit({
        type: "llm_request",
        label: `Step ${step}: calling ${provider.model}`,
        detail: `${session.messages.length} messages in context, ${TOOL_DEFINITIONS.length} tools available`,
        data: { messages: session.messages.length, tools: TOOL_DEFINITIONS.length },
      });

      let turn;
      for (let attempt = 1; ; attempt += 1) {
        try {
          turn = await provider.next(session.messages, system, {
            onThinkingDelta: () => {},
            onTextDelta: (token) => input.onToken?.(token),
          });
          break;
        } catch (error) {
          const retryable = isRetryableApiError(error) && attempt < MAX_API_ATTEMPTS;
          const waitMs = retryable ? retryDelayMs(error, attempt) : 0;
          emit({
            type: retryable ? "retry" : "run_failed",
            label: retryable
              ? `Model call failed (attempt ${attempt}/${MAX_API_ATTEMPTS}) — retrying in ${(waitMs / 1000).toFixed(1)}s`
              : "Model call failed",
            detail: describeApiError(error),
            data: { attempt, retryable, waitMs },
            level: retryable ? "warn" : "error",
          });
          if (!retryable) throw error;
          await sleep(waitMs);
        }
      }

      usage.inputTokens += turn.usage.inputTokens;
      usage.outputTokens += turn.usage.outputTokens;
      usage.cacheReadTokens += turn.usage.cacheReadTokens;

      if (turn.thinking.trim()) {
        emit({
          type: "thinking",
          label: `Step ${step}: reasoning`,
          detail: turn.thinking.trim(),
          durationMs: Date.now() - turnStarted,
        });
      }

      session.messages.push({ role: "assistant", content: turn.content });

      if (turn.text.trim()) {
        reply = turn.text.trim();
        emit({
          type: "assistant_text",
          label: `Step ${step}: reply drafted`,
          detail: reply,
          durationMs: Date.now() - turnStarted,
        });
      }

      /* ---- refusal / end conditions ---------------------------------- */
      if (turn.stopReason === "refusal") {
        reply =
          "I'm sorry — I can't help with that request. Let me put you through to a human colleague.";
        emit({ type: "run_failed", label: "Model declined the turn", level: "warn" });
        break;
      }

      if (turn.stopReason === "pause_turn") {
        emit({ type: "retry", label: `Step ${step}: turn paused — resuming`, level: "warn" });
        continue;
      }

      if (turn.stopReason !== "tool_use") {
        if (turn.stopReason === "max_tokens") {
          emit({
            type: "run_failed",
            label: "Response hit the max_tokens ceiling",
            level: "warn",
          });
        }
        break;
      }

      /* ---- execute the requested tools -------------------------------- */
      const toolUses = turn.content.filter(
        (block): block is Extract<ContentBlock, { type: "tool_use" }> =>
          block.type === "tool_use",
      );

      const ctx: ToolContext = {
        runId,
        sessionId: input.sessionId,
        step,
        note: ({ type, label, detail, data, level }) =>
          emit({ type, label, detail, data, level }),
      };

      // Parallel tool_use blocks are executed concurrently and *all* results are
      // returned in a single user message, as the API expects.
      const results = await Promise.all(
        toolUses.map(async (toolUse) => {
          const args = (toolUse.input ?? {}) as Record<string, unknown>;
          toolCalls += 1;
          emit({
            type: "tool_call",
            label: `Tool call: ${toolUse.name}`,
            detail: JSON.stringify(args),
            data: { tool: toolUse.name, input: args, tool_use_id: toolUse.id },
          });

          const toolStarted = Date.now();
          const outcome = await runTool(toolUse.name, args, ctx);
          const durationMs = Date.now() - toolStarted;

          if (toolUse.name === "check_refund_eligibility" && outcome.ok) {
            decision = String(outcome.payload.decision ?? decision ?? "");
          }

          emit({
            type: outcome.ok ? "tool_result" : "tool_error",
            label: `${outcome.ok ? "Result" : "Error"}: ${toolUse.name}`,
            detail: outcome.summary,
            data: { tool: toolUse.name, payload: outcome.payload },
            durationMs,
            level: outcome.ok ? "success" : "error",
          });

          return {
            type: "tool_result" as const,
            tool_use_id: toolUse.id,
            content: JSON.stringify(outcome.payload),
            is_error: !outcome.ok,
          };
        }),
      );

      session.messages.push({ role: "user", content: results });

      /* ---- runaway protection ----------------------------------------- */
      if (step === MAX_STEPS - 1) {
        emit({
          type: "retry",
          label: `Step budget nearly exhausted (${step}/${MAX_STEPS})`,
          detail: "Forcing a final tool-free turn so the customer still gets an answer.",
          level: "warn",
        });
        session.messages.push({
          role: "user",
          content:
            "[system] You have reached the tool-call budget for this turn. Do not call any more tools. Reply to the customer now with what you have established, and escalate if you could not complete the request.",
        });
      }
    }

    if (!reply) {
      reply =
        "I wasn't able to finish that request — let me hand you to a human colleague who can pick it up.";
      emit({ type: "run_failed", label: "Run ended without a customer-facing reply", level: "warn" });
    }

    const durationMs = Date.now() - startedAt;
    emit({
      type: "run_completed",
      label: `Run completed in ${(durationMs / 1000).toFixed(1)}s`,
      detail: `${step} model step(s), ${toolCalls} tool call(s)${decision ? `, decision: ${decision}` : ""}`,
      data: { steps: step, toolCalls, decision, usage },
      durationMs,
      level: "success",
    });

    return {
      runId,
      reply,
      steps: step,
      toolCalls,
      decision,
      provider: provider.id,
      model: provider.model,
      durationMs,
      usage,
    };
  } catch (error) {
    // Groq's model ids change often, so a bad GROQ_MODEL is reported with the
    // list of ids the key can actually reach rather than a bare 404.
    const message = (await describeGroqError(error)) ?? describeApiError(error);
    emit({ type: "run_failed", label: "Run failed", detail: message, level: "error" });
    throw new Error(message);
  }
}

export { providerId, TOOL_DEFINITIONS, MAX_STEPS };
