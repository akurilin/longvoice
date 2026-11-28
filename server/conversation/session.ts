import { randomUUID } from "node:crypto";
import type {
  ClientConfig,
  ClientMessage,
  ConversationMessage,
  ConversationSession,
  ErrorInfo,
  PlaybackReport,
  ServerMessage,
  SessionActivity,
  SessionSettings,
  SessionSnapshot,
  SessionState,
} from "../../shared/protocol";
import { encodeSegmentFrame, PLAYBACK_SPEEDS } from "../../shared/protocol";
import type { AppConfig } from "../config";
import { SessionUsage, type GlobalUsage } from "../limits";
import { log } from "../log";
import type { Providers, SttStream } from "../providers/types";
import { isAbortError } from "../providers/types";
import { heuristicIntent, isLikelyEcho, isSubstantive, matchCommand, type ControlCommand, type InterruptionIntent } from "./intents";
import { buildContext, CLARIFICATION_NOTE, CONTINUATION_NOTE, systemInstructions } from "./prompts";
import { countWords, ResponseRun, type ResponseKind, type SegmentRecord } from "./responseRun";
import { transition, type MachineContext, type MachineEvent, type WorkState } from "./stateMachine";

export interface Transport {
  sendJson(msg: ServerMessage): void;
  sendBinary(data: Uint8Array): void;
  close(code?: number, reason?: string): void;
}

export interface SessionDeps {
  providers: Providers;
  config: AppConfig;
  globalUsage: GlobalUsage;
  clientConfig: () => ClientConfig;
  now?: () => number;
}

type RetryAction =
  | { kind: "stt" }
  | { kind: "llm"; run: ResponseRun }
  | { kind: "tts"; run: ResponseRun }
  | { kind: "none" };

type Source = "voice" | "text";

/**
 * One conversation. Owns provider connections, conversation state, the active
 * and suspended responses, and the playback epoch used to drop stale audio.
 */
export class Session {
  readonly id = randomUUID();
  readonly createdAt: number;

  messages: ConversationMessage[] = [];
  settings: SessionSettings;
  active?: ResponseRun;
  suspended?: ResponseRun;
  /** Incremented whenever the client's audio queue must be discarded. Stale audio carries an old epoch. */
  epoch = 0;

  private ctx: MachineContext = { state: "idle", micActive: false };
  private activity: SessionActivity | null = null;
  private transport?: Transport;
  private stt?: SttStream;
  private sttOpening?: Promise<void>;
  private finals: string[] = [];
  private interruptTimer?: NodeJS.Timeout;
  private utteranceSeq = 0;
  private utteranceInFlight = false;
  private clientHeld = false;
  private pendingRetry?: RetryAction;
  private stateBeforeError?: SessionState;
  private messageTimers = new Map<string, NodeJS.Timeout>();
  private expiryTimer?: NodeJS.Timeout;
  private usage: SessionUsage;
  private readonly now: () => number;
  private destroyed = false;

  constructor(private readonly deps: SessionDeps) {
    this.now = deps.now ?? Date.now;
    this.createdAt = this.now();
    this.settings = { ...deps.config.defaults };
    this.usage = new SessionUsage(deps.config, deps.globalUsage, this.now);
    if (deps.config.sessionMaxMinutes > 0) {
      this.expiryTimer = setTimeout(() => this.expire(), deps.config.sessionMaxMinutes * 60_000);
      this.expiryTimer.unref?.();
    }
  }

  get state(): SessionState {
    return this.ctx.state;
  }
  get micActive(): boolean {
    return this.ctx.micActive;
  }
  get attached(): boolean {
    return !!this.transport;
  }

  // -------------------------------------------------------------------------
  // Connection lifecycle

  attach(
    transport: Transport,
    hello: Extract<ClientMessage, { type: "hello" }>,
    opts: { restored?: boolean } = {},
  ): void {
    this.transport = transport;
    if (hello.settings) this.applySettings(hello.settings, false);

    const continuing = hello.playbackEpoch === this.epoch && this.epoch > 0;
    if (continuing) {
      // Same page reconnected: resend only the segments the client never received.
      const received = new Set(Array.isArray(hello.receivedSegmentIds) ? hello.receivedSegmentIds : []);
      for (const s of this.active?.segments ?? []) {
        if (s.sentEpoch === this.epoch && !received.has(s.id) && s.status !== "played") s.sentEpoch = undefined;
      }
    }

    this.send({ type: "session", session: this.snapshot(), config: this.deps.clientConfig(), restored: !!opts.restored });

    if (!continuing && this.active && ["generating", "speaking", "interrupted"].includes(this.ctx.state)) {
      // The client lost its audio queue (e.g. page reload). Hold at the last confirmed position.
      this.active.prepareResume(false);
      this.newEpoch(this.active.id, true);
      this.dispatch({ type: "PAUSE" });
    } else if (!continuing && this.active) {
      this.active.prepareResume(false);
      this.newEpoch(this.active.id, this.ctx.state === "paused" || this.ctx.state === "error");
    }
    this.pump();
  }

  detach(transport: Transport): void {
    if (this.transport !== transport) return;
    this.transport = undefined;
    this.closeStt();
    this.clearInterruptTimer();
    this.finals = [];
  }

  destroy(): void {
    this.destroyed = true;
    if (this.active) this.cancelRun(this.active);
    if (this.suspended) this.cancelRun(this.suspended);
    this.closeStt();
    this.clearInterruptTimer();
    clearTimeout(this.expiryTimer);
    for (const t of this.messageTimers.values()) clearTimeout(t);
    this.messageTimers.clear();
  }

