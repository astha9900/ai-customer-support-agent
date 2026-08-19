/**
 * GET /api/crm
 *
 * Snapshot of the mock back office: customers, issued refunds, open tickets and
 * which LLM provider the agent is currently wired to. Powers the customer picker
 * on the chat page and the ledger panels on the admin dashboard.
 */
import { listCustomers, listRefunds, listTickets } from "@/lib/crm";
import { modelId, providerId } from "@/lib/llm";
import { POLICY } from "@/lib/policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const provider = providerId();
  return Response.json({
    provider,
    model: modelId(),
    hasApiKey: Boolean(process.env.GROQ_API_KEY),
    voiceTts: process.env.ELEVENLABS_API_KEY ? "elevenlabs" : "browser",
    policy: POLICY,
    customers: listCustomers().map((c) => ({
      id: c.id,
      name: c.name,
      email: c.email,
      tier: c.tier,
      refundsLast12Months: c.refundsLast12Months,
      chargebacks: c.chargebacks,
      fraudRiskScore: c.fraudRiskScore,
      accountFlag: c.accountFlag,
      notes: c.notes,
      orders: c.orders.map((o) => ({
        id: o.id,
        status: o.status,
        deliveredDaysAgo: o.deliveredDaysAgo,
        shippingFeeUsd: o.shippingFeeUsd,
        items: o.items.map((i) => ({
          id: i.id,
          name: i.name,
          category: i.category,
          unitPriceUsd: i.unitPriceUsd,
          quantity: i.quantity,
          condition: i.condition,
          saleItem: i.saleItem,
        })),
      })),
    })),
    refunds: listRefunds(),
    tickets: listTickets(),
  });
}
