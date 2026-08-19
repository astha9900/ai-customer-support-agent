# NovaCart — AI Customer Support Agent for Refunds

An AI support agent that decides e-commerce refunds. A customer explains their problem in
chat or by voice; the agent identifies them in the CRM, pulls the order, classifies the
reason, runs a strict refund policy, and then **issues the refund, converts it to store
credit, escalates it to a human, or denies it** — explaining itself in plain language. Every
step of its reasoning streams to an admin dashboard in real time.

Built with Next.js 16 (App Router) and a hand-written function-calling loop. No agent
framework — the loop, the tool router, the retry policy and the guardrails are all readable
application code. The model runs on **Groq** — any tool-calling model on their
OpenAI-compatible endpoint, selected with one environment variable.

| | |
|---|---|
| **Customer chat** | `/` — text + microphone, streaming replies, live tool-call rail |
| **Admin dashboard** | `/admin` — real-time reasoning log, per-run timeline, refund ledger, escalation queue |
| **Mock CRM** | 15 customer profiles, 18 orders, engineered to hit every policy branch |
| **Policy** | [`data/refund-policy.md`](data/refund-policy.md) — 12 binding rules (POL-REFUND-v4.2) |
| **Tests** | 17 end-to-end scenarios through the real agent loop — `npm run test:policy` |

---

## Quick start

```bash
npm install
cp .env.example .env.local     # add your GROQ_API_KEY
npm run dev                    # http://localhost:3000
```

Open `http://localhost:3000` for the customer chat and `http://localhost:3000/admin` in a
second tab (or window) to watch the agent think.

**It also runs with no API key.** If `GROQ_API_KEY` is unset the app falls back to a
deterministic offline planner (`src/lib/scripted.ts`) that drives the *same* agent loop, the
same tools and the same policy engine — so the UI, the dashboard, the voice pipeline and the
test suite all work without credentials. It is a test double for CI and offline demos, never
a silent substitute when a key is present.

### Choosing a model

```bash
GROQ_API_KEY=gsk_...
GROQ_MODEL=openai/gpt-oss-120b     # or openai/gpt-oss-20b, qwen/qwen3.6-27b, groq/compound
```

`AGENT_PROVIDER` forces the backend (`groq` or `scripted`); left unset it uses Groq when a key
is present and the offline planner otherwise. The active provider and model are shown in the
chat sidebar and on the dashboard. Model ids change often, so an unknown one is reported with
the list your key can actually reach rather than a bare 404.

#### Groq free-tier rate limits

Worth knowing before a demo. A full refund conversation is 5 model steps, and every step
resends the system prompt and all 7 tool schemas — about **12,000 input tokens per
conversation**, measured. Groq's free tier allows **8,000 tokens per minute**, and it counts
`max_completion_tokens` against that budget *before* the model writes anything.

So on the free tier a conversation completes correctly but pauses once or twice mid-run:

```
[tool_call] check_refund_eligibility
[decision]  Policy engine: APPROVE
[retry]     Model call failed (attempt 1/3) — retrying in 20.3s   <- 429, honoured
[tool_call] issue_refund
[decision]  Refund settled: $89.00
```

That is the agent reading Groq's `retry-after` and waiting exactly as told, rather than
burning its three attempts on a blind two-second backoff. End to end: ~45s, of which ~42s is
waiting. Groq's Dev Tier removes the pause entirely; `GROQ_MAX_TOKENS` (default 768) trades
headroom against budget.

### Environment

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `GROQ_API_KEY` | for the real model | — | Enables the agent loop |
| `GROQ_MODEL` | no | `openai/gpt-oss-120b` | Groq model id |
| `GROQ_MAX_TOKENS` | no | `768` | Output ceiling; counted against Groq's TPM budget up front |
| `AGENT_PROVIDER` | no | auto | Force `groq` or `scripted` |
| `ELEVENLABS_API_KEY` | no | — | Better voice output; without it the browser voice is used |
| `ELEVENLABS_VOICE_ID` | no | Rachel | ElevenLabs voice |

---

## Architecture