  /** Seed the transcript from the client after the server lost the session (e.g. restart). */
  restoreTranscript(items: { role: "user" | "assistant"; text: string }[]): void {
    let total = 0;
    for (const item of items.slice(-50)) {
      const text = String(item.text ?? "").slice(0, 20_000);
      total += text.length;
      if (total > 200_000) break;
      if (item.role !== "user" && item.role !== "assistant") continue;
      this.messages.push({
        id: randomUUID(),
        role: item.role,
        text,
        heardText: item.role === "assistant" ? text : undefined,
        status: "complete",
        createdAt: this.now(),
      });
    }
  }

  snapshot(): SessionSnapshot {
    return {
      id: this.id,
      state: this.ctx.state,
      activity: this.activity,
      messages: this.messages,
      settings: this.settings,
      epoch: this.epoch,
      hasSuspended: !!this.suspended,
      micActive: this.ctx.micActive,
    };
  }

  /** The conversation state in the shape described by the product spec. */
  toConversationSession(): ConversationSession {
    return {
      id: this.id,
      state: this.ctx.state,
      messages: this.messages,
      activeResponse: this.active?.toState(),
      suspendedResponse: this.suspended?.toState(),
      settings: this.settings,
    };
  }

  // -------------------------------------------------------------------------
  // Inbound messages

  async handleMessage(msg: ClientMessage): Promise<void> {
    if (this.destroyed) return;
    switch (msg.type) {
      case "start_listening":
        return this.startListening();
      case "end_session":
        return this.endSession();
      case "text_input": {
        const text = String(msg.text ?? "").trim().slice(0, this.deps.config.maxTextInputChars);
        if (text) await this.onUtterance(text, "text");
        return;
      }
      case "pause":
        return this.userPause();
      case "resume":
        return this.userResume();
      case "stop":
        return this.stopAll();
      case "play_from":
        return this.playFrom(String(msg.messageId ?? ""), Number.isInteger(msg.wordIndex) ? msg.wordIndex : undefined);
      case "retry":
        return this.retry();
      case "update_settings":
        this.applySettings(msg.settings ?? {}, true);
        return;
      case "playback":
        return this.onPlayback(msg);
      case "client_error":
        return this.onClientError(msg.code, msg.message);
      case "hello":
        return; // handled by the server on connect
      case "reset_session":
        return; // handled by the server: it replaces this whole Session
    }
  }

  handleAudio(pcm: Buffer): void {
    if (!this.stt || this.destroyed) return;
    if (!this.usage.trySttAudio(pcm.length / 32_000)) {
      this.closeStt();
      this.fail({ code: "rate_limited", message: "Daily speech recognition limit reached.", retryable: false }, { kind: "none" });
      return;
    }
    this.stt.sendAudio(pcm);
  }

  // -------------------------------------------------------------------------
  // Microphone / STT

  private async startListening(): Promise<void> {
    if (!this.ctx.micActive) this.dispatch({ type: "MIC_ON" });
    try {
      await this.openStt();
    } catch (err) {
      this.fail(
        { code: "stt_failed", message: `Speech recognition is unavailable. ${errMessage(err)}`, retryable: true },
        { kind: "stt" },
      );
    }
  }

  private openStt(): Promise<void> {
    if (this.stt) return Promise.resolve();
    if (this.sttOpening) return this.sttOpening;
    this.sttOpening = (async () => {
      try {
        const stream = await this.deps.providers.stt.open({
          onPartial: (t) => this.onPartial(t),
          onFinal: (t) => this.onFinal(t),
          onEndOfTurn: () => this.onEndOfTurn(),
          onError: (e) => void this.onSttError(e),
        });
        if (!this.ctx.micActive || this.destroyed || !this.transport) {
          stream.close();
          return;
        }
        this.stt = stream;
      } finally {
        this.sttOpening = undefined;
      }
    })();
    return this.sttOpening;
  }

  private closeStt(): void {
    this.stt?.close();
    this.stt = undefined;
  }

  private async onSttError(err: Error): Promise<void> {
    this.stt = undefined;
    if (!this.ctx.micActive || this.destroyed || !this.transport) return;
    log(this.id, "stt_error", { message: err.message });
    try {
      await this.openStt(); // one automatic reconnect
    } catch (e) {
      this.fail(
        { code: "stt_failed", message: "Speech recognition connection lost.", retryable: true },
        { kind: "stt" },
      );
    }
  }

  /**
   * "End live": stop listening, nothing more. An answer being written or read
   * keeps going and Pause/Stop still control it. (This used to cancel the
   * answer too, leaving it "Stopped" with no way to resume.)
   */
  private endSession(): void {
    this.closeStt();
    this.finals = [];
    this.send({ type: "partial_transcript", text: "" });
    // A half-heard interruption can't finish without the mic: carry on as if it was noise.
    if (this.ctx.state === "interrupted" && !this.utteranceInFlight) this.resolveIgnoredInterruption();
    // A speech-recognition error is moot once the mic is off. Dismissing it would
    // rest in idle with an answer still held, so an answer in progress lands on
    // Paused instead, ready for Resume.
    if (this.pendingRetry?.kind === "stt") {
      this.pendingRetry = undefined;
      this.send({ type: "error_cleared" });
      if (this.active) this.dispatch({ type: "RETRY", target: "paused" });
      else this.dispatch({ type: "DISMISS_ERROR" });
    }
    this.dispatch({ type: "MIC_OFF" });
  }

  private onPartial(text: string): void {
    const full = [...this.finals, text].join(" ");
    this.send({ type: "partial_transcript", text: full });
    this.maybeInterrupt(full);
  }

