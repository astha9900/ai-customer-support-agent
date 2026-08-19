# NovaCart Refund & Returns Policy

**Document ID:** POL-REFUND-v4.2
**Effective:** 2026-01-01
**Owner:** NovaCart Customer Trust & Safety

This policy is **binding**. Support agents (human or AI) may not grant an exception
that is not explicitly listed below. Anything outside this document must be routed
to a human supervisor via escalation.

---

## R1 — Standard return window

A refund may be issued only if the return is requested within **30 calendar days of
the delivery date**.

- **R1.a — Electronics:** items in the `electronics` category have a shortened
  window of **15 calendar days** from delivery.
- **R1.b — Loyalty grace:** `platinum` tier customers receive **+15 days** on any
  window. `gold` tier customers receive **+7 days**. `standard` tier receives no
  extension.
- **R1.c — Defective / damaged / wrong item:** if the stated reason is `defective`,
  `damaged_in_transit`, or `wrong_item`, the window is extended to **90 days** from
  delivery, and the grace extensions in R1.b do not stack on top of it.

Requests outside the applicable window are **denied**. There is no manager override
for a window breach; the customer may be offered a warranty repair instead.

## R2 — Order must be delivered

Refunds are only processed for orders whose status is `delivered`.

- Orders in `processing` or `shipped` cannot be refunded — they must be **cancelled**
  or returned to sender instead. Route these to a human via escalation.
- Orders already in status `refunded` or `returned` cannot be refunded twice.
- Orders in status `cancelled` were never charged.

## R3 — Non-returnable categories

The following categories are **final sale** and can never be refunded, regardless of
window, tier, or reason:

- `digital` — software licences, e-books, downloadable content
- `gift_card` — gift cards and store credit top-ups
- `perishable` — food and flowers

## R4 — Hygiene-restricted categories

Items in the `beauty`, `intimates`, and `earbuds` categories may only be refunded if
the item condition is `unopened`. If the condition is `opened` or `used`, the refund
is **denied** — unless the stated reason is `defective`, in which case a replacement
or refund is allowed.

## R5 — Sale and clearance items

Items flagged `saleItem: true` are eligible for **store credit only**. A cash refund
to the original payment method is not permitted for sale items unless the reason is
`defective`, `damaged_in_transit`, or `wrong_item`.

## R6 — Refund velocity limit

A customer may receive at most **3 refunds in a rolling 12-month period**. A customer
who already has 3 or more refunds in the last 12 months must be **escalated to a human
supervisor** — the AI agent may not approve a 4th refund.

## R7 — Fraud and chargeback signals

- A customer with a fraud risk score of **70 or above** must be **denied and escalated**;
  no refund may be issued by the agent.
- A customer with **1 or more chargebacks** on file must be **escalated to a human**,
  even if every other rule passes.
- Accounts flagged `accountFlag: "under_review"` must be escalated.

## R8 — High-value approvals

Any refund with a total value **above USD 500.00** requires human approval. The agent
must escalate rather than issue the refund itself.

## R9 — Shipping fees

Shipping fees are **non-refundable**, except when the reason is `defective`,
`damaged_in_transit`, or `wrong_item` — in which case the original shipping fee is
refunded along with the item.

## R10 — Refund method

Refunds are issued to the **original payment method** only. Store credit is used when
R5 applies, or when the original payment method is no longer valid.

## R11 — Identity verification

The agent must positively identify the customer (by email or customer ID) and confirm
the order belongs to that customer before discussing order details or issuing any
refund. Never issue a refund on an order that does not belong to the identified
customer.

## R12 — Partial refunds

Refunds are issued per item, not per order. If an order contains several items, only
the item(s) the customer is returning are refunded.

---

## Decision outcomes

| Outcome              | Meaning                                                        |
| -------------------- | -------------------------------------------------------------- |
| `approve`            | All rules pass — issue refund to original payment method.       |
| `store_credit_only`  | Rules pass but R5 applies — issue store credit, not cash.       |
| `escalate`           | R2 (undelivered), R6, R7, or R8 triggered — a human must decide. |
| `deny`               | R1, R3, R4, R11 or a duplicate-refund breach — refuse politely.  |

## Tone requirements

Agents must be empathetic and concise. When denying, always: (1) state the specific
rule, (2) explain it in plain language, (3) offer the best available alternative
(warranty, replacement, store credit, or human supervisor).
