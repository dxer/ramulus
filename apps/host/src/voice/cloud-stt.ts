// Zero-SDK Cloud STT adapters for OpenAI-compatible transcriptions,
// Alibaba Cloud DashScope Qwen-ASR, and Volcengine Doubao Realtime WebSocket.
import { randomUUID } from "node:crypto";
import { extname } from "node:path";
import {
  type CloudSttPresetId,
  type CloudSttProtocol,
  type CloudSttTestResult,
  getCloudSttPreset,
  type VoiceTerm,
} from "@ramulus/core";
import { type RawData, WebSocket } from "ws";
import { VoiceError } from "./recognizer.ts";

export const CLOUD_STT_VAULT_NAMESPACE = "voice_cloud_stt";
const DEFAULT_CLOUD_STT_TIMEOUT_MS = 45_000;
const DEFAULT_CLOUD_TEST_TIMEOUT_MS = 15_000;
const VOLCENGINE_PCM_CHUNK_BYTES = 6_400; // 200 ms @ 16 kHz 16-bit mono PCM
const MAX_TERMS_PROMPT_CHARS = 600;

export interface CloudSttSecretsStore {
  readInternalSecret(namespace: string, key: string): string | null;
  setInternalSecret(namespace: string, key: string, value: string | null): void;
}

export interface CloudSttTranscribeParams {
  preset: CloudSttPresetId;
  baseUrl: string;
  model: string;
  apiKey: string;
  appId?: string | null;
  bytes: Buffer;
  mime: string;
  fileName?: string | undefined;
  language?: string | undefined;
  terms?: readonly VoiceTerm[] | undefined;
  signal?: AbortSignal | undefined;
  fetchFn?: typeof fetch | undefined;
  ensurePcm16kMono?: (() => Promise<Buffer>) | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
}

export interface CloudSttAdapterResult {
  text: string;
  language: string | null;
  durationMs: number;
  preset: CloudSttPresetId;
  model: string;
}

export function cloudSttApiKeySecretName(preset: CloudSttPresetId): string {
  return `apiKey:${preset}`;
}

export function cloudSttAppIdSecretName(preset: CloudSttPresetId): string {
  return `appId:${preset}`;
}

export function maskCloudSttSecret(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  if (!trimmed) return null;
  if (trimmed.length <= 4) return "••••";
  if (trimmed.length <= 8) return `•••${trimmed.slice(-3)}`;
  const prefixMatch = /^(sk-proj-|sk-ws-|sk-|pk-|gsk_|ak-|vk-)/i.exec(trimmed);
  if (prefixMatch?.[0]) {
    return `${prefixMatch[0]}…${trimmed.slice(-4)}`;
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(trimmed)) {
    return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
  }
  return `${trimmed.slice(0, 3)}…${trimmed.slice(-4)}`;
}

export function redactSecretsFromText(text: string, secrets: readonly (string | null | undefined)[]): string {
  let out = text;
  for (const raw of secrets) {
    const secret = raw?.trim();
    if (!secret) continue;
    if (secret.length >= 4) {
      if (out.includes(secret)) out = out.split(secret).join("[REDACTED]");
      continue;
    }
    const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "g"), "[REDACTED]");
  }
  return out;
}

export function createSilentProbePcm16k(durationMs = 400): Buffer {
  const sampleCount = Math.max(1, Math.round((16_000 * durationMs) / 1000));
  return Buffer.alloc(sampleCount * 2);
}

export function createSilentProbeWav16k(durationMs = 400): Buffer {
  const pcm = createSilentProbePcm16k(durationMs);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.byteLength, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16_000, 24);
  header.writeUInt32LE(32_000, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.byteLength, 40);
  return Buffer.concat([header, pcm]);
}