  private onFinal(text: string): void {
    this.finals.push(text);
    const full = this.finals.join(" ");
    this.send({ type: "partial_transcript", text: full });
    this.maybeInterrupt(full);
  }

  private onEndOfTurn(): void {
    const text = this.finals.join(" ").trim();
    this.finals = [];
    this.send({ type: "partial_transcript", text: "" });
    if (text) {
      void this.onUtterance(text, "voice");
    } else if (this.ctx.state === "interrupted" && !this.utteranceInFlight) {
      this.resolveIgnoredInterruption();
    }
  }

  // -------------------------------------------------------------------------
  // Interruptions

  private maybeInterrupt(text: string): void {
    const s = this.ctx.state;
    if (s === "interrupted") {
      this.armInterruptTimer(); // still talking
      return;
    }
    if (!["processing", "generating", "speaking", "paused"].includes(s)) return;
    if (!isSubstantive(text)) return;
    if (!matchCommand(text) && this.isLikelyEcho(text)) return;
    this.beginInterruption();
  }

  /**
   * Speaker echo is only possible while audio is audible, and control commands
   * are exempt: "hold on" must pause even if the answer just said those words.
   */
  private isLikelyEcho(text: string): boolean {
    const s = this.ctx.state;
    const audible = s === "speaking" || (s === "interrupted" && this.ctx.beforeInterrupt === "speaking");
    return !!this.active && audible && isLikelyEcho(text, this.active.recentlySpokenText());
  }

  private beginInterruption(): void {
    if (!this.dispatch({ type: "SPEECH_DETECTED" })) return;
    if (this.active) this.cancelMessageTimer(this.active);
    this.holdClient();
    this.armInterruptTimer();
  }

  private armInterruptTimer(): void {
    this.clearInterruptTimer();
    this.interruptTimer = setTimeout(() => {
      if (this.ctx.state === "interrupted" && !this.utteranceInFlight) {
        this.finals = [];
        this.send({ type: "partial_transcript", text: "" });
        this.resolveIgnoredInterruption();
      }
    }, this.deps.config.interruptionTimeoutMs);
    this.interruptTimer.unref?.();
  }

  private clearInterruptTimer(): void {
    clearTimeout(this.interruptTimer);
    this.interruptTimer = undefined;
  }

  /** The suspected interruption was noise: carry on as before. */
  private resolveIgnoredInterruption(): void {
    this.clearInterruptTimer();
    if (this.ctx.state !== "interrupted") return;
    if (this.ctx.beforeInterrupt === "paused" || !this.active) {
      this.dispatch({ type: "INTERRUPTION_IGNORED" });
      if (this.active) this.updateMessage(this.active, {});
      return;
    }
    this.releaseClient(false);
    this.dispatch({ type: "RESUME", target: this.workTarget(this.active) });
    this.updateMessage(this.active, {});
    this.pump();
  }

  /** Handle a complete user utterance (spoken turn or typed text). */
  private async onUtterance(rawText: string, source: Source): Promise<void> {
    const text = rawText.slice(0, this.deps.config.maxTextInputChars * 2);
    const token = ++this.utteranceSeq;
    this.clearInterruptTimer();
    const run = this.active;

    const ignore = () => {
      if (this.ctx.state === "interrupted") this.resolveIgnoredInterruption();
    };
    if (source === "voice" && !isSubstantive(text)) return ignore();
    if (this.ctx.state === "error" && this.pendingRetry?.kind === "stt") return;

    const command = matchCommand(text);
    if (command) return this.applyCommand(command, source, text);
    if (source === "voice" && this.isLikelyEcho(text)) return ignore();

    // Nothing of the current response has ever played: the user is still forming
    // their question. Merge and regenerate rather than treating it as a follow-up.
    // (Sticky, so replaying an old answer from its first sentence never merges.)
    if (run && !run.heardOnce) return this.mergeIntoCurrentTurn(run, text);

    if (!run && !this.suspended) return this.startTurn(text, "answer");

    // Something is playing/paused, or an answer is on hold: classify.
    if (run && this.ctx.state !== "interrupted" && this.ctx.state !== "paused") this.beginInterruption();
    this.utteranceInFlight = true;
    let intent: InterruptionIntent;
    try {
      intent = await this.classify(text);
    } finally {
      if (token === this.utteranceSeq) this.utteranceInFlight = false;
    }
    if (token !== this.utteranceSeq || this.destroyed) return; // superseded by a newer utterance
    log(this.id, "interruption", { intent });

    switch (intent) {
      case "ignore":
        if (source === "text") return this.startClarification(text);
        if (this.ctx.state === "interrupted") this.resolveIgnoredInterruption();
        return;
      case "pause":
      case "resume":
      case "stop":
        return this.applyCommand(intent, source, text);
      case "clarification":
        return this.startClarification(text);
      case "redirect":
        return this.startTurn(text, "answer");
    }
  }

