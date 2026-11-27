export class MicError extends Error {
  constructor(
    message: string,
    readonly code: "mic_denied" | "mic_unavailable",
  ) {
    super(message);
  }
}

export interface MicCallbacks {
  /** 50 ms of 16 kHz mono PCM16. */
  onAudio(pcm: ArrayBuffer): void;
  /** RMS level (0–1) of the same chunk. */
  onLevel(rms: number): void;
  /** The microphone stopped (device removed, permission revoked, OS interruption). */
  onEnded(): void;
}

/** Microphone capture via getUserMedia + AudioWorklet (16 kHz PCM16 out). */
export class Mic {
  private ctx?: AudioContext;
  private stream?: MediaStream;
  private node?: AudioWorkletNode;
  private stopping = false;

  constructor(private readonly cb: MicCallbacks) {}

  get active(): boolean {
    return !!this.stream && this.stream.getAudioTracks().some((t) => t.readyState === "live");
  }

  /**
   * Must be called from a user gesture. The AudioContext is created
   * synchronously before any await so iOS allows it to run.
   */
  async start(): Promise<void> {
    if (this.active) return;
    this.stopping = false;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new MicError(
        window.isSecureContext
          ? "This browser does not support microphone capture."
          : "Microphone access requires HTTPS (or localhost).",
        "mic_unavailable",
      );
    }
    const ctx = this.ctx && this.ctx.state !== "closed" ? this.ctx : new AudioContext();
    this.ctx = ctx;
    void ctx.resume();

    // Safari 16.4+: let capture and playback coexist without ducking our own output.
    const audioSession = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
    if (audioSession) {
      try {
        audioSession.type = "play-and-record";
      } catch {
        /* unsupported */
      }
    }

    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch (err) {
      const name = err instanceof DOMException ? err.name : "";
      if (name === "NotAllowedError" || name === "SecurityError") {
        throw new MicError("Microphone access was denied.", "mic_denied");
      }
      if (name === "NotFoundError" || name === "OverconstrainedError") {
        throw new MicError("No microphone was found.", "mic_unavailable");
      }
      throw new MicError(`The microphone could not be started (${name || "unknown error"}).`, "mic_unavailable");
    }
    this.stream = stream;

    await ctx.audioWorklet.addModule("/pcm-worklet.js").catch(() => {
      /* already added on a previous start */
    });
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "pcm-capture");
    node.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
      this.cb.onAudio(e.data.pcm);
      this.cb.onLevel(e.data.rms);
    };
    // Keep the graph pulled without making the mic audible.
    const sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(node).connect(sink).connect(ctx.destination);
    this.node = node;

    for (const track of stream.getAudioTracks()) {
      track.addEventListener("ended", () => {
        if (!this.stopping) this.cb.onEnded();
      });
    }
  }

  stop(): void {
    this.stopping = true;
    this.node?.port.close();
    this.node?.disconnect();
    this.node = undefined;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = undefined;
  }

  /** Browsers suspend audio contexts when backgrounded; call when the page becomes visible. */
  async wake(): Promise<void> {
    if (this.ctx && this.ctx.state !== "running" && this.ctx.state !== "closed") {
      await this.ctx.resume().catch(() => {});
    }
  }
}

/**
 * Energy-based voice activity detection used only for instant local ducking.
 * The server's speech recognizer makes the real interruption decision.
 */
export class LocalVad {
  private floor = 0.01;
  private above = 0;
  private below = 0;
  speaking = false;

  /** Returns "start" / "end" on transitions. */
  update(rms: number, assistantPlaying: boolean): "start" | "end" | null {
    // Track the background noise floor slowly; only adapt downward quickly.
    if (!this.speaking) this.floor = rms < this.floor ? rms * 0.5 + this.floor * 0.5 : this.floor * 0.995 + rms * 0.005;
    const threshold = Math.max(assistantPlaying ? 0.045 : 0.02, this.floor * (assistantPlaying ? 4 : 3));
    if (rms > threshold) {
      this.above++;
      this.below = 0;
    } else {
      this.below++;
      this.above = 0;
    }
    if (!this.speaking && this.above >= 4) {
      this.speaking = true; // ~200 ms of speech-level energy
      return "start";
    }
    if (this.speaking && this.below >= 16) {
      this.speaking = false; // ~800 ms quiet
      return "end";
    }
    return null;
  }
}
