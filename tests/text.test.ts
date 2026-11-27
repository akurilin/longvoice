import { describe, expect, it } from "vitest";
import { heuristicIntent, isBackchannel, isLikelyEcho, isSubstantive, matchCommand } from "../server/conversation/intents";
import { buildContext, systemInstructions } from "../server/conversation/prompts";
import { ResponseRun } from "../server/conversation/responseRun";
import { cleanForSpeech, SentenceSegmenter } from "../server/conversation/segmenter";
import { WindowCounter } from "../server/limits";
import type { ConversationMessage } from "../shared/protocol";

function feed(seg: SentenceSegmenter, text: string, chunk = 3): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += chunk) out.push(...seg.push(text.slice(i, i + chunk)));
  out.push(...seg.flush());
  return out;
}

describe("SentenceSegmenter", () => {
  it("splits streamed text at sentence boundaries without breaking words", () => {
    const text =
      "The printing press changed Europe in profound ways that took centuries to unfold. It made books cheap enough for ordinary people to own. Literacy rose, and ideas spread faster than any authority could contain them!";
    const segs = feed(new SentenceSegmenter({ minChars: 40 }), text);
    expect(segs).toEqual([
      "The printing press changed Europe in profound ways that took centuries to unfold.",
      "It made books cheap enough for ordinary people to own.",
      "Literacy rose, and ideas spread faster than any authority could contain them!",
    ]);
    expect(segs.join(" ")).toBe(text);
  });

  it("does not split on abbreviations, initials or decimals", () => {
    const text = "Dr. Smith met J. R. R. Tolkien in 1950 and paid 3.5 pounds for lunch, e.g. a sandwich. Then they left.";
    const segs = feed(new SentenceSegmenter({ minChars: 10 }), text);
    expect(segs[0]).toBe("Dr. Smith met J. R. R. Tolkien in 1950 and paid 3.5 pounds for lunch, e.g. a sandwich.");
  });

  it("merges very short sentences with the next one", () => {
    const segs = feed(new SentenceSegmenter({ minChars: 40 }), "Yes. That is right. The reason is fairly subtle and worth explaining.");
    expect(segs).toEqual(["Yes. That is right. The reason is fairly subtle and worth explaining."]);
  });

  it("emits a sentence only once the following character is seen", () => {
    const seg = new SentenceSegmenter({ minChars: 5 });
    expect(seg.push("This is a complete sentence.")).toEqual([]);
    expect(seg.push(" Next")).toEqual(["This is a complete sentence."]);
    expect(seg.flush()).toEqual(["Next"]);
  });

  it("splits overly long sentences at clause boundaries", () => {
    const long = `${"word ".repeat(60)}, ${"more ".repeat(60)}end.`;
    const segs = feed(new SentenceSegmenter({ maxChars: 200, minChars: 20 }), long);
    expect(segs.length).toBeGreaterThan(1);
    for (const s of segs) expect(s.length).toBeLessThan(420);
  });

  it("strips markdown for speech", () => {
    expect(cleanForSpeech("## Heading\n- **Bold** item with `code` and [a link](http://x)")).toBe(
      "Heading Bold item with code and a link",
    );
  });

  it("strips web search inline citations and bare URLs for speech", () => {
    expect(
      cleanForSpeech(
        "The result was announced in 2026 ([nature.com](https://www.nature.com/articles/1?utm_source=openai), [Reuters](https://reuters.com/x)). See [arxiv.org](https://arxiv.org/abs/2601.0001) and https://example.com/news [1, 2].",
      ),
    ).toBe("The result was announced in 2026. See and.");
  });
});

describe("systemInstructions", () => {
  it("includes date and web search guidance when enabled", () => {
    const on = systemInstructions("deep", { webSearch: true, today: "2026-11-27" });
    expect(on).toContain("Today's date is 2026-11-27.");
    expect(on).toContain("web search available");
    const off = systemInstructions("deep", { webSearch: false, today: "2026-11-27" });
    expect(off).toContain("Today's date is 2026-11-27.");
    expect(off).not.toContain("web search available");
  });
});