  /**
   * Classify an utterance against what the listener is engaged with: the answer
   * playing now or, with nothing playing, the latest exchange (e.g. a finished
   * clarification while the original answer waits on hold), not the on-hold
   * answer's original question.
   */
  private async classify(text: string): Promise<InterruptionIntent> {
    const run = this.active;
    let question = "";
    let heard = "";
    if (run) {
      question = this.messages.find((m) => m.id === run.userMessageId)?.text ?? "";
      heard = run.heardText();
    } else {
      const ai = this.messages.findLastIndex((m) => m.role === "assistant");
      const answer = this.messages[ai];
      question = this.messages.slice(0, Math.max(0, ai)).findLast((m) => m.role === "user")?.text ?? "";
      heard = answer ? (answer.heardContent ?? (answer.status === "complete" ? answer.text : answer.heardText ?? "")) : "";
    }
    const status = run
      ? this.ctx.state === "paused" || this.ctx.beforeInterrupt === "paused"
        ? "The assistant's answer is paused."
        : "The assistant was in the middle of speaking its answer."
      : "The assistant finished speaking.";
    const signal = AbortSignal.timeout(6000);
    try {
      return await this.deps.providers.classifier.classify({
        utterance: text,
        originalQuestion: question.slice(0, 600),
        recentlyHeard: heard.slice(-400),
        assistantStatus: status,
        hasSuspended: !!this.suspended && this.suspended !== run,
        signal,
      });
    } catch (err) {
      log(this.id, "classifier_fallback", { message: errMessage(err) });
      return heuristicIntent(text);
    }
  }

  private applyCommand(cmd: ControlCommand, source: Source, text: string): void {
    const run = this.active;
    const s = this.ctx.state;
    switch (cmd) {
      case "pause":
        if (run) this.pausePlayback();
        else if (s === "interrupted") this.resolveIgnoredInterruption();
        return;
      case "resume":
        if (run && (s === "paused" || (s === "interrupted" && this.ctx.beforeInterrupt === "paused"))) {
          return this.resumeActive(source === "voice");
        }
        if (this.suspended) return this.resumeSuspended();
        if (run && s === "interrupted") return this.resolveIgnoredInterruption();
        if (run) return; // already playing
        // Nothing to resume: "go on" after a finished answer means "tell me more".
        return this.startTurn(text, "answer");
      case "stop":
        if (run || this.suspended) this.stopAll();
        else if (s === "interrupted") this.resolveIgnoredInterruption();
        return;
    }
  }

  // -------------------------------------------------------------------------
  // User controls

  private userPause(): void {
    if (this.active && ["processing", "generating", "speaking", "interrupted"].includes(this.ctx.state)) {
      this.pausePlayback();
    }
  }

  private userResume(): void {
    const s = this.ctx.state;
    if (this.active && (s === "paused" || s === "interrupted")) return this.resumeActive(false);
    if (!this.active && this.suspended && (s === "listening" || s === "idle")) return this.resumeSuspended();
  }

  private pausePlayback(): void {
    this.clearInterruptTimer();
    this.holdClient();
    this.dispatch({ type: "PAUSE" });
    if (this.active) this.updateMessage(this.active, {});
  }

  private resumeActive(fromSegmentStart: boolean): void {
    const run = this.active;
    if (!run) return;
    this.clearInterruptTimer();
    this.releaseClient(fromSegmentStart);
    this.dispatch({ type: "RESUME", target: this.workTarget(run) });
    this.pump();
  }

  /** Abandon everything in progress (Stop button, "stop" command). */
  private stopAll(): void {
    this.supersedeUtterances();
    this.clearInterruptTimer();
    this.activity = null;
    if (this.active) this.cancelRun(this.active);
    if (this.suspended) this.cancelRun(this.suspended);
    this.pendingRetry = undefined;
    this.newEpoch(null, false);
    if (this.ctx.state === "error") {
      this.send({ type: "error_cleared" });
      this.dispatch({ type: "DISMISS_ERROR" });
    } else {
      this.dispatch({ type: "STOP" });
    }
    this.sendState();
  }

  // -------------------------------------------------------------------------
  // Turns and responses

  private startTurn(text: string | null, kind: ResponseKind, existingUserMessage?: ConversationMessage): void {
    this.clearInterruptTimer();
    if (kind === "answer" && this.suspended) this.cancelRun(this.suspended);
    if (this.active) this.cancelRun(this.active);
    if (this.ctx.state === "error") {
      this.pendingRetry = undefined;
      this.send({ type: "error_cleared" });
    }

    const userMsg = existingUserMessage ?? this.addMessage({ role: "user", text: text ?? "", status: "complete" });
    const run = new ResponseRun(kind, userMsg.id, "", this.now());
    const assistant = this.addMessage({ role: "assistant", text: "", status: "streaming", responseId: run.id, kind });
    run.assistantMessageId = assistant.id;
    this.active = run;
    this.newEpoch(run.id, false);
    this.dispatch({ type: "TURN_SUBMITTED" });
    log(this.id, "turn", { kind, model: this.settings.model, depth: this.settings.depth, ...(this.deps.config.logContent ? { text: userMsg.text } : {}) });
    void this.generate(run, "fresh");
  }

  private mergeIntoCurrentTurn(run: ResponseRun, text: string): void {
    const userMsg = this.messages.find((m) => m.id === run.userMessageId);
    if (!userMsg) return this.startTurn(text, run.kind);
    userMsg.text = `${userMsg.text} ${text}`.trim();
    this.send({ type: "message", message: userMsg });
    this.cancelRun(run, { remove: true });
    this.startTurn(null, run.kind, userMsg);
  }

  private startClarification(text: string): void {
    const run = this.active;
    if (run) {
      if (run.kind === "clarification" && this.suspended) {
        // Replace the current clarification; keep the original answer on hold.
        this.cancelRun(run);
      } else {
        if (this.suspended) this.cancelRun(this.suspended);
        this.suspendRun(run);
      }
    }
    this.startTurn(text, "clarification");
  }

