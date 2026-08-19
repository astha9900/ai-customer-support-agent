"use client";

import { useCallback, useEffect, useState } from "react";
import { ChatPanel } from "@/components/ChatPanel";
import { Icon } from "@/components/Icons";

interface CrmSnapshot {
  provider: string;
  model: string;
  hasApiKey: boolean;
  voiceTts: string;
  customers: Array<{
    id: string;
    name: string;
    email: string;
    tier: string;
    orders: Array<{ id: string; status: string; items: Array<{ name: string }> }>;
  }>;
}

/** Demo scripts — each one exercises a different branch of the refund policy. */
const SCENARIOS: Array<{
  label: string;
  outcome: "approve" | "deny" | "escalate" | "store credit";
  rule: string;
  prompt: string;
}> = [
  {
    label: "Sweater doesn't fit",
    outcome: "approve",
    rule: "R1 · in the 30-day window",
    prompt:
      "Hi, this is amara.osei@example.com. The Merino Wool Crew Sweater from order ORD-1001 doesn't fit me, it's too small. Can I return it?",
  },
  {
    label: "Keyboard, 22 days later",
    outcome: "deny",
    rule: "R1.a · electronics get 15 days",
    prompt:
      "daniel.reyes@example.com here. I want to return the keyboard from ORD-2001, I changed my mind about the switches.",
  },
  {
    label: "Platinum member, day 25",
    outcome: "approve",
    rule: "R1.b · +15 day loyalty grace",
    prompt:
      "Hello, priya.nair@example.com. The portable monitor on ORD-3001 isn't right for my setup, I'd like to send it back.",
  },
  {
    label: "Opened skincare",
    outcome: "deny",
    rule: "R4 · hygiene categories",
    prompt:
      "Hi, sofia.marchetti@example.com. The retinol serum in ORD-7001 just isn't for me, I've used it twice. Refund please.",
  },
  {
    label: "Clearance duffel bag",
    outcome: "store credit",
    rule: "R5 · sale items",
    prompt:
      "kenji.watanabe@example.com, order ORD-8001. The Nomad Weekender Duffel is not what I need, I changed my mind.",
  },
  {
    label: "$1,299 sofa",
    outcome: "escalate",
    rule: "R8 · above the $500 ceiling",
    prompt:
      "rachel.adeyemi@example.com — the Meridian Modular Sofa from ORD-9001 doesn't fit the room. I'd like to return it.",
  },
  {
    label: "Fourth refund this year",
    outcome: "escalate",
    rule: "R6 · refund velocity limit",
    prompt:
      "This is lena.fischer@example.com, the sneakers in ORD-5001 are the wrong size, please refund them.",
  },
  {
    label: "High-risk account",
    outcome: "escalate",
    rule: "R7 · fraud signals",
    prompt:
      "marcus.bell@example.com. I want to return both pairs of earbuds from ORD-4001, changed my mind.",
  },
  {
    label: "Faulty TV at day 60",
    outcome: "approve",
    rule: "R1.c + R9 · defect window, gateway retry",
    prompt:
      "hassan.karim@example.com — the OLED television from ORD-12001 has a dead panel, it stopped working properly. I want a refund.",
  },
  {
    label: "Gift card refund",
    outcome: "deny",
    rule: "R3 · non-returnable category",
    prompt:
      "isabel.cortez@example.com, the birthday is cancelled so I want to return the gift card from ORD-13001.",
  },
];

const OUTCOME_STYLE: Record<string, string> = {
  approve: "text-accent ring-accent/30 bg-accent/10",
  deny: "text-danger ring-danger/30 bg-danger/10",
  escalate: "text-warn ring-warn/30 bg-warn/10",
  "store credit": "text-info ring-info/30 bg-info/10",
};