```
 Browser                          Next.js server                          Groq
┌────────────────────┐          ┌──────────────────────────┐          ┌──────────────┐
│ Chat UI            │  POST    │ /api/chat  (SSE)         │          │  any Groq    │
│  • text input      │─────────▶│   └─ runAgent()          │─────────▶│  tool-calling│
│  • microphone      │◀─ SSE ───│        agent loop        │◀─────────│  model       │
│  (Web Speech API)  │  tokens  │                          │  stream  │              │
└────────────────────┘  +trace  │   ┌──────────────────┐   │          └──────────────┘
                                │   │ tool router      │   │
┌────────────────────┐          │   │  7 tools         │   │
│ Admin dashboard    │◀─ SSE ───│   └────────┬─────────┘   │
│  reasoning log     │  trace   │            ▼             │
└────────────────────┘   bus    │   policy engine (pure)   │
                                │   mock CRM + gateway     │
┌────────────────────┐   POST   │   ┌──────────────────┐   │          ┌──────────────┐
│ speaker            │◀─ mp3 ───│   │ /api/voice/tts   │───┼─────────▶│  ElevenLabs  │
└────────────────────┘          │   └──────────────────┘   │          └──────────────┘
                                └──────────────────────────┘
```

### The agent loop — [`src/lib/agent.ts`](src/lib/agent.ts)

```
user turn
   ├─ step 1: model → tool_use    → run tools → tool_result ┐
   ├─ step 2: model → tool_use    → run tools → tool_result │  every stage emits a trace event
   └─ step n: model → end_turn    → reply to the customer  ─┘
```

Concretely, the loop:

1. streams the model turn (`client.beta.messages.stream`) so text reaches the customer token
   by token, with **adaptive thinking** (`display: "summarized"`) so the dashboard can show
   the agent's own reasoning rather than a guess at it;
2. appends the assistant turn **verbatim** — thinking blocks included — so reasoning survives
   across tool round-trips;
3. executes all `tool_use` blocks of a turn **concurrently** and returns every `tool_result`
   in a single user message (splitting them teaches the model to stop calling tools in
   parallel);
4. loops until `end_turn`, handling `pause_turn`, `refusal` and `max_tokens` explicitly;
5. stops at a hard budget of 12 model steps — one step before the ceiling it injects a
   "no more tools, answer now" instruction so the customer always gets a reply.

### Failure handling

| Failure | Handling |
|---|---|
| Rate limit (429) | The provider's own `retry-after` is honoured (Groq names the delay in the body too), capped at 65s — a per-minute window is not something a 2-second backoff can outwait. Verified against a live Groq 429 |
| 5xx / connection error | Retried in-loop, 3 attempts, exponential backoff (500ms → 1s → 2s), each logged as a `retry` event |
| Unknown `GROQ_MODEL` | The 404 is turned into a message listing the model ids the key can actually reach |
| Payment gateway timeout | Returned to the model as `is_error` with `retryable: true`; the model re-calls `issue_refund` with identical arguments. Order `ORD-12001` is seeded to fail its first settlement so this path is demonstrable |
| Tool throws / bad arguments | Caught, returned as a structured error result — the model reads it and corrects itself instead of the run dying |
| Model tries an unauthorised refund | Blocked by the server-side guardrail (below) and returned as an error it must explain |
| Runaway loop | 12-step ceiling with a forced final turn |
| Safety refusal | `stop_reason: "refusal"` handled; server-side model fallback enabled, and auto-disabled if the org isn't enrolled in the beta |

### Two guardrails, not one

**Money.** `check_refund_eligibility` is the only authority on eligibility — but nothing stops
a model from *claiming* it was approved and calling `issue_refund` anyway, so that tool
re-runs the engine before it moves a cent (below).

**Promises.** A denial still needs a helpful next step, and "offer the best alternative" is
exactly the instruction that makes a model invent goodwill. On a live Groq run it denied an
opened serum correctly and then offered the customer *store credit* — a remedy the policy
grants only for clearance items. No money moved, but the customer had been promised something
the business would not honour, which is its own kind of failure.

So the alternatives are derived from the rules that fired, not left to judgment:

