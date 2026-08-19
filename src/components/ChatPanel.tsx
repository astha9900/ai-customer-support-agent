"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Icon } from "@/components/Icons";
import { TraceList } from "@/components/TraceList";
import {
  isSpeechRecognitionSupported,
  speak,
  startDictation,
  stopSpeaking,
} from "@/lib/voice-client";
import type { TraceEvent } from "@/lib/types";

export interface ChatMessage {
  id: string;
  role: "customer" | "agent";
  text: string;
  spoken?: boolean;
}

interface RunResult {
  runId: string;
  reply: string;
  steps: number;
  toolCalls: number;
  decision: string | null;
  provider: string;
  model: string;
  durationMs: number;
}

const DECISION_BADGE: Record<string, { label: string; className: string; icon: string }> = {
  approve: { label: "Refund approved", className: "text-accent ring-accent/40 bg-accent/10", icon: "check" },
  store_credit_only: { label: "Store credit only", className: "text-info ring-info/40 bg-info/10", icon: "money" },
  escalate: { label: "Escalated to a human", className: "text-warn ring-warn/40 bg-warn/10", icon: "alert" },
  deny: { label: "Refund denied", className: "text-danger ring-danger/40 bg-danger/10", icon: "x" },
};

export function ChatPanel({
  sessionId,
  pendingPrompt,
  onPromptConsumed,
  onRunFinished,
}: {
  sessionId: string;
  pendingPrompt: string | null;
  onPromptConsumed: () => void;
  onRunFinished: () => void;
}) {
  const [messages, setMessages] = useState<ChatMessage[]>([
    {
      id: "greeting",
      role: "agent",
      text: "Hi, I'm Nova from NovaCart support. I can look up an order and process a return for you. What's happened?",
    },
  ]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [lastRun, setLastRun] = useState<RunResult | null>(null);

  const [listening, setListening] = useState(false);
  const [interim, setInterim] = useState("");
  const [autoSpeak, setAutoSpeak] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [voiceSupported, setVoiceSupported] = useState(true);
  const stopDictationRef = useRef<(() => void) | null>(null);

  const transcriptRef = useRef<HTMLDivElement>(null);
  const activityRef = useRef<HTMLDivElement>(null);

  useEffect(() => setVoiceSupported(isSpeechRecognitionSupported()), []);

  useEffect(() => {
    transcriptRef.current?.scrollTo({
      top: transcriptRef.current.scrollHeight,
      behavior: "smooth",
    });
  }, [messages, busy]);

  useEffect(() => {
    activityRef.current?.scrollTo({ top: activityRef.current.scrollHeight, behavior: "smooth" });
  }, [events]);

  const send = useCallback(
    async (text: string, viaVoice: boolean) => {
      const trimmed = text.trim();
      if (!trimmed || busy) return;

      setError(null);
      setBusy(true);
      setEvents([]);
      setLastRun(null);
      setInput("");
      setMessages((prev) => [
        ...prev,
        { id: `c-${Date.now()}`, role: "customer", text: trimmed, spoken: viaVoice },
      ]);

      const agentId = `a-${Date.now()}`;
      let streamed = "";
      setMessages((prev) => [...prev, { id: agentId, role: "agent", text: "" }]);

      try {
        const response = await fetch("/api/chat", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sessionId, message: trimmed, voice: viaVoice }),
        });

        if (!response.ok || !response.body) {
          throw new Error(`The agent service returned ${response.status}.`);
        }

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";

        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const chunks = buffer.split("\n\n");
          buffer = chunks.pop() ?? "";

          for (const chunk of chunks) {
            const line = chunk.split("\n").find((l) => l.startsWith("data: "));
            if (!line) continue;
            const payload = JSON.parse(line.slice(6)) as
              | { type: "token"; token: string }
              | { type: "trace"; event: TraceEvent }
              | { type: "done"; result: RunResult }
              | { type: "error"; message: string };

            if (payload.type === "token") {
              streamed += payload.token;
              setMessages((prev) =>
                prev.map((m) => (m.id === agentId ? { ...m, text: streamed } : m)),
              );
            } else if (payload.type === "trace") {
              setEvents((prev) => [...prev, payload.event]);
            } else if (payload.type === "done") {
              setLastRun(payload.result);
              setMessages((prev) =>
                prev.map((m) =>
                  m.id === agentId ? { ...m, text: payload.result.reply } : m,
                ),
              );
              if (viaVoice || autoSpeak) {
                setSpeaking(true);
                void speak(payload.result.reply).finally(() => setSpeaking(false));
              }
            } else if (payload.type === "error") {
              throw new Error(payload.message);
            }
          }
        }
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : "The agent run failed.";
        setError(message);
        setMessages((prev) =>
          prev.filter((m) => m.id !== agentId || m.text.trim().length > 0),
        );
      } finally {
        setBusy(false);
        onRunFinished();
      }
    },
    [autoSpeak, busy, onRunFinished, sessionId],
  );

  useEffect(() => {
    if (pendingPrompt && !busy) {
      void send(pendingPrompt, false);
      onPromptConsumed();
    }
  }, [busy, onPromptConsumed, pendingPrompt, send]);

  const toggleMic = useCallback(() => {
    if (listening) {
      stopDictationRef.current?.();
      return;
    }
    stopSpeaking();
    setInterim("");
    setError(null);
    setListening(true);
    stopDictationRef.current = startDictation({
      onInterim: setInterim,
      onFinal: (text) => void send(text, true),
      onError: (message) => {
        setError(message);
        setListening(false);
      },
      onEnd: () => {
        setListening(false);
        setInterim("");
        stopDictationRef.current = null;
      },
    });
  }, [listening, send]);

  const badge = lastRun?.decision ? DECISION_BADGE[lastRun.decision] : null;

  return (
    <div className="grid h-full min-h-0 gap-4 xl:grid-cols-[1fr_340px]">
      {/* ---------------- conversation ---------------- */}
      <section
        aria-label="Conversation with the support agent"
        className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-line bg-surface"
      >
        <header className="flex items-center gap-3 border-b border-line px-4 py-3">
          <span className="grid size-9 place-items-center rounded-lg bg-accent/15 text-accent ring-1 ring-accent/30">
            <Icon name="bot" className="size-4.5" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-semibold">Nova · NovaCart support</p>
            <p className="flex items-center gap-1.5 text-xs text-ink-faint">
              <span
                className={`size-1.5 rounded-full ${busy ? "bg-warn animate-pulse-dot" : "bg-accent"}`}
                aria-hidden="true"
              />
              {busy ? "Working on it…" : "Online"}
            </p>
          </div>

          <div className="ml-auto flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                if (speaking) {
                  stopSpeaking();
                  setSpeaking(false);
                }
                setAutoSpeak((v) => !v);
              }}
              aria-pressed={autoSpeak}
              className={`flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-xs transition-colors duration-150 ${
                autoSpeak
                  ? "bg-info/15 text-info ring-1 ring-info/30"
                  : "text-ink-faint hover:bg-surface-2 hover:text-ink"
              }`}
            >
              <Icon name="speaker" className="size-3.5" />
              {autoSpeak ? "Speaking replies" : "Speak replies"}
            </button>
          </div>
        </header>

        <div ref={transcriptRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-5">
          {messages.map((message) => (
            <Bubble key={message.id} message={message} busy={busy} />
          ))}

          {busy && messages[messages.length - 1]?.text === "" ? (
            <div className="flex items-center gap-2 pl-11 text-xs text-ink-faint">
              <span className="size-1.5 animate-pulse-dot rounded-full bg-warn" aria-hidden="true" />
              Checking the CRM and the refund policy…
            </div>
          ) : null}
        </div>

        {badge ? (
          <div className="border-t border-line px-4 py-2.5">
            <span
              className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium ring-1 ${badge.className}`}
            >
              <Icon name={badge.icon} className="size-3.5" />
              {badge.label}
              <span className="text-ink-faint">
                · {lastRun?.steps} steps · {lastRun?.toolCalls} tools ·{" "}
                {((lastRun?.durationMs ?? 0) / 1000).toFixed(1)}s
              </span>
            </span>
          </div>
        ) : null}

        {error ? (
          <div
            role="alert"
            className="flex items-start gap-2 border-t border-danger/30 bg-danger/10 px-4 py-3 text-sm text-danger"
          >
            <Icon name="alert" className="mt-0.5 size-4 shrink-0" />
            <span>{error}</span>
          </div>
        ) : null}

        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send(input, false);
          }}
          className="border-t border-line p-3"
        >
          <label htmlFor="chat-input" className="sr-only">
            Message the support agent
          </label>
          <div className="flex items-end gap-2">
            <textarea
              id="chat-input"
              rows={2}
              value={listening && interim ? interim : input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  void send(input, false);
                }
              }}
              disabled={busy || listening}
              placeholder={
                listening
                  ? "Listening…"
                  : "e.g. Hi, this is amara.osei@example.com — the sweater from ORD-1001 doesn't fit."
              }
              className="min-h-[46px] flex-1 resize-none rounded-lg border border-line bg-ground px-3 py-2.5 text-sm placeholder:text-ink-faint focus:border-info/60 disabled:opacity-60"
            />

            <button
              type="button"
              onClick={toggleMic}
              disabled={busy || !voiceSupported}
              aria-label={listening ? "Stop recording" : "Start voice message"}
              title={
                voiceSupported
                  ? "Speak to the agent"
                  : "Voice input needs Chrome, Edge or Safari"
              }
              className={`grid size-11 cursor-pointer place-items-center rounded-lg ring-1 transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-40 ${
                listening
                  ? "bg-danger/15 text-danger ring-danger/40"
                  : "bg-surface-2 text-ink-muted ring-line-strong hover:text-ink"
              }`}
            >
              <Icon name={listening ? "stop" : "mic"} className="size-4.5" />
            </button>

            <button
              type="submit"
              disabled={busy || listening || !input.trim()}
              aria-label="Send message"
              className="grid size-11 cursor-pointer place-items-center rounded-lg bg-accent text-on-accent ring-1 ring-accent/40 transition-opacity duration-150 hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Icon name="send" className="size-4.5" />
            </button>
          </div>
          <p className="mt-2 px-1 text-[11px] text-ink-faint">
            {listening
              ? "Speak now — I'll send it when you stop talking."
              : voiceSupported
                ? "Press Enter to send, or use the microphone to talk."
                : "Press Enter to send. Voice input is unavailable in this browser."}
          </p>
        </form>
      </section>

      {/* ---------------- live agent activity ---------------- */}
      <aside
        aria-label="Live agent activity"
        className="hidden min-h-0 flex-col overflow-hidden rounded-xl border border-line bg-surface xl:flex"
      >
        <header className="flex items-center gap-2 border-b border-line px-4 py-3">
          <Icon name="activity" className="size-4 text-info" />
          <h2 className="text-sm font-semibold">Agent activity</h2>
          <span className="ml-auto font-mono text-[11px] text-ink-faint">
            {events.length} events
          </span>
        </header>
        <div ref={activityRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          <TraceList
            events={events}
            dense
            emptyMessage="Send a message and the agent's tool calls will appear here in real time."
          />
        </div>
      </aside>
    </div>
  );
}

function Bubble({ message, busy }: { message: ChatMessage; busy: boolean }) {
  const isCustomer = message.role === "customer";
  return (
    <div className={`flex gap-3 ${isCustomer ? "flex-row-reverse" : ""}`}>
      <span
        className={`mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg ring-1 ${
          isCustomer
            ? "bg-info/10 text-info ring-info/25"
            : "bg-accent/15 text-accent ring-accent/30"
        }`}
      >
        <Icon name={isCustomer ? "user" : "bot"} className="size-4" />
      </span>
      <div
        className={`max-w-[min(42rem,85%)] rounded-xl px-3.5 py-2.5 text-sm leading-relaxed ring-1 ${
          isCustomer
            ? "bg-info/10 text-ink ring-info/20"
            : "bg-surface-2 text-ink ring-line"
        }`}
      >
        {message.spoken ? (
          <span className="mb-1 flex items-center gap-1 text-[11px] text-ink-faint">
            <Icon name="mic" className="size-3" /> spoken
          </span>
        ) : null}
        <p className="whitespace-pre-wrap break-words">
          {message.text || (busy ? "…" : "")}
        </p>
      </div>
    </div>
  );
}
