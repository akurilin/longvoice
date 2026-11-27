import { useState } from "react";
import { controller } from "../controller";
import { useApp } from "../store";
import { Icon } from "./Icon";

/** Optional typed input (for noisy places, or when the microphone is unavailable). */
export function Composer() {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const max = useApp((s) => s.config?.limits.maxTextInputChars ?? 2000);

  if (!open) {
    return (
      <div className="flex justify-center px-4 pb-2">
        <button type="button" onClick={() => setOpen(true)} className="inline-flex min-h-11 items-center gap-2 rounded-full px-4 text-xs text-faint">
          <Icon name="keyboard" className="h-4 w-4" /> Type instead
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
        className="max-h-32 min-h-12 min-w-0 flex-1 resize-none rounded-2xl border border-line bg-ink-2 px-4 py-3 text-base text-cream placeholder:text-faint focus:border-amber/60 focus:outline-none"
      />
      <button
        type="submit"
        disabled={!text.trim()}
        aria-label="Send"
        className="grid h-12 w-12 shrink-0 place-items-center rounded-full bg-amber text-ink disabled:opacity-30"
      >
        <Icon name="send" className="h-5 w-5" />
      </button>
    </form>
  );
}
