// @vitest-environment happy-dom
import { createI18n } from "@ramulus/i18n";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import type { ShellApi } from "../shell/api.ts";
import { ShellContext } from "../shell/context.ts";
import type { VoiceDictationController } from "./use-voice-dictation.ts";
import { VoiceDictationBar } from "./VoiceDictationBar.tsx";

const levels = new Array<number>(15).fill(0);

function makeVoice(overrides: Partial<VoiceDictationController> = {}): VoiceDictationController {
  return {
    phase: "listening",
    mode: "host_stream",
    targetHostName: null,
    targetModelLabel: null,
    isRemoteTarget: false,
    elapsedMs: 1_000,
    meter: {
      subscribe: () => () => {},
      snapshot: () => levels,
      update: () => {},
    },
    interimText: "",
    isStreaming: true,
    bargeInActive: false,
    silenceWarning: false,
    error: null,
    toggle: vi.fn(),
    finish: vi.fn(),
    cancel: vi.fn(),
    retry: vi.fn(),
    dismissError: vi.fn(),
    transcribeFile: vi.fn(),
    ...overrides,
  };
}

function renderBar(voice: VoiceDictationController, compact = false) {
  return render(
    <I18nProvider i18n={createI18n("en")}>
      <ShellContext.Provider value={{ openSettings: vi.fn() } as unknown as ShellApi}>
        <VoiceDictationBar voice={voice} compact={compact} />
      </ShellContext.Provider>
    </I18nProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("VoiceDictationBar streaming captions", () => {
  it("keeps the regular bar free of recording or silence text until interim text arrives", () => {
    const voice = makeVoice({ silenceWarning: true });
    const { container, rerender } = renderBar(voice);
    const lead = container.querySelector<HTMLElement>(".voice-dock-lead");

    expect(container.querySelector(".voice-dock-text")).toBeNull();
    expect(lead?.style.borderInlineEnd).toBe("none");
    expect(lead?.style.paddingInlineEnd).toBe("0");
    expect(screen.queryByText("Recording…")).toBeNull();
    expect(screen.queryByText("No audio detected — check your mic")).toBeNull();

    voice.interimText = "hello";
    rerender(
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={{ openSettings: vi.fn() } as unknown as ShellApi}>
          <VoiceDictationBar voice={voice} />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    expect(screen.getByText("hello")).toBeTruthy();

    voice.interimText = "";
    voice.isStreaming = false;
    rerender(
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={{ openSettings: vi.fn() } as unknown as ShellApi}>
          <VoiceDictationBar voice={voice} />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    expect(screen.getByText("No audio detected — check your mic")).toBeTruthy();
  });

  it("keeps the compact bar free of a silence caption while streaming and preserves local silence feedback", () => {
    const voice = makeVoice({ silenceWarning: true });
    const { container, rerender } = renderBar(voice, true);

    expect(container.querySelector(".voice-dock-caption")).toBeNull();
    expect(container.querySelector(".voice-dock-text")).toBeNull();
    expect(screen.queryByText("Recording…")).toBeNull();
    expect(screen.queryByText("No audio detected — check your mic")).toBeNull();

    voice.isStreaming = false;
    rerender(
      <I18nProvider i18n={createI18n("en")}>
        <ShellContext.Provider value={{ openSettings: vi.fn() } as unknown as ShellApi}>
          <VoiceDictationBar voice={voice} compact />
        </ShellContext.Provider>
      </I18nProvider>,
    );
    expect(container.querySelector(".voice-dock-caption")?.textContent).toBe("No audio detected — check your mic");
  });
});
