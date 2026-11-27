import { controller } from "../controller";
import { useApp } from "../store";
import { Icon } from "./Icon";

/** Connection, error, notice and audio-blocked banners. */
export function Banners() {
  const connection = useApp((s) => s.connection);
  const error = useApp((s) => s.error);
  const notice = useApp((s) => s.notice);
  const blocked = useApp((s) => s.playbackBlocked);
  const hasMessages = useApp((s) => s.messages.length > 0);

  return (
    <div className="space-y-2 px-4">
      {connection === "reconnecting" && (
        <div role="alert" className="flex items-center gap-3 rounded-xl border border-rose/40 bg-rose/10 px-3.5 py-2.5 text-sm text-cream">
          <span className="min-w-0 flex-1">
            Connection lost — reconnecting…
            {hasMessages && <span className="block text-xs text-muted">Your conversation so far is kept.</span>}
          </span>
          <button
            type="button"
            onClick={() => controller.reconnect()}
            className="shrink-0 rounded-lg px-3 py-2 text-sm font-medium text-rose transition duration-200 ease-out hover:bg-rose/15 hover:text-cream active:scale-95"
          >
            Retry now
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="rounded-xl border border-rose/40 bg-rose/10 px-3.5 py-3 text-sm text-cream">
          <div className="flex items-start gap-3">
            <p className="min-w-0 flex-1 font-medium">{error.message}</p>
            <button
              type="button"
              aria-label="Dismiss"
              onClick={() => controller.dismissError()}
              className="group -m-1.5 shrink-0 rounded-full p-1.5 text-muted transition duration-200 ease-out hover:bg-rose/15 hover:text-cream active:scale-90"
            >
              <Icon name="close" className="h-4 w-4 transition-transform duration-300 ease-out group-hover:rotate-90" />
            </button>
          </div>
          {error.help && <p className="mt-1 text-xs leading-relaxed text-muted">{error.help}</p>}
          {error.retryable && (
            <button
              type="button"
              onClick={() => controller.retry()}
              className="group mt-2.5 inline-flex min-h-11 items-center gap-2 rounded-lg bg-rose/20 px-4 text-sm font-medium text-cream transition duration-200 ease-out hover:-translate-y-px hover:bg-rose/30 active:translate-y-0 active:scale-95"
            >
              <Icon name="retry" className="h-4 w-4 transition-transform duration-500 ease-out group-hover:rotate-[360deg]" /> Retry
            </button>
          )}
        </div>
      )}
      {blocked && (
        <button
          type="button"
          onClick={() => controller.unblockAudio()}
          className="w-full rounded-xl border border-amber/50 bg-amber/10 px-4 py-3 text-sm font-medium text-amber transition duration-200 ease-out hover:border-amber hover:bg-amber/20 active:scale-[0.98]"
        >
          The browser paused audio. Tap to keep listening.
        </button>
      )}
      {notice && <p className="rounded-xl bg-ink-3 px-3.5 py-2 text-center text-xs text-muted">{notice}</p>}
    </div>
  );
}
