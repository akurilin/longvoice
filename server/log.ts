/**
 * Minimal structured logging. Never pass API keys, raw audio or conversation
 * text here unless LOG_CONTENT=true (the session checks that flag itself).
 */
export function log(sessionId: string, event: string, fields: Record<string, unknown> = {}): void {
  if (process.env.NODE_ENV === "test" || process.env.VITEST) return;
  const time = new Date().toISOString();
  console.log(JSON.stringify({ time, session: sessionId.slice(0, 8), event, ...fields }));
}
