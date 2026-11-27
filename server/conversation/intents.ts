/**
 * Fast, deterministic interpretation of short utterances.
 *
 * Control commands ("pause", "go on", "stop") are matched by rules so they act
 * instantly and never depend on an LLM call. Everything else that might be a
 * follow-up is classified by the LLM classifier (see providers/classifier.ts).
 */

export type ControlCommand = "pause" | "resume" | "stop";
export type InterruptionIntent = "clarification" | "redirect" | "pause" | "resume" | "stop" | "ignore";

export function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const POLITE = String.raw`(?:(?:ok(?:ay)?|alright|all right|please|hey|um|uh|so|yeah|yes|now)\s+)*`;
const TAIL = String.raw`(?:\s+(?:please|for now|now|then|thanks|thank you|a bit|for a bit))*`;

function phrase(alternatives: string[]): RegExp {
  return new RegExp(`^${POLITE}(?:${alternatives.join("|")})${TAIL}$`);
}

const PAUSE_RE = phrase([
  "pause(?: (?:it|that|there|for a (?:second|sec|moment|minute)))?",
  "hold on(?: (?:a )?(?:second|sec|moment|minute))?",
  "hold up",
  "hang on(?: (?:a )?(?:second|sec|moment|minute))?",
  "wait(?: (?:a|one) (?:second|sec|moment|minute))?",
  "wait wait",
  "one (?:second|sec|moment|minute)",
  "just a (?:second|sec|moment|minute)",
  "give me a (?:second|sec|moment|minute)",
  "stop for a (?:second|sec|moment|minute)",
]);

const RESUME_RE = phrase([
  "continue(?: (?:on|the answer|what you were saying|where you left off|from where you (?:left off|stopped)))?",
  "(?:please )?go on",
  "go ahead",
  "keep going",
  "carry on",
  "resume(?: (?:it|playback|the answer))?",
  "unpause",
  "play",
  "(?:ok(?:ay)? )?where were we",
  "go back to (?:the|your) (?:original|previous|earlier|main) (?:answer|point|topic|explanation)",
  "back to (?:the|your) (?:original|previous|earlier|main) (?:answer|point|topic|explanation)",
  "(?:you can |please )?continue now",
  "got it(?:,)? (?:continue|go on|keep going)",
  "(?:ok(?:ay)?|thanks|thank you|got it) (?:continue|go on|keep going|carry on)",
]);

const STOP_RE = phrase([
  "stop(?: (?:it|that|talking|speaking|there))?",
  "cancel(?: (?:that|it))?",
  "never ?mind",
  "forget (?:it|that|about it)",
  "that's enough",
  "that is enough",
  "enough",
  "be quiet",
  "quiet",
  "shut up",
  "skip (?:it|that)",
]);

export function matchCommand(text: string): ControlCommand | null {
  const n = normalize(text);
  if (!n || n.split(" ").length > 8) return null;
  if (PAUSE_RE.test(n)) return "pause";
  if (RESUME_RE.test(n)) return "resume";
  if (STOP_RE.test(n)) return "stop";
  return null;
}

const BACKCHANNELS = new Set([
  "", "um", "uh", "uhm", "erm", "er", "hmm", "hm", "mm", "mhm", "mm hmm", "uh huh", "ah", "oh",
  "yeah", "yep", "yes", "ok", "okay", "right", "sure", "i see", "wow", "nice", "cool", "huh",
  "interesting", "got it", "alright", "all right", "true", "exactly", "uh uh",
]);

/** Fillers and listening noises ("mm-hmm", "right", "okay") that should not interrupt. */
export function isBackchannel(text: string): boolean {
  const n = normalize(text);
  if (BACKCHANNELS.has(n)) return true;
  // Repeated fillers, e.g. "yeah yeah", "okay okay".
  const words = n.split(" ");
  return words.length <= 3 && words.every((w) => BACKCHANNELS.has(w));
}

/** At least one word with letters, and not just a filler. */
export function isSubstantive(text: string): boolean {
  const n = normalize(text);
  return /[a-z]/.test(n) && !isBackchannel(n);
}

/**
 * Detect the assistant's own voice picked up by the microphone (speaker echo).
 * Returns true when most of the utterance's words appear, in order-ish, in the
 * recently played assistant text.
 */
export function isLikelyEcho(utterance: string, recentAssistantText: string): boolean {
  const u = normalize(utterance).split(" ").filter((w) => w.length > 1);
  if (u.length < 2 || !recentAssistantText) return false;
  const a = new Set(normalize(recentAssistantText).split(" "));
  const hits = u.filter((w) => a.has(w)).length;
  return hits / u.length >= 0.8;
}

/** Keyword heuristic used when the LLM classifier is unavailable or fails. */
export function heuristicIntent(text: string): InterruptionIntent {
  const cmd = matchCommand(text);
  if (cmd) return cmd;
  if (!isSubstantive(text)) return "ignore";
  const n = normalize(text);
  if (
    /\b(something else|another topic|different topic|new topic|change (?:the )?(?:topic|subject)|talk about|instead|forget (?:about )?that|let's discuss|new question|different question|unrelated)\b/.test(n)
  ) {
    return "redirect";
  }
  return "clarification";
}
