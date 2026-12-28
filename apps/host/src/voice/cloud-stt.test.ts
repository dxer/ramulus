import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { SecretVault } from "../security/vault.ts";
import { openDb } from "../storage/db.ts";
import { Repo } from "../storage/repo.ts";
import {
  createSilentProbeWav16k,
  maskCloudSttSecret,
  redactSecretsFromText,
  testCloudSttConnection,
  transcribeWithCloudStt,
} from "./cloud-stt.ts";
import { LocalVoiceManager, wrapPcm16kMonoWav } from "./stt-manager.ts";

const cleanupCallbacks: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanupCallbacks.length > 0) {
    const fn = cleanupCallbacks.pop();
    if (fn) await fn();
  }
});

async function startMockHttpServer(
  handler: (req: IncomingMessage, body: Buffer) => { status?: number; headers?: Record<string, string>; body: string },
): Promise<{ baseUrl: string; requests: Array<{ url: string; headers: IncomingMessage["headers"]; body: Buffer }> }> {
  const requests: Array<{ url: string; headers: IncomingMessage["headers"]; body: Buffer }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push({ url: req.url ?? "", headers: req.headers, body });
      const reply = handler(req, body);
      res.writeHead(reply.status ?? 200, { "content-type": "application/json", ...(reply.headers ?? {}) });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanupCallbacks.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  return { baseUrl: `http://127.0.0.1:${port}`, requests };
}

