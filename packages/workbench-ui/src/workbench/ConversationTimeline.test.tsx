import { createI18n } from "@ramulus/i18n";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../i18n.tsx";
import { ConversationTimeline, type ConversationTimelinePrompt } from "./ConversationTimeline.tsx";

afterEach(cleanup);

const prompts: ConversationTimelinePrompt[] = [
  { id: "u1", text: "First instruction", turnIndex: 1 },
  { id: "u2", text: "Second instruction\nwith details", turnIndex: 3 },
];

describe("ConversationTimeline", () => {
  it("renders one tick per prompt, marks the active prompt, exposes previews, and jumps on click", () => {
    const onJump = vi.fn();
    const onWheel = vi.fn();
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <ConversationTimeline prompts={prompts} activeId="u2" onJump={onJump} onWheel={onWheel} />
      </I18nProvider>,
    );
    const timeline = container.querySelector<HTMLElement>(".conv-timeline");
    if (!timeline) throw new Error("Expected timeline element");
    const ticks = Array.from(timeline.querySelectorAll<HTMLButtonElement>(".conv-timeline-tick"));
    expect(ticks).toHaveLength(2);
    expect(ticks[0]?.getAttribute("data-active")).toBeNull();
    expect(ticks[1]?.getAttribute("data-active")).toBe("true");
    expect(timeline.querySelector("[role=tooltip]")).toBeNull();
    fireEvent.mouseEnter(ticks[0]!);
    expect(ticks[0]?.querySelector(".conv-timeline-tip-text")?.textContent).toBe("First instruction");
    fireEvent.mouseLeave(ticks[0]!);
    expect(timeline.querySelector("[role=tooltip]")).toBeNull();
    fireEvent.focus(ticks[1]!);
    expect(ticks[1]?.querySelector(".conv-timeline-tip-text")?.textContent).toBe("Second instruction with details");
    expect(ticks[1]?.getAttribute("aria-label")).toContain("Jump to Turn 3 in conversation");

    expect(timeline.querySelectorAll("[role=tooltip]")).toHaveLength(1);
    fireEvent.keyDown(ticks[1]!, { key: "Escape" });
    expect(timeline.querySelector("[role=tooltip]")).toBeNull();
    fireEvent.click(ticks[0]!);
    expect(onJump).toHaveBeenCalledWith("u1");

    fireEvent.wheel(timeline, { deltaY: 40 });
    expect(onWheel).toHaveBeenCalledTimes(1);
  });

  it("bounds dense histories and lets the keyboard reach unsampled instructions with one tab stop", () => {
    const onJump = vi.fn();
    const history = Array.from({ length: 10000 }, (_, i) => ({
      id: String(i),
      text: `Instruction ${i}`,
      turnIndex: i + 1,
    }));
    const { container } = render(
      <I18nProvider i18n={createI18n("en")}>
        <ConversationTimeline prompts={history} activeId="5000" onJump={onJump} />
      </I18nProvider>,
    );
    const ticks = container.querySelectorAll<HTMLButtonElement>("button");
    expect(ticks.length).toBeLessThanOrEqual(48);
    expect(container.querySelectorAll("button[tabindex='0']")).toHaveLength(1);
    expect(container.querySelectorAll("button[data-active]")).toHaveLength(1);
    expect(container.querySelector("[role=tooltip]")).toBeNull();
    fireEvent.click(ticks[0]!);
    fireEvent.click(ticks[ticks.length - 1]!);
    expect(onJump.mock.calls).toEqual([["0"], ["9999"]]);
    fireEvent.keyDown(ticks[0]!, { key: "ArrowDown" });
    expect(container.querySelector("[role=tooltip]")?.textContent).toBe("Instruction 1");
    fireEvent.click(ticks[0]!);
    expect(onJump).toHaveBeenLastCalledWith("1");
    fireEvent.keyDown(ticks[0]!, { key: "End" });
    expect(document.activeElement).toBe(ticks[ticks.length - 1]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(container.querySelector("[role=tooltip]")?.textContent).toBe("Instruction 9998");
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(container.querySelector("[role=tooltip]")?.textContent).toBe("Instruction 0");
  });

  it("renders nothing without prompts and truncates very long previews", () => {
    const { container, rerender } = render(
      <I18nProvider i18n={createI18n("en")}>
        <ConversationTimeline prompts={[]} activeId={null} onJump={vi.fn()} />
      </I18nProvider>,
    );
    expect(container.querySelector(".conv-timeline")).toBeNull();

    rerender(
      <I18nProvider i18n={createI18n("en")}>
        <ConversationTimeline
          prompts={[{ id: "long", text: "x".repeat(600), turnIndex: null }]}
          activeId={null}
          onJump={vi.fn()}
        />
      </I18nProvider>,
    );
    fireEvent.mouseEnter(container.querySelector("button")!);
    const tip = container.querySelector(".conv-timeline-tip-text")?.textContent ?? "";
    expect(tip).toHaveLength(421);
    expect(tip.endsWith("…")).toBe(true);
  });
});
