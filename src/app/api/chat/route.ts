/**
 * POST /api/chat
 *
 * Runs one agent turn and streams the result back as Server-Sent Events:
 *   { type: "token", token }   incremental assistant text
 *   { type: "trace", event }   a reasoning-log event for this run
 *   { type: "done",  result }  final reply + run statistics
 *   { type: "error", message } the run failed
 */
import { runAgent } from "@/lib/agent";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  let body: { sessionId?: string; message?: string; voice?: boolean };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Request body must be JSON." }, { status: 400 });
  }

  const sessionId = (body.sessionId ?? "").trim();
  const message = (body.message ?? "").trim();
  if (!sessionId) return Response.json({ error: "sessionId is required." }, { status: 400 });
  if (!message) return Response.json({ error: "message is required." }, { status: 400 });

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const send = (payload: unknown) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } catch {
          closed = true;
        }
      };

      try {
        const result = await runAgent({
          sessionId,
          userMessage: message,
          voice: Boolean(body.voice),
          signal: request.signal,
          onEvent: (event) => send({ type: "trace", event }),
          onToken: (token) => send({ type: "token", token }),
        });
        send({ type: "done", result });
      } catch (error) {
        send({
          type: "error",
          message: error instanceof Error ? error.message : "Unknown agent failure.",
        });
      } finally {
        closed = true;
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}