  private suspendRun(run: ResponseRun): void {
    run.ttsAbort?.abort();
    this.cancelMessageTimer(run);
    this.updateMessage(run, { status: "suspended", heardText: run.heardText() }, { syncText: false });
    run.prepareResume(true);
    run.suspended = true;
    if (this.active === run) {
      this.active = undefined;
      this.activity = null;
    }
    this.suspended = run;
    // LLM generation continues in the background so the full answer is preserved for resume,
    // without pushing new text into the visible transcript while the follow-up is active.
  }

  private resumeSuspended(): void {
    const run = this.suspended;
    if (!run) return;
    this.supersedeUtterances();
    this.clearInterruptTimer();
    this.suspended = undefined;
    if (this.active) this.cancelRun(this.active);
    run.suspended = false;
    this.active = run;
    if (this.ctx.state === "error") {
      this.pendingRetry = undefined;
      this.send({ type: "error_cleared" });
      this.dispatch({ type: "DISMISS_ERROR" });
    }
    this.updateMessage(run, { status: "streaming" });
    this.newEpoch(run.id, false);
    if (run.generationError && !run.generating) void this.generate(run, "continue");
    if (run.isFinished()) {
      this.finishActive(run);
      return;
    }
    this.dispatch({ type: "RESUME", target: this.workTarget(run) });
    this.sendState();
    this.pump();
  }

  /**
   * Play an assistant answer from a given word (a tapped sentence), or, with no
   * word, from where the user stopped hearing it ("Resume" on a stopped answer).
   *
   *   current / on-hold answer → jump within it (generation keeps running)
   *   stopped / older answer   → rebuild playback from its saved text; only the
   *                              sentences actually listened to get synthesized
   *
   * Whatever else was playing is stopped (an answer on hold stays on hold).
   */
  private playFrom(messageId: string, wordIndex?: number): void {
    const msg = this.messages.find((m) => m.id === messageId && m.role === "assistant");
    if (!msg || !msg.text.trim()) return;
    this.supersedeUtterances();
    this.clearInterruptTimer();
    if (this.ctx.state === "error") {
      this.pendingRetry = undefined;
      this.send({ type: "error_cleared" });
      this.dispatch({ type: "DISMISS_ERROR" });
    }

    let run: ResponseRun | undefined;
    if (this.active?.assistantMessageId === messageId) run = this.active;
    else if (this.suspended?.assistantMessageId === messageId) {
      run = this.suspended;
      this.suspended = undefined;
      run.suspended = false;
    } else run = this.replayRun(msg);

    if (this.active && this.active !== run) this.cancelRun(this.active);
    run.ttsAbort?.abort(); // an in-flight sentence may be from before the jump
    run.seekToWord(wordIndex ?? countWords(msg.heardText ?? ""));
    run.cancelled = false;
    // Asked to play it, so it's no longer a question in progress: speech during
    // the lead-in must not merge into (and rewrite) its question.
    run.heardOnce = true;
    this.active = run;
    this.updateMessage(run, { status: "streaming" });
    this.newEpoch(run.id, false);
    // Its generation died (e.g. while on hold): restart it, or playback drains what's buffered and sticks.
    if (run.generationError && !run.generating) void this.generate(run, "continue");
    this.dispatch({ type: "RESUME", target: this.workTarget(run) });
    this.sendState();
    log(this.id, "play_from", { wordIndex: wordIndex ?? null });
    this.pump();
  }

  /** A fresh, fully generated run over an existing answer's text, for replaying it. */
  private replayRun(msg: ConversationMessage): ResponseRun {
    const idx = this.messages.indexOf(msg);
    const question = [...this.messages.slice(0, idx)].reverse().find((m) => m.role === "user");
    const run = new ResponseRun(msg.kind ?? "answer", question?.id ?? "", msg.id, this.now());
    run.text = msg.text;
    for (const s of msg.sources ?? []) run.addSource(s);
    run.addSegments([...run.segmenter.push(msg.text), ...run.segmenter.flush()]);
    run.generationComplete = true;
    // Keep the sentences they heard the first time around as heard.
    const priorHeard = msg.heardContent ?? (msg.status === "complete" ? msg.text : msg.heardText ?? "");
    for (const s of run.segments) s.heard = priorHeard.includes(s.text);
    msg.responseId = run.id;
    return run;
  }

  /** Voice changed mid-answer: re-speak from the current sentence in the new voice right away. */
  private switchVoiceLive(): void {
    const run = this.active;
    if (!run || !["generating", "speaking", "paused"].includes(this.ctx.state)) return;
    run.ttsAbort?.abort();
    run.prepareResume(true);
    for (const s of run.segments) {
      if (s.status === "played") continue;
      s.audio = undefined;
      s.status = "queued";
    }
    this.newEpoch(run.id, this.ctx.state === "paused");
    this.pump();
  }

  private cancelRun(run: ResponseRun, opts: { remove?: boolean } = {}): void {
    run.cancelled = true;
    run.llmAbort.abort();
    run.ttsAbort?.abort();
    if (opts.remove) {
      this.messages = this.messages.filter((m) => m.id !== run.assistantMessageId);
      this.send({ type: "message_removed", id: run.assistantMessageId });
    } else {
      this.updateMessage(run, { status: "interrupted", heardText: run.heardText() }, { syncText: false });
    }
    if (this.active === run) {
      this.active = undefined;
      this.activity = null;
    }
    if (this.suspended === run) {
      this.suspended = undefined;
    }
  }

  private workTarget(run: ResponseRun): WorkState {
    const audioQueued = run.segments.some(
      (s) => s.status === "playing" || (s.status === "ready" && s.sentEpoch === this.epoch),
    );
    if (audioQueued || run.hasHeardAnything()) return "speaking";
    return run.text.trim() ? "generating" : "processing";
  }

