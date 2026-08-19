/**
 * Tool surface exposed to the LLM.
 *
 * Design notes:
 *  - Read tools are cheap and side-effect free; write tools (`issue_refund`,
 *    `issue_store_credit`, `escalate_to_human`, `create_support_ticket`) mutate
 *    the CRM store.
 *  - Every write tool re-validates against the policy engine before acting. The
 *    model cannot talk the system into a refund the rules forbid — the worst it
 *    can do is get an `is_error` result back and have to explain itself.
 */
import {
  chargeGateway,
  findCustomer,
  findCustomerByFuzzyName,
  findItem,
  findOrder,
  policyText,
  recordRefund,
  recordTicket,
} from "./crm";
import type { ToolDefinition } from "./messages";
import { customerSafeReason, evaluateRefund, permittedAlternatives, POLICY } from "./policy";
import { REFUND_REASONS, type RefundReason } from "./types";

export interface ToolContext {
  runId: string;
  sessionId: string;
  step: number;
  /** Publish an extra trace event from inside a tool (gateway attempts, retries). */
  note: (input: {
    type: "retry" | "tool_error" | "decision" | "tool_result";
    label: string;
    detail?: string;
    data?: Record<string, unknown>;
    level?: "info" | "success" | "warn" | "error";
  }) => void;
}

export interface ToolOutcome {
  ok: boolean;
  /** Serialised back to the model as the tool_result content. */
  payload: Record<string, unknown>;
  /** Short human-readable line for the admin dashboard. */
  summary: string;
}

type Executor = (
  input: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<ToolOutcome> | ToolOutcome;

function str(input: Record<string, unknown>, key: string): string {
  const value = input[key];
  return typeof value === "string" ? value.trim() : "";
}

function num(input: Record<string, unknown>, key: string, fallback: number): number {
  const value = input[key];
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function fail(summary: string, payload: Record<string, unknown> = {}): ToolOutcome {
  return { ok: false, payload: { ok: false, error: summary, ...payload }, summary };
}

/* ------------------------------------------------------------------ */
/* Tool definitions (JSON schema sent to the model)                    */
/* ------------------------------------------------------------------ */

export const TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: "lookup_customer",
    description:
      "Look up a customer in the CRM by email address, customer ID, phone number or full name. " +
      "Returns the profile (loyalty tier, refund history, fraud signals, account flags) and a list of " +
      "the customer's order IDs with status and totals. This is always the first tool to call: policy " +
      "rule R11 forbids discussing order details or issuing a refund before the customer is identified.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Email, customer ID (e.g. CUST-001), phone number, or name to search for.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_order_details",
    description:
      "Fetch the full detail of one order: status, dates, shipping fee, payment method and every line " +
      "item with its category, price, quantity and condition. Requires the customer_id so ownership can " +
      "be verified (R11). Use this to find the item_id you need for an eligibility check.",
    input_schema: {
      type: "object",
      properties: {
        customer_id: { type: "string", description: "The identified customer, e.g. CUST-001." },
        order_id: { type: "string", description: "The order to fetch, e.g. ORD-1001." },
      },
      required: ["customer_id", "order_id"],
    },
  },
  {
    name: "search_policy",
    description:
      "Read the binding refund policy document (POL-REFUND-v4.2). Pass a rule code such as 'R4' to get " +
      "that clause verbatim, or a keyword such as 'electronics', 'hygiene', 'chargeback' to get the " +
      "matching sections. Call this when you need to quote or double-check a rule before explaining a " +
      "decision to the customer.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "A rule code (R1, R4, R7...) or a keyword. Use 'all' to retrieve the whole policy.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "check_refund_eligibility",
    description:
      "Run the deterministic policy engine against one line item. This is the ONLY authority on whether " +
      "a refund is allowed — never decide eligibility yourself. Returns a decision " +
      "(approve | store_credit_only | escalate | deny), the exact refund amount, and a pass/fail breakdown " +
      "of every rule that was evaluated so you can explain the outcome. Always call this before issuing a " +
      "refund or telling a customer whether they qualify.",
    input_schema: {
      type: "object",
      properties: {
        customer_id: { type: "string", description: "e.g. CUST-001" },
        order_id: { type: "string", description: "e.g. ORD-1001" },
        item_id: { type: "string", description: "Line item ID from get_order_details, e.g. ITM-1." },
        reason: {
          type: "string",
          enum: [...REFUND_REASONS],
          description:
            "The customer's stated reason, mapped to the closest option. 'defective', " +
            "'damaged_in_transit' and 'wrong_item' unlock the 90-day window and refund shipping, so only " +
            "use them when the customer actually described a fault.",
        },
        quantity: {
          type: "integer",
          description: "How many units of that line item are being returned. Defaults to 1.",
        },
      },
      required: ["customer_id", "order_id", "item_id", "reason"],
    },
  },
  {
    name: "issue_refund",
    description:
      "Move money: settle a refund through the payment gateway and write it to the CRM. The policy engine " +
      "is re-run server-side before anything is charged, so this call fails if the refund is not permitted. " +
      "May return a transient gateway error (is_error) — if the error says it is retryable, call this tool " +
      "again with identical arguments.",
    input_schema: {
      type: "object",
      properties: {
        customer_id: { type: "string" },
        order_id: { type: "string" },
        item_id: { type: "string" },
        reason: { type: "string", enum: [...REFUND_REASONS] },
        quantity: { type: "integer", description: "Units being refunded. Defaults to 1." },
        method: {
          type: "string",
          enum: ["original_payment_method", "store_credit"],
          description:
            "Must match the refund_method returned by check_refund_eligibility. Sale/clearance items are store_credit only (R5).",
        },
      },
      required: ["customer_id", "order_id", "item_id", "reason", "method"],
    },
  },
  {
    name: "escalate_to_human",
    description:
      "Hand the case to a human supervisor. Use this whenever check_refund_eligibility returns 'escalate' " +
      "(undelivered order, refund velocity limit, fraud signals, chargebacks, account under review, or a " +
      "refund above the $500 auto-approval ceiling), or when the customer asks for a human.",
    input_schema: {
      type: "object",
      properties: {
        customer_id: { type: "string" },
        order_id: { type: "string", description: "Optional order this escalation relates to." },
        reason: {
          type: "string",
          description: "Why a human is needed. Cite the policy rule code(s) that triggered the escalation.",
        },
        severity: { type: "string", enum: ["low", "normal", "high", "critical"] },
        queue: {
          type: "string",
          enum: ["supervisor", "trust_and_safety"],
          description: "Use trust_and_safety for fraud, chargeback or under-review accounts; supervisor otherwise.",
        },
      },
      required: ["customer_id", "reason", "severity", "queue"],
    },
  },
  {
    name: "create_support_ticket",
    description:
      "Log a follow-up ticket for anything that is not a refund — warranty repair, replacement shipment, " +
      "address change, or a record of a denial the customer disputed. Does not move money.",
    input_schema: {
      type: "object",
      properties: {
        customer_id: { type: "string" },
        order_id: { type: "string" },
        subject: { type: "string" },
        body: { type: "string", description: "What happened and what the next human should do." },
        severity: { type: "string", enum: ["low", "normal", "high", "critical"] },
      },
      required: ["customer_id", "subject", "body"],
    },
  },
];

