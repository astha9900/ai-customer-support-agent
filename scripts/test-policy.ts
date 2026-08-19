/**
 * End-to-end scenario tests.
 *
 * Drives real customer messages through the *actual* agent loop (`runAgent`) with
 * the deterministic `scripted` provider, and asserts the policy engine reached the
 * right verdict and the right side effects landed in the CRM. Run with:
 *
 *   npm run test:policy
 */
process.env.AGENT_PROVIDER = "scripted";

import { runAgent } from "../src/lib/agent";
import { listRefunds, listTickets, resetStore } from "../src/lib/crm";

interface Scenario {
  name: string;
  message: string;
  expect: {
    decision: "approve" | "store_credit_only" | "escalate" | "deny";
    refund?: number;
    ticket?: boolean;
    minGatewayAttempts?: number;
  };
}

const scenarios: Scenario[] = [
  {
    name: "R1 happy path — in-window apparel refund",
    message:
      "Hi, this is amara.osei@example.com. The Merino Wool Crew Sweater from order ORD-1001 doesn't fit me, it's too small. Can I return it?",
    expect: { decision: "approve", refund: 89 },
  },
  {
    name: "R1.a — electronics past the 15-day window",
    message:
      "daniel.reyes@example.com here. I want to return the keyboard from ORD-2001, I changed my mind about the switches.",
    expect: { decision: "deny", ticket: true },
  },
  {
    name: "R1.b — platinum grace extends the electronics window",
    message:
      "Hello, priya.nair@example.com. The portable monitor on ORD-3001 isn't right for my setup, I'd like to send it back.",
    expect: { decision: "approve", refund: 329 },
  },
  {
    name: "R7.a — high fraud score escalates instead of refunding",
    message:
      "marcus.bell@example.com. I want to return both pairs of earbuds from ORD-4001, changed my mind.",
    expect: { decision: "escalate", ticket: true },
  },
  {
    name: "R6 — refund velocity limit reached",
    message:
      "This is lena.fischer@example.com, the sneakers in ORD-5001 are the wrong size, please refund them.",
    expect: { decision: "escalate", ticket: true },
  },
  {
    name: "R3 — digital licence is final sale",
    message:
      "tobias.grant@example.com — I bought PixelForge Studio on ORD-6001 by mistake, I want my money back.",
    expect: { decision: "deny", ticket: true },
  },
  {
    name: "R4 — opened beauty item cannot be returned",
    message:
      "Hi, sofia.marchetti@example.com. The retinol serum in ORD-7001 just isn't for me, I've used it twice. Refund please.",
    expect: { decision: "deny", ticket: true },
  },
  {
    name: "R4 exception — opened beauty item that is defective",
    message:
      "sofia.marchetti@example.com here about ORD-7002. The hydrating mist is faulty, the pump is broken and nothing comes out.",
    expect: { decision: "approve", refund: 45.99 },
  },
  {
    name: "R5 — clearance item is store credit only",
    message:
      "kenji.watanabe@example.com, order ORD-8001. The Nomad Weekender Duffel is not what I need, I changed my mind.",
    expect: { decision: "store_credit_only", refund: 96 },
  },
  {
    name: "R8 — refund above the $500 ceiling needs a human",
    message:
      "rachel.adeyemi@example.com — the Meridian Modular Sofa from ORD-9001 doesn't fit the room. I'd like to return it.",
    expect: { decision: "escalate", ticket: true },
  },
  {
    name: "R2 — order still in transit cannot be refunded",
    message:
      "owen.fitzgerald@example.com, I changed my mind about the espresso machine in ORD-10001.",
    expect: { decision: "escalate", ticket: true },
  },
  {
    name: "R7.b — chargeback history forces human review",
    message:
      "chloe.dubois@example.com. The linen bedding in ORD-11001 is not as described, I want a refund.",
    expect: { decision: "escalate", ticket: true },
  },
  {
    name: "R1.c + R9 + gateway retry — defective TV at day 60",
    message:
      "hassan.karim@example.com — the OLED television from ORD-12001 has a dead panel, it stopped working properly. I want a refund.",
    expect: { decision: "approve", refund: 458, minGatewayAttempts: 2 },
  },
  {
    name: "R3 — gift card is non-refundable",
    message:
      "isabel.cortez@example.com, the birthday is cancelled so I want to return the gift card from ORD-13001.",
    expect: { decision: "deny", ticket: true },
  },
  {
    name: "R2 — already refunded order cannot be refunded twice",
    message:
      "nathan.brooks@example.com about ORD-14001, I'd like a refund on the tent please.",
    expect: { decision: "deny", ticket: true },
  },
  {
    name: "R7.c — account under Trust & Safety review",
    message:
      "yara.haddad@example.com — the silk slip dresses on ORD-15001 are the wrong size, please refund all three.",
    expect: { decision: "escalate", ticket: true },
  },
];

