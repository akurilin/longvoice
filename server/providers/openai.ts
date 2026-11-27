import OpenAI from "openai";
import type { WebSearchContextSize } from "../config";
import { heuristicIntent, type InterruptionIntent } from "../conversation/intents";
import { classifierPrompt } from "../conversation/prompts";
import type { ClassifyRequest, IntentClassifier, LlmProvider, LlmRequest } from "./types";
import { ProviderError } from "./types";

function isHttpUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/**
 * Reasoning model via the OpenAI Responses API (streaming).
 * Works with any provider exposing a compatible /v1/responses endpoint
 * (set OPENAI_BASE_URL).
 */
export class OpenAiLlm implements LlmProvider {
  readonly name = "openai";
  private client: OpenAI;

  constructor(
    apiKey: string,
    baseURL: string | undefined,
    private readonly idleTimeoutMs: number,
    private readonly webSearchContextSize: WebSearchContextSize = "medium",
  ) {
    // No overall request timeout: reasoning may legitimately take a long time.
    // Stalls are caught by the idle timer below instead.
    this.client = new OpenAI({ apiKey, baseURL, maxRetries: 1, timeout: 24 * 60 * 60 * 1000 });
  }

  async *stream(req: LlmRequest): AsyncIterable<string> {
    const idle = new AbortController();
    const onAbort = () => idle.abort();
    req.signal.addEventListener("abort", onAbort, { once: true });
    let timer: NodeJS.Timeout | undefined;
    const bump = () => {
      if (!this.idleTimeoutMs) return;
      clearTimeout(timer);
      timer = setTimeout(() => idle.abort(new Error("LLM stream idle timeout")), this.idleTimeoutMs);
    };

    try {
      bump();
      const webSearch = !!req.webSearch;
      const stream = await this.client.responses.create(
        {
          model: req.model,
          instructions: req.instructions,
          input: req.input.map((t) => ({ role: t.role, content: t.content })),
          stream: true,
          store: false,
          max_output_tokens: req.maxOutputTokens,
          ...(req.reasoningEffort !== "default" ? { reasoning: { effort: req.reasoningEffort } } : {}),
          ...(webSearch
            ? {
                tools: [{ type: "web_search" as const, search_context_size: this.webSearchContextSize }],
                include: ["web_search_call.action.sources" as const],
              }
            : {}),
        },
        { signal: idle.signal },
      );
      let hasCitations = false;
      const fallbackUrls: string[] = [];
      for await (const event of stream) {
        bump();
        switch (event.type) {
          case "response.web_search_call.in_progress":
          case "response.web_search_call.searching":
            req.onActivity?.("searching");
            break;
          case "response.web_search_call.completed":
            req.onActivity?.(null);
            break;
          case "response.output_item.done":
            if (event.item.type === "web_search_call") {
              req.onActivity?.(null);
              const action = event.item.action;
              if (action?.type === "search" && Array.isArray(action.sources)) {
                for (const s of action.sources) {
                  if (s?.url && isHttpUrl(s.url)) fallbackUrls.push(s.url);
                }
              } else if (action?.type === "open_page" && action.url && isHttpUrl(action.url)) {
                fallbackUrls.push(action.url);
              }
            }
            break;
          case "response.output_text.annotation.added":
            if (event.annotation?.type === "url_citation" && isHttpUrl(event.annotation.url)) {
              hasCitations = true;
              req.onSource?.({ url: event.annotation.url, title: event.annotation.title || undefined });
            }
            break;
          case "response.output_text.delta":
            req.onActivity?.(null);
            yield event.delta;
            break;
          case "response.failed":
            throw new ProviderError(event.response.error?.message ?? "Model response failed", this.name);
          case "response.incomplete": {
            const reason = event.response.incomplete_details?.reason;
            // Hitting the output cap still leaves a usable answer; anything else is an error.
            if (reason !== "max_output_tokens") {
              throw new ProviderError(`Model response incomplete (${reason ?? "unknown"})`, this.name);
            }
            return;
          }
          case "error":
            throw new ProviderError(event.message ?? "Model stream error", this.name);
          default:
            break;
        }
      }
      if (!hasCitations && fallbackUrls.length > 0) {
        for (const url of [...new Set(fallbackUrls)].slice(0, 5)) {
          req.onSource?.({ url });
        }
      }
    } catch (err) {
      if (req.signal.aborted) throw Object.assign(new Error("aborted"), { name: "AbortError" });
      if (idle.signal.aborted) throw new ProviderError("The model stopped responding (timeout).", this.name);
      if (err instanceof OpenAI.APIError) {
        throw new ProviderError(err.message, this.name, err.status);
      }
      throw err;
    } finally {
      clearTimeout(timer);
      req.onActivity?.(null);
      req.signal.removeEventListener("abort", onAbort);
    }
  }
}

const INTENTS: InterruptionIntent[] = ["clarification", "redirect", "pause", "resume", "stop", "ignore"];

/** Small, fast model that classifies interruptions. Falls back to keyword heuristics. */
export class OpenAiClassifier implements IntentClassifier {
  private client: OpenAI;

  constructor(
    apiKey: string,
    baseURL: string | undefined,
    private readonly model: string,
  ) {
    this.client = new OpenAI({ apiKey, baseURL, maxRetries: 0, timeout: 6000 });
  }

  async classify(req: ClassifyRequest): Promise<InterruptionIntent> {
    const res = await this.client.responses.create(
      {
        model: this.model,
        input: classifierPrompt(req),
        store: false,
        reasoning: { effort: "none" },
        max_output_tokens: 200,
        text: {
          format: {
            type: "json_schema",
            name: "interruption_intent",
            strict: true,
            schema: {
              type: "object",
              properties: { intent: { type: "string", enum: INTENTS } },
              required: ["intent"],
              additionalProperties: false,
            },
          },
        },
      },
      { signal: req.signal },
    );
    const parsed = JSON.parse(res.output_text) as { intent?: string };
    if (parsed.intent && (INTENTS as string[]).includes(parsed.intent)) {
      return parsed.intent as InterruptionIntent;
    }
    throw new Error("Classifier returned an unexpected intent");
  }
}

export class HeuristicClassifier implements IntentClassifier {
  async classify(req: ClassifyRequest): Promise<InterruptionIntent> {
    return heuristicIntent(req.utterance);
  }
}
