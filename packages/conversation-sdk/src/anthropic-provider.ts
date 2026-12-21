/**
 * Anthropic Claude through the native Messages API (POST /v1/messages), called straight from the phone.
 *
 * Why not Anthropic's OpenAI-compatible endpoint: its POST responses carry no `access-control-allow-origin`
 * header (checked 2026-12-21), so a WebView cannot read them. The native endpoint answers with
 * `access-control-allow-origin: *` when the request carries `anthropic-dangerous-direct-browser-access: true`.
 * That header name is Anthropic's warning that the key lives in the client: here it is the user's own key,
 * typed on their own phone, sent only to the fixed https://api.anthropic.com origin.
 *
 * Same contract as chat-providers.ts (chatAnswerStream / chatComplete); the dispatch is in that file.
 * Sources: docs.claude.com api/messages-streaming, build-with-claude/effort, thinking/reference/configuration (2026-12-21).
 */
import type { ChatCompletion, ChatMessage } from "./chat-providers.js";
import { answerOutputTokens, DirectProviderError, httpFailure, isContextOverflow, parseStreamEvent, promptContextFailure, stoppedAnswerFailure, unreadableStream, type AnswerRequestOptions, type DirectFetch } from "./direct-providers.js";
import { answerModelInfo, type RawUsage } from "./model-catalog.js";
import type { AnswerProviderInfo } from "./provider-registry.js";

export const ANTHROPIC_VERSION = "2023-06-01";
const FRAMING_RESERVE = 1024;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const estimateTokens = (text: string) => Math.ceil(new TextEncoder().encode(text).length / 4);
const count = (value: unknown): number | undefined => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

/**
 * OpenAI-style messages -> Anthropic: system turns go to the top-level `system`; the rest alternate
 * user/assistant (neighbours of the same role are joined, any leading assistant turns are dropped).
 */
export function anthropicMessages(messages: readonly ChatMessage[]): { system: string; messages: { role: "user" | "assistant"; content: string }[] } {
  const system: string[] = [], turns: { role: "user" | "assistant"; content: string }[] = [];
  for (const message of messages) {
    if (!message.content.trim()) continue;
    if (message.role === "system" || message.role === "developer") { system.push(message.content); continue; }
    const role = message.role === "assistant" ? "assistant" : "user", last = turns.at(-1);
    if (last && last.role === role) last.content += `\n\n${message.content}`; else turns.push({ role, content: message.content });
  }
  while (turns[0]?.role === "assistant") turns.shift(); // an assistant turn first would be a prefill, which Claude 4.6+ rejects
  if (!turns.length) turns.push({ role: "user", content: "." });
  return { system: system.join("\n\n"), messages: turns };
}

/** The request body. No `thinking` field (the models decide, and Sonnet and Opus 5.5 reject "disabled"); effort low for live use. No temperature or top_p (rejected by current models). */
export function anthropicBody(provider: AnswerProviderInfo, model: string, messages: readonly ChatMessage[], options: { stream: boolean; maxTokens: number }): Record<string, unknown> {
  const { system, messages: turns } = anthropicMessages(messages);
  return { model, max_tokens: Math.max(options.maxTokens, provider.minOutputTokens ?? 0), ...(system ? { system } : {}), messages: turns, stream: options.stream, ...provider.quick(model) };
}

async function anthropicFetch(fetcher: DirectFetch, provider: AnswerProviderInfo, key: string, body: string, signal: AbortSignal | undefined, purpose: string, model?: string): Promise<Response> {
  // Fixed origin and no redirects: the key cannot be forwarded to another host.
  const response = await fetcher(`${provider.baseUrl}/messages`, {
    method: "POST", body, ...(signal ? { signal } : {}), redirect: "error", credentials: "omit", cache: "no-store",
    headers: { "x-api-key": key, "anthropic-version": ANTHROPIC_VERSION, "anthropic-dangerous-direct-browser-access": "true", "Content-Type": "application/json" },
  });
  if (response.ok) return response;
  const label = `${provider.label} ${purpose}`;
  if ([400, 404].includes(response.status)) {
    // Inspect only to classify. Never surface arbitrary upstream body text.
    const detail: unknown = await response.json().catch(() => undefined);
    const error = isRecord(detail) && isRecord(detail.error) ? detail.error : undefined;
    const text = error ? `${String(error.type ?? "")} ${String(error.message ?? "")}` : "";
    if (response.status === 400 && (isContextOverflow(error) || /prompt is too long|exceed(?:s|ed)? the context|too many tokens/iu.test(text))) throw promptContextFailure();
    if (response.status === 404 || (/model/iu.test(text) && /not[ _]?found|does not exist|invalid|unsupported|no access/iu.test(text))) {
      throw new DirectProviderError("model-access", `${label}: ${model ? `model ${model}` : "the selected model"} is not available to this key. Pick another model in Setup.`);
    }
    if (/credit balance|billing/iu.test(text)) throw new DirectProviderError("provider-billing", `${label}: account balance exhausted. Add credits in the Claude Console.`);
  }
  if (response.status === 529) throw new DirectProviderError("provider-response", `${label}: Claude is overloaded right now. Try again in a moment.`, true);
  throw httpFailure(label, response.status);
}