  private async generate(run: ResponseRun, mode: "fresh" | "continue"): Promise<void> {
    if (!this.usage.tryLlmRequest()) {
      run.generationError = new Error("rate limited");
      if (run === this.active) {
        this.fail(
          { code: "rate_limited", message: "Usage limit reached. Please wait a while before asking again.", retryable: true },
          { kind: "llm", run },
        );
      }
      return;
    }
    const idx = this.messages.findIndex((m) => m.id === run.assistantMessageId);
    const history = idx === -1 ? this.messages : this.messages.slice(0, mode === "continue" ? idx + 1 : idx);
    const today = new Date(this.now()).toISOString().slice(0, 10);
    let instructions = systemInstructions(this.settings.depth, { webSearch: this.settings.webSearch, today });
    if (run.kind === "clarification") instructions += `\n\n${CLARIFICATION_NOTE}`;
    if (mode === "continue") instructions += `\n\n${CONTINUATION_NOTE}`;

    run.generating = true;
    run.generationError = undefined;
    run.generationComplete = false;
    try {
      const stream = this.deps.providers.llm.stream({
        model: this.settings.model,
        instructions,
        input: buildContext(history, mode === "continue" ? { continueMessageId: run.assistantMessageId } : {}),
        reasoningEffort: this.settings.reasoningEffort,
        maxOutputTokens: this.deps.config.llmMaxOutputTokens,
        webSearch: this.settings.webSearch,
        onActivity: (a) => {
          if (run === this.active && !run.cancelled) this.setActivity(a);
        },
        onSource: (source) => {
          if (!run.cancelled && run.addSource(source)) this.scheduleMessageUpdate(run);
        },
        signal: run.llmAbort.signal,
      });
      for await (const delta of stream) {
        if (run.cancelled) return;
        if (!delta) continue;
        if (run.metrics.firstTokenMs === undefined && delta.trim()) {
          run.metrics.firstTokenMs = this.now() - run.turnEndedAt;
          if (run === this.active && this.ctx.state === "processing") this.dispatch({ type: "TEXT_STARTED" });
        }
        run.text += delta;
        this.scheduleMessageUpdate(run);
        const segs = run.segmenter.push(delta);
        if (segs.length) {
          run.addSegments(segs);
          this.pump();
        }
      }
      if (run.cancelled) return;
      run.addSegments(run.segmenter.flush());
      run.generationComplete = true;
      run.generating = false;
      if (!this.isTextFrozen(run)) this.updateMessage(run, {});
      if (run === this.active && this.ctx.state === "processing" && run.segments.length > 0) {
        this.dispatch({ type: "TEXT_STARTED" });
      }
      this.pump();
      this.checkFinished(run);
    } catch (err) {
      if (run.cancelled || isAbortError(err)) return;
      run.generationError = err instanceof Error ? err : new Error(String(err));
      log(this.id, "llm_error", { message: run.generationError.message });
      if (run === this.active) {
        this.updateMessage(run, { status: "failed" });
        this.fail(
          {
            code: "llm_failed",
            message: run.text.trim()
              ? "The answer was cut off by a model error. Retry to continue it."
              : `The model request failed. ${run.generationError.message}`,
            retryable: true,
          },
          { kind: "llm", run },
        );
      }
    } finally {
      run.generating = false;
      if (run === this.active) this.setActivity(null);
    }
  }

  private finishActive(run: ResponseRun): void {
    this.updateMessage(run, { status: "complete", heardText: run.text });
    if (this.active === run) {
      this.active = undefined;
      this.activity = null;
    }
    this.clearInterruptTimer();
    log(this.id, "response_complete", { kind: run.kind, segments: run.segments.length, chars: run.text.length });
    this.dispatch({ type: "RESPONSE_FINISHED" });
    this.sendState();
  }

  private checkFinished(run: ResponseRun): void {
    if (run === this.active && run.isFinished()) this.finishActive(run);
  }

  // -------------------------------------------------------------------------
  // TTS pipeline with backpressure

  private pump(): void {
    const run = this.active;
    if (!run || run.cancelled || this.ctx.state === "error" || this.ctx.state === "interrupted" || !this.transport) return;

    // 1. Send synthesized-but-unsent audio, in order.
    for (const seg of run.segments) {
      if (seg.status === "played") continue;
      if (seg.status === "queued" || seg.status === "synthesizing") break;
      if (seg.sentEpoch !== this.epoch) this.sendSegment(run, seg);
    }

    // 2. Synthesize the next segment if the playback buffer is low.
    if (run.ttsBusy) return;
    const next = run.segments.find((s) => s.status === "queued");
    if (!next) return;
    const target = this.deps.config.audioBufferAheadMs * this.settings.playbackSpeed;
    if (run.bufferedAheadMs() >= target) return;
    void this.synthesize(run, next);
  }

