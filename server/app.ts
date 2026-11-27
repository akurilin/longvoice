import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { ClientConfig, ClientMessage, ReasoningEffortSetting, ServerMessage } from "../shared/protocol";
import type { AppConfig } from "./config";
import { Session, type Transport } from "./conversation/session";
import { GlobalUsage } from "./limits";
import { log } from "./log";
import type { Providers } from "./providers/types";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".woff2": "font/woff2",
};

const REASONING_EFFORTS: ReasoningEffortSetting[] = ["default", "none", "low", "medium", "high", "xhigh"];

export interface AppOptions {
  config: AppConfig;
  providers: Providers;
  /** Directory with the built web app (production). */
  staticDir?: string;
}

export interface App {
  server: Server;
  sessions: Map<string, Session>;
  close(): Promise<void>;
}

export function createApp({ config, providers, staticDir }: AppOptions): App {
  const sessions = new Map<string, Session>();
  const expiryTimers = new Map<string, NodeJS.Timeout>();
  const connectionsPerIp = new Map<string, number>();
  const globalUsage = new GlobalUsage(config);

  let voices: { id: string; name: string }[] = config.elevenlabsVoiceIds.length
    ? config.elevenlabsVoiceIds.map((id) => ({ id, name: id }))
    : [{ id: config.defaultVoiceId, name: "Default voice" }];

  if (providers.tts.listVoices) {
    providers.tts
      .listVoices()
      .then((list) => {
        if (config.elevenlabsVoiceIds.length) {
          voices = config.elevenlabsVoiceIds.map((id) => ({ id, name: list.find((v) => v.id === id)?.name ?? id }));
        } else if (list.length) {
          voices = list.slice(0, 40);
          if (!config.mock && !voices.some((v) => v.id === config.defaultVoiceId)) {
            voices.unshift({ id: config.defaultVoiceId, name: "Default voice" });
          }
        }
        if (config.mock) config.defaults.voiceId = voices[0].id;
      })
      .catch((err) => console.warn(`Could not list TTS voices: ${err.message}`));
  }

  const clientConfig = (): ClientConfig => ({
    models: config.llmModels,
    voices,
    reasoningEfforts: REASONING_EFFORTS,
    providers: { stt: providers.stt.name, llm: providers.llm.name, tts: providers.tts.name },
    mock: config.mock,
    limits: { maxTextInputChars: config.maxTextInputChars, sessionMaxMinutes: config.sessionMaxMinutes },
  });

  const server = createServer((req, res) => handleHttp(req, res));

  function handleHttp(req: IncomingMessage, res: ServerResponse) {
    if (!enforceHttps(req, res)) return;
    setSecurityHeaders(res);
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/api/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, sessions: sessions.size, mock: config.mock }));
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405).end();
      return;
    }
    if (!staticDir) {
      res.writeHead(404, { "content-type": "text/plain" }).end("Not found (run the Vite dev server for the UI)");
      return;
    }
    serveStatic(staticDir, url.pathname, res);
  }

  function enforceHttps(req: IncomingMessage, res: ServerResponse | null): boolean {
    if (!config.requireHttps) return true;
    const proto = String(req.headers["x-forwarded-proto"] ?? "").split(",")[0].trim();
    const encrypted = (req.socket as { encrypted?: boolean }).encrypted;
    const host = req.headers.host ?? "";
    const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
    if (encrypted || proto === "https" || local) return true;
    if (res) {
      if (proto === "http" && req.method === "GET") {
        res.writeHead(301, { location: `https://${host}${req.url ?? "/"}` }).end();
      } else {
        res.writeHead(403, { "content-type": "text/plain" }).end("HTTPS is required.");
      }
    }
    return false;
  }

  function setSecurityHeaders(res: ServerResponse) {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("permissions-policy", "microphone=(self), camera=(), geolocation=()");
    if (config.requireHttps) res.setHeader("strict-transport-security", "max-age=15552000");
  }

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });

  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/ws" || !enforceHttps(req, null)) {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
  });

  wss.on("connection", (ws: WebSocket & { isAlive?: boolean }, req: IncomingMessage) => {
    const ip = clientIp(req);
    const ipCount = connectionsPerIp.get(ip) ?? 0;
    if (ipCount >= config.maxSessionsPerIp) {
      sendJson(ws, { type: "error", error: { code: "rate_limited", message: "Too many open sessions from this address.", retryable: false } });
      ws.close(4029, "too many sessions");
      return;
    }
    connectionsPerIp.set(ip, ipCount + 1);
    ws.isAlive = true;
    ws.on("pong", () => (ws.isAlive = true));

    let session: Session | undefined;
    const transport: Transport = {
      sendJson: (msg) => sendJson(ws, msg),
      sendBinary: (data) => {
        if (ws.readyState === ws.OPEN) ws.send(data, { binary: true });
      },
      close: (code, reason) => ws.close(code, reason),
    };
    const helloTimer = setTimeout(() => !session && ws.close(4008, "hello timeout"), 10_000);

    ws.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        session?.handleAudio(toBuffer(data));
        return;
      }
      let msg: ClientMessage;
      try {
        msg = JSON.parse(data.toString());
        if (!msg || typeof msg.type !== "string") throw new Error("bad message");
      } catch {
        sendJson(ws, { type: "error", error: { code: "bad_request", message: "Malformed message.", retryable: false } });
        return;
      }
      if (msg.type === "hello") {
        clearTimeout(helloTimer);
        if (session) return;
        session = attachSession(msg, transport, ws);
        return;
      }
      if (!session) return;
      if (msg.type === "reset_session") {
        session = resetSession(session, transport, ws);
        return;
      }
      session.handleMessage(msg).catch((err) => log(session!.id, "handler_error", { message: String(err?.message ?? err) }));
    });

    ws.on("close", () => {
      clearTimeout(helloTimer);
      connectionsPerIp.set(ip, Math.max(0, (connectionsPerIp.get(ip) ?? 1) - 1));
      if (connectionsPerIp.get(ip) === 0) connectionsPerIp.delete(ip);
      if (session) {
        session.detach(transport);
        if (!session.attached) scheduleExpiry(session);
      }
    });
  });

  function attachSession(hello: Extract<ClientMessage, { type: "hello" }>, transport: Transport, ws: WebSocket): Session | undefined {
    let session = hello.sessionId ? sessions.get(hello.sessionId) : undefined;
    let restored = false;
    if (!session) {
      if (sessions.size >= config.maxConcurrentSessions) {
        sendJson(ws, { type: "error", error: { code: "rate_limited", message: "The server is at capacity. Try again later.", retryable: false } });
        ws.close(4029, "capacity");
        return undefined;
      }
      session = new Session({ providers, config, globalUsage, clientConfig });
      sessions.set(session.id, session);
      if (Array.isArray(hello.restore) && hello.restore.length) {
        session.restoreTranscript(hello.restore);
        restored = true;
      }
      log(session.id, "session_created", { restored });
    } else {
      log(session.id, "session_reattached", {});
    }
    clearTimeout(expiryTimers.get(session.id));
    expiryTimers.delete(session.id);
    const receivedSegmentIds = Array.isArray(hello.receivedSegmentIds)
      ? hello.receivedSegmentIds.filter((x): x is string => typeof x === "string").slice(0, 2000)
      : [];
    session.attach(transport, { ...hello, receivedSegmentIds }, { restored });
    return session;
  }

  /**
   * "Reset session": throw the current conversation away (cancelling any answer
   * in progress and closing speech recognition) and attach a brand-new Session
   * to the same connection, carrying over only the user's settings.
   * Sessions are not persisted yet; if they ever are, archive `old` here.
   */
  function resetSession(old: Session, transport: Transport, ws: WebSocket): Session | undefined {
    const { settings } = old.snapshot();
    old.detach(transport);
    old.destroy();
    sessions.delete(old.id);
    clearTimeout(expiryTimers.get(old.id));
    expiryTimers.delete(old.id);
    log(old.id, "session_reset", {});
    return attachSession({ type: "hello", settings }, transport, ws);
  }

  function scheduleExpiry(session: Session) {
    clearTimeout(expiryTimers.get(session.id));
    const t = setTimeout(() => {
      if (session.attached) return;
      session.destroy();
      sessions.delete(session.id);
      expiryTimers.delete(session.id);
      log(session.id, "session_destroyed", {});
    }, config.sessionIdleTtlMinutes * 60_000);
    t.unref();
    expiryTimers.set(session.id, t);
  }

  const heartbeat = setInterval(() => {
    for (const ws of wss.clients as Set<WebSocket & { isAlive?: boolean }>) {
      if (ws.isAlive === false) {
        ws.terminate();
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }, 20_000);
  heartbeat.unref();

  return {
    server,
    sessions,
    async close() {
      clearInterval(heartbeat);
      for (const t of expiryTimers.values()) clearTimeout(t);
      for (const s of sessions.values()) s.destroy();
      sessions.clear();
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

function sendJson(ws: WebSocket, msg: ServerMessage) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function toBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data as ArrayBuffer);
}

function clientIp(req: IncomingMessage): string {
  // Only trust X-Forwarded-For when explicitly configured behind a proxy.
  if (process.env.TRUST_PROXY === "true") {
    const fwd = String(req.headers["x-forwarded-for"] ?? "").split(",")[0].trim();
    if (fwd) return fwd;
  }
  return req.socket.remoteAddress ?? "unknown";
}

function serveStatic(root: string, pathname: string, res: ServerResponse) {
  const base = resolve(root);
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  let file = normalize(join(base, decoded));
  if (file !== base && !file.startsWith(base + sep)) {
    res.writeHead(403).end();
    return;
  }
  if (!existsSync(file) || statSync(file).isDirectory()) file = join(base, "index.html"); // SPA fallback
  if (!existsSync(file)) {
    res.writeHead(404).end("Not found");
    return;
  }
  const type = MIME[extname(file)] ?? "application/octet-stream";
  const immutable = file.includes(`${join(base, "assets")}`);
  res.writeHead(200, {
    "content-type": type,
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-cache",
  });
  createReadStream(file).pipe(res);
}
