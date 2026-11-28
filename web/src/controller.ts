import type { ClientMessage, ServerMessage, SessionSettings } from "@shared/protocol";
import { decodeSegmentFrame } from "@shared/protocol";
import { LocalVad, Mic, MicError } from "./lib/mic";
import { AudioPlayer } from "./lib/player";
import { Socket } from "./lib/socket";
import { ScreenWakeLock } from "./lib/wakeLock";
import { removeMessage, upsertMessage, useApp, type ClientError } from "./store";

const SETTINGS_KEY = "longvoice.settings";
const SESSION_KEY = "longvoice.sessionId";

function storageGet(store: Storage, key: string): string | null {
  try {
    return store.getItem(key);
  } catch {
    return null;
  }
}
function storageSet(store: Storage, key: string, value: string) {
  try {
    store.setItem(key, value);
  } catch {
    /* private mode etc. */
  }
}

/**
 * Glue between the server connection, microphone, audio player and UI store.
 * Kept outside React so audio keeps working regardless of rendering.
 */
class Controller {
  /** Live mic level (0–1) for the status orb, read via requestAnimationFrame. */
  level = 0;

  private socket: Socket;
  private player: AudioPlayer;
  private mic: Mic;
  private vad = new LocalVad();
  private wakeLock = new ScreenWakeLock();
  private unduckTimer?: number;
  private noticeTimer?: number;
  /** Set by resetSession until the replacement session arrives. */
  private resetPending = false;

