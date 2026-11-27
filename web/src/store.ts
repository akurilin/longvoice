import type { ClientConfig, ConversationMessage, ErrorInfo, SessionActivity, SessionSettings, SessionState, TurnMetrics } from "@shared/protocol";
import { create } from "zustand";
import type { ConnectionStatus } from "./lib/socket";

export interface ClientError {
  code: ErrorInfo["code"] | "mic_unavailable" | "mic_lost";
  message: string;
  retryable: boolean;
  /** Extra guidance shown under the message. */
  help?: string;
}

export interface AppState {
  connection: ConnectionStatus;
  state: SessionState;
  activity: SessionActivity | null;
  hasSuspended: boolean;
  micOn: boolean;
  messages: ConversationMessage[];
  partial: string;
  settings: SessionSettings | null;
  config: ClientConfig | null;
  error: ClientError | null;
  notice: string | null;
  metrics: TurnMetrics[];
  playbackBlocked: boolean;
  settingsOpen: boolean;
  /** The answer that was most recently playing (a replayed older answer counts too). */
  lastPlayingId: string | null;
}

export const useApp = create<AppState>(() => ({
  connection: "connecting",
  state: "idle",
  activity: null,
  hasSuspended: false,
  micOn: false,
  messages: [],
  partial: "",
  settings: null,
  config: null,
  error: null,
  notice: null,
  metrics: [],
  playbackBlocked: false,
  settingsOpen: false,
  lastPlayingId: null,
}));

export function upsertMessage(m: ConversationMessage) {
  useApp.setState((s) => {
    const playing = m.role === "assistant" && m.status === "streaming" ? { lastPlayingId: m.id } : {};
    const i = s.messages.findIndex((x) => x.id === m.id);
    if (i === -1) return { messages: [...s.messages, m], ...playing };
    const messages = s.messages.slice();
    messages[i] = m;
    return { messages, ...playing };
  });
}

/**
 * Id of the answer that was playing most recently, if it was then stopped (or cut off)
 * before the user heard all of it, so the UI can offer to resume it.
 * Returns a string, so it's a stable store selector.
 */
export function resumableStoppedAnswer(s: AppState): string | null {
  const m = s.messages.find((x) => x.id === s.lastPlayingId);
  if (!m || (m.status !== "interrupted" && m.status !== "failed")) return null;
  const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
  return words(m.heardText ?? "") < words(m.text) ? m.id : null;
}

export function removeMessage(id: string) {
  useApp.setState((s) => ({ messages: s.messages.filter((m) => m.id !== id) }));
}
