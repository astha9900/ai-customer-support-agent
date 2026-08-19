/** Shared domain types for the CRM, the policy engine and the agent runtime. */

export type Tier = "standard" | "gold" | "platinum";

export type OrderStatus =
  | "processing"
  | "shipped"
  | "delivered"
  | "cancelled"
  | "returned"
  | "refunded";

export type ItemCondition = "unopened" | "opened" | "used";

export type AccountFlag = "none" | "under_review";

/** Reasons the agent is allowed to pass to the policy engine. */
export const REFUND_REASONS = [
  "changed_mind",
  "wrong_size",
  "not_as_described",
  "defective",
  "damaged_in_transit",
  "wrong_item",
  "late_delivery",
  "other",
] as const;

export type RefundReason = (typeof REFUND_REASONS)[number];

/** Reasons that unlock the extended 90-day window (R1.c) and shipping refunds (R9). */
export const FAULT_REASONS: RefundReason[] = [
  "defective",
  "damaged_in_transit",
  "wrong_item",
];

export interface OrderItem {
  id: string;
  name: string;
  category: string;
  unitPriceUsd: number;
  quantity: number;
  condition: ItemCondition;
  saleItem: boolean;
  defectReported?: boolean;
}

export interface PaymentMethod {
  type: string;
  last4: string;
  valid: boolean;
}

export interface Order {
  id: string;
  placedDaysAgo: number;
  deliveredDaysAgo: number | null;
  status: OrderStatus;
  paymentMethod: PaymentMethod;
  shippingFeeUsd: number;
  currency: string;
  gatewayFlaky: boolean;
  items: OrderItem[];
  /** Derived at load time. */
  placedAt: string;
  deliveredAt: string | null;
}

export interface Customer {
  id: string;
  name: string;
  email: string;
  phone: string;
  tier: Tier;
  joinedDaysAgo: number;
  lifetimeValueUsd: number;
  refundsLast12Months: number;
  chargebacks: number;
  fraudRiskScore: number;
  accountFlag: AccountFlag;
  notes: string;
  orders: Order[];
  /** Derived at load time. */
  joinedAt: string;
}

/** One evaluated policy rule. */
export interface RuleCheck {
  code: string;
  title: string;
  status: "pass" | "fail" | "warn" | "not_applicable";
  detail: string;
  /** Outcome this check forces when it does not pass. */
  forces?: RefundDecision;
}

export type RefundDecision =
  | "approve"
  | "store_credit_only"
  | "escalate"
  | "deny";

export interface EligibilityResult {
  decision: RefundDecision;
  customerId: string;
  orderId: string;
  itemId: string;
  itemName: string;
  reason: RefundReason;
  quantity: number;
  /** Value of the returned item(s), excluding shipping. */
  itemRefundUsd: number;
  shippingRefundUsd: number;
  totalRefundUsd: number;
  currency: string;
  refundMethod: "original_payment_method" | "store_credit" | "none";
  windowDays: number;
  daysSinceDelivery: number | null;
  checks: RuleCheck[];
  /** Human-readable one-liners for the rules that decided the outcome. */
  blockingRules: string[];
  summary: string;
}

/* ------------------------------------------------------------------ */
/* Agent trace events                                                  */
/* ------------------------------------------------------------------ */

export type TraceEventType =
  | "run_started"
  | "llm_request"
  | "thinking"
  | "assistant_text"
  | "tool_call"
  | "tool_result"
  | "tool_error"
  | "retry"
  | "decision"
  | "run_completed"
  | "run_failed"
  | "voice";

export interface TraceEvent {
  id: string;
  runId: string;
  sessionId: string;
  type: TraceEventType;
  /** ISO timestamp. */
  at: string;
  /** Which turn of the agent loop produced this event (1-based). */
  step: number;
  label: string;
  detail?: string;
  data?: Record<string, unknown>;
  durationMs?: number;
  level: "info" | "success" | "warn" | "error";
}
