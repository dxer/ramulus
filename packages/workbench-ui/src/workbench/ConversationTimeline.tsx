import { type KeyboardEvent, memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { useT } from "../i18n.tsx";

export interface ConversationTimelinePrompt {
  id: string;
  text: string;
  turnIndex: number | null;
}

const MAX_TICKS = 48;

function previewText(text: string) {
  const preview = text.slice(0, 1024).replace(/\s+/g, " ").trim();
  return preview.length > 420 || text.length > 1024 ? `${preview.slice(0, 420)}…` : preview;
}

export const ConversationTimeline = memo(function ConversationTimeline({
  prompts,
  activeId,
  onJump,
  onWheel,
}: {
  prompts: readonly ConversationTimelinePrompt[];
  activeId: string | null;
  onJump: (entryId: string) => void;
  onWheel?: (event: WheelEvent) => void;
}) {
  const t = useT();
  const rail = useRef<HTMLDivElement>(null);
  const tipId = useId();
  const [capacity, setCapacity] = useState(MAX_TICKS);
  const [cursor, setCursor] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const positions = useMemo(() => new Map(prompts.map((p, i) => [p.id, i])), [prompts]);
  const empty = prompts.length === 0;
  useEffect(() => {
    const el = rail.current;
    if (!el || empty) return;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(([entry]) => {
            if (!entry) return;
            const slots = Math.min(MAX_TICKS, Math.floor(entry.contentRect.height / 16));
            setCapacity(slots >= 3 ? slots : 0);
            setPreview(null);
            setCursor(null);
          });
    observer?.observe(el);
    return () => observer?.disconnect();
  }, [empty]);

  useEffect(() => {
    const el = rail.current;
    if (!el || empty || !onWheel) return;
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [empty, onWheel]);

  if (empty) return null;
  const count = Math.min(capacity, prompts.length);
  const last = prompts.length - 1;
  const active = activeId === null ? -1 : (positions.get(activeId) ?? -1);
  const focused = cursor === null ? -1 : (positions.get(cursor) ?? -1);
  // The first and last ticks always reach the ends. Arrow keys traverse every
  // loaded instruction, including the ones between sampled ticks.
  const slotOf = (index: number) => (last ? Math.round((index * (count - 1)) / last) : 0);
  const tabStop = slotOf(Math.max(0, focused >= 0 ? focused : active));
  const navigate = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && preview !== null) {
      event.preventDefault();
      event.stopPropagation();
      setPreview(null);
      return;
    }
    let next: number;
    switch (event.key) {
      case "Home":
        next = 0;
        break;
      case "End":
        next = last;
        break;
      case "ArrowUp":
        next = Math.max(0, index - 1);
        break;
      case "ArrowDown":
        next = Math.min(last, index + 1);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
    const prompt = prompts[next];
    if (!prompt) return;
    const button = event.currentTarget.parentElement?.children.item(slotOf(next));
    if (button instanceof HTMLButtonElement) button.focus({ preventScroll: true });
    setCursor(prompt.id);
    setPreview(prompt.id);
  };

  return (
    <div className="conv-timeline" ref={rail} data-empty={count === 0 || undefined}>
      <div className="conv-timeline-track">
        {Array.from({ length: count }, (_, slot) => {
          const sample = count > 1 ? Math.round((slot * last) / (count - 1)) : 0;
          const index = focused >= 0 && slotOf(focused) === slot ? focused : sample;
          const prompt = prompts[index];
          if (!prompt) return null;
          const current = active >= 0 && slotOf(active) === slot;
          const show = preview === prompt.id;
          return (
            <button
              key={prompts[sample]?.id}
              type="button"
              className="conv-timeline-tick"
              data-active={current || undefined}
              aria-current={active === index ? "step" : undefined}
              aria-label={t("context.consumerJumpTip", { n: prompt.turnIndex ?? index + 1 })}
              aria-describedby={show ? tipId : undefined}
              tabIndex={slot === tabStop ? 0 : -1}
              onClick={() => {
                setPreview(null);
                onJump(prompt.id);
              }}
              onMouseEnter={() => setPreview(prompt.id)}
              onMouseLeave={() => setPreview(null)}
              onFocus={() => {
                setCursor(prompt.id);
                setPreview(prompt.id);
              }}
              onBlur={() => {
                setCursor(null);
                setPreview(null);
              }}
              onKeyDown={(event) => navigate(event, index)}
            >
              <span className="conv-timeline-tick-line" aria-hidden="true" />
              {show && (
                <span className="conv-timeline-tip" role="tooltip" id={tipId}>
                  <span className="conv-timeline-tip-text">{previewText(prompt.text)}</span>
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
});
