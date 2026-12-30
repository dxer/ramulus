import type { WheelEvent } from "react";
import { useT } from "../i18n.tsx";

export interface ConversationTimelinePrompt {
  id: string;
  text: string;
  turnIndex: number | null;
}

export function ConversationTimeline({
  prompts,
  activeId,
  onJump,
  onWheel,
}: {
  prompts: readonly ConversationTimelinePrompt[];
  activeId: string | null;
  onJump: (entryId: string) => void;
  onWheel?: (event: WheelEvent<HTMLDivElement>) => void;
}) {
  const t = useT();
  if (prompts.length === 0) return null;
  return (
    <div className="conv-timeline" onWheel={onWheel}>
      <div className="conv-timeline-track">
        {prompts.map((prompt, index) => {
          const preview = prompt.text.replace(/\s+/g, " ").trim();
          const tooltip = preview.length > 420 ? `${preview.slice(0, 420)}…` : preview;
          const turnNumber = prompt.turnIndex ?? index + 1;
          return (
            <button
              key={prompt.id}
              type="button"
              className="conv-timeline-tick"
              data-active={activeId === prompt.id ? "true" : undefined}
              aria-label={`${t("context.consumerJumpTip", { n: turnNumber })}: ${tooltip.slice(0, 120)}`}
              onClick={() => onJump(prompt.id)}
            >
              <span className="conv-timeline-tick-line" aria-hidden="true" />
              <span className="conv-timeline-tip" role="tooltip">
                <span className="conv-timeline-tip-text">{tooltip}</span>
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
