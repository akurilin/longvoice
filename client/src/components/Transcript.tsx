import type { ConversationMessage } from "@shared/protocol";
import { useEffect, useRef } from "react";
import { useApp } from "../store";

const STATUS_TAG: Partial<Record<ConversationMessage["status"], string>> = {
  suspended: "On hold",
  interrupted: "Stopped",
  failed: "Cut off",
};

function AssistantText({ m }: { m: ConversationMessage }) {
  const heard = m.status === "complete" ? m.text : m.heardText ?? "";
  // Show the heard portion at full strength and the not-yet-heard rest dimmed.
  let heardPart = "";
  let rest = m.text;
  if (heard) {
    // Heard text is the speech-cleaned version of the same words; align by word count.
    const words = heard.split(/\s+/).filter(Boolean).length;
    const parts = m.text.split(/(\s+)/);
    let count = 0;
    let i = 0;
    for (; i < parts.length && count < words; i++) if (parts[i].trim()) count++;
    heardPart = parts.slice(0, i).join("");
    rest = parts.slice(i).join("");
  }
  if (!m.text) return <span className="text-faint italic">…</span>;
  return (
    <>
      <span>{heardPart}</span>
      <span className={m.status === "complete" ? "" : "text-faint"}>{rest}</span>
    </>
  );
}

export function Transcript() {
  const messages = useApp((s) => s.messages);
  const partial = useApp((s) => s.partial);
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);

  useEffect(() => {
    const el = ref.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [messages, partial]);

  return (
    <div
      ref={ref}
      onScroll={(e) => {
        const el = e.currentTarget;
        stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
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
                <AssistantText m={m} />
              </p>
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
