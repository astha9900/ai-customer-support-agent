/**
 * Deterministic offline planner ("scripted" provider).
 *
 * It implements the same contract as the Groq provider — look at the
 * conversation so far, emit either a tool_use block or a final text reply — using
 * hand-written rules instead of a model. Two reasons it exists:
 *
 *   1. the whole app (UI, tools, policy engine, trace dashboard, voice) can be
 *      demoed and tested with no API key and no network;
 *   2. `scripts/test-policy.ts` drives real end-to-end refund scenarios through
 *      the identical agent loop in CI.
 *
 * It is NOT a fallback for a failed API call: if `GROQ_API_KEY` is set the real
 * model runs, and an API failure surfaces as an error.
 */
import type { LlmTurn, TurnHandlers } from "./llm";
import type { AgentMessage, ContentBlock } from "./messages";
import { REFUND_REASONS, type RefundReason } from "./types";

interface ToolCallRecord {
  id: string;
  name: string;
  input: Record<string, unknown>;
  result: Record<string, unknown> | null;
  isError: boolean;
}

let counter = 0;
function nextToolUseId(): string {
  counter += 1;
  return `toolu_scripted_${counter}`;
}

function textOf(content: AgentMessage["content"]): string {
  if (typeof content === "string") return content;
  return content
    .filter((b): b is Extract<ContentBlock, { type: "text" }> => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

/** Flatten the conversation into an ordered list of tool calls with their results. */
function toolHistory(messages: AgentMessage[]): ToolCallRecord[] {
  const calls = new Map<string, ToolCallRecord>();
  const order: string[] = [];

  for (const message of messages) {
    if (typeof message.content === "string") continue;
    for (const block of message.content) {
      if (block.type === "tool_use") {
        calls.set(block.id, {
          id: block.id,
          name: block.name,
          input: (block.input ?? {}) as Record<string, unknown>,
          result: null,
          isError: false,
        });
        order.push(block.id);
      } else if (block.type === "tool_result") {
        const record = calls.get(block.tool_use_id);
        if (!record) continue;
        const raw = block.content;
        try {
          record.result = JSON.parse(raw) as Record<string, unknown>;
        } catch {
          record.result = { raw };
        }
        record.isError = Boolean(block.is_error);
      }
    }
  }

  return order.map((id) => calls.get(id)!).filter(Boolean);
}

/** All customer-authored text in the conversation, most recent last. */
function customerText(messages: AgentMessage[]): string {
  return messages
    .filter((m) => m.role === "user")
    .map((m) => textOf(m.content))
    .filter(Boolean)
    .join("\n");
}

/**
 * The most recent customer message. Identifiers and the stated reason are read
 * from this first: in a multi-turn conversation the customer's newest order id
 * must win over one they mentioned three turns ago.
 */
function latestCustomerText(messages: AgentMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== "user") continue;
    if (typeof message.content !== "string") continue;
    const text = message.content.trim();
    if (text && !text.startsWith("[system]")) return text;
  }
  return "";
}