/** Usage from a Messages `usage` object (message_start / message_delta / final message). Cached reads and writes count as cached input. */
export function parseAnthropicUsage(value: unknown): RawUsage | undefined {
  if (!isRecord(value)) return undefined;
  const input = count(value.input_tokens), output = count(value.output_tokens), read = count(value.cache_read_input_tokens), write = count(value.cache_creation_input_tokens);
  if (input === undefined && output === undefined) return undefined;
  return { inputTokens: (input ?? 0) + (read ?? 0) + (write ?? 0), outputTokens: output ?? 0, cachedInputTokens: read ?? 0, reasoningTokens: 0 };
}

/** Streamed answer through the Messages API. Same contract as chatAnswerStream. */
export async function* anthropicAnswerStream(fetcher: DirectFetch, provider: AnswerProviderInfo, key: string, model: string, instructions: string, history: readonly ChatMessage[], signal: AbortSignal, options: AnswerRequestOptions = {}): AsyncGenerator<string> {
  const verified = answerModelInfo(model)?.contextWindow, window = verified ?? 4096;
  const output = Math.max(options.maxOutputTokens ?? answerOutputTokens(model), provider.minOutputTokens ?? 0);
  const retained = [...history];
  const serialize = () => JSON.stringify(anthropicBody(provider, model, [{ role: "system", content: instructions }, ...retained], { stream: true, maxTokens: output }));
  let body = serialize();
  const fits = () => new TextEncoder().encode(body).length + output + FRAMING_RESERVE <= window;
  while (!fits() && retained.length > 1) {
    retained.shift();
    while (retained.length > 1 && retained[0]?.role === "assistant") retained.shift();
    body = serialize();
  }
  if (!fits()) throw promptContextFailure(verified === undefined);
  const response = await anthropicFetch(fetcher, provider, key, body, signal, "answer", model);
  if (!response.body) throw new DirectProviderError("provider-response", `${provider.label} returned no answer stream.`);
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = "", carriage = "", produced = "", completed = false, malformed = 0, gap = false, cut = false;
  let baseInput: number | undefined, cacheRead = 0, cacheWrite = 0, outputTokens: number | undefined, stopReason: string | undefined;
  const total = () => baseInput === undefined ? undefined : baseInput + cacheRead + cacheWrite;
  const mergeUsage = (raw: unknown) => {
    if (!isRecord(raw)) return;
    const input = count(raw.input_tokens), read = count(raw.cache_read_input_tokens), write = count(raw.cache_creation_input_tokens), output = count(raw.output_tokens);
    if (input !== undefined) baseInput = input;
    if (read !== undefined) cacheRead = read;
    if (write !== undefined) cacheWrite = write;
    if (output !== undefined) outputTokens = output;
  };
  const incomplete = () => { if (cut) return; cut = true; try { options.onIncomplete?.(); } catch { /* host callback isolation */ } };
  try {
    while (true) {
      const { value, done } = await reader.read();
      let chunk = carriage + decoder.decode(value, { stream: !done });
      carriage = !done && chunk.endsWith("\r") ? "\r" : "";
      if (carriage) chunk = chunk.slice(0, -1);
      buffer += chunk.replace(/\r\n?/g, "\n");
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
        const data = block.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
        if (!data) continue;
        const event = parseStreamEvent(data);
        if (!event) { malformed++; gap ||= produced.trim() !== ""; continue; }
        switch (event.type) {
          case "message_start": {
            mergeUsage(isRecord(event.message) ? event.message.usage : undefined);
            break;
          }
          case "content_block_delta": {
            // Only `text_delta` is the answer; thinking and signature deltas are never shown or spoken.
            const delta = event.delta;
            if (isRecord(delta) && delta.type === "text_delta" && typeof delta.text === "string" && delta.text) { produced += delta.text; yield delta.text; }
            break;
          }
          case "message_delta": {
            mergeUsage(event.usage); // cumulative fields replace earlier ones only when present
            const reason = isRecord(event.delta) ? event.delta.stop_reason : undefined;
            if (typeof reason === "string") stopReason = reason;
            if (reason === "refusal") throw stoppedAnswerFailure(provider.label, "refusal");
            // An unfinished turn (pause_turn, tool_use) is not an answer; only end_turn and stop_sequence are complete.
            if (typeof reason === "string" && !["end_turn", "stop_sequence", "max_tokens", "model_context_window_exceeded"].includes(reason)) throw new DirectProviderError("provider-response", `${provider.label} could not complete the answer.`);
            if (reason === "max_tokens" || reason === "model_context_window_exceeded") {
              if (!produced.trim() || !options.onIncomplete) throw new DirectProviderError("provider-response", "Answer exceeded its length limit. Ask a shorter question, or choose a longer answer length in Setup.");
              incomplete();
            }
            break;
          }
          case "message_stop": completed = true; break;
          case "error": {
            const error = isRecord(event.error) ? event.error : undefined;
            if (error?.type === "overloaded_error") throw new DirectProviderError("provider-response", `${provider.label}: Claude is overloaded right now. Try again in a moment.`, true);
            if (isContextOverflow(error) || /prompt is too long/iu.test(String(error?.message ?? ""))) throw promptContextFailure();
            throw new DirectProviderError("provider-response", `${provider.label} could not complete the answer.`);
          }
          default: break; // ping, content_block_start/stop and unknown events
        }
      }
      if (done) break;
    }
    if (malformed && !produced.trim()) throw unreadableStream(provider.label);
    if (!completed) throw new DirectProviderError("provider-response", `${provider.label} answer stream ended before completion.`);
    if (stopReason === undefined) throw new DirectProviderError("provider-response", `${provider.label} answer stream ended without a stop reason.`);
    if (!produced.trim()) throw new DirectProviderError("provider-response", `${provider.label} returned no text.`);
    if (gap) incomplete();
    try { options.onCitations?.([]); } catch { /* host callback isolation */ }
    try {
      if (baseInput !== undefined || outputTokens !== undefined) options.onUsage?.({ inputTokens: total() ?? 0, outputTokens: outputTokens ?? 0, cachedInputTokens: cacheRead, reasoningTokens: 0 }, true);
      else options.onUsage?.({ inputTokens: estimateTokens(body), outputTokens: estimateTokens(produced), cachedInputTokens: 0, reasoningTokens: 0 }, false);
    } catch { /* host callback isolation */ }
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

/** One non-streamed Messages call (copilot analysis, lookups, verdicts, key test, agenda judge). */
export async function anthropicComplete(fetcher: DirectFetch, provider: AnswerProviderInfo, key: string, model: string, messages: readonly ChatMessage[], options: { maxTokens: number; signal?: AbortSignal; purpose?: string }): Promise<ChatCompletion> {
  const body = JSON.stringify(anthropicBody(provider, model, messages, { stream: false, maxTokens: options.maxTokens }));
  const response = await anthropicFetch(fetcher, provider, key, body, options.signal, options.purpose ?? "request", model);
  const value: unknown = await response.json();
  const blocks = isRecord(value) && Array.isArray(value.content) ? value.content : [];
  const text = blocks.filter(block => isRecord(block) && block.type === "text" && typeof block.text === "string").map(block => (block as { text: string }).text).join("");
  const reason = isRecord(value) ? value.stop_reason : undefined;
  if (reason === "refusal") throw stoppedAnswerFailure(provider.label, "refusal");
  // A cut-off or unfinished reply (max_tokens, pause_turn, tool_use) must not reach a JSON parser or a key test as if it were complete.
  if (reason !== "end_turn" && reason !== "stop_sequence") throw new DirectProviderError("provider-response", `${provider.label} reply was not complete (${typeof reason === "string" ? reason : "no stop reason"}).`, reason === "max_tokens");
  if (!text.trim()) throw new DirectProviderError("provider-response", `${provider.label} returned no text.`);
  const measured = isRecord(value) ? parseAnthropicUsage(value.usage) : undefined;
  return { text, message: { role: "assistant", content: text }, measured: measured !== undefined, usage: measured ?? { inputTokens: estimateTokens(body), outputTokens: estimateTokens(text), cachedInputTokens: 0, reasoningTokens: 0 } };
}
