const PATHS = {
  mic: "M12 3a3 3 0 0 0-3 3v6a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3Zm-7 9a7 7 0 0 0 14 0M12 19v3",
  micOff: "M3 3l18 18M9 9v3a3 3 0 0 0 5.1 2.1M15 9.3V6a3 3 0 0 0-5.7-1.3M19 12a7 7 0 0 1-1.1 3.8M5 12a7 7 0 0 0 11.2 5.6M12 19v3",
  pause: "M8 5v14M16 5v14",
  play: "M7 4.5v15l12-7.5-12-7.5Z",
  stop: "M6.5 6.5h11v11h-11z",
  settings:
    "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm7.4-3a7.5 7.5 0 0 0-.1-1.2l2-1.6-2-3.4-2.4 1a7.4 7.4 0 0 0-2-1.2L14.5 3h-4l-.4 2.6a7.4 7.4 0 0 0-2 1.2l-2.4-1-2 3.4 2 1.6a7.6 7.6 0 0 0 0 2.4l-2 1.6 2 3.4 2.4-1a7.4 7.4 0 0 0 2 1.2l.4 2.6h4l.4-2.6a7.4 7.4 0 0 0 2-1.2l2.4 1 2-3.4-2-1.6c.1-.4.1-.8.1-1.2Z",
  close: "M6 6l12 12M18 6 6 18",
  send: "M4 12h15M13 6l6 6-6 6",
  keyboard: "M3 7h18v10H3zM7 11h.01M11 11h.01M15 11h.01M7 14h10",
  retry: "M4 12a8 8 0 1 0 2.3-5.6M4 4v4h4",
  reset: "M3.5 12a8.5 8.5 0 1 0 2.6-6.1L3.5 8.5M3.5 3.5v5h5",
  chevron: "M6 9l6 6 6-6",
} as const;

export type IconName = keyof typeof PATHS | "liveVoice";

export function Icon({ name, className = "h-6 w-6", filled = false }: { name: IconName; className?: string; filled?: boolean }) {
  if (name === "liveVoice") {
    return (
      <svg viewBox="0 0 24 24" className={className} fill="currentColor" aria-hidden="true">
        <rect x="4" y="11.2" width="2.4" height="6.8" rx="1.2" />
        <rect x="8.2" y="8.8" width="2.4" height="11.6" rx="1.2" />
        <rect x="12.4" y="13.2" width="2.4" height="4.8" rx="1.2" />
        <path d="M16.4 3.6C16.4 6.5 17.7 7.8 20.6 7.8C17.7 7.8 16.4 9.1 16.4 12C16.4 9.1 15.1 7.8 12.2 7.8C15.1 7.8 16.4 6.5 16.4 3.6Z" />
      </svg>
    );
  }
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth={filled ? 0 : 1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={PATHS[name]} />
    </svg>
  );
}