function inferReason(text: string): RefundReason {
  const t = text.toLowerCase();
  const rules: Array<[RegExp, RefundReason]> = [
    [/\b(defect|faulty|broken|doesn'?t work|does not work|stopped working|dead pixel|dead panel|malfunction|not working)\b/, "defective"],
    [/\b(damaged|smashed|crushed|shattered|arrived broken|cracked)\b/, "damaged_in_transit"],
    [/\b(wrong item|wrong product|not what i ordered|sent the wrong|different item)\b/, "wrong_item"],
    [/\b(too small|too big|too tight|doesn'?t fit|does not fit|wrong size|size)\b/, "wrong_size"],
    [/\b(not as described|looks different|different from the photo|misleading)\b/, "not_as_described"],
    [/\b(late|never arrived|took too long|delayed)\b/, "late_delivery"],
    [/\b(changed my mind|don'?t need|do not need|no longer want|didn'?t need)\b/, "changed_mind"],
  ];
  for (const [pattern, reason] of rules) if (pattern.test(t)) return reason;
  return "other";
}

function findEmail(text: string): string | null {
  // The trailing [a-z]{2,} anchor stops the match swallowing the sentence's full
  // stop ("...@example.com. The item is faulty").
  return text.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-zA-Z]{2,}/)?.[0] ?? null;
}

function findId(text: string, prefix: string): string | null {
  const match = text.match(new RegExp(`${prefix}-\\d+`, "i"));
  return match ? match[0].toUpperCase() : null;
}

function toolTurn(
  name: string,
  input: Record<string, unknown>,
  reasoning: string,
  handlers: TurnHandlers,
): LlmTurn {
  handlers.onThinkingDelta?.(reasoning);
  return {
    content: [{ type: "tool_use", id: nextToolUseId(), name, input }],
    stopReason: "tool_use",
    thinking: reasoning,
    text: "",
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    model: "scripted-planner-v1",
  };
}

function textTurn(text: string, reasoning: string, handlers: TurnHandlers): LlmTurn {
  handlers.onThinkingDelta?.(reasoning);
  handlers.onTextDelta?.(text);
  return {
    content: [{ type: "text", text }],
    stopReason: "end_turn",
    thinking: reasoning,
    text,
    usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 },
    model: "scripted-planner-v1",
  };
}

function money(value: unknown): string {
  return typeof value === "number" ? `$${value.toFixed(2)}` : "$0.00";
}

export async function scriptedTurn(
  messages: AgentMessage[],
  handlers: TurnHandlers,
): Promise<LlmTurn> {
  const history = toolHistory(messages);
  const said = customerText(messages);
  const latest = latestCustomerText(messages) || said;
  const reason = inferReason(latest);

  const ok = (name: string) =>
    history.filter((c) => c.name === name && !c.isError && c.result?.ok === true);

  /* 1 — identify the customer (R11) --------------------------------- */
  const lookups = ok("lookup_customer");
  if (lookups.length === 0) {
    const failedLookups = history.filter((c) => c.name === "lookup_customer" && c.isError);
    const query =
      failedLookups.length >= 2
        ? null
        : findEmail(latest) ?? findId(latest, "CUST") ?? findEmail(said) ?? findId(said, "CUST");
    if (!query) {
      return textTurn(
        "Happy to help with that. Could you give me the email address you used at checkout, or your order number, so I can pull up the order?",
        "No customer identifier in the conversation yet. Policy R11 forbids discussing order details before identification, so I have to ask.",
        handlers,
      );
    }
    return toolTurn(
      "lookup_customer",
      { query },
      `Customer not identified yet. Looking up "${query}" in the CRM before touching any order (R11).`,
      handlers,
    );
  }

  const lookup = lookups[lookups.length - 1].result as {
    customer: { id: string; name: string };
    orders: Array<{ order_id: string; status: string; delivered_at: string | null }>;
  };
  const customerId = lookup.customer.id;

  /* 2 — pick and load the order -------------------------------------- */
  const mentionedOrder = findId(latest, "ORD") ?? findId(said, "ORD");
  const targetOrderId =
    mentionedOrder ??
    lookup.orders.find((o) => o.status === "delivered")?.order_id ??
    lookup.orders[0]?.order_id;

  if (!targetOrderId) {
    return textTurn(
      `I can see your account, ${lookup.customer.name.split(" ")[0]}, but there are no orders on it yet. Could you double-check the email address used at checkout?`,
      "Customer identified but has no orders on file.",
      handlers,
    );
  }

  const details = ok("get_order_details").find(
    (c) => String(c.input.order_id).toUpperCase() === targetOrderId,
  );
  if (!details) {
    return toolTurn(
      "get_order_details",
      { customer_id: customerId, order_id: targetOrderId },
      `Identified ${customerId}. Loading ${targetOrderId} to get the line items, categories and conditions the policy engine needs.`,
      handlers,
    );
  }

  const order = (details.result as {
    order: {
      order_id: string;
      items: Array<{ item_id: string; name: string; category: string }>;
    };
  }).order;

  /* 3 — pick the line item -------------------------------------------- */
  let item = order.items[0];
  if (order.items.length > 1) {
    const lowered = `${latest}\n${said}`.toLowerCase();
    const matched = order.items.find((i) =>
      i.name
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 3)
        .some((w) => lowered.includes(w)),
    );
    if (!matched) {
      return textTurn(
        `That order has ${order.items.length} items: ${order.items
          .map((i) => i.name)
          .join(", ")}. Which one would you like to return?`,
        "Order has multiple line items and the customer did not say which one. Refunds are per item (R12), so I need to disambiguate.",
        handlers,
      );
    }
    item = matched;
  }

  /* 4 — run the policy engine ------------------------------------------ */
  const eligibility = ok("check_refund_eligibility").find(
    (c) =>
      String(c.input.order_id).toUpperCase() === order.order_id &&
      String(c.input.item_id).toUpperCase() === item.item_id,
  );
  if (!eligibility) {
    const chosen: RefundReason = REFUND_REASONS.includes(reason) ? reason : "other";
    return toolTurn(
      "check_refund_eligibility",
      {
        customer_id: customerId,
        order_id: order.order_id,
        item_id: item.item_id,
        reason: chosen,
        quantity: 1,
      },
      `Have the item ("${item.name}", ${item.category}). Classified the stated reason as "${chosen}". The policy engine decides eligibility, not me — calling it now.`,
      handlers,
    );
  }

  const verdict = eligibility.result as {
    decision: string;
    total_refund_usd: number;
    refund_method: string;
    blocking_rules: string[];
    days_since_delivery: number | null;
    applicable_window_days: number;
  };
  const firstName = lookup.customer.name.split(" ")[0];

  /* 5 — act on the verdict ---------------------------------------------- */
  if (verdict.decision === "approve" || verdict.decision === "store_credit_only") {
    const method =
      verdict.decision === "approve" ? "original_payment_method" : "store_credit";
    const refundCalls = history.filter(
      (c) =>
        c.name === "issue_refund" &&
        String(c.input.order_id).toUpperCase() === order.order_id &&
        String(c.input.item_id).toUpperCase() === item.item_id,
    );
    const settled = refundCalls.find((c) => !c.isError && c.result?.ok === true);

    if (!settled) {
      const failed = refundCalls.filter((c) => c.isError);
      const retryable = failed.some((c) => c.result?.retryable === true);
      if (failed.length === 0 || (retryable && failed.length < 3)) {
        return toolTurn(
          "issue_refund",
          {
            customer_id: customerId,
            order_id: order.order_id,
            item_id: item.item_id,
            reason: String(eligibility.input.reason),
            quantity: 1,
            method,
          },
          failed.length === 0
            ? `Policy engine returned ${verdict.decision}. Settling ${money(verdict.total_refund_usd)} via ${method}.`
            : `Gateway returned a transient error on attempt ${failed.length}. The error is marked retryable, so retrying issue_refund with identical arguments.`,
          handlers,
        );
      }
      return toolTurn(
        "escalate_to_human",
        {
          customer_id: customerId,
          order_id: order.order_id,
          reason: `Payment gateway failed ${failed.length} times on an approved refund of ${money(verdict.total_refund_usd)}. Needs manual settlement.`,
          severity: "high",
          queue: "supervisor",
        },
        "Retries exhausted on a genuinely approved refund. Escalating rather than leaving the customer without an answer.",
        handlers,
      );
    }

    const refund = settled.result as { refund_id: string; gateway_attempts: number };
    const destination =
      method === "store_credit" ? "your NovaCart store credit" : "your original payment method";
    const creditNote =
      method === "store_credit"
        ? " That item was bought in the clearance sale, and clearance purchases are refunded as store credit rather than cash."
        : "";
    return textTurn(
      `Good news ${firstName} — I've approved the return of your ${item.name} and refunded ${money(verdict.total_refund_usd)} to ${destination}.${creditNote} Your reference is ${refund.refund_id}, and it should land within three to five business days.`,
      `Refund ${refund.refund_id} settled after ${refund.gateway_attempts} gateway attempt(s). Closing the loop with the customer.`,
      handlers,
    );
  }

  if (verdict.decision === "escalate") {
    const escalations = ok("escalate_to_human").filter(
      (c) => String(c.input.order_id ?? "").toUpperCase() === order.order_id,
    );
    if (escalations.length === 0) {
      return toolTurn(
        "escalate_to_human",
        {
          customer_id: customerId,
          order_id: order.order_id,
          reason: verdict.blocking_rules.join(" | "),
          severity: "high",
          queue: verdict.blocking_rules.some((r) => /R7/.test(r))
            ? "trust_and_safety"
            : "supervisor",
        },
        `Policy engine returned "escalate". I am not permitted to issue this refund — handing it to a human with the triggering rules attached.`,
        handlers,
      );
    }
    const ticket = escalations[0].result as { ticket_id: string; sla: string };
    return textTurn(
      `Thanks for your patience, ${firstName}. This one needs a quick review by one of our specialists before I can complete it, so I've passed it straight to them under reference ${ticket.ticket_id}. They'll come back to you within ${ticket.sla}.`,
      "Escalation ticket created. Telling the customer a human will follow up, without disclosing the internal risk signals that triggered it.",
      handlers,
    );
  }

  /* deny ---------------------------------------------------------------- */
  const plain = verdict.blocking_rules[0] ?? "the refund policy does not allow this return";
  let explanation = "this return falls outside what our policy allows";
  if (/R3/.test(plain)) explanation = `${item.name} is in a final-sale category, so it can't be refunded once the order is placed`;
  else if (/R1\b|R1\./.test(plain))
    explanation = `it was delivered ${verdict.days_since_delivery} days ago and the return window for that item is ${verdict.applicable_window_days} days`;
  else if (/R4/.test(plain))
    explanation = "the item has been opened, and for hygiene reasons that category can only be returned sealed";
  else if (/R2/.test(plain)) explanation = "that order has already been refunded";

  const tickets = ok("create_support_ticket").filter(
    (c) => String(c.input.order_id ?? "").toUpperCase() === order.order_id,
  );
  if (tickets.length === 0) {
    return toolTurn(
      "create_support_ticket",
      {
        customer_id: customerId,
        order_id: order.order_id,
        subject: `Refund denied - ${item.name}`,
        body: `Refund denied by policy engine. Blocking rules: ${verdict.blocking_rules.join(" | ")}. Customer offered the available alternative.`,
        severity: "normal",
      },
      `Policy engine returned "deny" (${verdict.blocking_rules.length} blocking rule(s)). Logging the denial for audit before explaining it to the customer.`,
      handlers,
    );
  }

  return textTurn(
    `I'm sorry ${firstName}, I'm not able to refund this one — ${explanation}. I've logged the details so nothing gets lost, and if the item is faulty I can arrange a warranty check instead, or put you through to a supervisor. Which would you prefer?`,
    "Denial explained in plain language with an alternative offered, as the tone requirements demand.",
    handlers,
  );
}
