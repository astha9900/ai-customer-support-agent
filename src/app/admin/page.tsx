"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/components/Icons";
import { TraceList } from "@/components/TraceList";
import type { TraceEvent, TraceEventType } from "@/lib/types";

interface RefundRecord {
  id: string;
  customerId: string;
  orderId: string;
  amountUsd: number;
  method: string;
  gatewayReference: string;
  attempts: number;
  at: string;
}
interface Ticket {
  id: string;
  customerId: string;
  orderId: string | null;
  subject: string;
  body: string;
  severity: string;
  queue: string;
  at: string;
}
interface CrmSnapshot {
  provider: string;
  model: string;
  refunds: RefundRecord[];
  tickets: Ticket[];
}

interface RunGroup {
  runId: string;
  sessionId: string;
  events: TraceEvent[];
  startedAt: string;
  prompt: string;
  decision: string | null;
  status: "running" | "completed" | "failed";
  steps: number;
  toolCalls: number;
  durationMs: number | null;
  retries: number;
  errors: number;
}

const FILTERS: Array<{ key: string; label: string; types: TraceEventType[] }> = [
  { key: "all", label: "All events", types: [] },
  { key: "tools", label: "Tool calls", types: ["tool_call", "tool_result", "tool_error"] },
  { key: "reasoning", label: "Reasoning", types: ["thinking", "llm_request", "assistant_text"] },
  { key: "problems", label: "Failures & retries", types: ["tool_error", "retry", "run_failed"] },
  { key: "decisions", label: "Decisions", types: ["decision"] },
];

const STATUS_STYLE: Record<RunGroup["status"], string> = {
  running: "text-warn ring-warn/40 bg-warn/10",
  completed: "text-accent ring-accent/40 bg-accent/10",
  failed: "text-danger ring-danger/40 bg-danger/10",
};

const DECISION_STYLE: Record<string, string> = {
  approve: "text-accent ring-accent/40 bg-accent/10",
  store_credit_only: "text-info ring-info/40 bg-info/10",
  escalate: "text-warn ring-warn/40 bg-warn/10",
  deny: "text-danger ring-danger/40 bg-danger/10",
};

