"use client";

/**
 * Browser half of the voice pipeline.
 *
 *   speech in : Web Speech API (SpeechRecognition) — streams interim transcripts
 *               so the user sees words appear while talking.
 *   speech out: POST /api/voice/tts -> ElevenLabs MP3 when a key is configured,
 *               otherwise the built-in SpeechSynthesis voice.
 *
 * The server never sees audio: recognition happens in the browser and only the
 * final transcript is posted to /api/chat, which keeps the round trip fast.
 */

interface SpeechRecognitionAlternativeLike {
  transcript: string;
}
interface SpeechRecognitionResultLike {
  0: SpeechRecognitionAlternativeLike;
  isFinal: boolean;
  length: number;
}
interface SpeechRecognitionEventLike {
  resultIndex: number;
  results: { length: number; [index: number]: SpeechRecognitionResultLike };
}
interface SpeechRecognitionLike {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
}
type SpeechRecognitionCtor = new () => SpeechRecognitionLike;

function recognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export function isSpeechRecognitionSupported(): boolean {
  return recognitionCtor() !== null;
}

export interface DictationHandlers {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (message: string) => void;
  onEnd: () => void;
}

/** Starts dictation. Returns a stop function, or null if unsupported. */
export function startDictation(handlers: DictationHandlers): (() => void) | null {
  const Ctor = recognitionCtor();
  if (!Ctor) {
    handlers.onError(
      "This browser has no Web Speech API. Voice input works in Chrome, Edge and Safari.",
    );
    return null;
  }

  const recognition = new Ctor();
  recognition.lang = "en-US";
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  let finalText = "";

  recognition.onresult = (event) => {
    let interim = "";
    for (let i = event.resultIndex; i < event.results.length; i += 1) {
      const result = event.results[i];
      const text = result[0].transcript;
      if (result.isFinal) finalText += text;
      else interim += text;
    }
    if (interim) handlers.onInterim(interim);
  };

  recognition.onerror = (event) => {
    if (event.error === "no-speech") handlers.onError("I didn't catch that — try again.");
    else if (event.error === "not-allowed")
      handlers.onError("Microphone permission was denied. Enable it in your browser settings.");
    else handlers.onError(`Speech recognition error: ${event.error}`);
  };

  recognition.onend = () => {
    const text = finalText.trim();
    if (text) handlers.onFinal(text);
    handlers.onEnd();
  };

  recognition.start();
  return () => recognition.stop();
}

let currentAudio: HTMLAudioElement | null = null;

export function stopSpeaking(): void {
  if (currentAudio) {
    currentAudio.pause();
    currentAudio = null;
  }
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}

/** Speaks `text`. Resolves with the engine that was actually used. */
export async function speak(text: string): Promise<"elevenlabs" | "browser" | "none"> {
  stopSpeaking();
  if (!text.trim()) return "none";

  try {
    const response = await fetch("/api/voice/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    });

    if (response.ok && response.headers.get("Content-Type")?.includes("audio")) {
      const url = URL.createObjectURL(await response.blob());
      const audio = new Audio(url);
      currentAudio = audio;
      await audio.play();
      audio.onended = () => URL.revokeObjectURL(url);
      return "elevenlabs";
    }
  } catch {
    /* fall through to the browser voice */
  }

  return speakWithBrowser(text) ? "browser" : "none";
}

function speakWithBrowser(text: string): boolean {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return false;
  const utterance = new SpeechSynthesisUtterance(text);
  utterance.rate = 1.02;
  utterance.pitch = 1;
  const preferred = window.speechSynthesis
    .getVoices()
    .find((v) => /en-(GB|US)/.test(v.lang) && /female|samantha|karen|serena/i.test(v.name));
  if (preferred) utterance.voice = preferred;
  window.speechSynthesis.speak(utterance);
  return true;
}