async function startMockVolcengineWsServer(options?: {
  rejectUpgrade?: { status: number; code?: string; message?: string; body?: string };
  failSession?: { code: string; message: string };
  transcript?: string;
  closeEarlyCode?: number;
}) {
  const receivedFrames: Array<Record<string, unknown>> = [];
  const receivedHeaders: Array<IncomingMessage["headers"]> = [];
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true });

  server.on("upgrade", (req, socket, head) => {
    receivedHeaders.push(req.headers);
    if (options?.rejectUpgrade) {
      const { status, code, message, body = "" } = options.rejectUpgrade;
      const lines = [
        `HTTP/1.1 ${status} Error`,
        "Content-Type: application/json",
        ...(code ? [`X-Api-Status-Code: ${code}`] : []),
        ...(message ? [`X-Api-Message: ${message}`] : []),
        `Content-Length: ${Buffer.byteLength(body)}`,
        "",
        body,
      ];
      socket.write(lines.join("\r\n"));
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        receivedFrames.push(msg);
        if (msg.type === "session.create") {
          if (options?.failSession) {
            ws.send(JSON.stringify({ type: "session.failed", error: options.failSession }));
            return;
          }
          if (options?.closeEarlyCode) {
            ws.close(options.closeEarlyCode, "closed early");
            return;
          }
          ws.send(JSON.stringify({ type: "session.created", session: { id: "sess-test-1" } }));
        } else if (msg.type === "input_audio_buffer.commit") {
          ws.send(JSON.stringify({ type: "input_audio_buffer.committed" }));
          ws.send(
            JSON.stringify({
              type: "conversation.item.input_audio_transcription.completed",
              transcript: options?.transcript ?? "你好，欢迎使用豆包语音识别。",
            }),
          );
        } else if (msg.type === "session.close") {
          ws.send(JSON.stringify({ type: "session.closed" }));
        }
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  cleanupCallbacks.push(async () => {
    wss.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    wsUrl: `ws://127.0.0.1:${port}/api/v3/speech-to-text/realtime`,
    receivedFrames,
    receivedHeaders,
  };
}

function createVoiceTestEnv(options: { getEnv?: () => NodeJS.ProcessEnv; platform?: NodeJS.Platform } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ramulus-cloud-stt-test-"));
  const db = openDb(join(dir, "host.db"));
  const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
  const vault = new SecretVault(dir, "host-test-1", repo, { ...process.env, RAMULUS_VAULT_KEYCHAIN: "off" });
  const manager = new LocalVoiceManager({
    repo,
    vault,
    modelsDir: join(dir, "models"),
    autoInstallRuntime: false,
    ...(options.getEnv ? { getEnv: options.getEnv } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
  });
  cleanupCallbacks.push(async () => {
    await manager.close();
    vault.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, db, repo, vault, manager };
}

describe("Cloud STT masking & redaction", () => {
  it("preserves recognizable provider prefixes without exposing secret body", () => {
    expect(maskCloudSttSecret("sk-proj-abcdef1234567890wxyz")).toBe("sk-proj-…wxyz");
    expect(maskCloudSttSecret("sk-ws-abcdef12345678909876")).toBe("sk-ws-…9876");
    expect(maskCloudSttSecret("sk-1234567890abcd")).toBe("sk-…abcd");
    expect(maskCloudSttSecret("pk-1234567890efgh")).toBe("pk-…efgh");
    expect(maskCloudSttSecret("gsk_1234567890ijkl")).toBe("gsk_…ijkl");
    expect(maskCloudSttSecret("12345678-1234-4abc-9def-1234567890ab")).toBe("1234…90ab");
    expect(maskCloudSttSecret("abcd")).toBe("••••");
    expect(maskCloudSttSecret("   ")).toBeNull();
  });

  it("redacts raw secrets echoed back in error strings", () => {
    const secret = "sk-proj-super-secret-value-9999";
    expect(redactSecretsFromText(`Upstream rejected key ${secret} at edge`, [secret])).toBe(
      "Upstream rejected key [REDACTED] at edge",
    );
    expect(redactSecretsFromText("keys 1234 and k9x2p", ["1234", "k9x2p"])).toBe("keys [REDACTED] and [REDACTED]");
    expect(redactSecretsFromText("ab is unable to connect", ["ab"])).toBe("[REDACTED] is unable to connect");
  });
});

describe("Cloud STT protocol adapters (real local Mock HTTP & WS)", () => {
  it("openai_transcriptions sends multipart file, Bearer auth, normalized language, and terms prompt", async () => {
    const mock = await startMockHttpServer(() => ({
      body: JSON.stringify({ text: "hello ramulus worktree", language: "en" }),
    }));
    const wav = createSilentProbeWav16k(400);
    const res = await transcribeWithCloudStt({
      preset: "openai",
      baseUrl: `${mock.baseUrl}/v1`,
      model: "gpt-transcribe",
      apiKey: "sk-proj-test-openai-key-1234",
      bytes: wav,
      mime: "audio/wav",
      fileName: "clip.wav",
      language: "zh-CN",
      terms: [{ term: "Ramulus" }, { term: "Worktree" }],
    });

    expect(res.text).toBe("hello ramulus worktree");
    expect(res.preset).toBe("openai");
    expect(res.model).toBe("gpt-transcribe");
    expect(mock.requests).toHaveLength(1);
    const req = mock.requests[0]!;
    expect(req.url).toBe("/v1/audio/transcriptions");
    expect(req.headers.authorization).toBe("Bearer sk-proj-test-openai-key-1234");
    const bodyStr = req.body.toString("utf8");
    expect(bodyStr).toContain('name="model"');
    expect(bodyStr).toContain("gpt-transcribe");
    expect(bodyStr).toContain('name="language"');
    expect(bodyStr).toContain("\r\n\r\nzh\r\n");
    expect(bodyStr).toContain('name="prompt"');
    expect(bodyStr).toContain("Ramulus, Worktree");
  });

  it("openai_transcriptions omits language when set to auto", async () => {
    const mock = await startMockHttpServer(() => ({
      body: JSON.stringify({ text: "auto detected" }),
    }));
    const res = await transcribeWithCloudStt({
      preset: "groq",
      baseUrl: `${mock.baseUrl}/openai/v1`,
      model: "whisper-large-v3-turbo",
      apiKey: "gsk_test_groq_key_1234",
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
      language: "auto",
    });

    expect(res.text).toBe("auto detected");
    expect(mock.requests[0]!.body.toString("utf8")).not.toContain('name="language"');
  });

  it("dashscope_qwen_asr sends chat/completions input_audio data URI and asr_options", async () => {
    const mock = await startMockHttpServer(() => ({
      body: JSON.stringify({
        choices: [{ message: { content: [{ type: "text", text: "阿里云百炼语音测试" }] } }],
      }),
    }));
    const res = await transcribeWithCloudStt({
      preset: "dashscope",
      baseUrl: `${mock.baseUrl}/compatible-mode/v1`,
      model: "qwen3-asr-flash",
      apiKey: "sk-ws-dashscope-test-5678",
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
      language: "zh",
      terms: [{ term: "Ramulus" }],
    });

    expect(res.text).toBe("阿里云百炼语音测试");
    expect(mock.requests[0]!.url).toBe("/compatible-mode/v1/chat/completions");
    expect(mock.requests[0]!.headers.authorization).toBe("Bearer sk-ws-dashscope-test-5678");
    const payload = JSON.parse(mock.requests[0]!.body.toString("utf8")) as {
      model: string;
      messages: Array<{ role: string; content: unknown }>;
      asr_options: { enable_itn: boolean; language?: string };
    };
    expect(payload.model).toBe("qwen3-asr-flash");
    expect(payload.asr_options).toEqual({ enable_itn: true, language: "zh" });
    expect(payload.messages[0]).toEqual({ role: "system", content: "Ramulus" });
    const userPart = (
      payload.messages[1]!.content as Array<{ type: string; input_audio: { data: string; format: string } }>
    )[0]!;
    expect(userPart.type).toBe("input_audio");
    expect(userPart.input_audio.format).toBe("wav");
    expect(userPart.input_audio.data.startsWith("data:audio/wav;base64,")).toBe(true);
  });

  it("dashscope_qwen_asr translates HTTP 400 Arrearage into cloud_stt_quota and redacts key", async () => {
    const secret = "sk-ws-sensitive-arrearage-key-9999";
    const mock = await startMockHttpServer(() => ({
      status: 400,
      body: JSON.stringify({
        error: {
          code: "Arrearage",
          message: `Access denied for ${secret}, please make sure your account is in good standing.`,
        },
      }),
    }));
    const probe = await testCloudSttConnection({
      preset: "dashscope",
      baseUrl: `${mock.baseUrl}/compatible-mode/v1`,
      model: "qwen3-asr-flash",
      apiKey: secret,
    });
    expect(probe.ok).toBe(false);
    expect(probe.code).toBe("cloud_stt_quota");
    expect(probe.message).not.toContain(secret);
    expect(probe.message).toContain("[REDACTED]");
  });

  it("volcengine_realtime uses X-Api-Key, omits language, streams PCM chunks, and collects transcript", async () => {
    const mockWs = await startMockVolcengineWsServer({ transcript: "你好，欢迎使用豆包语音识别。" });
    const wav = createSilentProbeWav16k(500);
    const res = await transcribeWithCloudStt({
      preset: "volcengine",
      baseUrl: mockWs.wsUrl,
      model: "seed-asr-realtime-2.5-261225",
      apiKey: "12345678-1234-4abc-9def-1234567890ab",
      bytes: wav,
      mime: "audio/wav",
      language: "zh",
    });

    expect(res.text).toBe("你好，欢迎使用豆包语音识别。");
    expect(mockWs.receivedHeaders[0]?.["x-api-key"]).toBe("12345678-1234-4abc-9def-1234567890ab");

    const createFrame = mockWs.receivedFrames.find((f) => f.type === "session.create") as {
      session: {
        type: string;
        audio: {
          input: {
            format: { type: string; rate: number };
            transcription: Record<string, unknown>;
            turn_detection: null;
          };
        };
      };
    };
    expect(createFrame).toBeDefined();
    expect(createFrame.session.audio.input.format).toEqual({ type: "pcm", rate: 16000 });
    expect(createFrame.session.audio.input.turn_detection).toBeNull();
    expect(createFrame.session.audio.input.transcription).toEqual({ model: "seed-asr-realtime-2.5-261225" });
    expect(createFrame.session.audio.input.transcription.language).toBeUndefined();

    const appends = mockWs.receivedFrames.filter((f) => f.type === "input_audio_buffer.append");
    expect(appends.length).toBeGreaterThanOrEqual(2);
    expect(mockWs.receivedFrames.some((f) => f.type === "input_audio_buffer.commit")).toBe(true);
    expect(mockWs.receivedFrames.some((f) => f.type === "session.close")).toBe(true);
  });

  it("volcengine_realtime translates 401/403 upgrade errors and session.failed cleanly", async () => {
    const forbiddenWs = await startMockVolcengineWsServer({
      rejectUpgrade: {
        status: 403,
        code: "45000030",
        message: "[resource_id=volc.bigasr.auc_turbo] requested resource not granted",
      },
    });
    const forbiddenResult = await testCloudSttConnection({
      preset: "volcengine",
      baseUrl: forbiddenWs.wsUrl,
      model: "seed-asr-realtime-2.5-261225",
      apiKey: "12345678-1234-4abc-9def-1234567890ab",
    });
    expect(forbiddenResult.ok).toBe(false);
    expect(forbiddenResult.code).toBe("cloud_stt_forbidden");

    const failedSessionWs = await startMockVolcengineWsServer({
      failSession: { code: "invalid_value", message: "unsupported model parameter" },
    });
    const failedResult = await testCloudSttConnection({
      preset: "volcengine",
      baseUrl: failedSessionWs.wsUrl,
      model: "bad-model",
      apiKey: "12345678-1234-4abc-9def-1234567890ab",
    });
    expect(failedResult.ok).toBe(false);
    expect(failedResult.code).toBe("cloud_stt_bad_request");
  });

  it("translates 401, 404, 429, and invalid URLs cleanly via testCloudSttConnection", async () => {
    for (const [status, expectedCode] of [
      [401, "cloud_stt_auth"],
      [404, "cloud_stt_not_found"],
      [429, "cloud_stt_rate_limited"],
    ] as const) {
      const mock = await startMockHttpServer(() => ({
        status,
        body: JSON.stringify({ error: { message: `status ${status}` } }),
      }));
      const res = await testCloudSttConnection({
        preset: "siliconflow",
        baseUrl: `${mock.baseUrl}/v1`,
        model: "FunAudioLLM/SenseVoiceSmall",
        apiKey: "pk-test-key-1234",
      });
      expect(res.ok).toBe(false);
      expect(res.code).toBe(expectedCode);
    }

    const badUrl = await testCloudSttConnection({
      preset: "custom_openai",
      baseUrl: "not-a-valid-url",
      model: "whisper-1",
      apiKey: "sk-custom-key-1234",
    });
    expect(badUrl.ok).toBe(false);
    expect(badUrl.code).toBe("cloud_stt_invalid_url");
  });
});

describe("LocalVoiceManager Cloud STT persistence, routing, terms & fallback", () => {
  it("stores per-preset keys in SecretVault, never in host_kv, and switches cleanly", async () => {
    const { repo, manager } = createVoiceTestEnv();

    manager.updateConfig({
      sttProvider: "cloud_api",
      cloudStt: { preset: "siliconflow" },
      cloudSttApiKey: "pk-siliconflow-secret-1111",
    });
    manager.updateConfig({
      cloudStt: { preset: "volcengine" },
      cloudSttApiKey: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee2222",
    });

    const kvRaw = JSON.stringify(repo.getKv("voice_config"));
    expect(kvRaw).not.toContain("pk-siliconflow-secret-1111");
    expect(kvRaw).not.toContain("aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeee2222");

    const volcStatus = manager.getStatus().cloudStt!;
    expect(volcStatus.effectivePreset).toBe("volcengine");
    expect(volcStatus.ready).toBe(true);
    expect(volcStatus.apiKeyHint).toBe("aaaa…2222");
    expect(volcStatus.configuredPresets).toEqual(["siliconflow", "volcengine"]);

    // Switching back to siliconflow restores its saved key without re-entering.
    manager.updateConfig({ cloudStt: { preset: "siliconflow" } });
    const sfStatus = manager.getStatus().cloudStt!;
    expect(sfStatus.ready).toBe(true);
    expect(sfStatus.apiKeyHint).toBe("pk-…1111");

    // Clearing active preset key only clears siliconflow, keeping volcengine intact.
    manager.updateConfig({ cloudSttApiKey: null });
    const clearedStatus = manager.getStatus().cloudStt!;
    expect(clearedStatus.configured).toBe(false);
    expect(clearedStatus.apiKeyHint).toBeNull();
    expect(clearedStatus.configuredPresets).toEqual(["volcengine"]);
  });

  it("restores the previous vault key when host_kv persistence fails", () => {
    const { repo, vault, manager } = createVoiceTestEnv();
    manager.updateConfig({
      sttProvider: "cloud_api",
      cloudStt: { preset: "siliconflow" },
      cloudSttApiKey: "pk-old-secret-1111",
    });

    vi.spyOn(repo, "setKv").mockImplementationOnce(() => {
      throw new Error("host_kv write failed");
    });

    expect(() =>
      manager.updateConfig({
        cloudStt: { preset: "siliconflow" },
        cloudSttApiKey: "pk-new-secret-9999",
      }),
    ).toThrow("host_kv write failed");
    expect(vault.readInternalSecret("voice_cloud_stt", "apiKey:siliconflow")).toBe("pk-old-secret-1111");
    expect(repo.getKv("voice_config")).toMatchObject({ cloudStt: { preset: "siliconflow" } });
  });

  it("rejects non-canonical Volcengine WAV input when converters are unavailable", async () => {
    const { manager } = createVoiceTestEnv({
      platform: "linux",
      getEnv: () => ({ ...process.env, PATH: "" }),
    });
    manager.updateConfig({
      sttProvider: "cloud_api",
      cloudStt: { preset: "volcengine", fallbackToLocal: false },
      cloudSttApiKey: "vk-test-secret-9999",
    });

    const pcm = Buffer.alloc(4_410 * 2 * 2);
    const wav = Buffer.alloc(44);
    wav.write("RIFF", 0, "ascii");
    wav.writeUInt32LE(36 + pcm.byteLength, 4);
    wav.write("WAVE", 8, "ascii");
    wav.write("fmt ", 12, "ascii");
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(2, 22);
    wav.writeUInt32LE(44_100, 24);
    wav.writeUInt32LE(176_400, 28);
    wav.writeUInt16LE(4, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36, "ascii");
    wav.writeUInt32LE(pcm.byteLength, 40);

    await expect(
      manager.transcribeAudio({
        bytes: Buffer.concat([wav, pcm]),
        mime: "audio/wav",
        fileName: "stereo-44k.wav",
      }),
    ).rejects.toMatchObject({ code: "unsupported_audio_format" });
  });

  it("transcribes via cloud_api, applies VoiceTerms normalization, and respects fallbackToLocal", async () => {
    const mock = await startMockHttpServer(() => ({
      body: JSON.stringify({ text: "open ramulas workbench" }),
    }));
    const { manager } = createVoiceTestEnv();
    manager.updateConfig({
      sttProvider: "cloud_api",
      terms: [{ term: "Ramulus", aliases: ["ramulas"] }],
      cloudStt: {
        preset: "siliconflow",
        fallbackToLocal: false,
        presets: {
          siliconflow: { baseUrl: `${mock.baseUrl}/v1`, model: "FunAudioLLM/SenseVoiceSmall" },
        },
      },
      cloudSttApiKey: "pk-live-test-key-4321",
    });

    const result = await manager.transcribeAudio({
      bytes: wrapPcm16kMonoWav(Buffer.alloc(3200)),
      mime: "audio/wav",
    });
    expect(result.engine).toBe("cloud_api");
    expect(result.modelId).toBeNull();
    expect(result.cloudProvider).toBe("siliconflow");
    expect(result.cloudModel).toBe("FunAudioLLM/SenseVoiceSmall");
    expect(result.text).toBe("open Ramulus workbench");

    const testResult = await manager.testCloudStt({});
    expect(testResult.ok).toBe(true);
    expect(testResult.preset).toBe("siliconflow");
  });

  it("uses cloud STT in auto mode when no local model is installed", async () => {
    const mock = await startMockHttpServer(() => ({
      body: JSON.stringify({ text: "cloud auto mode" }),
    }));
    const { manager } = createVoiceTestEnv();
    manager.updateConfig({
      sttProvider: "auto",
      cloudStt: {
        preset: "openai",
        presets: { openai: { baseUrl: `${mock.baseUrl}/v1`, model: "gpt-transcribe" } },
      },
      cloudSttApiKey: "sk-proj-auto-mode-key-5678",
    });

    const result = await manager.transcribeAudio({
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
    });
    expect(result.engine).toBe("cloud_api");
    expect(result.cloudProvider).toBe("openai");
    expect(result.text).toBe("cloud auto mode");
  });

  it("falls back to local Sherpa-ONNX when cloud_api fails and fallbackToLocal is enabled, or throws when disabled", async () => {
    const failingMock = await startMockHttpServer(() => ({
      status: 429,
      body: JSON.stringify({ error: { message: "rate limited" } }),
    }));
    const dir = mkdtempSync(join(tmpdir(), "ramulus-cloud-fallback-"));
    const db = openDb(join(dir, "host.db"));
    const repo = new Repo(db, () => ({ unavailable: null, git: null, branch: null, primary: true, worktree: false }));
    const vault = new SecretVault(dir, "host-fallback", repo, { ...process.env, RAMULUS_VAULT_KEYCHAIN: "off" });
    const modelsDir = join(dir, "models");
    const modelDir = join(modelsDir, "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2025-09-09");
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "model.int8.onnx"), "fake-onnx");
    writeFileSync(join(modelDir, "tokens.txt"), "0 a\n");
    const fakeBinDir = join(dir, "bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeAsrBin = join(fakeBinDir, "sherpa-onnx-offline");
    writeFileSync(fakeAsrBin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const manager = new LocalVoiceManager({
      repo,
      vault,
      modelsDir,
      autoInstallRuntime: false,
      getEnv: () => ({ ...process.env, PATH: `${fakeBinDir}:${process.env.PATH ?? ""}` }),
      execFileFn: async () => ({ stdout: JSON.stringify({ text: "local fallback text" }), stderr: "" }),
    });
    cleanupCallbacks.push(async () => {
      await manager.close();
      vault.close();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    });

    manager.updateConfig({
      sttProvider: "cloud_api",
      activeModelId: "sensevoice-small-int8",
      cloudStt: {
        preset: "siliconflow",
        fallbackToLocal: true,
        presets: { siliconflow: { baseUrl: `${failingMock.baseUrl}/v1`, model: "FunAudioLLM/SenseVoiceSmall" } },
      },
      cloudSttApiKey: "pk-fallback-test-key-1234",
    });

    const fallbackRes = await manager.transcribeAudio({
      bytes: createSilentProbeWav16k(400),
      mime: "audio/wav",
    });
    expect(fallbackRes.engine).toBe("sherpa_onnx");
    expect(fallbackRes.modelId).toBe("sensevoice-small-int8");
    expect(fallbackRes.text).toBe("local fallback text");

    // Disable fallbackToLocal -> cloud rate-limit error surfaces directly.
    manager.updateConfig({ cloudStt: { fallbackToLocal: false } });
    await expect(
      manager.transcribeAudio({
        bytes: createSilentProbeWav16k(400),
        mime: "audio/wav",
      }),
    ).rejects.toMatchObject({ code: "cloud_stt_rate_limited" });
  });
});