export function buildVoiceTermsPrompt(
  terms?: readonly VoiceTerm[],
  maxChars = MAX_TERMS_PROMPT_CHARS,
): string | undefined {
  if (!terms?.length) return undefined;
  const seen = new Set<string>();
  const picked: string[] = [];
  let length = 0;
  for (const entry of terms) {
    const term = entry.term.trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    const nextLength = length + (picked.length > 0 ? 2 : 0) + term.length;
    if (nextLength > maxChars) break;
    seen.add(key);
    picked.push(term);
    length = nextLength;
  }
  return picked.length > 0 ? picked.join(", ") : undefined;
}

function normalizeLanguageCode(language?: string): string | undefined {
  const trimmed = language?.trim();
  if (!trimmed || trimmed.toLowerCase() === "auto") return undefined;
  const base = trimmed.split(/[-_]/, 1)[0]?.toLowerCase() ?? "";
  return base || undefined;
}

function normalizeAudioMimeAndExt(mime: string, fileName?: string): { mime: string; ext: string; fileName: string } {
  const cleanMime = mime.split(";", 1)[0]?.trim().toLowerCase() || "audio/wav";
  const fromName = fileName ? extname(fileName).replace(/^\./, "").toLowerCase() : "";
  if (fromName && /^(wav|mp3|m4a|mp4|ogg|webm|flac|mpeg|mpga|aac)$/.test(fromName)) {
    const inferredMime =
      cleanMime && cleanMime !== "application/octet-stream"
        ? cleanMime
        : fromName === "mp3"
          ? "audio/mpeg"
          : `audio/${fromName}`;
    return { mime: inferredMime, ext: fromName, fileName: fileName ?? `audio.${fromName}` };
  }
  if (cleanMime === "audio/mpeg" || cleanMime === "audio/mp3")
    return { mime: "audio/mpeg", ext: "mp3", fileName: "audio.mp3" };
  if (cleanMime === "audio/mp4" || cleanMime === "audio/m4a" || cleanMime === "audio/x-m4a") {
    return { mime: "audio/mp4", ext: "m4a", fileName: "audio.m4a" };
  }
  if (cleanMime === "audio/ogg") return { mime: "audio/ogg", ext: "ogg", fileName: "audio.ogg" };
  if (cleanMime === "audio/webm" || cleanMime === "video/webm")
    return { mime: "audio/webm", ext: "webm", fileName: "audio.webm" };
  if (cleanMime === "audio/flac") return { mime: "audio/flac", ext: "flac", fileName: "audio.flac" };
  return { mime: "audio/wav", ext: "wav", fileName: "audio.wav" };
}

function normalizeBaseUrl(raw: string, protocol: CloudSttProtocol): string {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) {
    throw new VoiceError(400, "cloud_stt_invalid_url", "Cloud STT Base URL is required.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new VoiceError(400, "cloud_stt_invalid_url", "Cloud STT Base URL must be a valid URL.");
  }
  if (protocol === "volcengine_realtime") {
    if (parsed.protocol === "http:") parsed.protocol = "ws:";
    else if (parsed.protocol === "https:") parsed.protocol = "wss:";
    if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
      throw new VoiceError(400, "cloud_stt_invalid_url", "Volcengine Realtime endpoint must use ws:// or wss://.");
    }
    return parsed.toString().replace(/\/+$/, "");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new VoiceError(400, "cloud_stt_invalid_url", "Cloud STT Base URL must use http:// or https://.");
  }
  return parsed.toString().replace(/\/+$/, "");
}

function createTimeoutSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): {
  signal: AbortSignal;
  cleanup: () => void;
  didTimeout: () => boolean;
} {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`Cloud STT request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      clearTimeout(timer);
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    },
  };
}

interface ParsedProviderError {
  providerCode?: string;
  providerMessage?: string;
}

function parseProviderErrorBody(bodyText: string): ParsedProviderError {
  const trimmed = bodyText.trim();
  if (!trimmed) return {};
  try {
    const json = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj = json.error && typeof json.error === "object" ? (json.error as Record<string, unknown>) : null;
    const headerObj = json.header && typeof json.header === "object" ? (json.header as Record<string, unknown>) : null;
    const codeRaw = errObj?.code ?? json.code ?? headerObj?.code;
    const msgRaw = errObj?.message ?? json.message ?? headerObj?.message;
    return {
      ...(codeRaw !== undefined && codeRaw !== null ? { providerCode: String(codeRaw) } : {}),
      ...(typeof msgRaw === "string" && msgRaw.trim() ? { providerMessage: msgRaw.trim() } : {}),
    };
  } catch {
    return { providerMessage: trimmed.slice(0, 300) };
  }
}

function classifyProviderError(
  status: number,
  bodyText: string,
  secrets: readonly (string | null | undefined)[],
  headerCode?: string | null,
  headerMessage?: string | null,
): VoiceError {
  const parsed = parseProviderErrorBody(bodyText);
  const combinedCode = (parsed.providerCode ?? headerCode ?? "").trim();
  const combinedMessage = redactSecretsFromText(
    [parsed.providerMessage, headerMessage].filter(Boolean).join(" — ") || bodyText.trim().slice(0, 240),
    secrets,
  );
  const lower = `${combinedCode} ${combinedMessage}`.toLowerCase();

  if (
    status === 402 ||
    lower.includes("arrearage") ||
    lower.includes("insufficient_quota") ||
    lower.includes("insufficient balance") ||
    lower.includes("allocationquota") ||
    lower.includes("billing")
  ) {
    return new VoiceError(
      503,
      "cloud_stt_quota",
      combinedMessage
        ? `Provider account balance or quota is unavailable (${combinedMessage}). Check billing or credits in the provider console.`
        : "Provider account balance or quota is unavailable. Check billing or credits in the provider console.",
    );
  }
  if (
    status === 401 ||
    lower.includes("invalid x-api-key") ||
    lower.includes("invalid_api_key") ||
    lower.includes("unauthorized")
  ) {
    return new VoiceError(
      503,
      "cloud_stt_auth",
      "API key was rejected by the provider (401). Verify the key and provider region in Settings › Voice.",
    );
  }
  if (status === 403 || lower.includes("not granted") || combinedCode === "45000030") {
    return new VoiceError(
      503,
      "cloud_stt_forbidden",
      combinedMessage
        ? `Provider denied access (403: ${combinedMessage}). Confirm this model/service is enabled for your key.`
        : "Provider denied access (403). Confirm this model/service is enabled for your key.",
    );
  }
  if (status === 404 || lower.includes("model_not_found") || lower.includes("does not exist")) {
    return new VoiceError(
      404,
      "cloud_stt_not_found",
      combinedMessage
        ? `Endpoint or model was not found (${combinedMessage}). Verify Base URL and model ID.`
        : "Endpoint or model was not found (404). Verify Base URL and model ID.",
    );
  }
  if (status === 429 || lower.includes("rate_limit") || lower.includes("too many requests")) {
    return new VoiceError(
      503,
      "cloud_stt_rate_limited",
      "Provider rate limit exceeded (429). Retry shortly or enable local fallback.",
    );
  }
  if (status === 400) {
    return new VoiceError(
      400,
      "cloud_stt_bad_request",
      combinedMessage ? `Provider rejected the request: ${combinedMessage}` : "Provider rejected the request (400).",
    );
  }
  return new VoiceError(
    503,
    "cloud_stt_upstream_error",
    combinedMessage ? `Cloud STT failed (HTTP ${status}): ${combinedMessage}` : `Cloud STT failed with HTTP ${status}.`,
  );
}

async function transcribeOpenAiCompatible(
  params: CloudSttTranscribeParams,
  baseUrl: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  startedAt: number,
  now: () => number,
): Promise<CloudSttAdapterResult> {
  const endpoint = baseUrl.endsWith("/audio/transcriptions") ? baseUrl : `${baseUrl}/audio/transcriptions`;
  const audio = normalizeAudioMimeAndExt(params.mime, params.fileName);
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(params.bytes)], { type: audio.mime }), audio.fileName);
  form.append("model", params.model);
  form.append("response_format", "json");
  const lang = normalizeLanguageCode(params.language);
  if (lang) form.append("language", lang);
  const prompt = buildVoiceTermsPrompt(params.terms);
  if (prompt) form.append("prompt", prompt);

  const timeout = createTimeoutSignal(timeoutMs, params.signal);
  try {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${params.apiKey}` },
      body: form,
      signal: timeout.signal,
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw classifyProviderError(res.status, bodyText, [params.apiKey, params.appId]);
    }
    let text = "";
    let detectedLang: string | null = lang ?? null;
    const trimmed = bodyText.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed) as { text?: unknown; language?: unknown };
        if (typeof parsed.text === "string") text = parsed.text;
        if (typeof parsed.language === "string" && parsed.language.trim()) {
          detectedLang = parsed.language.trim();
        }
      } catch {
        text = trimmed;
      }
    }
    return {
      text: text.trim(),
      language: detectedLang,
      durationMs: Math.max(0, now() - startedAt),
      preset: params.preset,
      model: params.model,
    };
  } catch (err) {
    if (err instanceof VoiceError) throw err;
    if (timeout.didTimeout()) {
      throw new VoiceError(
        503,
        "cloud_stt_timeout",
        `Cloud STT request timed out after ${Math.round(timeoutMs / 1000)}s.`,
      );
    }
    if (params.signal?.aborted) {
      throw new VoiceError(409, "aborted", "Cloud STT request was aborted.");
    }
    const msg = redactSecretsFromText(err instanceof Error ? err.message : String(err), [params.apiKey, params.appId]);
    throw new VoiceError(503, "cloud_stt_network", `Could not reach Cloud STT endpoint: ${msg}`);
  } finally {
    timeout.cleanup();
  }
}

