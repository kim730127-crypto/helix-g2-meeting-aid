import { describe, expect, it } from "vitest";
import { ANSWER_PROVIDER_CATALOG, PROVIDER_CREDENTIAL_NAMES, answerProviderInfo, chatAnswerStream, directEndpoint, chatComplete, providerModel, testProviderKey } from "../src/index.js";
import { anthropicBody, anthropicMessages } from "../src/anthropic-provider.js";

const claude = answerProviderInfo("anthropic")!;
const sse = (events: object[]) => events.map(e => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
const streamOf = (text: string) => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
const happy = [
  { type: "message_start", message: { usage: { input_tokens: 40, output_tokens: 1 } } },
  { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "SECRET REASONING" } },
  { type: "content_block_stop", index: 0 },
  { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
  { type: "ping" },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Our proposal " } },
  { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "stands." } },
  { type: "content_block_stop", index: 1 },
  { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
  { type: "message_stop" },
];

describe("Claude provider (native Messages API)", () => {
  it("is registered with its own key, a fixed origin and Haiku 5.5 as the fast default", () => {
    expect(claude).toMatchObject({ api: "anthropic", credential: "anthropic", baseUrl: "https://api.anthropic.com/v1", defaultModel: "claude-haiku-5-5", defaultCopilotModel: "claude-haiku-5-5", search: "none" });
    expect(PROVIDER_CREDENTIAL_NAMES).toContain("anthropic");
    expect(claude.models.map(m => m.id)).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5"]);
    expect(ANSWER_PROVIDER_CATALOG.filter(p => p.credential === "anthropic").length).toBe(1);
    expect(providerModel(claude, "gpt-6-luna", "answer")).toBe("claude-haiku-5-5"); // a saved OpenAI id is replaced
  });

  it("maps OpenAI-style turns to Messages: system hoisted, roles alternate, no thinking or sampling fields, effort low", () => {
    const mapped = anthropicMessages([{ role: "system", content: "Be brief." }, { role: "assistant", content: "stray" }, { role: "user", content: "a" }, { role: "user", content: "b" }, { role: "assistant", content: "c" }, { role: "user", content: "d" }]);
    expect(mapped.system).toBe("Be brief.");
    expect(mapped.messages).toEqual([{ role: "user", content: "a\n\nb" }, { role: "assistant", content: "c" }, { role: "user", content: "d" }]);
    const body = anthropicBody(claude, "claude-haiku-5-5", [{ role: "user", content: "hi" }], { stream: true, maxTokens: 100 });
    expect(body).toMatchObject({ model: "claude-haiku-5-5", stream: true, output_config: { effort: "low" } });
    expect(body.max_tokens).toBe(512); // never below the minimum, so a thinking budget cannot starve the text
    for (const forbidden of ["thinking", "temperature", "top_p", "response_format", "stream_options"]) expect(body).not.toHaveProperty(forbidden);
  });

  it("streams only text deltas, sends the browser headers to the fixed origin, and reports usage", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetcher = async (url: string, init?: RequestInit) => { calls.push({ url, init: init! }); return streamOf(sse(happy)); };
    let usage: unknown, measured: unknown, sources: unknown;
    let text = "";
    for await (const part of chatAnswerStream(fetcher, claude, "sk-ant-test-key", "claude-haiku-5-5", "Answer briefly.", [{ role: "user", content: "Where do we stand on the upfront?" }], new AbortController().signal,
      { onUsage: (u, m) => { usage = u; measured = m; }, onCitations: s => { sources = s; } })) text += part;
    expect(text).toBe("Our proposal stands.");
    expect(text).not.toContain("SECRET");
    expect(calls[0]!.url).toBe("https://api.anthropic.com/v1/messages");
    expect(calls[0]!.init.headers).toMatchObject({ "x-api-key": "sk-ant-test-key", "anthropic-version": "2023-06-01", "anthropic-dangerous-direct-browser-access": "true" });
    expect(calls[0]!.init).toMatchObject({ redirect: "error", credentials: "omit" });
    expect(String(calls[0]!.init.body)).not.toContain("sk-ant-test-key");
    expect(usage).toMatchObject({ inputTokens: 40, outputTokens: 9 });
    expect(measured).toBe(true);
    expect(sources).toEqual([]);
  });

  it("fails clearly on a stream that never completes, an overloaded event, a refusal and a length cut", async () => {
    const run = async (events: object[], onIncomplete?: () => void) => {
      const out: string[] = [];
      try { for await (const part of chatAnswerStream(async () => streamOf(sse(events)), claude, "k", "claude-haiku-5-5", "i", [{ role: "user", content: "q" }], new AbortController().signal, onIncomplete ? { onIncomplete } : {})) out.push(part); } catch (error) { return { out, error: (error as Error).message }; }
      return { out, error: undefined };
    };
    expect((await run(happy.slice(0, 7))).error).toMatch(/ended before completion/u);
    expect((await run([{ type: "error", error: { type: "overloaded_error", message: "x" } }])).error).toMatch(/overloaded/u);
    expect((await run([{ type: "message_delta", delta: { stop_reason: "refusal" } }, { type: "message_stop" }])).error).toMatch(/could not complete/u);
    let cut = false;
    const partial = await run([{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half an" } }, { type: "message_delta", delta: { stop_reason: "max_tokens" } }, { type: "message_stop" }], () => { cut = true; });
    expect(partial.error).toBeUndefined(); expect(partial.out.join("")).toBe("half an"); expect(cut).toBe(true);
  });

  it("completes a non-streamed call, joining only text blocks and reading usage", async () => {
    const fetcher = async () => Response.json({ content: [{ type: "thinking", thinking: "no" }, { type: "text", text: "{\"updates\":" }, { type: "text", text: "[]}" }], stop_reason: "end_turn", usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 4 } });
    const done = await chatComplete(fetcher, claude, "k", "claude-haiku-5-5", [{ role: "system", content: "s" }, { role: "user", content: "u" }], { maxTokens: 600, json: true, purpose: "agenda" });
    expect(done.text).toBe("{\"updates\":[]}");
    expect(done.measured).toBe(true);
    expect(done.usage).toMatchObject({ inputTokens: 16, outputTokens: 5, cachedInputTokens: 4 });
  });

  it("classifies key, billing, model and context failures without showing the upstream text", async () => {
    const fail = (status: number, body: object) => async () => new Response(JSON.stringify(body), { status });
    const test = (status: number, body: object) => testProviderKey(fail(status, body), claude, "k", "claude-haiku-5-5");
    expect((await test(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key SECRETTEXT" } })).status).toBe("invalid");
    expect((await test(400, { type: "error", error: { type: "invalid_request_error", message: "Your credit balance is too low" } })).status).toBe("no-credits");
    expect((await test(404, { type: "error", error: { type: "not_found_error", message: "model: claude-x" } })).status).toBe("no-model-access");
    const overflow = await test(400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 1100000 tokens" } });
    expect(overflow.message).not.toContain("1100000");
    const ok = await testProviderKey(async () => Response.json({ content: [{ type: "text", text: "OK" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } }), claude, "k", "claude-haiku-5-5");
    expect(ok.status).toBe("ok");
  });

  it("rejects unfinished or empty replies and merges cumulative usage", async () => {
    const msg = (extra: object) => async () => Response.json({ content: [{ type: "text", text: "partial" }], usage: { input_tokens: 1, output_tokens: 1 }, ...extra });
    for (const stop_reason of ["pause_turn", "tool_use", "max_tokens"]) {
      await expect(chatComplete(msg({ stop_reason }), claude, "k", "claude-haiku-5-5", [{ role: "user", content: "u" }], { maxTokens: 600 })).rejects.toThrow(/not complete/u);
    }
    await expect(chatComplete(async () => Response.json({ content: [], stop_reason: "end_turn" }), claude, "k", "claude-haiku-5-5", [{ role: "user", content: "u" }], { maxTokens: 600 })).rejects.toThrow(/no text/u);
    expect((await testProviderKey(async () => Response.json({ content: [], stop_reason: "max_tokens", usage: { input_tokens: 5, output_tokens: 512 } }), claude, "k", "claude-haiku-5-5")).status).not.toBe("ok");
    // stream: pause_turn with text is not an answer
    const paused = [{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x" } }, { type: "message_delta", delta: { stop_reason: "pause_turn" } }, { type: "message_stop" }];
    await expect((async () => { for await (const _ of chatAnswerStream(async () => streamOf(sse(paused)), claude, "k", "claude-haiku-5-5", "i", [{ role: "user", content: "q" }], new AbortController().signal)) void _; })()).rejects.toThrow(/could not complete/u);
    // usage: message_start has cache reads, the final delta only output tokens
    let usage: Record<string, number> = {};
    const events = [{ type: "message_start", message: { usage: { input_tokens: 10, cache_read_input_tokens: 90, output_tokens: 1 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }, { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }, { type: "message_stop" }];
    for await (const _ of chatAnswerStream(async () => streamOf(sse(events)), claude, "k", "claude-haiku-5-5", "i", [{ role: "user", content: "q" }], new AbortController().signal, { onUsage: u => { usage = u as never; } })) void _;
    expect(usage).toMatchObject({ inputTokens: 100, cachedInputTokens: 90, outputTokens: 7 });
  });

  it("records the Messages endpoint in provenance and drops an assistant-only history", () => {
    expect(directEndpoint("anthropic", "claude-haiku-5-5").url).toBe("https://api.anthropic.com/v1/messages");
    expect(directEndpoint("deepseek", "deepseek-flash").url).toBe("https://api.deepseek.com/chat/completions");
    expect(anthropicMessages([{ role: "assistant", content: "only me" }]).messages).toEqual([{ role: "user", content: "." }]);
  });

  it("requires an explicit stop reason and some text, and keeps cache-creation tokens", async () => {
    await expect(chatComplete(async () => Response.json({ content: [{ type: "text", text: "x" }] }), claude, "k", "claude-haiku-5-5", [{ role: "user", content: "u" }], { maxTokens: 600 })).rejects.toThrow(/not complete/u);
    const drain = async (events: object[], onUsage?: (u: never) => void) => { for await (const _ of chatAnswerStream(async () => streamOf(sse(events)), claude, "k", "claude-haiku-5-5", "i", [{ role: "user", content: "q" }], new AbortController().signal, onUsage ? { onUsage: onUsage as never } : {})) void _; };
    const text = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } };
    await expect(drain([text, { type: "message_stop" }])).rejects.toThrow(/stop reason/u);
    await expect(drain([{ type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }])).rejects.toThrow(/no text/u);
    let usage: Record<string, number> = {};
    await drain([{ type: "message_start", message: { usage: { input_tokens: 10, cache_creation_input_tokens: 40, cache_read_input_tokens: 50, output_tokens: 1 } } }, text,
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { input_tokens: 12, output_tokens: 6 } }, { type: "message_stop" }], u => { usage = u as never; });
    expect(usage).toMatchObject({ inputTokens: 12 + 40 + 50, cachedInputTokens: 50, outputTokens: 6 });
  });
});
