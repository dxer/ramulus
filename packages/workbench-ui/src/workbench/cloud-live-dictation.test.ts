import type { HostClient } from "@ramulus/client";
import { expect, it, vi } from "vitest";
import { startCloudLiveDictation } from "./cloud-live-dictation.ts";

function begin() {
  const previewVoiceDictation = vi.fn<NonNullable<HostClient["previewVoiceDictation"]>>();
  const show = vi.fn();
  const session = startCloudLiveDictation({
    client: { previewVoiceDictation } as unknown as HostClient,
    language: "zh",
    provider: "volcengine",
    model: "seed-asr-realtime-2.5-261225",
    show,
  });
  expect(session).not.toBeNull();
  return { previewVoiceDictation, show, session: session! };
}

it("flushes 220ms PCM deltas from index zero and commits the remaining tail", async () => {
  const { previewVoiceDictation, show, session } = begin();
  previewVoiceDictation.mockResolvedValueOnce("实时预览").mockResolvedValueOnce("最终文字");

  session.append(new Uint8Array(220 * 32).fill(1), 0);
  await vi.waitFor(() => expect(show).toHaveBeenCalledWith("实时预览"));
  session.append(new Uint8Array(40 * 32).fill(2), 0);

  await expect(session.finish()).resolves.toMatchObject({
    text: "最终文字",
    engine: "cloud_api",
    cloudProvider: "volcengine",
    cloudModel: "seed-asr-realtime-2.5-261225",
  });
  expect(previewVoiceDictation.mock.calls.map(([chunk]) => [chunk.index, chunk.pcm.byteLength, chunk.final])).toEqual([
    [0, 220 * 32, false],
    [1, 40 * 32, true],
  ]);
});

it("returns null after a stream error so the caller can submit the retained WAV", async () => {
  const { previewVoiceDictation, session, show } = begin();
  previewVoiceDictation.mockRejectedValueOnce(new Error("stream closed"));
  session.append(new Uint8Array(220 * 32).fill(1), 0.1);

  await expect(session.finish()).resolves.toBeNull();
  expect(show).not.toHaveBeenCalled();
});

it("does not publish a late preview after cancellation", async () => {
  const { previewVoiceDictation, session, show } = begin();
  let release!: (text: string) => void;
  previewVoiceDictation.mockReturnValueOnce(new Promise((resolve) => (release = resolve)));
  session.append(new Uint8Array(220 * 32).fill(1), 0.1);
  await vi.waitFor(() => expect(previewVoiceDictation).toHaveBeenCalledOnce());

  session.cancel();
  release("late");
  await expect(session.finish()).resolves.toBeNull();
  expect(show).not.toHaveBeenCalled();
});