function extractChatCompletionText(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const choices = (payload as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const message = (choices[0] as { message?: { content?: unknown } } | undefined)?.message;
  const content = message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

async function transcribeDashScopeQwenAsr(
  params: CloudSttTranscribeParams,
  baseUrl: string,
  fetchFn: typeof fetch,
  timeoutMs: number,
  startedAt: number,
  now: () => number,
): Promise<CloudSttAdapterResult> {
  const endpoint = baseUrl.endsWith("/chat/completions") ? baseUrl : `${baseUrl}/chat/completions`;
  const audio = normalizeAudioMimeAndExt(params.mime, params.fileName);
  const dataUri = `data:${audio.mime};base64,${params.bytes.toString("base64")}`;
  const lang = normalizeLanguageCode(params.language);
  const prompt = buildVoiceTermsPrompt(params.terms);

  const messages: unknown[] = [];
  if (prompt) {
    messages.push({ role: "system", content: prompt });
  }
  messages.push({
    role: "user",
    content: [
      {
        type: "input_audio",
        input_audio: {
          data: dataUri,
          format: audio.ext,
        },
      },
    ],
  });

  const body: Record<string, unknown> = {
    model: params.model,
    messages,
    stream: false,
    asr_options: {
      enable_itn: true,
      ...(lang ? { language: lang } : {}),
    },
  };

  const timeout = createTimeoutSignal(timeoutMs, params.signal);
  try {
    const res = await fetchFn(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${params.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      signal: timeout.signal,
    });
    const bodyText = await res.text();
    if (!res.ok) {
      throw classifyProviderError(res.status, bodyText, [params.apiKey, params.appId]);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new VoiceError(503, "cloud_stt_invalid_response", "DashScope returned a non-JSON response.");
    }
    return {
      text: extractChatCompletionText(parsed).trim(),
      language: lang ?? null,
      durationMs: Math.max(0, now() - startedAt),
      preset: params.preset,
      model: params.model,
    };
  } catch (err) {
    if (err instanceof VoiceError) throw err;
    if (timeout.didTimeout()) {
      throw new VoiceError(
        503,
        "cloud_stt_timeout",
        `DashScope STT request timed out after ${Math.round(timeoutMs / 1000)}s.`,
      );
    }
    if (params.signal?.aborted) {
      throw new VoiceError(409, "aborted", "Cloud STT request was aborted.");
    }
    const msg = redactSecretsFromText(err instanceof Error ? err.message : String(err), [params.apiKey, params.appId]);
    throw new VoiceError(503, "cloud_stt_network", `Could not reach DashScope endpoint: ${msg}`);
  } finally {
    timeout.cleanup();
  }
}

function extractCanonical16kMonoPcmFromWav(bytes: Buffer): Buffer | null {
  if (bytes.byteLength <= 44) return null;
  if (bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE") return null;
  if (bytes.toString("ascii", 12, 16) !== "fmt ") return null;
  if (bytes.readUInt16LE(20) !== 1 || bytes.readUInt16LE(22) !== 1) return null;
  if (bytes.readUInt32LE(24) !== 16_000 || bytes.readUInt16LE(34) !== 16) return null;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = bytes.toString("ascii", offset, offset + 4);
    const size = bytes.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(bytes.byteLength, start + size);
    if (id === "data") return bytes.subarray(start, end);
    offset = start + size + (size % 2);
  }
  return null;
}

function rawDataToString(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return raw.toString("utf8");
}

async function transcribeVolcengineRealtime(
  params: CloudSttTranscribeParams,
  wsUrl: string,
  timeoutMs: number,
  startedAt: number,
  now: () => number,
): Promise<CloudSttAdapterResult> {
  let pcm = extractCanonical16kMonoPcmFromWav(params.bytes);
  if (!pcm) {
    if (!params.ensurePcm16kMono) {
      throw new VoiceError(
        400,
        "unsupported_audio_format",
        "Volcengine Realtime requires 16 kHz mono 16-bit PCM audio.",
      );
    }
    pcm = await params.ensurePcm16kMono();
  }
  if (pcm.byteLength === 0) {
    throw new VoiceError(400, "empty_audio", "Audio payload is empty.");
  }

  return await new Promise<CloudSttAdapterResult>((resolvePromise, rejectPromise) => {
    const ws = new WebSocket(wsUrl, {
      headers: {
        "X-Api-Key": params.apiKey,
      },
    });
    let settled = false;
    let audioSent = false;
    let completedReceived = false;
    const completedParts: string[] = [];
    let lastPartial = "";

    const cleanup = () => {
      clearTimeout(timer);
      params.signal?.removeEventListener("abort", onAbort);
    };
    const finishOk = (text: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
      resolvePromise({
        text: text.trim(),
        language: null,
        durationMs: Math.max(0, now() - startedAt),
        preset: params.preset,
        model: params.model,
      });
    };
    const finishErr = (err: VoiceError) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        ws.close();
      } catch {
        // ignore close errors
      }
      rejectPromise(err);
    };

    const timer = setTimeout(() => {
      finishErr(
        new VoiceError(
          503,
          "cloud_stt_timeout",
          `Volcengine Realtime STT timed out after ${Math.round(timeoutMs / 1000)}s.`,
        ),
      );
    }, timeoutMs);

    const onAbort = () => {
      finishErr(new VoiceError(409, "aborted", "Cloud STT request was aborted."));
    };
    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
        return;
      }
      params.signal.addEventListener("abort", onAbort, { once: true });
    }

    ws.on("unexpected-response", (_req, res) => {
      let body = "";
      res.on("data", (chunk: Buffer | string) => {
        body += chunk.toString();
      });
      res.on("end", () => {
        const status = res.statusCode ?? 502;
        const headerCode =
          typeof res.headers["x-api-status-code"] === "string" ? res.headers["x-api-status-code"] : null;
        const headerMessage = typeof res.headers["x-api-message"] === "string" ? res.headers["x-api-message"] : null;
        finishErr(classifyProviderError(status, body, [params.apiKey, params.appId], headerCode, headerMessage));
      });
    });

    ws.on("open", () => {
      // Live-verified 2026 Volcengine Realtime rule:
      // omit `session.audio.input.transcription.language` for seed-asr-realtime-* models.
      ws.send(
        JSON.stringify({
          type: "session.create",
          event_id: randomUUID(),
          session: {
            type: "transcription",
            audio: {
              input: {
                format: { type: "pcm", rate: 16_000 },
                transcription: { model: params.model },
                turn_detection: null,
              },
            },
          },
        }),
      );
    });

    ws.on("message", (raw) => {
      if (settled) return;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawDataToString(raw)) as Record<string, unknown>;
      } catch {
        return;
      }
      const type = typeof msg.type === "string" ? msg.type : "";
      if (type === "session.created" && !audioSent) {
        audioSent = true;
        for (let offset = 0; offset < pcm.byteLength; offset += VOLCENGINE_PCM_CHUNK_BYTES) {
          const slice = pcm.subarray(offset, offset + VOLCENGINE_PCM_CHUNK_BYTES);
          ws.send(
            JSON.stringify({
              type: "input_audio_buffer.append",
              event_id: randomUUID(),
              audio: slice.toString("base64"),
            }),
          );
        }
        ws.send(JSON.stringify({ type: "input_audio_buffer.commit", event_id: randomUUID() }));
        ws.send(JSON.stringify({ type: "session.close", event_id: randomUUID() }));
        return;
      }
      if (type === "conversation.item.input_audio_transcription.partial") {
        if (typeof msg.partial_transcript === "string") {
          lastPartial = msg.partial_transcript;
        }
        return;
      }
      if (type === "conversation.item.input_audio_transcription.completed") {
        completedReceived = true;
        if (typeof msg.transcript === "string" && msg.transcript.trim()) {
          completedParts.push(msg.transcript.trim());
        }
        return;
      }
      if (type === "session.closed") {
        const text = completedReceived ? completedParts.join(" ") : lastPartial;
        finishOk(text);
        return;
      }
      if (type === "session.failed" || type === "error") {
        const errObj = msg.error && typeof msg.error === "object" ? (msg.error as Record<string, unknown>) : null;
        const code = typeof errObj?.code === "string" ? errObj.code : "";
        const errMsg = redactSecretsFromText(
          typeof errObj?.message === "string" ? errObj.message : "Volcengine Realtime session failed",
          [params.apiKey, params.appId],
        );
        const status =
          code === "invalid_value" || code === "missing_required_parameter"
            ? 400
            : code.includes("auth") || code.includes("key")
              ? 401
              : 502;
        finishErr(classifyProviderError(status, JSON.stringify({ error: { code, message: errMsg } }), [params.apiKey]));
      }
    });

    ws.on("error", (err) => {
      const msg = redactSecretsFromText(err.message || "WebSocket connection failed", [params.apiKey, params.appId]);
      finishErr(new VoiceError(503, "cloud_stt_network", `Volcengine Realtime connection failed: ${msg}`));
    });

    ws.on("close", (code, reasonBuf) => {
      if (settled) return;
      if (completedReceived) {
        finishOk(completedParts.join(" "));
        return;
      }
      const reason = redactSecretsFromText(reasonBuf.toString("utf8").trim(), [params.apiKey, params.appId]);
      finishErr(
        new VoiceError(
          503,
          "cloud_stt_ws_closed",
          reason
            ? `Volcengine Realtime closed unexpectedly (code ${code}: ${reason}).`
            : `Volcengine Realtime closed unexpectedly (code ${code}).`,
        ),
      );
    });
  });
}

