/**
 * Deterministic refund policy engine (POL-REFUND-v4.2).
 *
 * This is the source of truth for every refund decision. The LLM decides *what to
 * ask* and *how to explain it*, but it never decides eligibility on its own: the
 * `check_refund_eligibility` tool runs this engine, and `issue_refund` re-runs it
 * server-side before moving any money. A hallucinated approval therefore cannot
 * result in a refund.
 */
import { FAULT_REASONS, type Customer, type EligibilityResult, type Order, type OrderItem, type RefundDecision, type RefundReason, type RuleCheck, type Tier } from "./types";

export const POLICY = {
  standardWindowDays: 30,
  electronicsWindowDays: 15,
  faultWindowDays: 90,
  tierGraceDays: { standard: 0, gold: 7, platinum: 15 } as Record<Tier, number>,
  nonReturnableCategories: ["digital", "gift_card", "perishable"],
  hygieneCategories: ["beauty", "intimates", "earbuds"],
  maxRefundsPer12Months: 3,
  fraudScoreEscalationThreshold: 70,
  highValueApprovalThresholdUsd: 500,
} as const;

const SEVERITY: Record<RefundDecision, number> = {
  approve: 0,
  store_credit_only: 1,
  escalate: 2,
  deny: 3,
};

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Applicable return window in days, given category, tier and stated reason. */
export function windowDaysFor(
  item: OrderItem,
  tier: Tier,
  reason: RefundReason,
): { days: number; explanation: string } {
  if (FAULT_REASONS.includes(reason)) {
    return {
      days: POLICY.faultWindowDays,
      explanation: `R1.c: reason "${reason}" extends the window to ${POLICY.faultWindowDays} days (tier grace does not stack).`,
    };
  }
  const base =
    item.category === "electronics"
      ? POLICY.electronicsWindowDays
      : POLICY.standardWindowDays;
  const grace = POLICY.tierGraceDays[tier];
  const baseRule = item.category === "electronics" ? "R1.a" : "R1";
  return {
    days: base + grace,
    explanation:
      grace > 0
        ? `${baseRule}: ${base}-day base window + R1.b ${tier} grace of ${grace} days = ${base + grace} days.`
        : `${baseRule}: ${base}-day base window, no tier grace for ${tier}.`,
  };
}

/**
 * What the agent is allowed to offer the customer once the verdict is known.
 *
 * A denial still needs a next step, but "be helpful" is exactly the instruction
 * that makes a model invent goodwill gestures the business has not authorised.
 * So the alternatives are derived from the rules that fired, and the agent is
 * told to offer nothing outside this list.
 */
export function permittedAlternatives(
  decision: RefundDecision,
  checks: RuleCheck[],
  item: OrderItem,
): string[] {
  const failed = new Set(
    checks.filter((c) => c.status === "fail").map((c) => c.code.split(".")[0]),
  );

  if (decision === "approve") return ["Refund to the original payment method."];
  if (decision === "store_credit_only") {
    return ["Store credit for the item value (R5). A cash refund is not available."];
  }
  if (decision === "escalate") {
    return [
      "Tell the customer a human supervisor will review it and give them the ticket ID.",
      "Do not promise any specific outcome — the supervisor decides.",
    ];
  }

  const options: string[] = [];
  if (failed.has("R1")) {
    options.push("A warranty repair or manufacturer claim, if the item is faulty.");
  }
  if (failed.has("R4") && item.condition !== "unopened") {
    options.push("A replacement or refund IF the customer reports the item is defective.");
  }
  if (failed.has("R3")) {
    options.push(
      item.category === "gift_card"
        ? "Transferring the gift card to someone else — the balance does not expire."
        : "Nothing further: this category is final sale, so be clear and apologetic.",
    );
  }
  if (failed.has("R2")) {
    options.push("Confirming the details of the refund that was already issued.");
  }
  options.push("Escalating to a human supervisor if the customer is unhappy with the outcome.");
  return options;
}

/**
 * The reason the agent is allowed to give the customer.
 *
 * Some rules are safe to quote ("refunds over $500 need a manager"); others must
 * never be hinted at. Telling a flagged account that it is flagged tips off the
 * exact person the rule exists to catch, so R6/R7 get a deliberately incurious
 * phrasing and an explicit do-not-say list. Left to its own judgment a model will
 * happily explain "because of a risk-related flag on your account" — observed on
 * a live run, which is why this is computed rather than prompted.
 */
