import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { createApp, type App } from "../server/app";
import { loadConfig } from "../server/config";
import { MockLlm, MockTts } from "../server/providers/mock";
import { HeuristicClassifier } from "../server/providers/openai";
import { decodeSegmentFrame, type ServerMessage } from "../shared/protocol";
import { FakeStt, waitFor } from "./helpers";

let app: App | undefined;
afterEach(async () => {
  await app?.close();
  app = undefined;
});

async function start() {
  const config = { ...loadConfig(), mock: true, requireHttps: false, port: 0 };
  const stt = new FakeStt();
  app = createApp({ config, providers: { stt, llm: new MockLlm(), tts: new MockTts(), classifier: new HeuristicClassifier() } });
  await new Promise<void>((r) => app!.server.listen(0, r));
  const port = (app.server.address() as { port: number }).port;
  return { port, stt };
}

function connect(port: number) {
  const ws = new WebSocket(`ws://localhost:${port}/ws`);
  const json: ServerMessage[] = [];
  const segments: ReturnType<typeof decodeSegmentFrame>[] = [];
  ws.on("message", (data, isBinary) => {
    if (isBinary) {
      const buf = data as Buffer;
      segments.push(decodeSegmentFrame(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer));
    } else json.push(JSON.parse(data.toString()));
  });
  const send = (m: object) => ws.send(JSON.stringify(m));
  const opened = new Promise<void>((r) => ws.on("open", () => r()));
  return { ws, json, segments, send, opened };
}

describe("WebSocket server", () => {
  it("serves a session end to end with mock providers", async () => {
    const { port, stt } = await start();
    const c = connect(port);
    await c.opened;
    c.send({ type: "hello" });
    await waitFor(() => c.json.some((m) => m.type === "session"));
    const hello = c.json.find((m) => m.type === "session") as Extract<ServerMessage, { type: "session" }>;
    expect(hello.config.mock).toBe(true);
    // API keys are never part of what the browser receives.
    expect(JSON.stringify(hello)).not.toMatch(/api[_-]?key|sk-/i);

    c.send({ type: "start_listening" });
    await waitFor(() => stt.events !== undefined);
    c.ws.send(Buffer.alloc(3200)); // audio frame reaches STT
    await waitFor(() => stt.audioBytes === 3200);

    stt.say("How do tides work?");
    await waitFor(() => c.segments.length > 0, 4000, "audio segment");
    const seg = c.segments[0].header;
    expect(seg.mimeType).toBe("audio/wav");
    c.send({ type: "playback", event: "started", epoch: seg.epoch, segmentId: seg.segmentId, offsetMs: 0, durationMs: 1000 });
    await waitFor(() => c.json.some((m) => m.type === "state" && m.state === "speaking"));
  });

  it("restores the transcript from the client when the server lost the session", async () => {
    const { port } = await start();
    const c = connect(port);
    await c.opened;
    c.send({
      type: "hello",
      sessionId: "unknown-session",
      restore: [
        { role: "user", text: "Earlier question" },
        { role: "assistant", text: "Earlier answer." },
      ],
    });
    await waitFor(() => c.json.some((m) => m.type === "session"));
    const s = c.json.find((m) => m.type === "session") as Extract<ServerMessage, { type: "session" }>;
    expect(s.restored).toBe(true);
    expect(s.session.messages.map((m) => m.text)).toEqual(["Earlier question", "Earlier answer."]);
  });

  it("rejects malformed messages without crashing", async () => {
    const { port } = await start();
    const c = connect(port);
    await c.opened;
    c.ws.send("not json");
    await waitFor(() => c.json.some((m) => m.type === "error"));
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });
});
