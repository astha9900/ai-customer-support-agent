/**
 * In-memory CRM store.
 *
 * The seed data lives in `data/customers.json` with *relative* day offsets so the
 * demo never goes stale; absolute ISO dates are derived at load time. Writes
 * (issued refunds, store credit, tickets, escalations) mutate this in-process
 * store — restarting the dev server resets everything back to the seed file.
 */
import fs from "node:fs";
import path from "node:path";
import type { Customer, Order, OrderItem } from "./types";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface RefundRecord {
  id: string;
  customerId: string;
  orderId: string;
  itemId: string;
  amountUsd: number;
  method: "original_payment_method" | "store_credit";
  reason: string;
  gatewayReference: string;
  attempts: number;
  at: string;
}

export interface Ticket {
  id: string;
  customerId: string;
  orderId: string | null;
  subject: string;
  body: string;
  severity: "low" | "normal" | "high" | "critical";
  queue: "general" | "supervisor" | "trust_and_safety";
  at: string;
}

interface Store {
  customers: Customer[];
  refunds: RefundRecord[];
  tickets: Ticket[];
  policyText: string;
  /** Per-order counter used by the mock payment gateway to simulate a transient failure. */
  gatewayAttempts: Record<string, number>;
  seq: number;
}

function daysAgoToIso(days: number, now: number): string {
  return new Date(now - days * DAY_MS).toISOString();
}

function dataDir(): string {
  return path.join(process.cwd(), "data");
}

function loadStore(): Store {
  const now = Date.now();
  const raw = JSON.parse(
    fs.readFileSync(path.join(dataDir(), "customers.json"), "utf8"),
  ) as { customers: Customer[] };

  const customers: Customer[] = raw.customers.map((c) => ({
    ...c,
    joinedAt: daysAgoToIso(c.joinedDaysAgo, now),
    orders: c.orders.map((o) => ({
      ...o,
      placedAt: daysAgoToIso(o.placedDaysAgo, now),
      deliveredAt:
        o.deliveredDaysAgo === null ? null : daysAgoToIso(o.deliveredDaysAgo, now),
    })),
  }));

  return {
    customers,
    refunds: [],
    tickets: [],
    policyText: fs.readFileSync(path.join(dataDir(), "refund-policy.md"), "utf8"),
    gatewayAttempts: {},
    seq: 0,
  };
}

/**
 * Cached on globalThis so Next.js hot reloads (which re-evaluate modules) do not
 * wipe refunds issued earlier in a demo.
 */
const globalRef = globalThis as unknown as { __novacartStore?: Store };

export function store(): Store {
  if (!globalRef.__novacartStore) {
    globalRef.__novacartStore = loadStore();
  }
  return globalRef.__novacartStore;
}

export function resetStore(): void {
  globalRef.__novacartStore = loadStore();
}

export function nextId(prefix: string): string {
  const s = store();
  s.seq += 1;
  return `${prefix}-${String(s.seq).padStart(4, "0")}`;
}

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

export function listCustomers(): Customer[] {
  return store().customers;
}

export function findCustomer(query: string): Customer | undefined {
  // Identifiers arrive inside prose, so strip surrounding punctuation before matching.
  const q = query.trim().toLowerCase().replace(/^[^\w+]+|[^\w]+$/g, "");
  return store().customers.find(
    (c) =>
      c.id.toLowerCase() === q ||
      c.email.toLowerCase() === q ||
      c.name.toLowerCase() === q ||
      c.phone.replace(/[^0-9]/g, "") === q.replace(/[^0-9]/g, ""),
  );
}

export function findCustomerByFuzzyName(query: string): Customer[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  return store().customers.filter(
    (c) =>
      c.name.toLowerCase().includes(q) ||
      c.email.toLowerCase().includes(q) ||
      c.id.toLowerCase().includes(q),
  );
}

export function findOrder(
  orderId: string,
): { customer: Customer; order: Order } | undefined {
  const id = orderId.trim().toLowerCase();
  for (const customer of store().customers) {
    const order = customer.orders.find((o) => o.id.toLowerCase() === id);
    if (order) return { customer, order };
  }
  return undefined;
}

export function findItem(order: Order, itemId: string): OrderItem | undefined {
  const id = itemId.trim().toLowerCase();
  return order.items.find(
    (i) => i.id.toLowerCase() === id || i.name.toLowerCase() === id,
  );
}

export function policyText(): string {
  return store().policyText;
}

/* ------------------------------------------------------------------ */
/* Writes                                                              */
/* ------------------------------------------------------------------ */

export function recordRefund(record: Omit<RefundRecord, "id" | "at">): RefundRecord {
  const s = store();
  const full: RefundRecord = { ...record, id: nextId("RFD"), at: new Date().toISOString() };
  s.refunds.push(full);

  const customer = s.customers.find((c) => c.id === record.customerId);
  if (customer) {
    customer.refundsLast12Months += 1;
    const order = customer.orders.find((o) => o.id === record.orderId);
    if (order) order.status = "refunded";
  }
  return full;
}

export function recordTicket(ticket: Omit<Ticket, "id" | "at">): Ticket {
  const s = store();
  const full: Ticket = { ...ticket, id: nextId("TCK"), at: new Date().toISOString() };
  s.tickets.push(full);
  return full;
}

export function listRefunds(): RefundRecord[] {
  return store().refunds;
}

export function listTickets(): Ticket[] {
  return store().tickets;
}

/**
 * Mock payment gateway. Orders seeded with `gatewayFlaky: true` fail their first
 * settlement attempt with a transient error so the agent's retry path is
 * observable in the reasoning log; the second attempt succeeds.
 */
export function chargeGateway(orderId: string, amountUsd: number):
  | { ok: true; reference: string; attempts: number }
  | { ok: false; error: string; retryable: boolean; attempts: number } {
  const s = store();
  const attempts = (s.gatewayAttempts[orderId] ?? 0) + 1;
  s.gatewayAttempts[orderId] = attempts;

  const found = findOrder(orderId);
  if (found?.order.gatewayFlaky && attempts === 1) {
    return {
      ok: false,
      error:
        "PAYMENT_GATEWAY_TIMEOUT: settlement request timed out after 8000ms (transient). Safe to retry — no funds moved.",
      retryable: true,
      attempts,
    };
  }

  return {
    ok: true,
    reference: `PGW-${orderId}-${Math.round(amountUsd * 100)}-${attempts}`,
    attempts,
  };
}