export function customerSafeReason(
  decision: RefundDecision,
  checks: RuleCheck[],
  totalRefundUsd: number,
): string {
  const failed = new Set(checks.filter((c) => c.status === "fail").map((c) => c.code));
  const sensitive = ["R6", "R7.a", "R7.b", "R7.c"];

  if (sensitive.some((code) => failed.has(code))) {
    return (
      "Say ONLY that this request needs an additional review before it can be completed, " +
      "and that a colleague will follow up with the ticket ID. Do NOT say or imply why. " +
      "Never mention risk, fraud, flags, reviews of their account, chargebacks, their refund " +
      "history, or how many refunds they have had."
    );
  }

  if (failed.has("R8")) {
    return `You may say plainly that refunds above $${POLICY.highValueApprovalThresholdUsd} need a manager's approval, and that this one is $${totalRefundUsd.toFixed(2)}.`;
  }

  if (failed.has("R2") && decision === "escalate") {
    return "You may say plainly that the order is still on its way, so it has to be cancelled or returned to sender rather than refunded, and a colleague will arrange that.";
  }

  if (decision === "escalate") {
    return "Say that a colleague needs to review this one, and give the ticket ID. Do not promise an outcome.";
  }

  return "Explain the blocking rule in plain language, without quoting rule codes.";
}

export interface EvaluateInput {
  customer: Customer;
  order: Order;
  item: OrderItem;
  reason: RefundReason;
  quantity: number;
}

