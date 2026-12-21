import { describe, expect, it, vi } from "vitest";
import { DirectConversationTransport } from "../src/direct-transport.js";
import { HelixConversationClient } from "../src/client.js";
import { InMemoryNoteSink } from "../src/notes.js";
import { parseAgendaPack, providerJudge, type AgendaNotice } from "../src/agenda.js";
import { answerProviderInfo } from "../src/provider-registry.js";
import type { CopilotSuggestion } from "../src/index.js";
import type { GatewayEvent, SessionConfig } from "../src/types.js";

// Synthetic meeting text only.
const PACK = parseAgendaPack(`DONE | upfront | kw: upfront | note: 사전 합의
RAISE | 독점 지역 | kw: territor | q: Is the license exclusive, and which territories does it cover? | ko: 독점 여부와 지역은?
QA | q: When can you share the stability data? | a: We can share the data package next week.`).pack;
const config: SessionConfig = {
  sessionId: "agenda-test", endpoint: { id: "openai-direct", url: "https://api.openai.com/v1/responses", provider: "openai", model: "gpt-4.1-mini" },
  prompt: { id: "p", version: "1", system: "Use clear everyday words.", maxResponseSentences: 2 },
  providers: { transcriptionProvider: "openai-whisper", answerProvider: "openai-responses" },
  speaker: { label: "User", role: "unknown" }, mode: "office-discussion", responseStrategy: "both", locale: "en-US",
  automation: { detectQuestions: false, answerQuestions: false, saveNotes: false }, memory: { readOmiContext: false, syncNotes: false },
};
const stream = (text: string) => new Response(`data: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\ndata: {"type":"response.completed"}\n\n`, { headers: { "Content-Type": "text/event-stream" } });
const message = (text: string) => ({ status: "completed", usage: { input_tokens: 10, output_tokens: 10 }, output: [{ type: "message", content: [{ type: "output_text", text }] }] });

function setup(fetcher: (url: string, init?: RequestInit) => Promise<Response>, agenda: Record<string, unknown>) {
  const transport = new DirectConversationTransport({ fetch: fetcher, agenda: agenda as never });
  const events: GatewayEvent[] = [];
  const client = new HelixConversationClient(transport, { vad: false, noteSink: new InMemoryNoteSink(), autoSaveSuggestedNotes: false });
  client.subscribe(event => events.push(event));
  return { transport, client, events };
}

describe("agenda lane in the direct transport", () => {
  it("tracks a live line against the pack, hands the prepared question to the host, and honours a tap", async () => {
    const say: (readonly CopilotSuggestion[])[] = [], notices: AgendaNotice[] = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.endsWith("transcriptions")) return Response.json({ text: "Our upfront is flexible, and the territories matter." });
      const body = JSON.parse(init!.body as string);
      if (body.text?.format?.name === "helix_agenda") return Response.json(message(JSON.stringify({ updates: [{ id: "a1", state: "raised" }, { id: "a2", state: "raised" }], wrapUp: false })));
      return stream("unexpected");
    });
    const { client, transport } = setup(fetcher, { pack: () => PACK, onSay: (l: readonly CopilotSuggestion[]) => say.push(l), onNotice: (n: AgendaNotice) => notices.push(n) });
    await client.start(config, { openai: "fixture" });
    await client.sendAudio(new Int16Array(3200).fill(4000)); await client.commitAudio();
    await vi.waitFor(() => expect(say.length).toBeGreaterThan(0), { timeout: 5000 });
    expect(say.at(-1)!.map(s => [s.id.replace(/^agenda:[^:]+:/u, "agenda:"), s.kind, s.question])).toEqual([["agenda:a2", "say", "Is the license exclusive, and which territories does it cover?"]]);
    expect(notices.map(n => n.topic)).toEqual(["upfront"]);
    expect(transport.agendaOutstanding().map(o => o.id.replace(/^agenda:[^:]+:/u, "agenda:"))).toEqual(["agenda:a2"]);
    expect(transport.markSuggestionSaid("agenda:a2")).toBe(true);
    expect(say.at(-1)).toEqual([]);
    expect(transport.agendaOutstanding()).toEqual([]);
    await client.dispose();
  });

  it("puts the prepared answers in the answer instructions, and nothing when there is no pack", async () => {
    const instructions: string[] = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string);
      if (typeof body.instructions === "string") instructions.push(body.instructions);
      return stream("We can share it next week.");
    });
    for (const pack of [PACK, undefined]) {
      instructions.length = 0;
      const { client, events } = setup(fetcher, { pack: () => pack, onSay: () => undefined, onNotice: () => undefined });
      await client.start(config, { openai: "fixture" });
      await client.ask("When can you share the stability data?");
      await vi.waitFor(() => expect(events.some(e => e.type === "answer.completed")).toBe(true));
      const joined = instructions.join("\n");
      if (pack) { expect(joined).toContain("PREPARED BRIEF"); expect(joined).toContain("next week"); } else expect(joined).not.toContain("PREPARED BRIEF");
      await client.dispose();
    }
  });

  it("does nothing while the host switches the lane off, and a pack with only QA entries starts no tracker", async () => {
    const say = vi.fn(), fetcher = vi.fn(async (url: string) => url.endsWith("transcriptions") ? Response.json({ text: "territories again" }) : stream("x"));
    const off = setup(fetcher, { pack: () => PACK, enabled: () => false, onSay: say, onNotice: () => undefined });
    await off.client.start(config, { openai: "fixture" });
    await off.client.sendAudio(new Int16Array(3200).fill(4000)); await off.client.commitAudio();
    await new Promise(r => setTimeout(r, 1500));
    expect(say).not.toHaveBeenCalled();
    expect(fetcher.mock.calls.filter(([url]) => !String(url).endsWith("transcriptions")).length).toBe(0);
    await off.client.dispose();
    const qaOnly = setup(fetcher, { pack: () => parseAgendaPack("QA | q: Why? | a: Because.").pack, onSay: say, onNotice: () => undefined });
    await qaOnly.client.start(config, { openai: "fixture" });
    expect(qaOnly.transport.agendaOutstanding()).toEqual([]);
    await qaOnly.client.dispose();
  });
});

describe("providerJudge", () => {
  it("calls OpenAI Responses with a strict schema and records usage", async () => {
    const usage: unknown[] = [];
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => { expect(JSON.parse(init!.body as string).text.format.strict).toBe(true); return Response.json(message("{\"updates\":[],\"wrapUp\":false}")); });
    const text = await providerJudge({ fetch: fetcher, key: "k", model: "gpt-test", onUsage: u => usage.push(u) })({ items: [], lines: [] }, new AbortController().signal);
    expect(JSON.parse(text)).toEqual({ updates: [], wrapUp: false });
    expect(usage.length).toBe(1);
  });
  it("calls a chat-completions provider in JSON mode", async () => {
    const provider = answerProviderInfo("deepseek")!;
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      expect(url).toContain("/chat/completions");
      expect(JSON.parse(init!.body as string).response_format).toEqual({ type: "json_object" });
      return Response.json({ choices: [{ message: { content: "{\"updates\":[],\"wrapUp\":true}" } }], usage: { prompt_tokens: 5, completion_tokens: 5 } });
    });
    const text = await providerJudge({ fetch: fetcher, key: "k", model: "deepseek-flash", provider })({ items: [], lines: [] }, new AbortController().signal);
    expect(JSON.parse(text).wrapUp).toBe(true);
  });
});