  private async synthesize(run: ResponseRun, seg: SegmentRecord): Promise<void> {
    if (!this.usage.tryTts(seg.text.length)) {
      this.fail(
        { code: "rate_limited", message: "Speech synthesis usage limit reached.", retryable: true },
        { kind: "tts", run },
      );
      return;
    }
    run.ttsBusy = true;
    seg.status = "synthesizing";
    const abort = new AbortController();
    run.ttsAbort = abort;
    try {
      const res = await this.deps.providers.tts.synthesize({
        text: seg.text,
        voiceId: this.settings.voiceId,
        previousText: run.segments[seg.index - 1]?.text,
        nextText: run.segments[seg.index + 1]?.text,
        signal: abort.signal,
      });
      if (abort.signal.aborted || run.cancelled) {
        if (seg.status === "synthesizing") seg.status = "queued";
        return;
      }
      seg.audio = res.audio;
      seg.mimeType = res.mimeType;
      seg.durationMs = res.durationMs;
      seg.status = "ready";
      if (run.metrics.firstAudioReadyMs === undefined) run.metrics.firstAudioReadyMs = this.now() - run.turnEndedAt;
    } catch (err) {
      if (seg.status === "synthesizing") seg.status = "queued";
      if (abort.signal.aborted || run.cancelled || isAbortError(err)) return;
      log(this.id, "tts_error", { message: errMessage(err) });
      if (run === this.active) {
        this.fail({ code: "tts_failed", message: `Speech synthesis failed. ${errMessage(err)}`, retryable: true }, { kind: "tts", run });
      }
      return;
    } finally {
      run.ttsBusy = false;
      if (run.ttsAbort === abort) run.ttsAbort = undefined;
      // Aborted by a jump or voice switch: the TTS slot is free again, so start the next sentence.
      if (abort.signal.aborted && run === this.active) queueMicrotask(() => this.pump());
    }
    this.pump();
  }

  private sendSegment(run: ResponseRun, seg: SegmentRecord): void {
    if (!this.transport || !seg.audio) return;
    const startOffsetMs = run.resumeFrom?.index === seg.index ? run.resumeFrom.offsetMs : 0;
    this.transport.sendBinary(
      encodeSegmentFrame(
        {
          epoch: this.epoch,
          segmentId: seg.id,
          responseId: run.id,
          text: seg.text,
          mimeType: seg.mimeType ?? "audio/mpeg",
          startOffsetMs,
          durationMs: seg.durationMs,
        },
        seg.audio,
      ),
    );
    seg.sentEpoch = this.epoch;
  }

  private onPlayback(r: PlaybackReport): void {
    if (r.epoch !== this.epoch) return; // stale report from an earlier playback epoch
    const run = this.active;
    const seg = run?.segments.find((s) => s.id === r.segmentId);
    if (!run || !seg || seg.status === "played") return;

    switch (r.event) {
      case "started":
        seg.status = "playing";
        seg.playedOffsetMs = r.offsetMs;
        run.heardOnce = true;
        if (r.durationMs) seg.durationMs = r.durationMs;
        if (run.resumeFrom?.index === seg.index) run.resumeFrom = undefined;
        if (run.metrics.firstAudioPlayedMs === undefined) {
          run.metrics.firstAudioPlayedMs = this.now() - run.turnEndedAt;
          log(this.id, "latency", { ...run.metrics });
          this.send({ type: "metrics", metrics: run.metrics });
        }
        if (this.ctx.state === "generating") this.dispatch({ type: "AUDIO_STARTED" });
        this.scheduleMessageUpdate(run);
        break;
      case "progress":
        seg.status = "playing";
        seg.playedOffsetMs = r.offsetMs;
        this.scheduleMessageUpdate(run);
        break;
      case "ended":
      case "error":
        if (r.event === "error") {
          log(this.id, "playback_error", { message: r.message });
          this.send({ type: "notice", message: "A piece of audio could not be played and was skipped." });
        }
        seg.status = "played";
        if (r.event === "ended") seg.heard = true; // a decode error moves the cursor on, unheard
        if (r.event === "ended" && r.durationMs) seg.durationMs = r.durationMs;
        seg.playedOffsetMs = seg.durationMs ?? seg.playedOffsetMs;
        seg.audio = undefined; // free memory; played audio is never resent
        this.updateMessage(run, {}, { syncText: !this.isTextFrozen(run) });
        this.checkFinished(run);
        break;
    }
    this.pump();
  }

  private onClientError(code: string, message: string): void {
    log(this.id, "client_error", { code });
    if (code === "mic_denied" || code === "mic_lost") {
      this.closeStt();
      if (this.ctx.micActive) {
        // Keep any response going; just stop listening.
        if (this.ctx.state === "listening" || this.ctx.state === "interrupted") {
          this.dispatch({ type: "MIC_OFF" });
        } else {
          this.ctx = { ...this.ctx, micActive: false };
          this.sendState();
        }
      }
    }
    void message;
  }

  // -------------------------------------------------------------------------
  // Errors and retry

  private fail(info: ErrorInfo, retry: RetryAction): void {
    if (this.ctx.state !== "error") this.stateBeforeError = this.ctx.state;
    this.pendingRetry = retry;
    this.activity = null;
    this.clearInterruptTimer();
    this.holdClient();
    this.dispatch({ type: "FAIL" });
    this.send({ type: "error", error: info });
  }

  private async retry(): Promise<void> {
    const r = this.pendingRetry;
    if (!r || this.ctx.state !== "error") return;
    this.pendingRetry = undefined;
    this.send({ type: "error_cleared" });

    if (r.kind === "stt") {
      try {
        await this.openStt();
      } catch (err) {
        this.fail({ code: "stt_failed", message: `Speech recognition is still unavailable. ${errMessage(err)}`, retryable: true }, r);
        return;
      }
      this.recoverFromError();
      return;
    }
    if (r.kind === "llm") {
      if (r.run !== this.active) return this.recoverFromError();
      this.updateMessage(r.run, { status: "streaming" });
      this.recoverFromError();
      void this.generate(r.run, r.run.text.trim() ? "continue" : "fresh");
      return;
    }
    if (r.kind === "tts") {
      this.recoverFromError();
      this.pump();
      return;
    }
    this.recoverFromError();
  }