export function evaluateRefund(input: EvaluateInput): EligibilityResult {
  const { customer, order, item, reason } = input;
  const quantity = Math.max(1, Math.min(input.quantity || 1, item.quantity));
  const checks: RuleCheck[] = [];

  const isFaultReason = FAULT_REASONS.includes(reason);
  const daysSinceDelivery =
    order.deliveredDaysAgo === null ? null : order.deliveredDaysAgo;
  const { days: windowDays, explanation: windowExplanation } = windowDaysFor(
    item,
    customer.tier,
    reason,
  );

  /* R11 — identity / ownership -------------------------------------- */
  const owns = customer.orders.some((o) => o.id === order.id);
  checks.push({
    code: "R11",
    title: "Identity & order ownership",
    status: owns ? "pass" : "fail",
    detail: owns
      ? `Order ${order.id} belongs to ${customer.id} (${customer.email}).`
      : `Order ${order.id} does NOT belong to ${customer.id}. Refusing to act on another customer's order.`,
    forces: owns ? undefined : "deny",
  });

  /* R2 — order state ------------------------------------------------- */
  if (order.status === "delivered") {
    checks.push({
      code: "R2",
      title: "Order delivered",
      status: "pass",
      detail: `Order status is "delivered" (delivered ${daysSinceDelivery} days ago).`,
    });
  } else if (order.status === "refunded" || order.status === "returned") {
    checks.push({
      code: "R2",
      title: "Order already refunded/returned",
      status: "fail",
      detail: `Order status is "${order.status}" — it has already been refunded or returned and cannot be refunded again.`,
      forces: "deny",
    });
  } else if (order.status === "cancelled") {
    checks.push({
      code: "R2",
      title: "Order cancelled",
      status: "fail",
      detail: "Order was cancelled and never charged, so there is nothing to refund.",
      forces: "deny",
    });
  } else {
    checks.push({
      code: "R2",
      title: "Order not yet delivered",
      status: "fail",
      detail: `Order status is "${order.status}". Undelivered orders must be cancelled or returned to sender by a human agent, not refunded.`,
      forces: "escalate",
    });
  }

  /* R3 — non-returnable categories ----------------------------------- */
  const nonReturnable = (POLICY.nonReturnableCategories as readonly string[]).includes(
    item.category,
  );
  checks.push({
    code: "R3",
    title: "Returnable category",
    status: nonReturnable ? "fail" : "pass",
    detail: nonReturnable
      ? `Category "${item.category}" is final sale under R3 and can never be refunded.`
      : `Category "${item.category}" is not on the non-returnable list.`,
    forces: nonReturnable ? "deny" : undefined,
  });

  /* R1 — return window ----------------------------------------------- */
  if (daysSinceDelivery === null) {
    checks.push({
      code: "R1",
      title: "Return window",
      status: "not_applicable",
      detail: "No delivery date on file — the return window has not started.",
    });
  } else {
    const inWindow = daysSinceDelivery <= windowDays;
    checks.push({
      code: "R1",
      title: "Return window",
      status: inWindow ? "pass" : "fail",
      detail: `${windowExplanation} Delivered ${daysSinceDelivery} days ago → ${
        inWindow
          ? `within the ${windowDays}-day window`
          : `${daysSinceDelivery - windowDays} day(s) past the ${windowDays}-day window`
      }.`,
      forces: inWindow ? undefined : "deny",
    });
  }

  /* R4 — hygiene-restricted categories -------------------------------- */
  const hygiene = (POLICY.hygieneCategories as readonly string[]).includes(item.category);
  if (!hygiene) {
    checks.push({
      code: "R4",
      title: "Hygiene restriction",
      status: "not_applicable",
      detail: `Category "${item.category}" is not hygiene-restricted.`,
    });
  } else if (item.condition === "unopened") {
    checks.push({
      code: "R4",
      title: "Hygiene restriction",
      status: "pass",
      detail: `Hygiene-restricted category "${item.category}", but the item is unopened.`,
    });
  } else if (reason === "defective") {
    checks.push({
      code: "R4",
      title: "Hygiene restriction",
      status: "pass",
      detail: `Item is ${item.condition}, but R4 allows a refund on a hygiene-restricted item when the reason is "defective".`,
    });
  } else {
    checks.push({
      code: "R4",
      title: "Hygiene restriction",
      status: "fail",
      detail: `Hygiene-restricted category "${item.category}" with condition "${item.condition}" and reason "${reason}" — R4 forbids a refund.`,
      forces: "deny",
    });
  }

  /* R5 — sale / clearance items --------------------------------------- */
  if (!item.saleItem) {
    checks.push({
      code: "R5",
      title: "Sale item restriction",
      status: "not_applicable",
      detail: "Item was not purchased on sale or clearance.",
    });
  } else if (isFaultReason) {
    checks.push({
      code: "R5",
      title: "Sale item restriction",
      status: "pass",
      detail: `Sale item, but reason "${reason}" overrides the store-credit restriction.`,
    });
  } else {
    checks.push({
      code: "R5",
      title: "Sale item restriction",
      status: "fail",
      detail: "Clearance/sale item — R5 permits store credit only, not a cash refund.",
      forces: "store_credit_only",
    });
  }

  /* R6 — refund velocity ---------------------------------------------- */
  const overVelocity = customer.refundsLast12Months >= POLICY.maxRefundsPer12Months;
  checks.push({
    code: "R6",
    title: "Refund velocity (max 3 / 12 months)",
    status: overVelocity ? "fail" : "pass",
    detail: `${customer.refundsLast12Months} refund(s) in the last 12 months (limit ${POLICY.maxRefundsPer12Months}).${
      overVelocity ? " A human supervisor must approve any further refund." : ""
    }`,
    forces: overVelocity ? "escalate" : undefined,
  });

  /* R7 — fraud & trust signals ---------------------------------------- */
  const highFraud = customer.fraudRiskScore >= POLICY.fraudScoreEscalationThreshold;
  checks.push({
    code: "R7.a",
    title: "Fraud risk score",
    status: highFraud ? "fail" : "pass",
    detail: `Fraud risk score ${customer.fraudRiskScore}/100 (escalation threshold ${POLICY.fraudScoreEscalationThreshold}).${
      highFraud ? " The agent may not issue a refund on this account." : ""
    }`,
    forces: highFraud ? "escalate" : undefined,
  });

  const hasChargebacks = customer.chargebacks > 0;
  checks.push({
    code: "R7.b",
    title: "Chargeback history",
    status: hasChargebacks ? "fail" : "pass",
    detail: `${customer.chargebacks} chargeback(s) on file.${
      hasChargebacks ? " R7 requires human review before any refund." : ""
    }`,
    forces: hasChargebacks ? "escalate" : undefined,
  });

  const underReview = customer.accountFlag === "under_review";
  checks.push({
    code: "R7.c",
    title: "Account flag",
    status: underReview ? "fail" : "pass",
    detail: underReview
      ? "Account is flagged \"under_review\" by Trust & Safety — escalation is mandatory."
      : "Account carries no Trust & Safety flag.",
    forces: underReview ? "escalate" : undefined,
  });

  /* Amounts ------------------------------------------------------------ */
  const itemRefundUsd = round2(item.unitPriceUsd * quantity);
  const shippingRefundable = isFaultReason && order.shippingFeeUsd > 0;
  const shippingRefundUsd = shippingRefundable ? round2(order.shippingFeeUsd) : 0;
  const totalRefundUsd = round2(itemRefundUsd + shippingRefundUsd);

  checks.push({
    code: "R9",
    title: "Shipping fee",
    status: order.shippingFeeUsd === 0 ? "not_applicable" : shippingRefundable ? "pass" : "warn",
    detail:
      order.shippingFeeUsd === 0
        ? "No shipping fee was charged on this order."
        : shippingRefundable
          ? `Shipping fee $${order.shippingFeeUsd.toFixed(2)} is refundable because the reason is "${reason}".`
          : `Shipping fee $${order.shippingFeeUsd.toFixed(2)} is non-refundable for reason "${reason}".`,
  });

  /* R8 — high value ----------------------------------------------------- */
  const highValue = totalRefundUsd > POLICY.highValueApprovalThresholdUsd;
  checks.push({
    code: "R8",
    title: "High-value approval",
    status: highValue ? "fail" : "pass",
    detail: `Refund total $${totalRefundUsd.toFixed(2)} vs. $${POLICY.highValueApprovalThresholdUsd.toFixed(2)} auto-approval ceiling.${
      highValue ? " A human must approve this amount." : ""
    }`,
    forces: highValue ? "escalate" : undefined,
  });

  /* R10 — refund method -------------------------------------------------- */
  const paymentValid = order.paymentMethod.valid;
  checks.push({
    code: "R10",
    title: "Refund method",
    status: paymentValid ? "pass" : "warn",
    detail: paymentValid
      ? `Original payment method on file: ${order.paymentMethod.type} ending ${order.paymentMethod.last4}.`
      : "Original payment method is no longer valid — store credit must be used instead.",
  });

  /* Resolve the decision ------------------------------------------------- */
  let decision: RefundDecision = "approve";
  const blockingRules: string[] = [];
  for (const check of checks) {
    if (!check.forces) continue;
    if (SEVERITY[check.forces] > SEVERITY[decision]) decision = check.forces;
    blockingRules.push(`${check.code} — ${check.detail}`);
  }
  if (decision === "approve" && !paymentValid) decision = "store_credit_only";

  const refundMethod: EligibilityResult["refundMethod"] =
    decision === "approve"
      ? "original_payment_method"
      : decision === "store_credit_only"
        ? "store_credit"
        : "none";

  const summaries: Record<RefundDecision, string> = {
    approve: `APPROVE — refund $${totalRefundUsd.toFixed(2)} for ${quantity}x "${item.name}" to the original payment method (${order.paymentMethod.type} ****${order.paymentMethod.last4}). All ${checks.length} policy checks cleared.`,
    store_credit_only: `STORE CREDIT ONLY — issue $${totalRefundUsd.toFixed(2)} of store credit for ${quantity}x "${item.name}". A cash refund is not permitted.`,
    escalate: `ESCALATE — the agent may not decide this refund. ${blockingRules.length} rule(s) require a human supervisor.`,
    deny: `DENY — the refund is not permitted by policy. ${blockingRules.length} rule(s) block it.`,
  };

  return {
    decision,
    customerId: customer.id,
    orderId: order.id,
    itemId: item.id,
    itemName: item.name,
    reason,
    quantity,
    itemRefundUsd,
    shippingRefundUsd,
    totalRefundUsd,
    currency: order.currency,
    refundMethod,
    windowDays,
    daysSinceDelivery,
    checks,
    blockingRules,
    summary: summaries[decision],
  };
}
