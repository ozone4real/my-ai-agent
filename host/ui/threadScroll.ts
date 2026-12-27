import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

type PaneRef = RefObject<HTMLDivElement | null>;

/** On narrow screens the document scrolls instead of the pane. */
const scrollerOf = (pane: HTMLElement): HTMLElement =>
  getComputedStyle(pane).overflowY === "visible" ? document.documentElement : pane;

const distanceToBottom = (el: HTMLElement) =>
  el.scrollHeight - el.clientHeight - el.scrollTop;

const promptsIn = (pane: HTMLElement) =>
  Array.from(pane.querySelectorAll<HTMLElement>(".message.user"));

export function scrollToLatest(pane: HTMLElement | null) {
  if (!pane) return;
  const scroller = scrollerOf(pane);
  scroller.scrollTop = scroller.scrollHeight;
}

export function scrollToPrompt(pane: HTMLElement | null, index: number) {
  if (pane) promptsIn(pane)[index]?.scrollIntoView({ block: "start" });
}

// Capturing, so one listener hears both the pane and the document.
function onAnyScroll(handler: () => void) {
  window.addEventListener("scroll", handler, { capture: true, passive: true });
  return () => window.removeEventListener("scroll", handler, { capture: true });
}

/**
 * Keeps the newest message in view until the reader scrolls up, and again once
 * they return to the bottom.
 */
export function useStickToBottom(messages: unknown, visible: boolean) {
  const paneRef = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const lastTop = useRef(0);

  useEffect(
    () =>
      onAnyScroll(() => {
        if (!paneRef.current) return;
        const scroller = scrollerOf(paneRef.current);
        const { scrollTop } = scroller;
        // Lenient only on the way down, so a small nudge up still lets go.
        const tolerance = scrollTop > lastTop.current ? 40 : 2;
        if (distanceToBottom(scroller) <= tolerance) following.current = true;
        else if (scrollTop < lastTop.current) following.current = false;
        lastTop.current = scrollTop;
      }),
    []
  );

  useLayoutEffect(() => {
    if (!paneRef.current) return;
    const scroller = scrollerOf(paneRef.current);
    if (following.current) scroller.scrollTop = scroller.scrollHeight;
    else following.current = distanceToBottom(scroller) <= 2;
    lastTop.current = scroller.scrollTop;
  }, [messages, visible]);

  const setFollowing = useRef((value: boolean) => {
    following.current = value;
  }).current;

  return { paneRef, setFollowing };
}

/** Where the reader is, as indexes into the thread's user messages (-1 for none). */
export function useThreadPosition(paneRef: PaneRef, messages: unknown) {
  const [current, setCurrent] = useState(-1);
  const [previous, setPrevious] = useState(-1);
  const [atBottom, setAtBottom] = useState(true);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const measure = () => {
      const pane = paneRef.current;
      if (!pane) return;
      const scroller = scrollerOf(pane);
      const prompts = promptsIn(pane);
      const bottom = distanceToBottom(scroller) <= 40;

      // The line a prompt rests on after scrollToPrompt.
      const margin = prompts[0] ? parseFloat(getComputedStyle(prompts[0]).scrollMarginTop) : 0;
      const line = margin + (scroller === pane ? pane.getBoundingClientRect().top : 0);
      const tops = prompts.map((el) => el.getBoundingClientRect().top - line);

      const lastAbove = (limit: number) => tops.filter((top) => top <= limit).length - 1;

      setPrevious(lastAbove(-2));
      setCurrent(bottom ? tops.length - 1 : Math.max(0, lastAbove(2)));
      setAtBottom(bottom);
      setOverflows(scroller.scrollHeight > scroller.clientHeight + 2);
    };

    measure();
    const stopListening = onAnyScroll(measure);
    window.addEventListener("resize", measure);
    return () => {
      stopListening();
      window.removeEventListener("resize", measure);
    };
  }, [paneRef, messages]);

  return { current, previous, atBottom, overflows };
}
