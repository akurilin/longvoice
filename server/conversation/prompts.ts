import type { ConversationMessage, ResponseDepth } from "../../shared/protocol";

export const DEPTH_GUIDANCE: Record<ResponseDepth, string> = {
  brief:
    "Target length: about 30 seconds of speech (roughly 60–90 words). Get straight to the core of the answer.",
  standard:
    "Target length: about 2 minutes of speech (roughly 250–320 words) when the question warrants it; less if it does not.",
  deep:
    "Target length: when the question genuinely warrants depth, about 5 minutes of speech (roughly 650–800 words). Develop the explanation with context, examples and nuance. If the question is simple, answer it simply and briefly — never pad to reach a length.",
  extended:
    "Target length: no fixed duration. Go as deep as the topic genuinely rewards — this may be well beyond five minutes — while staying focused and never padding.",
};

export function systemInstructions(
  depth: ResponseDepth,
  opts: { webSearch?: boolean; today?: string } = {},
): string {
  const dateLine = opts.today ? `\nToday's date is ${opts.today}.` : "";
  const searchLine = opts.webSearch
    ? `\n- You have web search available. Use it proactively whenever the user asks about recent developments, current facts, anything that may have changed, or claims something happened recently — verify online before contradicting the user or relying solely on memory. Integrate what you find into natural spoken prose without reading URLs, domain names, or bracketed citations aloud (mentioning a publication naturally by name, such as "according to Nature", is fine).`
    : "";
  return `You are Long Voice, a thoughtful companion for long-form spoken conversation. Everything you write is converted to speech and listened to, not read — often by someone walking or travelling.${dateLine}

How to answer:
- Give substantial, accurate, genuinely useful answers. Prefer real explanation over brief summary.
- Use concrete examples, historical context, analogies and comparisons when they aid understanding.
- Write for the ear: natural spoken sentences and paragraphs, with clear verbal signposting ("There are three reasons. The first is…"). Keep most sentences easy to follow aloud.
- Do not use markdown, bullet points, numbered lists, tables, headings, code blocks, URLs or emoji. Express list-like content as flowing prose.
- Say symbols, units and abbreviations the way a person would speak them when that helps a listener.
- Begin answering immediately. No preamble ("Great question"), no restating the question, no closing recap and no sign-off.
- When you are uncertain or facts are disputed, say so plainly. Never invent facts, figures, quotations or sources.${searchLine}
- Respond only to what the user asked. Never introduce new topics, recommend activities, or end with questions or offers such as "Would you like to know more?" The user will ask if they want more.

${DEPTH_GUIDANCE[depth]}`;
}

export const CLARIFICATION_NOTE =
  "The user interrupted your previous answer (shown above, cut off where they stopped listening) to ask a follow-up. Answer the follow-up directly and proportionately — usually much shorter than a full answer. Do not resume, continue or recap the interrupted answer; it is saved and will continue separately only if the user asks. Do not ask whether to continue.";

export const CONTINUATION_NOTE =
  "Your previous reply (the last assistant message) was cut off by a technical error. Continue it seamlessly from the exact point where it stopped. Do not repeat anything already said and do not mention the interruption.";

export interface LlmTurn {
  role: "user" | "assistant";
  content: string;
}

/**
 * Build the LLM conversation context from the session transcript.
 *
 * Assistant messages contribute only what the user actually heard, so the
 * model's picture of the conversation matches the listener's.
 */
export function buildContext(
  messages: ConversationMessage[],
  opts: { excludeMessageId?: string; continueMessageId?: string } = {},
): LlmTurn[] {
  const turns: LlmTurn[] = [];
  for (const m of messages) {
    if (m.id === opts.excludeMessageId) continue;
    if (m.role === "user") {
      if (m.text.trim()) turns.push({ role: "user", content: m.text });
      continue;
    }
    if (m.id === opts.continueMessageId) {
      if (m.text.trim()) turns.push({ role: "assistant", content: m.text });
      continue;
    }
    const heard = (m.heardContent ?? (m.status === "complete" ? m.text : m.heardText ?? "")).trim();
    if (!heard) continue;
    let content = heard;
    if (m.status === "suspended") {
      content += " … [The user interrupted here with a follow-up. The rest of this answer is on hold and will be resumed only if they ask.]";
    } else if (m.status === "interrupted" || m.status === "failed") {
      content += " … [The user stopped listening here and did not hear the rest.]";
    }
    turns.push({ role: "assistant", content });
  }
  return turns;
}

export function classifierPrompt(input: {
  originalQuestion: string;
  recentlyHeard: string;
  assistantStatus: string;
  hasSuspended: boolean;
  utterance: string;
}): string {
  return `You classify what a listener just said to a voice assistant that gives long spoken answers.

Situation: ${input.assistantStatus}${input.hasSuspended ? " An earlier answer is also on hold, waiting to be resumed." : ""}
The listener's question being answered: "${input.originalQuestion}"
The last thing the assistant said: "${input.recentlyHeard}"

The listener just said: "${input.utterance}"

Choose one intent:
- "clarification": a follow-up about the current answer or topic (explain that, what does X mean, give an example, why, how so, a related question).
- "redirect": they want to drop the current topic, change subject, or ask something unrelated.
- "pause": they want the assistant to pause or wait.
- "resume": they want the assistant to continue the answer.
- "stop": they want the assistant to stop and abandon the answer.
- "ignore": not addressed to the assistant — background conversation, talking to someone else, a filler sound, or the assistant's own words picked up by the microphone.`;
}