```
Opened serum (R4)      -> replacement or refund IF reported defective; else escalate
Gift card (R3)         -> transfer the card to someone else; else escalate
Late electronics (R1.a)-> warranty repair if faulty; else escalate
Clearance duffel (R5)  -> store credit only, no cash
```

`check_refund_eligibility` returns that list as `permitted_alternatives`, and the agent is
told to offer nothing outside it — if it thinks the customer deserves more, it must escalate
rather than promise it.

**Disclosure.** The same live testing caught the mirror-image problem on an escalation: the
agent told a customer with a fraud score of 82 that "because of a risk-related flag on your
account, a supervisor needs to review this". True, forbidden by the prompt, and precisely
what you must not tell the person the rule exists to catch.

Which rule fired decides how much may be said, so that is computed too and returned as
`how_to_explain_to_customer`:

| Rule | What the agent may say |
|---|---|
| R6, R7 (velocity, fraud, chargebacks, flagged account) | Only that the request needs an additional review — no reason, no hint of one |
| R8 (over $500) | Plainly: refunds above $500 need a manager's approval |
| R2 (still in transit) | Plainly: the order is on its way, so it must be cancelled rather than refunded |

`escalate_to_human` repeats the constraint in its own result, so the instruction is in front of
the model at the moment it writes the reply rather than only in a system prompt several
thousand tokens earlier. This is the same split as everywhere else in the system: the engine
decides, the model explains.

### The guardrail that matters

`check_refund_eligibility` is the only authority on eligibility — but nothing stops a model
from *claiming* a refund was approved and calling `issue_refund` anyway. So **`issue_refund`
re-runs the policy engine server-side before it moves a cent**:

```ts
const verdict = evaluateRefund({ customer, order: found.order, item, reason, quantity });
if (verdict.decision === "deny" || verdict.decision === "escalate") {
  return fail(`GUARDRAIL: refund refused. Server-side re-validation returned
               "${verdict.decision}", not "approve". No money was moved. …`);
}
```

The worst a hallucinating model can do is receive an error and have to explain itself. The
same check enforces store-credit-only items (R5) and invalid payment methods (R10).

---

## Tools

Seven tools, defined in [`src/lib/tools.ts`](src/lib/tools.ts). Read tools are side-effect
free; write tools mutate the in-memory CRM.

| Tool | Kind | What it does |
|---|---|---|
| `lookup_customer` | read | Find a customer by email / ID / phone / name → profile, tier, refund history, fraud signals, order list. Must run first (R11) |
| `get_order_details` | read | Full order: status, dates, shipping, payment method, line items with category, condition, sale flag. Refuses if the order belongs to someone else |
| `search_policy` | read | Retrieve the policy by rule code (`R4`) or keyword. Returns "no exception exists — escalate" when nothing matches |
| `check_refund_eligibility` | read | **The decision.** Runs the deterministic engine → verdict + amount + a pass/fail breakdown of all 13 checks |
| `issue_refund` | write | Re-validates, calls the mock payment gateway, writes the refund. Handles cash and store credit |
| `escalate_to_human` | write | Opens a supervisor or Trust & Safety ticket with the triggering rule codes |
| `create_support_ticket` | write | Logs a follow-up (warranty, replacement, denial audit trail) |

---

## The policy (POL-REFUND-v4.2)

The full document is [`data/refund-policy.md`](data/refund-policy.md); the engine that
enforces it is [`src/lib/policy.ts`](src/lib/policy.ts). It is deliberately strict and full
of interactions, because a policy the model can satisfy by being agreeable is not a test of
anything.

| Rule | Summary |
|---|---|
| **R1** | 30-day return window · **R1.a** electronics 15 days · **R1.b** +7 gold / +15 platinum grace · **R1.c** defects get 90 days (grace does not stack) |
| **R2** | Only `delivered` orders; already-refunded and in-transit orders cannot be refunded |
| **R3** | `digital`, `gift_card`, `perishable` are final sale — never refundable |
| **R4** | `beauty`, `intimates`, `earbuds` must be unopened — unless defective |
| **R5** | Sale/clearance items are **store credit only** unless faulty |
| **R6** | Max 3 refunds per rolling 12 months, then a human decides |
| **R7** | Fraud score ≥ 70, any chargeback, or an `under_review` account → escalate |
| **R8** | Refunds over $500 need human approval |
| **R9** | Shipping is non-refundable unless the item was defective / damaged / wrong |
| **R10** | Original payment method only; store credit if invalid |
| **R11** | Identify the customer and verify order ownership before anything else |
| **R12** | Refunds are per item, not per order |