describe("intent rules", () => {
  it("matches control commands", () => {
    expect(matchCommand("Pause")).toBe("pause");
    expect(matchCommand("Hold on.")).toBe("pause");
    expect(matchCommand("Wait a second")).toBe("pause");
    expect(matchCommand("Okay, continue.")).toBe("resume");
    expect(matchCommand("Go on")).toBe("resume");
    expect(matchCommand("keep going please")).toBe("resume");
    expect(matchCommand("Stop.")).toBe("stop");
    expect(matchCommand("never mind")).toBe("stop");
  });

  it("does not treat questions as commands", () => {
    expect(matchCommand("Wait, what did you mean by feudalism?")).toBeNull();
    expect(matchCommand("Can you continue explaining the second point in more detail?")).toBeNull();
    expect(matchCommand("Why did the empire stop expanding?")).toBeNull();
  });

  it("recognizes backchannels and noise as non-substantive", () => {
    expect(isBackchannel("mm-hmm")).toBe(true);
    expect(isBackchannel("Yeah, yeah.")).toBe(true);
    expect(isSubstantive("uh")).toBe(false);
    expect(isSubstantive("...")).toBe(false);
    expect(isSubstantive("what about Rome")).toBe(true);
  });

  it("detects speaker echo of the assistant's own words", () => {
    const said = "The Roman Republic collapsed for many interlocking reasons over a century.";
    expect(isLikelyEcho("roman republic collapsed for many", said)).toBe(true);
    expect(isLikelyEcho("what about Carthage though", said)).toBe(false);
  });

  it("falls back to keyword heuristics", () => {
    expect(heuristicIntent("Actually, let's talk about something else")).toBe("redirect");
    expect(heuristicIntent("Can you explain that last point in more detail?")).toBe("clarification");
    expect(heuristicIntent("hold on")).toBe("pause");
    expect(heuristicIntent("um")).toBe("ignore");
  });
});

describe("conversation context", () => {
  const msg = (p: Partial<ConversationMessage>): ConversationMessage => ({
    id: Math.random().toString(),
    role: "user",
    text: "",
    status: "complete",
    createdAt: 0,
    ...p,
  });

  it("uses only what the user heard for incomplete assistant answers", () => {
    const turns = buildContext([
      msg({ role: "user", text: "Q1" }),
      msg({ role: "assistant", text: "Heard part. Unheard part.", heardText: "Heard part.", status: "suspended" }),
      msg({ role: "user", text: "What do you mean?" }),
    ]);
    expect(turns).toHaveLength(3);
    expect(turns[1].content).toMatch(/^Heard part\. … \[The user interrupted here/);
    expect(turns[1].content).not.toContain("Unheard");
  });

  it("drops assistant messages the user never heard", () => {
    const turns = buildContext([msg({ role: "user", text: "Q" }), msg({ role: "assistant", text: "x", heardText: "", status: "interrupted" })]);
    expect(turns).toEqual([{ role: "user", content: "Q" }]);
  });
});

describe("ResponseRun", () => {
  it("computes heard text and buffered audio from playback position", () => {
    const run = new ResponseRun("answer", "u", "a", 0);
    const [a, b, c] = run.addSegments(["One two three four.", "Five six seven eight.", "Nine ten."]);
    a.status = "played";
    b.status = "playing";
    b.durationMs = 1000;
    b.playedOffsetMs = 500;
    b.audio = Buffer.from("x");
    c.status = "ready";
    c.durationMs = 800;
    c.audio = Buffer.from("y");
    expect(run.heardText()).toBe("One two three four. Five six");
    expect(run.bufferedAheadMs()).toBe(500 + 800);
  });

  it("prepares a resume from the start of the interrupted sentence", () => {
    const run = new ResponseRun("answer", "u", "a", 0);
    const [a, b] = run.addSegments(["First sentence here.", "Second sentence here."]);
    a.status = "played";
    b.status = "playing";
    b.audio = Buffer.from("x");
    b.playedOffsetMs = 700;
    b.sentEpoch = 3;
    run.prepareResume(true);
    expect(run.resumeFrom).toEqual({ index: 1, offsetMs: 0 });
    expect(b.status).toBe("ready");
    expect(b.sentEpoch).toBeUndefined();
  });

  it("normalizes and deduplicates web sources", () => {
    const run = new ResponseRun("answer", "u", "a", 0);
    expect(run.addSource({ url: "javascript:alert(1)" })).toBe(false);
    expect(run.addSource({ url: "https://example.com/proof?utm_source=openai&ref=1" })).toBe(true);
    expect(run.addSource({ url: "https://example.com/proof?ref=1", title: "Proof announcement" })).toBe(true);
    expect(run.addSource({ url: "https://example.com/proof?ref=1", title: "Duplicate" })).toBe(false);
    expect(run.sources).toEqual([{ url: "https://example.com/proof?ref=1", title: "Proof announcement" }]);
  });
});

describe("WindowCounter", () => {
  it("enforces limits per window", () => {
    let t = 0;
    const c = new WindowCounter(2, 1000, () => t);
    expect(c.canAdd()).toBe(true);
    c.add();
    c.add();
    expect(c.canAdd()).toBe(false);
    t = 1500;
    expect(c.canAdd()).toBe(true);
  });
});
