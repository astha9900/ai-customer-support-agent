/**
 * The agent's internal conversation format.
 *
 * Providers speak their own dialects, so the loop and the session store use this
 * shape and each provider adapts to it at the edge (see `groq.ts`). Content is
 * either a plain string or a list of blocks, which is what lets one assistant
 * turn carry both prose and several tool calls.
 */

export interface TextBlock {
  type: "text";
  text: string;
}

/**
 * Reserved for providers that hand back their reasoning as a block rather than a
 * streamed field. Nothing is required to emit these, and adapters strip them
 * before sending a conversation back to a provider that would reject them.
 */
export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: Record<string, unknown>;
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export type ContentBlock = TextBlock | ThinkingBlock | ToolUseBlock | ToolResultBlock;

export interface AgentMessage {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

/** A tool as advertised to the model: name, description, JSON Schema arguments. */
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: "object";
    properties: Record<string, unknown>;
    required?: string[];
  };
}