Outcomes are ranked `deny > escalate > store_credit_only > approve`, so the strictest
triggered rule wins.

---

## Demo scenarios

The first ten are one click away in the chat sidebar; all of them are covered by the test
suite. Every one is a real customer message run through the real loop.

| Scenario | Customer | Outcome | Why |
|---|---|---|---|
| Sweater doesn't fit | Amara Osei | **approve $89.00** | Day 8 of a 30-day window |
| Keyboard, 22 days later | Daniel Reyes | **deny** | R1.a — electronics get 15 days |
| Platinum member, day 25 | Priya Nair | **approve $329.00** | R1.b — 15 + 15 grace = 30 |
| Opened skincare | Sofia Marchetti | **deny** | R4 — hygiene category, opened |
| Faulty mist (opened) | Sofia Marchetti | **approve $45.99** | R4 exception + R9 shipping refunded |
| Clearance duffel | Kenji Watanabe | **store credit $96.00** | R5 |
| $1,299 sofa | Rachel Adeyemi | **escalate** | R8 — over the $500 ceiling |
| Fourth refund this year | Lena Fischer | **escalate** | R6 |
| High-risk account | Marcus Bell | **escalate** | R7 — fraud score 82 |
| Faulty TV at day 60 | Hassan Karim | **approve $458.00** | R1.c + R9 — **and the gateway fails once, so the agent retries** |
| Gift card | Isabel Cortez | **deny** | R3 |
| In-transit espresso machine | Owen Fitzgerald | **escalate** | R2 |
| Chargeback on file | Chloe Dubois | **escalate** | R7.b |
| Already refunded tent | Nathan Brooks | **deny** | R2 |
| Account under review | Yara Haddad | **escalate** | R7.c |

Note the pair of Sofia Marchetti cases: the same customer, the same category, the same
opened condition — opposite outcomes, decided by whether the reason is a fault. That is the
kind of edge the policy engine exists to get right, and the kind the model must not
improvise around.

---

## Voice pipeline (bonus)

- **Speech in** — Web Speech API (`SpeechRecognition`) in the browser, with interim
  transcripts so words appear while you talk. Audio never leaves the machine; only the final
  transcript is posted to `/api/chat`.
- **Speech out** — `POST /api/voice/tts` proxies **ElevenLabs** (`eleven_turbo_v2_5`) so the
  API key stays server-side. With no key configured the endpoint returns `501
  { fallback: "browser" }` and the client speaks the reply with `SpeechSynthesis` — voice
  works out of the box and simply sounds better once a key is added.
- A turn that arrived by microphone is flagged `voice: true`, which appends a **voice-mode
  suffix** to the system prompt: under 60 words, short sentences, no markdown, no reading IDs
  out character by character.

Voice input needs Chrome, Edge or Safari. In a browser without the Web Speech API the mic
button disables itself and the composer explains why, so text still works everywhere.

---

## Admin dashboard

`/admin` tails a server-side event bus over SSE (`/api/trace/stream`) and shows every run
across every session — recent history is replayed on connect, so opening it mid-run is fine.

- **Metrics**: runs, tool calls, average duration, errors & retries, decision split
- **Run cards**: run ID, status, decision, step/tool/retry counts, wall time, and the
  customer's original message
- **Reasoning log**: the agent's summarised thinking, each tool call with its arguments, each
  result with its duration, gateway retries, guardrail blocks, and the policy engine's
  full 13-check breakdown (expand *Show payload*)
- **Filters**: all events / tool calls / reasoning / failures & retries / decisions
- **Ledgers**: every refund issued (with gateway reference and attempt count) and every
  ticket raised

---

## Testing