export async function transcribeWithCloudStt(params: CloudSttTranscribeParams): Promise<CloudSttAdapterResult> {
  const apiKey = params.apiKey.trim();
  if (!apiKey) {
    throw new VoiceError(400, "cloud_stt_not_configured", "Cloud STT API key is not configured.");
  }
  const model = params.model.trim();
  if (!model) {
    throw new VoiceError(400, "cloud_stt_invalid_model", "Cloud STT model ID is required.");
  }
  const presetDef = getCloudSttPreset(params.preset);
  const baseUrl = normalizeBaseUrl(params.baseUrl, presetDef.protocol);
  const fetchFn = params.fetchFn ?? fetch;
  const now = params.now ?? (() => Date.now());
  const timeoutMs = params.timeoutMs ?? DEFAULT_CLOUD_STT_TIMEOUT_MS;
  const startedAt = now();

  const normalizedParams: CloudSttTranscribeParams = { ...params, apiKey, model };
  if (presetDef.protocol === "openai_transcriptions") {
    return await transcribeOpenAiCompatible(normalizedParams, baseUrl, fetchFn, timeoutMs, startedAt, now);
  }
  if (presetDef.protocol === "dashscope_qwen_asr") {
    return await transcribeDashScopeQwenAsr(normalizedParams, baseUrl, fetchFn, timeoutMs, startedAt, now);
  }
  return await transcribeVolcengineRealtime(normalizedParams, baseUrl, timeoutMs, startedAt, now);
}