  constructor() {
    this.player = new AudioPlayer({
      report: (r) => this.socket.send({ type: "playback", ...r }),
      onBlocked: () => useApp.setState({ playbackBlocked: true }),
      onExternalPause: () => this.send({ type: "pause" }),
      onPlayingChange: (playing) => {
        if ("mediaSession" in navigator) navigator.mediaSession.playbackState = playing ? "playing" : "paused";
      },
    });

    this.mic = new Mic({
      onAudio: (pcm) => this.socket.sendAudio(pcm),
      onLevel: (rms) => this.onLevel(rms),
      onEnded: () => void this.onMicLost(),
    });

    this.socket = new Socket({
      hello: () => this.hello(),
      onJson: (m) => this.onServer(m),
      onBinary: (buf) => {
        const { header, audio } = decodeSegmentFrame(buf);
        this.player.enqueue(header, audio);
      },
      onStatus: (connection) => {
        useApp.setState({ connection });
        if (connection === "open") {
          if (useApp.getState().error?.code === "network") useApp.setState({ error: null });
          if (useApp.getState().micOn) this.send({ type: "start_listening" });
        }
      },
    });

    window.addEventListener("online", () => this.socket.reconnectNow());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void this.mic.wake();
        this.socket.reconnectNow();
        if (useApp.getState().micOn && !this.mic.active) void this.onMicLost();
      }
    });
    navigator.mediaDevices?.addEventListener?.("devicechange", () => {
      // Headset connected/disconnected: if our input device vanished, re-acquire the default one.
      if (useApp.getState().micOn && !this.mic.active) void this.onMicLost();
    });
    this.setupMediaSession();
  }

  init() {
    this.socket.connect();
  }

  // ---------------------------------------------------------------------------
  // User actions

  /** Start button. Must run inside the tap handler (iOS audio unlock). */
  async startSession(): Promise<void> {
    this.player.unlock();
    useApp.setState({ error: null, playbackBlocked: false });
    try {
      await this.mic.start();
    } catch (err) {
      const e = err instanceof MicError ? err : new MicError(String(err), "mic_unavailable");
      this.showError({
        code: e.code === "mic_denied" ? "mic_denied" : "mic_unavailable",
        message: e.message,
        retryable: true,
        help:
          e.code === "mic_denied"
            ? "Allow microphone access for this site in your browser settings (the lock or ⓘ icon next to the address), then tap Retry. You can also type your question instead."
            : "Check that a microphone is connected and not used by another app, then tap Retry. You can also type your question instead.",
      });
      this.send({ type: "client_error", code: "mic_denied", message: e.message });
      return;
    }
    useApp.setState({ micOn: true });
    this.send({ type: "start_listening" });
    void this.wakeLock.enable();
  }

  endSession(): void {
    this.mic.stop();
    useApp.setState({ micOn: false, partial: "" });
    this.send({ type: "end_session" });
    void this.wakeLock.disable();
  }

  pause(): void {
    this.player.pause();
    this.send({ type: "pause" });
  }

  resume(): void {
    useApp.setState({ playbackBlocked: false });
    this.player.unlock();
    this.player.resume(false);
    this.send({ type: "resume" });
  }

  stop(): void {
    this.send({ type: "stop" });
  }

  /**
   * Read an answer aloud from a tapped sentence (`wordIndex` = its first word,
   * counted over the displayed text), or with no index, from where the user
   * stopped hearing it. Runs in the tap handler, so it also unlocks audio on iOS.
   */
  playFrom(messageId: string, wordIndex?: number): void {
    useApp.setState({ playbackBlocked: false });
    this.player.unlock();
    this.send({ type: "play_from", messageId, ...(wordIndex === undefined ? {} : { wordIndex }) });
  }

  /**
   * Start over with a clean slate: silence playback, wipe the local transcript
   * and ask the server for a brand-new session (settings carry over).
   * The stored session id is dropped too, so if the socket happens to be down
   * the reconnect creates a fresh session instead of reattaching the old one.
   */
  resetSession(): void {
    this.player.reset(0, true);
    this.resetPending = true;
    try {
      sessionStorage.removeItem(SESSION_KEY);
    } catch {
      /* private mode etc. */
    }
    useApp.setState({
      messages: [],
      partial: "",
      activity: null,
      error: null,
      notice: null,
      metrics: [],
      hasSuspended: false,
      playbackBlocked: false,
      lastPlayingId: null,
    });
    this.send({ type: "reset_session" });
  }

  retry(): void {
    const err = useApp.getState().error;
    if (!err) return;
    if (err.code === "mic_denied" || err.code === "mic_unavailable" || err.code === "mic_lost") {
      void this.startSession();
      return;
    }
    if (err.code === "network") {
      this.socket.reconnectNow();
      return;
    }
    this.player.unlock();
    this.send({ type: "retry" });
  }

  reconnect(): void {
    this.socket.reconnectNow();
  }

  dismissError(): void {
    useApp.setState({ error: null });
  }

  sendText(text: string): void {
    const t = text.trim();
    if (!t) return;
    this.player.unlock();
    this.send({ type: "text_input", text: t });
  }

  /** "Tap to play" after the browser blocked autoplay. */
  unblockAudio(): void {
    useApp.setState({ playbackBlocked: false });
    this.player.unlock();
    this.player.resume(false);
  }

  updateSettings(patch: Partial<SessionSettings>): void {
    const current = useApp.getState().settings;
    if (current) {
      const next = { ...current, ...patch };
      useApp.setState({ settings: next });
      storageSet(localStorage, SETTINGS_KEY, JSON.stringify(next));
      if (patch.playbackSpeed) this.player.setRate(patch.playbackSpeed);
    }
    this.send({ type: "update_settings", settings: patch });
  }

  // ---------------------------------------------------------------------------

  private send(msg: ClientMessage) {
    this.socket.send(msg);
  }

  private hello(): ClientMessage {
    let settings: Partial<SessionSettings> | undefined;
    try {
      settings = JSON.parse(storageGet(localStorage, SETTINGS_KEY) ?? "null") ?? undefined;
    } catch {
      settings = undefined;
    }
    const { messages } = useApp.getState();
    let budget = 100_000;
    const restore: { role: "user" | "assistant"; text: string }[] = [];
    for (const m of messages.slice(-40).reverse()) {
      const text = m.role === "assistant" ? m.heardContent ?? (m.status === "complete" ? m.text : m.heardText ?? "") : m.text;
      if (!text || budget - text.length < 0) continue;
      budget -= text.length;
      restore.unshift({ role: m.role, text });
    }
    return {
      type: "hello",
      sessionId: storageGet(sessionStorage, SESSION_KEY) ?? undefined,
      playbackEpoch: this.player.epoch,
      receivedSegmentIds: [...this.player.receivedIds],
      settings,
      restore,
    };
  }

  private onServer(m: ServerMessage) {
    switch (m.type) {
      case "session": {
        storageSet(sessionStorage, SESSION_KEY, m.session.id);
        const keepLocal = m.restored || m.session.messages.length >= useApp.getState().messages.length;
        useApp.setState({
          config: m.config,
          settings: m.session.settings,
          state: m.session.state,
          activity: m.session.activity ?? null,
          hasSuspended: m.session.hasSuspended,
          ...(keepLocal ? { messages: m.session.messages } : {}),
          // After a reload, assume the latest answer is the one that was last playing (for Resume).
          lastPlayingId:
            useApp.getState().lastPlayingId ?? [...m.session.messages].reverse().find((x) => x.role === "assistant")?.id ?? null,
        });
        this.player.setRate(m.session.settings.playbackSpeed);
        if (m.restored) this.showNotice("Reconnected to a new server session; your transcript was restored.");
        if (this.resetPending) {
          this.resetPending = false;
          // The old session's speech recognition died with it; keep listening if the user was live.
          if (useApp.getState().micOn) this.send({ type: "start_listening" });
        }
        break;
      }
      case "state":
        useApp.setState({ state: m.state, activity: m.activity ?? null, hasSuspended: m.hasSuspended });
        break;
      case "partial_transcript":
        useApp.setState({ partial: m.text });
        break;
      case "message":
        upsertMessage(m.message);
        break;
      case "message_removed":
        removeMessage(m.id);
        break;
      case "playback_reset":
        this.player.reset(m.epoch, m.paused);
        break;
      case "playback_command":
        if (m.epoch !== this.player.epoch) break;
        if (m.command === "pause") this.player.pause();
        else if (m.command === "resume") this.player.resume(m.fromSegmentStart);
        else if (m.command === "duck") this.player.duck();
        else this.player.unduck();
        break;
      case "settings":
        useApp.setState({ settings: m.settings });
        storageSet(localStorage, SETTINGS_KEY, JSON.stringify(m.settings));
        this.player.setRate(m.settings.playbackSpeed);
        break;
      case "error":
        this.showError(m.error);
        break;
      case "error_cleared":
        if (useApp.getState().error && !isClientSideError(useApp.getState().error!)) useApp.setState({ error: null });
        break;
      case "notice":
        this.showNotice(m.message);
        break;
      case "metrics":
        useApp.setState((s) => ({ metrics: [...s.metrics.slice(-4), m.metrics] }));
        console.info("[long-voice] latency", m.metrics);
        break;
    }
  }

  private onLevel(rms: number) {
    this.level = rms;
    const playing = this.player.isPlaying;
    const edge = this.vad.update(rms, playing);
    // Instant local ducking while the server confirms whether this is real speech.
    if (edge === "start" && playing) {
      this.player.duck();
      clearTimeout(this.unduckTimer);
    } else if (edge === "end") {
      clearTimeout(this.unduckTimer);
      this.unduckTimer = window.setTimeout(() => this.player.unduck(), 600);
    }
  }

  private async onMicLost() {
    if (!useApp.getState().micOn) return;
    this.mic.stop();
    try {
      await this.mic.start(); // permission already granted: no gesture needed on most browsers
      this.send({ type: "start_listening" });
      this.showNotice("Microphone reconnected.");
    } catch {
      useApp.setState({ micOn: false });
      this.send({ type: "client_error", code: "mic_lost", message: "microphone lost" });
      this.showError({
        code: "mic_lost",
        message: "The microphone stopped.",
        retryable: true,
        help: "The browser or another app took the microphone. Tap Retry to start listening again.",
      });
    }
  }

  private showError(e: ClientError) {
    useApp.setState({ error: e });
  }

  private showNotice(message: string) {
    clearTimeout(this.noticeTimer);
    useApp.setState({ notice: message });
    this.noticeTimer = window.setTimeout(() => useApp.setState({ notice: null }), 4500);
  }

  private setupMediaSession() {
    if (!("mediaSession" in navigator)) return;
    navigator.mediaSession.metadata = new MediaMetadata({ title: "Long Voice", artist: "Conversation" });
    // Headphone play/pause buttons.
    navigator.mediaSession.setActionHandler("pause", () => this.pause());
    navigator.mediaSession.setActionHandler("play", () => this.resume());
    try {
      navigator.mediaSession.setActionHandler("stop", () => this.stop());
    } catch {
      /* unsupported action */
    }
  }
}

function isClientSideError(e: ClientError) {
  return e.code === "mic_denied" || e.code === "mic_unavailable" || e.code === "mic_lost" || e.code === "network";
}

export const controller = new Controller();
