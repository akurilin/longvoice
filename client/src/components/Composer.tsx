import { useState } from "react";
import { controller } from "../controller";
import { useApp } from "../store";
import { Icon } from "./Icon";

/** Wipe the conversation and start over; asks first because nothing is saved yet. */
function confirmAndReset() {
  if (window.confirm("Start a new session? This conversation will be cleared.")) controller.resetSession();
}

// Quiet text-and-icon pill: brightens and gains a background on hover, squishes on press.
const GHOST_PILL =
  "group inline-flex min-h-11 items-center gap-2 rounded-full px-4 text-xs text-faint transition duration-200 ease-out hover:bg-ink-3 hover:text-cream active:scale-95";
// Round icon button beside the text box.
const ROUND_ICON =
  "group grid h-12 w-12 shrink-0 place-items-center rounded-full transition duration-200 ease-out enabled:active:scale-90";

/** Optional typed input (for noisy places, or when the microphone is unavailable), plus "New session". */
export function Composer() {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const max = useApp((s) => s.config?.limits.maxTextInputChars ?? 2000);
  // Only offer a reset when there is something to clear.
  const canReset = useApp((s) => s.messages.length > 0);

  if (!open) {
    return (
      <div className="flex justify-center gap-2 px-4 pb-2">
        {canReset && (
          <button type="button" onClick={confirmAndReset} className={GHOST_PILL}>
            {/* The arrow winds backwards on hover, hinting "start over". */}
            <Icon name="reset" className="h-4 w-4 transition-transform duration-500 ease-out group-hover:-rotate-180" /> New session
          </button>
        )}
        <button type="button" onClick={() => setOpen(true)} className={GHOST_PILL}>
          <Icon name="keyboard" className="h-4 w-4 transition-transform duration-200 ease-out group-hover:-translate-y-0.5" /> Type instead
        </button>
      </div>
    );
  }
  const submit = () => {
    controller.sendText(text);
    setText("");
  };
  return (
    <form
      className="flex items-end gap-2 px-4 pb-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {canReset && (
        <button
          type="button"
          onClick={confirmAndReset}
          aria-label="New session"
          title="New session"
          className={`${ROUND_ICON} border border-line bg-ink-2 text-muted hover:border-cream/30 hover:bg-ink-3 hover:text-cream`}
        >
          <Icon name="reset" className="h-5 w-5 transition-transform duration-500 ease-out group-hover:-rotate-180" />
        </button>
      )}
      <label className="sr-only" htmlFor="composer">
        Type a question
      </label>
      <textarea
        id="composer"
        autoFocus
        rows={1}
        maxLength={max}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            submit();
          }
          if (e.key === "Escape") setOpen(false);
        }}
        placeholder="Type a question or follow-up…"
        className="max-h-32 min-h-12 min-w-0 flex-1 resize-none rounded-2xl border border-line bg-ink-2 px-4 py-3 text-base text-cream transition-colors duration-200 placeholder:text-faint hover:border-cream/25 focus:border-amber/60 focus:outline-none focus:hover:border-amber/60"
      />
      <button
        type="submit"
        disabled={!text.trim()}
        aria-label="Send"
        className={`${ROUND_ICON} bg-amber text-ink disabled:opacity-30 enabled:hover:scale-105 enabled:hover:brightness-110 enabled:hover:shadow-[0_6px_22px_-6px_rgba(232,180,106,0.7)]`}
      >
        {/* The arrow nudges forward when there's something to send. */}
        <Icon name="send" className="h-5 w-5 transition-transform duration-200 ease-out group-enabled:group-hover:translate-x-0.5" />
      </button>
    </form>
  );
}
