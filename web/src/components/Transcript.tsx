import type { ConversationMessage } from "@shared/protocol";
import { useEffect, useRef, type RefObject } from "react";
import { controller } from "../controller";
import { useApp } from "../store";

const STATUS_TAG: Partial<Record<ConversationMessage["status"], string>> = {
  suspended: "On hold",
  interrupted: "Stopped",
  failed: "Cut off",
};

function cleanDisplayText(text: string): string {
  return text
    .replace(/\(\s*\[[^\]]+\]\(https?:\/\/[^)]+\)(?:\s*[,;]\s*\[[^\]]+\]\(https?:\/\/[^)]+\))*\s*\)/gi, "")
    .replace(/\[(?:https?:\/\/)?(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\]]*)?\]\(https?:\/\/[^)]+\)/gi, "")
    .replace(/ +([.,!?;:])/g, "$1");
}

function sourceLabel(url: string, title?: string): string {
  if (title?.trim()) return title.trim();
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

const countWords = (text: string) => text.split(/\s+/).filter(Boolean).length;

/**
 * Split text into sentences and the whitespace between them, keeping every
 * character so the paragraph layout survives. Each sentence records the index
 * of its first word, which is how the server finds the matching spoken segment.
 *   "Hi there. Bye." → [{"Hi there.", 0}, {" ", -}, {"Bye.", 2}]
 */
function splitSentences(text: string): { text: string; startWord: number; isGap: boolean }[] {
  const out: { text: string; startWord: number; isGap: boolean }[] = [];
  let words = 0;
  for (const piece of text.split(/(?<=[.!?…]["”’)\]]*)(\s+)/)) {
    if (!piece) continue;
    const isGap = !piece.trim();
    out.push({ text: piece, startWord: words, isGap });
    if (!isGap) words += countWords(piece);
  }
  return out;
}

function AssistantText({ m, cursorRef }: { m: ConversationMessage; cursorRef?: RefObject<HTMLSpanElement | null> }) {
  const displayText = cleanDisplayText(m.text);
  const cursor = cursorRef ? <span ref={cursorRef} className="inline-block h-0 w-0 align-baseline" aria-hidden="true" /> : null;
  if (!displayText) {
    return (
      <>
        {cursor}
        <span className="text-faint italic">…</span>
      </>
    );
  }
  // Heard words show at full strength, the rest dimmed. Heard text is the speech-cleaned
  // version of the same words, so the two are aligned by word count.
  const heardWords = m.status === "complete" ? Infinity : countWords(m.heardText ?? "");
  const dim = m.status === "complete" ? "" : "text-faint";

  const playFrom = (startWord: number) => {
    // Don't hijack a drag that selects text to copy.
    if (window.getSelection()?.toString()) return;
    controller.playFrom(m.id, startWord);
  };

  return (
    <>
      {splitSentences(displayText).map((s, i) => {
        if (s.isGap) return <span key={i} className={s.startWord >= heardWords ? dim : ""}>{s.text}</span>;
        const endWord = s.startWord + countWords(s.text);
        let body;
        if (heardWords >= endWord) {
          body = s.text;
        } else if (heardWords <= s.startWord) {
          body = (
            <>
              {heardWords === s.startWord && cursor}
              <span className={dim}>{s.text}</span>
            </>
          );
        } else {
          // The heard boundary falls inside this sentence.
          const parts = s.text.split(/(\s+)/);
          let count = 0;
          let cut = 0;
          for (; cut < parts.length && count < heardWords - s.startWord; cut++) if (parts[cut].trim()) count++;
          body = (
            <>
              {parts.slice(0, cut).join("")}
              {cursor}
              <span className={dim}>{parts.slice(cut).join("")}</span>
            </>
          );
        }
        return (
          // Tap a sentence to hear the answer from there.
          <span
            key={i}
            onClick={() => playFrom(s.startWord)}
            title="Play from here"
            className="-mx-0.5 cursor-pointer rounded px-0.5 transition-colors duration-150 hover:bg-amber/10 hover:text-cream [&:hover_*]:text-cream"
          >
            {body}
          </span>
        );
      })}
      {heardWords >= countWords(displayText) && heardWords !== Infinity && cursor}
    </>
  );
}

export function Transcript() {
  const messages = useApp((s) => s.messages);
  const partial = useApp((s) => s.partial);
  const state = useApp((s) => s.state);
  const containerRef = useRef<HTMLDivElement>(null);
  const readCursorRef = useRef<HTMLSpanElement>(null);

  // If the user manually scrolls during a specific response, stop following that response.
  const unfollowedResponseId = useRef<string | null>(null);
  const lastActiveId = useRef<string | null>(null);
  const lastMsgCount = useRef(0);
  const animFrame = useRef<number | null>(null);
  const lastProgrammaticTop = useRef<number | null>(null);

  // The currently active (streaming/speaking) assistant response, including a resumed earlier answer.
  let activeAssistant: ConversationMessage | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant" && m.status === "streaming") {
      activeAssistant = m;
      break;
    }
  }
  const activeId = activeAssistant?.id ?? null;
  const activeHeard = activeAssistant?.heardText ?? "";

  const cancelScrollAnim = () => {
    if (animFrame.current !== null) {
      cancelAnimationFrame(animFrame.current);
      animFrame.current = null;
    }
  };

  const scrollToY = (rawTarget: number) => {
    const el = containerRef.current;
    if (!el) return;
    cancelScrollAnim();
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const target = Math.max(0, Math.min(maxTop, rawTarget));
    if (Math.abs(target - el.scrollTop) <= 2) return;

    const reducedMotion = typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (reducedMotion) {
      el.scrollTop = target;
      lastProgrammaticTop.current = el.scrollTop;
      return;
    }

    const start = el.scrollTop;
    const delta = target - start;
    const durationMs = 260;
    const startedAt = performance.now();

    const step = (now: number) => {
      const t = Math.min(1, (now - startedAt) / durationMs);
      const eased = 1 - (1 - t) * (1 - t) * (1 - t); // ease-out cubic
      el.scrollTop = start + delta * eased;
      lastProgrammaticTop.current = el.scrollTop;
      if (t < 1) {
        animFrame.current = requestAnimationFrame(step);
      } else {
        animFrame.current = null;
      }
    };
    animFrame.current = requestAnimationFrame(step);
  };

  const markManualScroll = () => {
    cancelScrollAnim();
    lastProgrammaticTop.current = null;
    if (activeId) unfollowedResponseId.current = activeId;
  };

  useEffect(() => () => cancelScrollAnim(), []);

  // Reset tracking when a session is cleared.
  useEffect(() => {
    if (messages.length === 0) {
      cancelScrollAnim();
      unfollowedResponseId.current = null;
      lastActiveId.current = null;
      lastProgrammaticTop.current = null;
      lastMsgCount.current = 0;
    }
  }, [messages.length]);

  // Keep newly submitted user turns (and live speech partials) in view.
  useEffect(() => {
    const el = containerRef.current;
    const grew = messages.length > lastMsgCount.current;
    lastMsgCount.current = messages.length;
    if (!el) return;
    const last = messages[messages.length - 1];
    if ((grew && last?.role === "user") || (partial && (!activeId || state === "interrupted"))) {
      scrollToY(el.scrollHeight);
    }
  }, [messages.length, partial, activeId, state]);

  // Follow the actively spoken position (not newly generated text ahead of playback).
  useEffect(() => {
    if (!activeId || state === "interrupted") return;
    if (lastActiveId.current !== activeId) {
      // A new (or newly resumed) response started: resume following for this response.
      lastActiveId.current = activeId;
      if (unfollowedResponseId.current !== activeId) unfollowedResponseId.current = null;
    }
    if (unfollowedResponseId.current === activeId) return;

    const el = containerRef.current;
    const cursor = readCursorRef.current;
    if (!el || !cursor) return;

    const containerRect = el.getBoundingClientRect();
    const cursorRect = cursor.getBoundingClientRect();
    const cursorY = cursorRect.top - containerRect.top + el.scrollTop;
    // Keep the currently spoken line in the comfortable upper-middle focus zone.
    scrollToY(cursorY - el.clientHeight * 0.42);
  }, [activeId, activeHeard, state]);

  return (
    <div
      ref={containerRef}
      onWheel={markManualScroll}
      onTouchMove={markManualScroll}
      onScroll={(e) => {
        const top = e.currentTarget.scrollTop;
        if (lastProgrammaticTop.current !== null && Math.abs(top - lastProgrammaticTop.current) <= 2) {
          return;
        }
        markManualScroll();
      }}
      className="scroll-soft min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-4 pb-4"
      aria-live="polite"
      aria-label="Conversation transcript"
    >
      {messages.length === 0 && !partial && (
        <p className="mx-auto mt-6 max-w-sm text-center text-sm leading-relaxed text-faint">
          Ask something you'd like to really understand. Answers are long-form and spoken; interrupt any time with a
          follow-up, or say "pause" and "continue".
        </p>
      )}
      <ol className="space-y-5">
        {messages.map((m) =>
          m.role === "user" ? (
            <li key={m.id} className="flex justify-end">
              <p className="max-w-[85%] break-words rounded-2xl rounded-br-md bg-ink-3 px-4 py-2.5 text-[15px] leading-snug text-cream">
                {m.text}
              </p>
            </li>
          ) : (
            <li key={m.id}>
              {(STATUS_TAG[m.status] || m.kind === "clarification") && (
                <div className="mb-1 flex gap-2 text-[11px] font-medium uppercase tracking-wider">
                  {m.kind === "clarification" && <span className="text-sage">Follow-up</span>}
                  {STATUS_TAG[m.status] && (
                    <span className={m.status === "suspended" ? "text-amber" : "text-faint"}>{STATUS_TAG[m.status]}</span>
                  )}
                </div>
              )}
              <p className="whitespace-pre-wrap break-words font-serif text-[17px] leading-[1.6] text-cream/95">
                <AssistantText m={m} cursorRef={m.id === activeId ? readCursorRef : undefined} />
              </p>
              {m.sources && m.sources.length > 0 && (
                <div className="mt-2.5 flex flex-wrap gap-1.5" aria-label="Sources">
                  {m.sources.map((src) => (
                    <a
                      key={src.url}
                      href={src.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      title={src.title ? `${src.title} — ${src.url}` : src.url}
                      className="inline-flex max-w-[16rem] items-center truncate rounded-full border border-line/80 bg-ink-2 px-2.5 py-1 text-[11px] text-muted transition duration-200 ease-out hover:-translate-y-px hover:border-amber/50 hover:bg-ink-3 hover:text-cream active:translate-y-0 active:scale-95"
                    >
                      {sourceLabel(src.url, src.title)}
                    </a>
                  ))}
                </div>
              )}
            </li>
          ),
        )}
        {partial && (
          <li className="flex justify-end">
            <p className="max-w-[85%] break-words rounded-2xl rounded-br-md border border-dashed border-line px-4 py-2.5 text-[15px] italic leading-snug text-muted">
              {partial}
            </p>
          </li>
        )}
      </ol>
    </div>
  );
}