```bash
npm test              # both suites
npm run test:policy   # 17 refund scenarios through the real agent loop
npm run test:groq     # Groq message/tool translation
npm run typecheck
npm run build
```

`scripts/test-policy.ts` runs the deterministic provider through `runAgent` — the same loop,
tools and policy engine the model uses — and asserts the decision, the refunded amount, the
gateway retry count and the side effects landed in the CRM. The last one is a two-turn
conversation, checking that a second order in the same session is judged on its own merits.

```
17/17 scenarios passed.
```

`scripts/test-groq-adapter.ts` covers the format translation in the Groq provider — parallel
tool calls keeping their ids, tool results mapping to `tool` messages in order, errored
results still reaching the model, and thinking blocks being stripped before they are sent.

---

## Project structure

```
data/
  customers.json          15 customers, 18 orders (relative dates → never goes stale)
  refund-policy.md        the binding policy document
src/lib/
  agent.ts                the function-calling loop, retries, step budget
  llm.ts                  provider selection: Groq or the offline planner
  groq.ts                 Groq provider + internal <-> OpenAI message translation
  messages.ts             the agent's own conversation format
  scripted.ts             deterministic planner used when no API key is present
  prompt.ts               system prompt + voice-mode suffix
  tools.ts                7 tool schemas + executors + guardrails
  policy.ts               deterministic rule engine (POL-REFUND-v4.2)
  crm.ts                  in-memory CRM, refund ledger, mock payment gateway
  trace.ts                event bus + ring buffer feeding both SSE streams
  sessions.ts             server-side conversation state (incl. tool history)
  voice-client.ts         browser speech-in / speech-out
src/app/
  page.tsx                customer chat workspace
  admin/page.tsx          agent operations dashboard
  api/chat/route.ts       SSE: tokens + trace events
  api/trace/stream/       SSE: global reasoning feed
  api/voice/tts/          ElevenLabs proxy with browser fallback
scripts/test-policy.ts    end-to-end scenario tests
scripts/test-groq-adapter.ts  translation unit tests for the Groq provider
```

---

## Design decisions

**Why no framework?** LangGraph or CrewAI would have added a dependency and a layer of
indirection over roughly 200 lines of loop. Writing it directly keeps the retry policy, the
step budget, the parallel tool execution and the trace emission all visible in one file — and
that transparency is the whole point of the admin dashboard.

**Why is the policy engine deterministic?** Refunds move money. An LLM deciding eligibility
from a prose policy is a system with no auditable decision boundary. Here the model does what
it is good at — understanding a frustrated customer, mapping "the pump is broken and nothing
comes out" to `defective`, explaining a denial kindly — and the rule engine does what code is
good at: applying twelve interacting rules identically every time, and producing an evidence
trail.

**Why does the vendor sit behind an interface?** The agent loop only needs "given a
conversation, return text or tool calls". Keeping that as a three-method interface means the
conversation is stored in the agent's own block format (`messages.ts`) and `groq.ts` translates
at the edge, so a wire format never leaks into the loop. The offline planner is the proof it
works: it implements the same interface in 300 lines with no network at all, and the loop, the
tools and the dashboard cannot tell the difference.

**Why does the model get a smaller policy result than the dashboard?** `check_refund_eligibility`
evaluates 13 rules. The auditor wants all 13; the model only needs the verdict, the amounts and
the rules that did *not* pass — that is what it has to explain. So the trace event carries the
full breakdown to the dashboard while the tool result carries the short version, which cut that
payload from ~530 tokens to ~150 without losing anything the model or an auditor needs.

**Why is state in memory?** It's a demo; the seed data reloads on restart and the "Reset demo
data" button gives a clean slate for a recording. Swapping `crm.ts` for a real database is a
contained change — everything above it goes through those functions.

## Known limitations

- CRM state is per-process, so it resets on restart and does not survive across serverless
  instances.
- The SSE trace bus is in-process; a multi-instance deployment would need Redis pub/sub.
- Speech recognition is browser-native, so quality varies by browser and it is unavailable in
  Firefox.
- There is no authentication on `/admin` — it is a demo surface, not a production console.
