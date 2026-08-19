/**
 * Conversation state, keyed by session id.
 *
 * The full message list — including tool_use and tool_result blocks — is kept
 * server-side so the model sees its own tool history across turns. The browser
 * only ever sends the new user text.
 */
import type { AgentMessage } from "./messages";

export interface Session {
  id: string;
  messages: AgentMessage[];
  createdAt: string;
  runCount: number;
}

const globalRef = globalThis as unknown as { __novacartSessions?: Map<string, Session> };

function sessions(): Map<string, Session> {
  if (!globalRef.__novacartSessions) globalRef.__novacartSessions = new Map();
  return globalRef.__novacartSessions;
}

export function getSession(id: string): Session {
  const map = sessions();
  let session = map.get(id);
  if (!session) {
    session = { id, messages: [], createdAt: new Date().toISOString(), runCount: 0 };
    map.set(id, session);
  }
  return session;
}

export function resetSession(id: string): void {
  sessions().delete(id);
}

export function listSessions(): Session[] {
  return [...sessions().values()];
}
