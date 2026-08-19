/**
 * Unit tests for the Groq adapter's format translation.
 *
 * The agent stores conversations in its own content-block shape; Groq speaks
 * OpenAI chat messages. This asserts the mapping both ways on a realistic
 * transcript — a text turn, an assistant turn with two parallel tool calls, the
 * matching tool results, and a final answer.
 */
import { toOpenAiMessages, toOpenAiTools } from "../src/lib/groq";
import type { AgentMessage } from "../src/lib/messages";
import { TOOL_DEFINITIONS } from "../src/lib/tools";

const problems: string[] = [];
function check(condition: boolean, message: string): void {
  if (!condition) problems.push(message);
}

const history: AgentMessage[] = [
  { role: "user", content: "Hi, this is amara.osei@example.com, I'd like to return a sweater." },
  {
    role: "assistant",
    content: [
      // A thinking block must be dropped: Groq rejects unknown block types.
      { type: "thinking", thinking: "Identify the customer first (R11).", signature: "sig" },
      { type: "text", text: "Let me pull up your account." },
      { type: "tool_use", id: "call_1", name: "lookup_customer", input: { query: "amara.osei@example.com" } },
      { type: "tool_use", id: "call_2", name: "search_policy", input: { query: "R1" } },
    ],
  },
  {
    role: "user",
    content: [
      { type: "tool_result", tool_use_id: "call_1", content: '{"ok":true,"customer":{"id":"CUST-001"}}' },
      { type: "tool_result", tool_use_id: "call_2", content: '{"ok":false}', is_error: true },
    ],
  },
  { role: "assistant", content: [{ type: "text", text: "Found it." }] },
];

const messages = toOpenAiMessages("SYSTEM PROMPT", history);

check(messages[0].role === "system", "first message must be the system prompt");
check(messages[1].role === "user", "user text turn should map to a user message");

const assistant = messages[2] as { role: string; content: string | null; tool_calls?: unknown[] };
check(assistant.role === "assistant", "assistant turn should map to an assistant message");
check(assistant.content === "Let me pull up your account.", "assistant text should survive");
check(assistant.tool_calls?.length === 2, "both parallel tool calls should be carried over");

const firstCall = assistant.tool_calls?.[0] as {
  id: string;
  type: string;
  function: { name: string; arguments: string };
};
check(firstCall.id === "call_1", "tool call id must be preserved for result matching");
check(firstCall.type === "function", 'tool call type must be "function"');
check(firstCall.function.name === "lookup_customer", "tool name must be preserved");
check(
  JSON.parse(firstCall.function.arguments).query === "amara.osei@example.com",
  "tool arguments must serialise to a JSON string",
);

check(
  JSON.stringify(assistant).includes("thinking") === false,
  "thinking blocks must not be sent to Groq",
);

const toolMessages = messages.filter((m) => m.role === "tool") as Array<{
  role: string;
  tool_call_id: string;
  content: string;
}>;
check(toolMessages.length === 2, "each tool_result must become its own tool message");
check(
  toolMessages[0].tool_call_id === "call_1" && toolMessages[1].tool_call_id === "call_2",
  "tool messages must keep call order and ids",
);
check(
  toolMessages[1].content.includes('"ok":false'),
  "an errored tool result must still reach the model so it can recover",
);

const last = messages[messages.length - 1] as { role: string; content: string | null };
check(last.role === "assistant" && last.content === "Found it.", "final answer should map through");

/* Tool schema translation ------------------------------------------------- */
const tools = toOpenAiTools(TOOL_DEFINITIONS);
check(tools.length === TOOL_DEFINITIONS.length, "every tool should be translated");
check(
  tools.every((t) => t.type === "function" && Boolean(t.function.name) && Boolean(t.function.description)),
  "each tool needs a name and a description",
);
const eligibility = tools.find((t) => t.function.name === "check_refund_eligibility");
const params = eligibility?.function.parameters as {
  type: string;
  properties: Record<string, unknown>;
  required: string[];
};
check(params?.type === "object", "input_schema must map to function.parameters");
check(
  Array.isArray(params?.required) && params.required.includes("order_id"),
  "required fields must survive the mapping",
);

/* Empty-turn guard --------------------------------------------------------- */
const emptyOnly = toOpenAiMessages("S", [{ role: "assistant", content: [] }]);
check(emptyOnly.length === 1, "an empty assistant turn must be dropped, not sent as null");

if (problems.length === 0) {
  console.log(`  PASS  Groq adapter — ${messages.length} messages, ${tools.length} tools translated`);
  console.log("\nAll Groq adapter checks passed.");
} else {
  for (const problem of problems) console.log(`  FAIL  ${problem}`);
  console.log(`\n${problems.length} Groq adapter check(s) failed.`);
  process.exit(1);
}