export async function testCloudSttConnection(params: {
  preset: CloudSttPresetId;
  baseUrl: string;
  model: string;
  apiKey: string;
  appId?: string | null;
  signal?: AbortSignal | undefined;
  fetchFn?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
  now?: (() => number) | undefined;
}): Promise<CloudSttTestResult> {
  const now = params.now ?? (() => Date.now());
  const startedAt = now();
  const apiKey = params.apiKey.trim();
  const model = params.model.trim();
  const baseUrl = params.baseUrl.trim();
  if (!apiKey) {
    return {
      ok: false,
      latencyMs: 0,
      preset: params.preset,
      model,
      code: "cloud_stt_not_configured",
      message: "Enter or save an API key before testing the connection.",
    };
  }
  if (!baseUrl) {
    return {
      ok: false,
      latencyMs: 0,
      preset: params.preset,
      model,
      code: "cloud_stt_invalid_url",
      message: "Base URL is required before testing the connection.",
    };
  }
  if (!model) {
    return {
      ok: false,
      latencyMs: 0,
      preset: params.preset,
      model,
      code: "cloud_stt_invalid_model",
      message: "Model ID is required before testing the connection.",
    };
  }

  try {
    const silentWav = createSilentProbeWav16k(400);
    const result = await transcribeWithCloudStt({
      preset: params.preset,
      baseUrl,
      model,
      apiKey,
      appId: params.appId ?? null,
      bytes: silentWav,
      mime: "audio/wav",
      fileName: "probe-400ms.wav",
      signal: params.signal,
      fetchFn: params.fetchFn,
      timeoutMs: params.timeoutMs ?? DEFAULT_CLOUD_TEST_TIMEOUT_MS,
      now,
    });
    return {
      ok: true,
      latencyMs: result.durationMs,
      preset: params.preset,
      model,
      message: `Connected (${result.durationMs} ms).`,
    };
  } catch (err) {
    const latencyMs = Math.max(0, now() - startedAt);
    if (err instanceof VoiceError) {
      const safeMsg = redactSecretsFromText(err.message, [apiKey, params.appId]);
      return {
        ok: false,
        latencyMs,
        preset: params.preset,
        model,
        code: err.code,
        message: safeMsg,
      };
    }
    const safeMsg = redactSecretsFromText(err instanceof Error ? err.message : String(err), [apiKey, params.appId]);
    return {
      ok: false,
      latencyMs,
      preset: params.preset,
      model,
      code: "cloud_stt_failed",
      message: safeMsg,
    };
  }
}