export default function ChatPage() {
  const [sessionId, setSessionId] = useState("");
  const [crm, setCrm] = useState<CrmSnapshot | null>(null);
  const [pendingPrompt, setPendingPrompt] = useState<string | null>(null);
  const [resetting, setResetting] = useState(false);

  useEffect(() => {
    setSessionId(
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `session-${Date.now()}`,
    );
  }, []);

  const loadCrm = useCallback(async () => {
    try {
      const response = await fetch("/api/crm", { cache: "no-store" });
      if (response.ok) setCrm((await response.json()) as CrmSnapshot);
    } catch {
      /* the panel simply stays empty */
    }
  }, []);

  useEffect(() => {
    void loadCrm();
  }, [loadCrm]);

  const reset = useCallback(async () => {
    setResetting(true);
    await fetch("/api/reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessionId }),
    }).catch(() => {});
    await loadCrm();
    setResetting(false);
    window.location.reload();
  }, [loadCrm, sessionId]);

  return (
    <div className="mx-auto grid max-w-[1600px] gap-4 px-4 py-4 sm:px-6 lg:h-[calc(100dvh-3.5rem)] lg:grid-cols-[300px_1fr] lg:overflow-hidden lg:py-6">
      {/* ------------------------- sidebar ------------------------- */}
      <aside className="flex min-h-0 flex-col gap-4 lg:overflow-y-auto lg:pr-1">
        <section className="rounded-xl border border-line bg-surface p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Icon name="brain" className="size-4 text-info" />
            Agent runtime
          </h2>
          <dl className="mt-3 space-y-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <dt className="text-ink-faint">Provider</dt>
              <dd className="font-mono text-ink-muted">{crm?.provider ?? "…"}</dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-ink-faint">Model</dt>
              <dd className="truncate font-mono text-ink-muted" title={crm?.model}>
                {crm?.model ?? "…"}
              </dd>
            </div>
            <div className="flex items-center justify-between gap-2">
              <dt className="text-ink-faint">Voice output</dt>
              <dd className="font-mono text-ink-muted">{crm?.voiceTts ?? "…"}</dd>
            </div>
          </dl>

          {crm && !crm.hasApiKey ? (
            <p className="mt-3 rounded-md border border-warn/30 bg-warn/10 px-2.5 py-2 text-[11px] leading-relaxed text-warn">
              No GROQ_API_KEY found, so the deterministic offline planner is driving the
              same tool loop. Add a key to .env.local to run a real model.
            </p>
          ) : null}

          <button
            type="button"
            onClick={() => void reset()}
            disabled={resetting}
            className="mt-3 flex w-full cursor-pointer items-center justify-center gap-2 rounded-md border border-line-strong bg-surface-2 px-3 py-2 text-xs text-ink-muted transition-colors duration-150 hover:text-ink disabled:opacity-50"
          >
            <Icon name="refresh" className="size-3.5" />
            {resetting ? "Resetting…" : "Reset demo data"}
          </button>
        </section>

        <section className="rounded-xl border border-line bg-surface p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Icon name="play" className="size-4 text-accent" />
            Demo scenarios
          </h2>
          <p className="mt-1 text-[11px] leading-relaxed text-ink-faint">
            Each one sends a real customer message that exercises a different rule.
          </p>
          <ul className="mt-3 space-y-2">
            {SCENARIOS.map((scenario) => (
              <li key={scenario.label}>
                <button
                  type="button"
                  onClick={() => setPendingPrompt(scenario.prompt)}
                  className="w-full cursor-pointer rounded-lg border border-line bg-surface-2 px-3 py-2.5 text-left transition-colors duration-150 hover:border-line-strong hover:bg-surface-3"
                >
                  <span className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium">{scenario.label}</span>
                    <span
                      className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide ring-1 ${
                        OUTCOME_STYLE[scenario.outcome]
                      }`}
                    >
                      {scenario.outcome}
                    </span>
                  </span>
                  <span className="mt-1 block font-mono text-[10px] text-ink-faint">
                    {scenario.rule}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>

        <section className="rounded-xl border border-line bg-surface p-4">
          <h2 className="flex items-center gap-2 text-sm font-semibold">
            <Icon name="user" className="size-4 text-ink-muted" />
            CRM directory
            <span className="ml-auto font-mono text-[11px] text-ink-faint">
              {crm?.customers.length ?? 0}
            </span>
          </h2>
          <ul className="mt-3 space-y-1.5">
            {(crm?.customers ?? []).map((customer) => (
              <li key={customer.id} className="rounded-md px-2 py-1.5 text-[11px] hover:bg-surface-2">
                <p className="flex items-center gap-2">
                  <span className="font-medium text-ink">{customer.name}</span>
                  <span className="rounded bg-surface-3 px-1 py-px font-mono text-[10px] uppercase text-ink-faint">
                    {customer.tier}
                  </span>
                </p>
                <p className="truncate font-mono text-ink-faint">{customer.email}</p>
                <p className="font-mono text-ink-faint">
                  {customer.orders.map((o) => o.id).join(", ")}
                </p>
              </li>
            ))}
          </ul>
        </section>
      </aside>

      {/* ------------------------- chat ------------------------- */}
      <div className="min-h-0 lg:h-[calc(100dvh-6.5rem)] lg:overflow-hidden">
        {sessionId ? (
          <ChatPanel
            sessionId={sessionId}
            pendingPrompt={pendingPrompt}
            onPromptConsumed={() => setPendingPrompt(null)}
            onRunFinished={loadCrm}
          />
        ) : null}
      </div>
    </div>
  );
}