/* ------------------------------------------------------------------ */
/* Executors                                                           */
/* ------------------------------------------------------------------ */

const executors: Record<string, Executor> = {
  lookup_customer(input) {
    const query = str(input, "query");
    if (!query) return fail("lookup_customer requires a non-empty 'query'.");

    let customer = findCustomer(query);
    if (!customer) {
      const matches = findCustomerByFuzzyName(query);
      if (matches.length === 1) customer = matches[0];
      else if (matches.length > 1) {
        return fail(
          `Ambiguous: ${matches.length} customers match "${query}". Ask the customer for their email address or order ID.`,
          { candidates: matches.map((c) => ({ id: c.id, name: c.name, email: c.email })) },
        );
      }
    }
    if (!customer) {
      return fail(
        `No customer found for "${query}". Ask the customer to confirm the email address used at checkout, or an order ID.`,
      );
    }

    return {
      ok: true,
      summary: `Identified ${customer.name} (${customer.id}, ${customer.tier}) — ${customer.orders.length} order(s) on file.`,
      payload: {
        ok: true,
        customer: {
          id: customer.id,
          name: customer.name,
          email: customer.email,
          phone: customer.phone,
          tier: customer.tier,
          customer_since: customer.joinedAt.slice(0, 10),
          lifetime_value_usd: customer.lifetimeValueUsd,
          refunds_last_12_months: customer.refundsLast12Months,
          chargebacks: customer.chargebacks,
          fraud_risk_score: customer.fraudRiskScore,
          account_flag: customer.accountFlag,
          crm_notes: customer.notes,
        },
        orders: customer.orders.map((o) => ({
          order_id: o.id,
          status: o.status,
          placed_at: o.placedAt.slice(0, 10),
          delivered_at: o.deliveredAt ? o.deliveredAt.slice(0, 10) : null,
          days_since_delivery: o.deliveredDaysAgo,
          order_total_usd:
            Math.round(
              (o.items.reduce((sum, i) => sum + i.unitPriceUsd * i.quantity, 0) +
                o.shippingFeeUsd) *
                100,
            ) / 100,
          item_count: o.items.length,
        })),
      },
    };
  },

  get_order_details(input) {
    const customerId = str(input, "customer_id");
    const orderId = str(input, "order_id");
    if (!customerId || !orderId)
      return fail("get_order_details requires both 'customer_id' and 'order_id'.");

    const found = findOrder(orderId);
    if (!found) return fail(`Order "${orderId}" does not exist in the CRM.`);

    if (found.customer.id.toLowerCase() !== customerId.toLowerCase()) {
      return fail(
        `Policy R11 violation blocked: order ${found.order.id} does not belong to ${customerId}. Do not disclose details of another customer's order.`,
      );
    }

    const { order } = found;
    return {
      ok: true,
      summary: `Order ${order.id} — ${order.status}, ${order.items.length} item(s).`,
      payload: {
        ok: true,
        order: {
          order_id: order.id,
          status: order.status,
          placed_at: order.placedAt.slice(0, 10),
          delivered_at: order.deliveredAt ? order.deliveredAt.slice(0, 10) : null,
          days_since_delivery: order.deliveredDaysAgo,
          currency: order.currency,
          shipping_fee_usd: order.shippingFeeUsd,
          payment_method: `${order.paymentMethod.type} ****${order.paymentMethod.last4}`,
          payment_method_valid: order.paymentMethod.valid,
          items: order.items.map((i) => ({
            item_id: i.id,
            name: i.name,
            category: i.category,
            unit_price_usd: i.unitPriceUsd,
            quantity: i.quantity,
            condition: i.condition,
            sale_item: i.saleItem,
            defect_reported: Boolean(i.defectReported),
          })),
        },
      },
    };
  },

  search_policy(input) {
    const query = str(input, "query");
    const text = policyText();
    if (!query) return fail("search_policy requires a 'query'.");

    if (query.toLowerCase() === "all") {
      return {
        ok: true,
        summary: "Returned the full refund policy document.",
        payload: { ok: true, query, policy: text },
      };
    }

    const sections = text.split(/\n(?=## )/g);
    const q = query.toLowerCase();
    const matches = sections.filter((s) => s.toLowerCase().includes(q));

    if (matches.length === 0) {
      return {
        ok: true,
        summary: `No policy section matched "${query}".`,
        payload: {
          ok: true,
          query,
          matches: 0,
          note: "Nothing in POL-REFUND-v4.2 matches that term. If the policy is silent on it, no exception exists — escalate instead of inventing one.",
          available_sections: sections
            .map((s) => s.split("\n")[0].replace(/^#+\s*/, ""))
            .filter(Boolean),
        },
      };
    }

    return {
      ok: true,
      summary: `Matched ${matches.length} policy section(s) for "${query}".`,
      payload: { ok: true, query, matches: matches.length, excerpt: matches.join("\n\n") },
    };
  },

  check_refund_eligibility(input, ctx) {
    const customerId = str(input, "customer_id");
    const orderId = str(input, "order_id");
    const itemId = str(input, "item_id");
    const reason = str(input, "reason") as RefundReason;
    const quantity = num(input, "quantity", 1);

    if (!REFUND_REASONS.includes(reason)) {
      return fail(
        `"${reason}" is not a valid reason. Choose one of: ${REFUND_REASONS.join(", ")}.`,
      );
    }

    const customer = findCustomer(customerId);
    if (!customer) return fail(`Unknown customer "${customerId}". Call lookup_customer first.`);

    const found = findOrder(orderId);
    if (!found) return fail(`Order "${orderId}" does not exist.`);
    if (found.customer.id !== customer.id)
      return fail(`Policy R11 violation blocked: order ${orderId} does not belong to ${customer.id}.`);

    const item = findItem(found.order, itemId);
    if (!item)
      return fail(
        `Item "${itemId}" is not on order ${orderId}. Valid item IDs: ${found.order.items.map((i) => i.id).join(", ")}.`,
      );

    const result = evaluateRefund({ customer, order: found.order, item, reason, quantity });

    ctx.note({
      type: "decision",
      label: `Policy engine: ${result.decision.toUpperCase()}`,
      detail: result.summary,
      data: {
        decision: result.decision,
        total_usd: result.totalRefundUsd,
        blocking_rules: result.blockingRules,
        checks: result.checks,
      },
      level:
        result.decision === "approve"
          ? "success"
          : result.decision === "deny"
            ? "error"
            : "warn",
    });

    return {
      ok: true,
      summary: result.summary,
      payload: {
        ok: true,
        decision: result.decision,
        summary: result.summary,
        refund_method: result.refundMethod,
        item_refund_usd: result.itemRefundUsd,
        shipping_refund_usd: result.shippingRefundUsd,
        total_refund_usd: result.totalRefundUsd,
        currency: result.currency,
        applicable_window_days: result.windowDays,
        days_since_delivery: result.daysSinceDelivery,
        blocking_rules: result.blockingRules,
        // Only the rules that did not pass are returned to the model — they are what
        // it needs to explain the outcome. The full breakdown of every check is on
        // the trace event above, where the admin dashboard renders it, so nothing is
        // lost for auditing and the prompt stays small.
        checks_not_passed: result.checks
          .filter((c) => c.status === "fail" || c.status === "warn")
          .map((c) => ({ rule: c.code, status: c.status, detail: c.detail })),
        checks_passed: result.checks.filter((c) => c.status === "pass").length,
        // The ONLY remedies the agent may offer for this verdict.
        permitted_alternatives: permittedAlternatives(result.decision, result.checks, item),
        // How much of the "why" may be said out loud. Some rules are safe to quote,
        // others must not even be hinted at.
        how_to_explain_to_customer: customerSafeReason(
          result.decision,
          result.checks,
          result.totalRefundUsd,
        ),
        next_step:
          result.decision === "approve"
            ? "Call issue_refund with method='original_payment_method'."
            : result.decision === "store_credit_only"
              ? "Call issue_refund with method='store_credit'."
              : result.decision === "escalate"
                ? "Call escalate_to_human. Do NOT call issue_refund."
                : "Do NOT call issue_refund. Explain the blocking rule to the customer and offer the best alternative.",
      },
    };
  },

  issue_refund(input, ctx) {
    const customerId = str(input, "customer_id");
    const orderId = str(input, "order_id");
    const itemId = str(input, "item_id");
    const reason = str(input, "reason") as RefundReason;
    const method = str(input, "method");
    const quantity = num(input, "quantity", 1);

    const customer = findCustomer(customerId);
    if (!customer) return fail(`Unknown customer "${customerId}".`);
    const found = findOrder(orderId);
    if (!found) return fail(`Order "${orderId}" does not exist.`);
    if (found.customer.id !== customer.id)
      return fail(`Policy R11 violation blocked: order ${orderId} does not belong to ${customer.id}.`);
    const item = findItem(found.order, itemId);
    if (!item) return fail(`Item "${itemId}" is not on order ${orderId}.`);
    if (!REFUND_REASONS.includes(reason)) return fail(`Invalid reason "${reason}".`);

    /* Guardrail: the policy engine is authoritative and runs again here. */
    const verdict = evaluateRefund({ customer, order: found.order, item, reason, quantity });

    if (verdict.decision === "deny" || verdict.decision === "escalate") {
      ctx.note({
        type: "tool_error",
        label: "Guardrail blocked issue_refund",
        detail: `Server-side re-validation returned "${verdict.decision}". No funds were moved.`,
        data: { blocking_rules: verdict.blockingRules },
        level: "error",
      });
      return fail(
        `GUARDRAIL: refund refused. Server-side re-validation of this refund returned "${verdict.decision}", not "approve". No money was moved. Blocking rules: ${verdict.blockingRules.join(" | ")}`,
        { decision: verdict.decision, blocking_rules: verdict.blockingRules },
      );
    }

    if (verdict.decision === "store_credit_only" && method !== "store_credit") {
      return fail(
        `GUARDRAIL: this item is store-credit only under R5. Re-call issue_refund with method='store_credit'.`,
        { required_method: "store_credit" },
      );
    }

    if (method !== "original_payment_method" && method !== "store_credit") {
      return fail(`Invalid method "${method}".`);
    }

    if (method === "original_payment_method" && !found.order.paymentMethod.valid) {
      return fail(
        "GUARDRAIL: the original payment method is no longer valid (R10). Use method='store_credit'.",
      );
    }

    const charge = chargeGateway(found.order.id, verdict.totalRefundUsd);
    if (!charge.ok) {
      ctx.note({
        type: "retry",
        label: `Payment gateway failed (attempt ${charge.attempts})`,
        detail: charge.error,
        data: { retryable: charge.retryable, attempt: charge.attempts },
        level: "warn",
      });
      return fail(
        `${charge.error} This was attempt ${charge.attempts}. ${
          charge.retryable ? "Retry issue_refund with identical arguments." : "Do not retry; escalate instead."
        }`,
        { retryable: charge.retryable, attempt: charge.attempts },
      );
    }

    const record = recordRefund({
      customerId: customer.id,
      orderId: found.order.id,
      itemId: item.id,
      amountUsd: verdict.totalRefundUsd,
      method: method as "original_payment_method" | "store_credit",
      reason,
      gatewayReference: charge.reference,
      attempts: charge.attempts,
    });

    ctx.note({
      type: "decision",
      label: `Refund settled: $${verdict.totalRefundUsd.toFixed(2)}`,
      detail: `${record.id} → ${method} (${charge.reference}), gateway attempts: ${charge.attempts}`,
      data: { refund: record },
      level: "success",
    });

    return {
      ok: true,
      summary: `Refunded $${verdict.totalRefundUsd.toFixed(2)} to ${method} (${record.id}).`,
      payload: {
        ok: true,
        refund_id: record.id,
        amount_usd: verdict.totalRefundUsd,
        currency: verdict.currency,
        method,
        item_refund_usd: verdict.itemRefundUsd,
        shipping_refund_usd: verdict.shippingRefundUsd,
        gateway_reference: charge.reference,
        gateway_attempts: charge.attempts,
        destination:
          method === "store_credit"
            ? "NovaCart store credit balance"
            : `${found.order.paymentMethod.type} ****${found.order.paymentMethod.last4}`,
        expected_settlement: "3-5 business days",
      },
    };
  },

  escalate_to_human(input, ctx) {
    const customerId = str(input, "customer_id");
    const customer = findCustomer(customerId);
    if (!customer) return fail(`Unknown customer "${customerId}".`);

    const orderId = str(input, "order_id") || null;
    const reason = str(input, "reason");
    if (!reason) return fail("escalate_to_human requires a 'reason' citing the policy rule(s).");
    const severity = (str(input, "severity") || "normal") as "low" | "normal" | "high" | "critical";
    const queue = (str(input, "queue") || "supervisor") as "supervisor" | "trust_and_safety";

    const ticket = recordTicket({
      customerId: customer.id,
      orderId,
      subject: `Escalation: ${customer.name} (${customer.id})`,
      body: reason,
      severity,
      queue,
    });

    ctx.note({
      type: "decision",
      label: `Escalated to ${queue}`,
      detail: `${ticket.id} (${severity}) — ${reason}`,
      data: { ticket },
      level: "warn",
    });

    return {
      ok: true,
      summary: `Escalated to ${queue} as ${ticket.id} (${severity}).`,
      payload: {
        ok: true,
        ticket_id: ticket.id,
        queue,
        severity,
        sla: queue === "trust_and_safety" ? "4 business hours" : "24 business hours",
        note:
          queue === "trust_and_safety"
            ? "Tell the customer only that the request needs an additional review and give them the ticket ID. Do NOT say or imply why it was escalated — no mention of risk, fraud, flags or their account history."
            : "Tell the customer a colleague will follow up, and give them the ticket ID. Do not promise an outcome.",
      },
    };
  },

  create_support_ticket(input, ctx) {
    const customerId = str(input, "customer_id");
    const customer = findCustomer(customerId);
    if (!customer) return fail(`Unknown customer "${customerId}".`);

    const subject = str(input, "subject");
    const body = str(input, "body");
    if (!subject || !body) return fail("create_support_ticket requires 'subject' and 'body'.");

    const ticket = recordTicket({
      customerId: customer.id,
      orderId: str(input, "order_id") || null,
      subject,
      body,
      severity: (str(input, "severity") || "normal") as "low" | "normal" | "high" | "critical",
      queue: "general",
    });

    ctx.note({
      type: "tool_result",
      label: `Ticket ${ticket.id} created`,
      detail: subject,
      data: { ticket },
      level: "info",
    });

    return {
      ok: true,
      summary: `Created ticket ${ticket.id}: ${subject}`,
      payload: { ok: true, ticket_id: ticket.id, queue: "general", sla: "2 business days" },
    };
  },
};

export const TOOL_NAMES = Object.keys(executors);

export async function runTool(
  name: string,
  input: Record<string, unknown>,
  ctx: ToolContext,
): Promise<ToolOutcome> {
  const executor = executors[name];
  if (!executor) {
    return fail(`Unknown tool "${name}". Available tools: ${TOOL_NAMES.join(", ")}.`);
  }
  try {
    return await executor(input, ctx);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return fail(`Tool "${name}" threw an unexpected error: ${message}`);
  }
}

export { POLICY };
