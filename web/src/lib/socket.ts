import type { ClientMessage, ServerMessage } from "@shared/protocol";

export type ConnectionStatus = "connecting" | "open" | "reconnecting";

export interface SocketCallbacks {
  hello(): ClientMessage;
  onJson(msg: ServerMessage): void;
  onBinary(data: ArrayBuffer): void;
  onStatus(status: ConnectionStatus): void;
}

/**
 * WebSocket with automatic reconnection. JSON messages sent while offline are
 * queued (bounded) and flushed after the hello on reconnect, so playback
 * reports and controls are not lost. Microphone audio is never queued.
 */
export class Socket {
  private ws?: WebSocket;
  private queue: string[] = [];
  private attempts = 0;
  private timer?: number;
  private closedByUs = false;

  constructor(private readonly cb: SocketCallbacks) {}

  connect(): void {
    this.closedByUs = false;
    clearTimeout(this.timer);
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${proto}://${location.host}/ws`);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    this.cb.onStatus(this.attempts === 0 ? "connecting" : "reconnecting");

    ws.onopen = () => {
      this.attempts = 0;
      ws.send(JSON.stringify(this.cb.hello()));
      const pending = this.queue;
      this.queue = [];
      for (const m of pending) ws.send(m);
      this.cb.onStatus("open");
    };
    ws.onmessage = (e) => {
      if (typeof e.data === "string") {
        try {
          this.cb.onJson(JSON.parse(e.data));
        } catch {
          /* ignore malformed */
        }
      } else {
        this.cb.onBinary(e.data as ArrayBuffer);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = undefined;
      if (this.closedByUs) return;
      this.attempts++;
      this.cb.onStatus("reconnecting");
      const delay = Math.min(8000, 400 * 2 ** Math.min(this.attempts, 5)) * (0.75 + Math.random() * 0.5);
      this.timer = window.setTimeout(() => this.connect(), delay);
    };
  }

  /** Reconnect immediately (e.g. when the network comes back). */
  reconnectNow(): void {
    if (this.ws && this.ws.readyState <= WebSocket.OPEN) return;
    this.connect();
  }

  get isOpen(): boolean {
    return this.ws?.readyState === WebSocket.OPEN;
  }

  send(msg: ClientMessage): void {
    const data = JSON.stringify(msg);
    if (this.isOpen) {
      this.ws!.send(data);
      return;
    }
    if (this.queue.length >= 300) {
      // Drop progress reports first; they are superseded by later ones.
      const i = this.queue.findIndex((m) => m.includes('"event":"progress"'));
      this.queue.splice(i === -1 ? 0 : i, 1);
    }
    this.queue.push(data);
  }

  sendAudio(pcm: ArrayBuffer): void {
    // Avoid building up latency if the connection is congested.
    if (this.isOpen && this.ws!.bufferedAmount < 64 * 1024) this.ws!.send(pcm);
  }

  close(): void {
    this.closedByUs = true;
    clearTimeout(this.timer);
    this.ws?.close();
  }
}
