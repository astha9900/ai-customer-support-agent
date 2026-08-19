/**
 * POST /api/voice/tts
 *
 * Text-to-speech leg of the voice pipeline. Proxies ElevenLabs so the API key
 * never reaches the browser. When no key is configured it returns 501 with
 * `{ fallback: "browser" }` and the client speaks the reply with the Web Speech
 * SpeechSynthesis voice instead — so voice works out of the box, and sounds
 * markedly better once a key is added.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_VOICE_ID = "21m00Tcm4TlvDq8ikWAM";

export async function POST(request: Request): Promise<Response> {
  const apiKey = process.env.ELEVENLABS_API_KEY?.trim();
  let text = "";
  try {
    text = (((await request.json()) as { text?: string }).text ?? "").trim();
  } catch {
    return Response.json({ error: "Body must be JSON with a 'text' field." }, { status: 400 });
  }
  if (!text) return Response.json({ error: "text is required." }, { status: 400 });

  if (!apiKey) {
    return Response.json(
      {
        fallback: "browser",
        reason: "ELEVENLABS_API_KEY is not set — speak this text with the browser voice.",
      },
      { status: 501 },
    );
  }

  const voiceId = process.env.ELEVENLABS_VOICE_ID?.trim() || DEFAULT_VOICE_ID;

  try {
    const upstream = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`,
      {
        method: "POST",
        headers: {
          "xi-api-key": apiKey,
          "Content-Type": "application/json",
          Accept: "audio/mpeg",
        },
        body: JSON.stringify({
          text,
          model_id: "eleven_turbo_v2_5",
          voice_settings: { stability: 0.4, similarity_boost: 0.75, speed: 1.05 },
        }),
      },
    );

    if (!upstream.ok || !upstream.body) {
      const detail = await upstream.text().catch(() => "");
      return Response.json(
        { fallback: "browser", reason: `ElevenLabs error ${upstream.status}: ${detail.slice(0, 300)}` },
        { status: 502 },
      );
    }

    return new Response(upstream.body, {
      headers: { "Content-Type": "audio/mpeg", "Cache-Control": "no-store" },
    });
  } catch (error) {
    return Response.json(
      {
        fallback: "browser",
        reason: error instanceof Error ? error.message : "TTS request failed.",
      },
      { status: 502 },
    );
  }
}
