"use client";

import { useState } from "react";
import { Icon, type IconName } from "@/components/Icons";
import type { TraceEvent, TraceEventType } from "@/lib/types";

const STYLES: Record<TraceEventType, { icon: IconName; tone: string; ring: string }> = {
  run_started: { icon: "play", tone: "text-info", ring: "ring-info/30 bg-info/10" },
  llm_request: { icon: "brain", tone: "text-info", ring: "ring-info/30 bg-info/10" },
  thinking: { icon: "brain", tone: "text-ink-muted", ring: "ring-line-strong bg-surface-3" },
  assistant_text: { icon: "chat", tone: "text-ink", ring: "ring-line-strong bg-surface-3" },
  tool_call: { icon: "tool", tone: "text-warn", ring: "ring-warn/30 bg-warn/10" },
  tool_result: { icon: "check", tone: "text-accent", ring: "ring-accent/30 bg-accent/10" },
  tool_error: { icon: "x", tone: "text-danger", ring: "ring-danger/30 bg-danger/10" },
  retry: { icon: "refresh", tone: "text-warn", ring: "ring-warn/30 bg-warn/10" },
  decision: { icon: "shield", tone: "text-accent", ring: "ring-accent/30 bg-accent/10" },
  run_completed: { icon: "check", tone: "text-accent", ring: "ring-accent/30 bg-accent/10" },
  run_failed: { icon: "alert", tone: "text-danger", ring: "ring-danger/30 bg-danger/10" },
  voice: { icon: "speaker", tone: "text-info", ring: "ring-info/30 bg-info/10" },
};

const LEVEL_TONE: Record<TraceEvent["level"], string> = {
  info: "text-ink-muted",
  success: "text-accent",
  warn: "text-warn",
  error: "text-danger",
};

function time(iso: string): string {
  return new Date(iso).toLocaleTimeString(undefined, {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function TraceRow({ event, dense = false }: { event: TraceEvent; dense?: boolean }) {
  const [open, setOpen] = useState(false);
  const style = STYLES[event.type] ?? STYLES.thinking;
  const hasData = Boolean(event.data && Object.keys(event.data).length > 0);

  return (
    <li className="animate-rise">
      <div className="flex gap-3">
        <div className="flex flex-col items-center">
          <span className={`grid size-7 shrink-0 place-items-center rounded-md ring-1 ${style.ring} ${style.tone}`}>
            <Icon name={style.icon} className="size-3.5" />
          </span>
          <span className="mt-1 w-px flex-1 bg-line" aria-hidden="true" />
        </div>

        <div className="min-w-0 flex-1 pb-4">
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
            <span className={`text-sm font-medium ${LEVEL_TONE[event.level]}`}>{event.label}</span>
            <span className="font-mono text-[11px] text-ink-faint">
              {time(event.at)}
              {event.durationMs !== undefined ? ` · ${event.durationMs}ms` : ""}
              {event.step > 0 ? ` · step ${event.step}` : ""}
            </span>
          </div>

          {event.detail ? (
            <p
              className={`mt-1 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-muted ${
                dense && !open ? "line-clamp-3" : ""
              }`}
            >
              {event.detail}
            </p>
          ) : null}

          {hasData ? (
            <>
              <button
                type="button"
                onClick={() => setOpen((v) => !v)}
                className="mt-1.5 cursor-pointer text-[11px] font-medium text-info transition-colors duration-150 hover:text-ink"
                aria-expanded={open}
              >
                {open ? "Hide payload" : "Show payload"}
              </button>
              {open ? (
                <pre className="mt-2 max-h-72 overflow-auto rounded-md border border-line bg-ground p-3 font-mono text-[11px] leading-relaxed text-ink-muted">
                  {JSON.stringify(event.data, null, 2)}
                </pre>
              ) : null}
            </>
          ) : null}
        </div>
      </div>
    </li>
  );
}

export function TraceList({
  events,
  dense = false,
  emptyMessage = "No agent activity yet.",
}: {
  events: TraceEvent[];
  dense?: boolean;
  emptyMessage?: string;
}) {
  if (events.length === 0) {
    return (
      <div className="rounded-lg border border-dashed border-line px-4 py-8 text-center text-sm text-ink-faint">
        {emptyMessage}
      </div>
    );
  }
  return (
    <ul className="[&>li:last-child_span[aria-hidden]]:hidden">
      {events.map((event) => (
        <TraceRow key={event.id} event={event} dense={dense} />
      ))}
    </ul>
  );
}
