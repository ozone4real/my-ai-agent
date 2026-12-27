import type { RefObject } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { scrollToLatest, scrollToPrompt, useThreadPosition } from "./threadScroll";

interface ThreadMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
}

interface Props {
  paneRef: RefObject<HTMLDivElement | null>;
  messages: ThreadMessage[];
}

/** One tick per prompt beside the thread: hover to preview, click to jump. */
export function PromptRail({ paneRef, messages }: Props) {
  const { current, overflows } = useThreadPosition(paneRef, messages);
  const prompts = messages.filter((m) => m.role === "user");
  if (!overflows || prompts.length < 2) return null;

  return (
    <nav className="prompt-rail" aria-label="Your prompts">
      {prompts.map((prompt, index) => {
        const preview = prompt.content.slice(0, 160);
        return (
          <button
            key={prompt.id}
            aria-label={`Jump to: ${preview}`}
            aria-current={index === current ? "location" : undefined}
            onClick={() => scrollToPrompt(paneRef.current, index)}
          >
            <span className="prompt-preview" aria-hidden="true">
              <span>{preview}</span>
            </span>
          </button>
        );
      })}
    </nav>
  );
}

/** Floats above the composer. CSS hides the previous-prompt step where the rail shows. */
export function ThreadSteps({ paneRef, messages }: Props) {
  const { previous, atBottom } = useThreadPosition(paneRef, messages);

  return (
    <div className="thread-steps">
      {previous >= 0 && (
        <button
          className="step-previous"
          title="Previous prompt"
          aria-label="Previous prompt"
          onClick={() => scrollToPrompt(paneRef.current, previous)}
        >
          <ChevronUp size={18} />
        </button>
      )}
      {!atBottom && (
        <button
          title="Jump to latest"
          aria-label="Jump to latest"
          onClick={() => scrollToLatest(paneRef.current)}
        >
          <ChevronDown size={18} />
        </button>
      )}
    </div>
  );
}
