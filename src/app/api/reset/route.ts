/**
 * POST /api/reset — reload the CRM from the seed file, drop the trace buffer and
 * forget the conversation. Used by the "Reset demo" button so a recorded walkthrough
 * can be replayed from a clean slate.
 */
import { resetStore } from "@/lib/crm";
import { resetSession } from "@/lib/sessions";
import { clearTrace } from "@/lib/trace";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  let sessionId = "";
  try {
    sessionId = ((await request.json()) as { sessionId?: string }).sessionId ?? "";
  } catch {
    /* body is optional */
  }
  if (sessionId) resetSession(sessionId);
  resetStore();
  clearTrace();
  return Response.json({ ok: true });
}