  private recoverFromError(): void {
    const before = this.stateBeforeError;
    const run = this.active;
    if (!run || before === "listening" || before === "idle" || before === undefined) {
      this.dispatch({ type: "DISMISS_ERROR" });
      return;
    }
    if (before === "paused" || before === "interrupted") {
      this.dispatch({ type: "RETRY", target: "paused" });
      return;
    }
    this.releaseClient(false);
    this.dispatch({ type: "RETRY", target: this.workTarget(run) });
  }

  private expire(): void {
    log(this.id, "session_expired", {});
    this.stopAll();
    this.endSession();
    this.send({
      type: "error",
      error: { code: "session_expired", message: "This session reached its maximum length. Reload to start a new one.", retryable: false },
    });
    this.transport?.close(4000, "session expired");
  }

  // -------------------------------------------------------------------------
  // Settings

  private applySettings(patch: Partial<SessionSettings>, echo: boolean): void {
    const s = { ...this.settings };
    const cfg = this.deps.clientConfig();
    if (typeof patch.model === "string" && cfg.models.includes(patch.model)) s.model = patch.model;
    if (patch.reasoningEffort && cfg.reasoningEfforts.includes(patch.reasoningEffort)) s.reasoningEffort = patch.reasoningEffort;
    if (typeof patch.voiceId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(patch.voiceId)) {
      if (cfg.voices.length === 0 || cfg.voices.some((v) => v.id === patch.voiceId)) s.voiceId = patch.voiceId;
    }
    if (patch.depth && ["brief", "standard", "deep", "extended"].includes(patch.depth)) s.depth = patch.depth;
    if (patch.playbackSpeed && (PLAYBACK_SPEEDS as readonly number[]).includes(patch.playbackSpeed)) s.playbackSpeed = patch.playbackSpeed;
    if (typeof patch.showTranscript === "boolean") s.showTranscript = patch.showTranscript;
    if (typeof patch.webSearch === "boolean") s.webSearch = patch.webSearch;
    const voiceChanged = s.voiceId !== this.settings.voiceId;
    this.settings = s;
    if (echo) this.send({ type: "settings", settings: s });
    if (voiceChanged) this.switchVoiceLive();
    this.pump();
  }

  // -------------------------------------------------------------------------
  // Helpers

  /**
   * Make any utterance still being classified moot. A user action (Stop, a tap,
   * Resume) must not be undone when a slow classifier result lands afterwards.
   */
  private supersedeUtterances(): void {
    this.utteranceSeq++;
    this.utteranceInFlight = false;
  }

  private dispatch(event: MachineEvent): boolean {
    const r = transition(this.ctx, event);
    if (!r.changed) return false;
    this.ctx = r.ctx;
    this.sendState();
    return true;
  }

  private setActivity(next: SessionActivity | null): void {
    if (this.activity === next) return;
    this.activity = next;
    this.sendState();
  }

  private sendState(): void {
    this.send({ type: "state", state: this.ctx.state, hasSuspended: !!this.suspended, activity: this.activity });
  }

  private newEpoch(responseId: string | null, paused: boolean): void {
    this.epoch++;
    this.clientHeld = paused;
    this.send({ type: "playback_reset", epoch: this.epoch, responseId, paused });
  }

  /** Tell the client to hold playback at its current position. */
  private holdClient(): void {
    if (this.clientHeld) return;
    this.clientHeld = true;
    this.send({ type: "playback_command", epoch: this.epoch, command: "pause" });
  }

  private releaseClient(fromSegmentStart: boolean): void {
    this.clientHeld = false;
    this.send({ type: "playback_command", epoch: this.epoch, command: "resume", fromSegmentStart });
  }

  private addMessage(m: Omit<ConversationMessage, "id" | "createdAt">): ConversationMessage {
    const msg: ConversationMessage = { ...m, id: randomUUID(), createdAt: this.now() };
    this.messages.push(msg);
    this.send({ type: "message", message: msg });
    return msg;
  }

  /** Freeze visible text while the listener is interrupting or an answer is on hold. */
  private isTextFrozen(run: ResponseRun): boolean {
    return run.suspended || (run === this.active && this.ctx.state === "interrupted");
  }

  private cancelMessageTimer(run: ResponseRun): void {
    clearTimeout(this.messageTimers.get(run.assistantMessageId));
    this.messageTimers.delete(run.assistantMessageId);
  }

  private updateMessage(run: ResponseRun, patch: Partial<ConversationMessage>, opts: { syncText?: boolean } = {}): void {
    const msg = this.messages.find((m) => m.id === run.assistantMessageId);
    if (!msg) return;
    this.cancelMessageTimer(run);
    if (opts.syncText !== false || !msg.text) msg.text = run.text;
    if (run.sources.length) msg.sources = run.sources.map((s) => ({ ...s }));
    if (msg.status === "streaming" || msg.status === "failed") msg.heardText = run.heardText();
    Object.assign(msg, patch);
    // Only carried when it differs from the cursor (skips or failed audio), to keep messages lean.
    const content = run.heardContent();
    msg.heardContent = content === run.heardText() ? undefined : content;
    this.send({ type: "message", message: msg });
  }

  private scheduleMessageUpdate(run: ResponseRun): void {
    if (this.isTextFrozen(run)) return;
    if (this.messageTimers.has(run.assistantMessageId)) return;
    const t = setTimeout(() => {
      this.messageTimers.delete(run.assistantMessageId);
      if (!run.cancelled && !this.isTextFrozen(run)) this.updateMessage(run, {});
    }, 120);
    this.messageTimers.set(run.assistantMessageId, t);
  }

  private send(msg: ServerMessage): void {
    this.transport?.sendJson(msg);
  }
}

function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