export default function AdminPage() {
  const [events, setEvents] = useState<TraceEvent[]>([]);
  const [connected, setConnected] = useState(false);
  const [filter, setFilter] = useState("all");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [crm, setCrm] = useState<CrmSnapshot | null>(null);
  const seen = useRef(new Set<string>());

  /* ---- live trace feed -------------------------------------------- */
  useEffect(() => {
    const source = new EventSource("/api/trace/stream");

    source.onopen = () => setConnected(true);
    source.onerror = () => setConnected(false);
    source.onmessage = (message) => {
      const payload = JSON.parse(message.data) as
        | { type: "backfill"; events: TraceEvent[] }
        | { type: "event"; event: TraceEvent };

      const incoming = payload.type === "backfill" ? payload.events : [payload.event];
      const fresh = incoming.filter((e) => !seen.current.has(e.id));
      if (fresh.length === 0) return;
      for (const event of fresh) seen.current.add(event.id);
      setEvents((prev) => [...prev, ...fresh]);
    };

    return () => source.close();
  }, []);

  const loadCrm = useCallback(async () => {
    try {
      const response = await fetch("/api/crm", { cache: "no-store" });
      if (response.ok) setCrm((await response.json()) as CrmSnapshot);
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    void loadCrm();
  }, [loadCrm, events.length]);

  /* ---- group the flat event stream into runs ----------------------- */
  const runs = useMemo<RunGroup[]>(() => {
    const map = new Map<string, RunGroup>();
    for (const event of events) {
      let run = map.get(event.runId);
      if (!run) {
        run = {
          runId: event.runId,
          sessionId: event.sessionId,
          events: [],
          startedAt: event.at,
          prompt: "",
          decision: null,
          status: "running",
          steps: 0,
          toolCalls: 0,
          durationMs: null,
          retries: 0,
          errors: 0,
        };
        map.set(event.runId, run);
      }
      run.events.push(event);
      run.steps = Math.max(run.steps, event.step);
      if (event.type === "run_started") run.prompt = event.detail ?? "";
      if (event.type === "tool_call") run.toolCalls += 1;
      if (event.type === "retry") run.retries += 1;
      if (event.type === "tool_error") run.errors += 1;
      if (event.type === "decision" && typeof event.data?.decision === "string") {
        run.decision = event.data.decision;
      }
      if (event.type === "run_completed") {
        run.status = "completed";
        run.durationMs = event.durationMs ?? null;
      }
      if (event.type === "run_failed") run.status = "failed";
    }
    return [...map.values()].reverse();
  }, [events]);

  const activeFilter = FILTERS.find((f) => f.key === filter) ?? FILTERS[0];
  const filterEvents = (list: TraceEvent[]) =>
    activeFilter.types.length === 0
      ? list
      : list.filter((e) => activeFilter.types.includes(e.type));

  const stats = useMemo(() => {
    const decisions = { approve: 0, store_credit_only: 0, escalate: 0, deny: 0 } as Record<
      string,
      number
    >;
    let totalDuration = 0;
    let completed = 0;
    for (const run of runs) {
      if (run.decision && run.decision in decisions) decisions[run.decision] += 1;
      if (run.durationMs !== null) {
        totalDuration += run.durationMs;
        completed += 1;
      }
    }
    return {
      runs: runs.length,
      decisions,
      toolCalls: runs.reduce((n, r) => n + r.toolCalls, 0),
      retries: runs.reduce((n, r) => n + r.retries + r.errors, 0),
      avgSeconds: completed ? totalDuration / completed / 1000 : 0,
    };
  }, [runs]);

  return (
    <div className="mx-auto max-w-[1600px] px-4 py-4 sm:px-6 lg:py-6">
      <div className="flex flex-wrap items-center gap-3">
        <div>
          <h1 className="text-lg font-semibold tracking-tight">Agent operations</h1>
          <p className="text-sm text-ink-faint">
            Live reasoning log for every refund decision the agent makes.
          </p>
        </div>
        <span
          className={`ml-auto inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs ring-1 ${
            connected ? "text-accent ring-accent/30 bg-accent/10" : "text-warn ring-warn/30 bg-warn/10"
          }`}
        >
          <span
            className={`size-1.5 rounded-full ${connected ? "bg-accent animate-pulse-dot" : "bg-warn"}`}
            aria-hidden="true"
          />
          {connected ? "Streaming" : "Reconnecting…"}
        </span>
        <span className="rounded-md bg-surface-2 px-2.5 py-1 font-mono text-xs text-ink-muted ring-1 ring-line">
          {crm?.model ?? "…"}
        </span>
      </div>

      {/* ---------------- metrics ---------------- */}
      <section aria-label="Run metrics" className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        <Stat label="Runs" value={String(stats.runs)} icon="activity" />
        <Stat label="Tool calls" value={String(stats.toolCalls)} icon="tool" />
        <Stat
          label="Avg duration"
          value={stats.avgSeconds ? `${stats.avgSeconds.toFixed(1)}s` : "—"}
          icon="clock"
        />
        <Stat
          label="Errors & retries"
          value={String(stats.retries)}
          icon="refresh"
          tone={stats.retries > 0 ? "text-warn" : undefined}
        />
        <Stat label="Approved" value={String(stats.decisions.approve)} icon="check" tone="text-accent" />
        <Stat label="Escalated" value={String(stats.decisions.escalate)} icon="alert" tone="text-warn" />
        <Stat label="Denied" value={String(stats.decisions.deny)} icon="x" tone="text-danger" />
      </section>

      <div className="mt-4 grid gap-4 xl:grid-cols-[1fr_360px]">
        {/* ---------------- run log ---------------- */}
        <section aria-label="Agent reasoning log" className="rounded-xl border border-line bg-surface">
          <header className="flex flex-wrap items-center gap-2 border-b border-line px-4 py-3">
            <h2 className="text-sm font-semibold">Reasoning log</h2>
            <div className="ml-auto flex flex-wrap gap-1.5" role="group" aria-label="Filter events">
              {FILTERS.map((option) => (
                <button
                  key={option.key}
                  type="button"
                  onClick={() => setFilter(option.key)}
                  aria-pressed={filter === option.key}
                  className={`cursor-pointer rounded-md px-2.5 py-1 text-xs transition-colors duration-150 ${
                    filter === option.key
                      ? "bg-info/15 text-info ring-1 ring-info/30"
                      : "text-ink-faint hover:bg-surface-2 hover:text-ink"
                  }`}
                >
                  {option.label}
                </button>
              ))}
            </div>
          </header>

          <div className="max-h-[calc(100dvh-19rem)] space-y-3 overflow-y-auto p-4">
            {runs.length === 0 ? (
              <div className="rounded-lg border border-dashed border-line px-4 py-12 text-center">
                <p className="text-sm text-ink-muted">No agent runs yet.</p>
                <p className="mt-1 text-xs text-ink-faint">
                  Open the customer chat in another tab and send a refund request — every step
                  will stream in here.
                </p>
              </div>
            ) : null}

            {runs.map((run, index) => {
              const isOpen = expanded[run.runId] ?? index === 0;
              const visible = filterEvents(run.events);
              return (
                <article key={run.runId} className="rounded-lg border border-line bg-surface-2">
                  <button
                    type="button"
                    onClick={() =>
                      setExpanded((prev) => ({ ...prev, [run.runId]: !isOpen }))
                    }
                    aria-expanded={isOpen}
                    className="flex w-full cursor-pointer flex-wrap items-center gap-2 px-4 py-3 text-left"
                  >
                    <span className="font-mono text-xs text-ink-faint">{run.runId}</span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ring-1 ${STATUS_STYLE[run.status]}`}
                    >
                      {run.status}
                    </span>
                    {run.decision ? (
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ring-1 ${
                          DECISION_STYLE[run.decision] ?? "text-ink-muted ring-line"
                        }`}
                      >
                        {run.decision.replace(/_/g, " ")}
                      </span>
                    ) : null}
                    <span className="ml-auto font-mono text-[11px] text-ink-faint">
                      {run.steps} steps · {run.toolCalls} tools
                      {run.retries + run.errors > 0 ? ` · ${run.retries + run.errors} retries` : ""}
                      {run.durationMs !== null ? ` · ${(run.durationMs / 1000).toFixed(1)}s` : ""}
                    </span>
                    <Icon
                      name={isOpen ? "chevronUp" : "chevronDown"}
                      className="size-3.5 text-ink-faint"
                    />
                  </button>

                  {run.prompt ? (
                    <p className="border-t border-line px-4 py-2 text-[13px] italic text-ink-muted">
                      &ldquo;{run.prompt}&rdquo;
                    </p>
                  ) : null}

                  {isOpen ? (
                    <div className="border-t border-line px-4 pb-2 pt-4">
                      <TraceList
                        events={visible}
                        emptyMessage="No events match this filter for this run."
                      />
                    </div>
                  ) : null}
                </article>
              );
            })}
          </div>
        </section>

        {/* ---------------- ledgers ---------------- */}
        <aside className="space-y-4">
          <Panel
            title="Refunds issued"
            icon="money"
            count={crm?.refunds.length ?? 0}
            empty="No money has been moved yet."
          >
            {(crm?.refunds ?? [])
              .slice()
              .reverse()
              .map((refund) => (
                <li key={refund.id} className="rounded-md border border-line bg-surface-2 p-2.5">
                  <p className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs text-ink">{refund.id}</span>
                    <span className="font-mono text-sm text-accent">
                      ${refund.amountUsd.toFixed(2)}
                    </span>
                  </p>
                  <p className="mt-1 font-mono text-[11px] text-ink-faint">
                    {refund.customerId} · {refund.orderId} · {refund.method}
                  </p>
                  <p className="font-mono text-[11px] text-ink-faint">
                    {refund.gatewayReference}
                    {refund.attempts > 1 ? ` · ${refund.attempts} gateway attempts` : ""}
                  </p>
                </li>
              ))}
          </Panel>

          <Panel
            title="Tickets & escalations"
            icon="ticket"
            count={crm?.tickets.length ?? 0}
            empty="Nothing escalated yet."
          >
            {(crm?.tickets ?? [])
              .slice()
              .reverse()
              .map((ticket) => (
                <li key={ticket.id} className="rounded-md border border-line bg-surface-2 p-2.5">
                  <p className="flex items-center justify-between gap-2">
                    <span className="font-mono text-xs text-ink">{ticket.id}</span>
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] uppercase ring-1 ${
                        ticket.queue === "trust_and_safety"
                          ? "text-danger ring-danger/30 bg-danger/10"
                          : ticket.queue === "supervisor"
                            ? "text-warn ring-warn/30 bg-warn/10"
                            : "text-ink-muted ring-line"
                      }`}
                    >
                      {ticket.queue.replace(/_/g, " ")}
                    </span>
                  </p>
                  <p className="mt-1 text-[12px] text-ink-muted">{ticket.subject}</p>
                  <p className="mt-1 line-clamp-3 text-[11px] text-ink-faint">{ticket.body}</p>
                </li>
              ))}
          </Panel>
        </aside>
      </div>
    </div>
  );
}

function Stat({
  label,
  value,
  icon,
  tone = "text-ink",
}: {
  label: string;
  value: string;
  icon: string;
  tone?: string;
}) {
  return (
    <div className="rounded-lg border border-line bg-surface px-3 py-2.5">
      <p className="flex items-center gap-1.5 text-[11px] text-ink-faint">
        <Icon name={icon} className="size-3.5" />
        {label}
      </p>
      <p className={`mt-1 font-mono text-xl tabular-nums ${tone}`}>{value}</p>
    </div>
  );
}

function Panel({
  title,
  icon,
  count,
  empty,
  children,
}: {
  title: string;
  icon: string;
  count: number;
  empty: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-line bg-surface">
      <header className="flex items-center gap-2 border-b border-line px-4 py-3">
        <Icon name={icon} className="size-4 text-ink-muted" />
        <h2 className="text-sm font-semibold">{title}</h2>
        <span className="ml-auto font-mono text-[11px] text-ink-faint">{count}</span>
      </header>
      <div className="max-h-[22rem] overflow-y-auto p-3">
        {count === 0 ? (
          <p className="px-1 py-6 text-center text-xs text-ink-faint">{empty}</p>
        ) : (
          <ul className="space-y-2">{children}</ul>
        )}
      </div>
    </section>
  );
}