function approxEqual(a: number, b: number): boolean {
  return Math.abs(a - b) < 0.011;
}

async function main(): Promise<void> {
  let passed = 0;
  const failures: string[] = [];

  for (const [index, scenario] of scenarios.entries()) {
    resetStore();
    const sessionId = `test-${index}`;
    const before = { refunds: listRefunds().length, tickets: listTickets().length };

    const result = await runAgent({ sessionId, userMessage: scenario.message });

    const problems: string[] = [];
    if (result.decision !== scenario.expect.decision) {
      problems.push(
        `expected decision "${scenario.expect.decision}", got "${result.decision}"`,
      );
    }

    const refunds = listRefunds().slice(before.refunds);
    if (scenario.expect.refund !== undefined) {
      if (refunds.length !== 1) {
        problems.push(`expected exactly 1 refund, got ${refunds.length}`);
      } else if (!approxEqual(refunds[0].amountUsd, scenario.expect.refund)) {
        problems.push(
          `expected refund $${scenario.expect.refund.toFixed(2)}, got $${refunds[0].amountUsd.toFixed(2)}`,
        );
      }
      if (
        scenario.expect.minGatewayAttempts !== undefined &&
        refunds[0] &&
        refunds[0].attempts < scenario.expect.minGatewayAttempts
      ) {
        problems.push(
          `expected at least ${scenario.expect.minGatewayAttempts} gateway attempts (retry path), got ${refunds[0].attempts}`,
        );
      }
    } else if (refunds.length > 0) {
      problems.push(`expected NO refund to be issued, but ${refunds.length} was`);
    }

    const tickets = listTickets().slice(before.tickets);
    if (scenario.expect.ticket && tickets.length === 0) {
      problems.push("expected a ticket/escalation to be logged, none was");
    }

    if (!result.reply || result.reply.length < 20) {
      problems.push("agent produced no customer-facing reply");
    }

    if (problems.length === 0) {
      passed += 1;
      const money =
        scenario.expect.refund !== undefined ? ` $${scenario.expect.refund.toFixed(2)}` : "";
      console.log(
        `  PASS  ${scenario.name}\n        -> ${result.decision}${money}, ${result.steps} steps, ${result.toolCalls} tool calls`,
      );
    } else {
      failures.push(`${scenario.name}: ${problems.join("; ")}`);
      console.log(`  FAIL  ${scenario.name}\n        -> ${problems.join("\n        -> ")}`);
    }
  }

  /* ---------------------------------------------------------------- */
  /* Multi-turn: two different orders for the same customer in one       */
  /* conversation must be judged independently.                          */
  /* ---------------------------------------------------------------- */
  resetStore();
  const turn1 = await runAgent({
    sessionId: "test-multiturn",
    userMessage:
      "Hi, sofia.marchetti@example.com. The retinol serum in ORD-7001 just isn't for me, I've used it twice. Refund please.",
  });
  const turn2 = await runAgent({
    sessionId: "test-multiturn",
    userMessage:
      "sofia.marchetti@example.com here about ORD-7002. The hydrating mist is faulty, the pump is broken and nothing comes out.",
  });
  const ledger = listRefunds();
  const multiTurnProblems: string[] = [];
  if (turn1.decision !== "deny") multiTurnProblems.push(`turn 1 expected deny, got ${turn1.decision}`);
  if (turn2.decision !== "approve") multiTurnProblems.push(`turn 2 expected approve, got ${turn2.decision}`);
  if (ledger.length !== 1 || ledger[0].orderId !== "ORD-7002" || !approxEqual(ledger[0].amountUsd, 45.99)) {
    multiTurnProblems.push(
      `expected exactly one $45.99 refund on ORD-7002, got ${JSON.stringify(
        ledger.map((r) => [r.orderId, r.amountUsd]),
      )}`,
    );
  }
  const total = scenarios.length + 1;
  if (multiTurnProblems.length === 0) {
    passed += 1;
    console.log(
      `  PASS  Multi-turn — same customer, two orders, opposite verdicts\n        -> deny then approve $45.99`,
    );
  } else {
    failures.push(`Multi-turn conversation: ${multiTurnProblems.join("; ")}`);
    console.log(`  FAIL  Multi-turn conversation\n        -> ${multiTurnProblems.join("\n        -> ")}`);
  }

  console.log(`\n${passed}/${total} scenarios passed.`);
  if (failures.length > 0) {
    console.log("\nFailures:");
    for (const failure of failures) console.log(`  - ${failure}`);
    process.exit(1);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
