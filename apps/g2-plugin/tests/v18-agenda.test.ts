const mockAnthropicKey = ['sk', 'ant', 'fake', 'key', 'for', 'test'].join('-');
import { describe, expect, it, vi } from "vitest";
import { AudioEvent, AudioInputSource, AudioSpeakerRole, StartUpPageCreateResult, type EvenHubEvent } from "@evenrealities/even_hub_sdk";
import { DirectConversationTransport, type DirectConversationOptions } from "@helix/conversation-sdk";
import { G2ConversationController, type G2BridgePort } from "../src/controller";
import { GlassesRenderer } from "../src/glasses-renderer";
import { ConversationPresentation } from "../src/presentation";
import { CONFIG_STORAGE_KEY, DEFAULT_CONFIG, agendaPackProblem, cleanAgendaPack, loadPersistedConfig, normalizePluginConfig } from "../src/config";
import { agendaNoticeCue } from "../src/agenda-cue";
import { createFakeOpenAI, synthSpeechPcm } from "./fake-openai";

// Synthetic meeting text only.
const FAKE_KEY = "sk-fake-agenda";
const PACK = `DONE | upfront | kw: upfront | note: 사전 합의 - 우리 제안 유지 | a: Our proposal stands.
RAISE | territory | kw: territor | q: Is the license exclusive, and which territories does it cover? | ko: 독점 여부와 지역은?
RAISE | improvements | kw: improvement | q: Who owns improvements made under the collaboration? | ko: 개선 발명의 소유는?`;
const form = { ...DEFAULT_CONFIG, model: "gpt-4.1-mini", transcriptionProvider: "openai-whisper" as const, accessToken: "", openaiApiKey: FAKE_KEY, deepgramApiKey: "", sonioxApiKey: "", omiApiKey: "", saveApiKeysOnPhone: false,
  responseStrategy: "reactive" as const, autoQuestion: false, autoAnswer: false, autoNotes: false, liveWebFactCheck: false, autoExplainTerms: false };

function fixture(judge: () => object) {
  const storage = new Map<string, string>();
  let hubListener: ((event: EvenHubEvent) => void) | undefined;
  const bridge: G2BridgePort = {
    getLocalStorage: async key => storage.get(key) ?? "", setLocalStorage: async (key, value) => { storage.set(key, value); return true; },
    createStartUpPageContainer: async () => StartUpPageCreateResult.success, textContainerUpgrade: async () => true, audioControl: async () => true,
    shutDownPageContainer: async () => true, onEvenHubEvent: listener => { hubListener = listener; return () => { hubListener = undefined; }; },
  };
  const fake = createFakeOpenAI(), judged = vi.fn();
  const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : {};
    if (body?.text?.format?.name === "helix_agenda") {
      judged();
      return Response.json({ status: "completed", usage: { input_tokens: 5, output_tokens: 5 }, output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(judge()) }] }] });
    }
    return fake.fetch(input, init);
  };
  const presentation = new ConversationPresentation();
  const controller = new G2ConversationController(bridge, new GlassesRenderer(bridge, { debounceMs: 0 }), presentation,
    (options?: DirectConversationOptions) => new DirectConversationTransport({ ...options, fetch: fetcher }));
  const say = async (text: string, role: "self" | "other" = "other") => {
    fake.queueTranscript(text);
    await controller.beginHold();
    const pcm = synthSpeechPcm(700);
    hubListener?.({ audioEvent: new AudioEvent({ audioPcm: new Uint8Array(pcm.buffer), source: AudioInputSource.Glasses, speakerRole: role === "self" ? AudioSpeakerRole.Self : AudioSpeakerRole.Other }) } as EvenHubEvent);
    await controller.releaseHold();
  };
  return { controller, presentation, say, judged, storage };
}

describe("meeting prep config", () => {
  it("trims, caps and refuses text that holds an API key; it survives normalizePluginConfig", () => {
    expect(cleanAgendaPack("  RAISE | a | q: Why?  ")).toBe("RAISE | a | q: Why?");
    expect(cleanAgendaPack("x".repeat(30_000))!.length).toBe(20_000);
    expect(cleanAgendaPack('note sk-' + 'a'.repeat(32))).toBeUndefined();
    expect(cleanAgendaPack("   ")).toBeUndefined();
    expect(agendaPackProblem("api_key: abcdefghijklmnop1234")).toBeTruthy();
    expect(agendaPackProblem("Authorization: Bearer abcdefghijklmnopqrstuvwx")).toBeTruthy();
    expect(agendaPackProblem(PACK)).toBeUndefined();
    expect(normalizePluginConfig({ ...DEFAULT_CONFIG, agendaPack: PACK }).agendaPack).toBe(PACK);
    expect(normalizePluginConfig({ ...DEFAULT_CONFIG }).agendaPack).toBeUndefined();
  });
  it("renders a settled topic as a short live cue", () => {
    const cue = agendaNoticeCue({ id: "a1", topic: "upfront", note: "사전 합의", at: 1_800_000_000_000 }, 3);
    expect(cue).toMatchObject({ id: "agenda-ok-3", type: "background", title: "OK · upfront", body: "사전 합의", sources: [] });
  });
});

describe("meeting prep through the controller", () => {
  it("shows the prepared line and a light note, drops the line once tapped, and keeps the pack across a reconnect", async () => {
    const f = fixture(() => ({ updates: [{ id: "a1", state: "raised" }, { id: "a2", state: "raised" }], wrapUp: false }));
    await f.controller.initialize();
    expect(await f.controller.setAgendaPack(PACK)).toEqual({ entries: 3, errors: [], saved: true });
    expect(f.controller.agendaPackText()).toMatchObject({ text: PACK, entries: 3 });
    await f.controller.connect(form);
    await f.say("About the upfront, and which territories do you want?");
    await vi.waitFor(() => expect(f.presentation.snapshot().suggestions.map(s => s.id.replace(/^agenda:[^:]+:/u, "agenda:"))).toEqual(["agenda:a2"]), { timeout: 6000, interval: 20 });
    const line = f.presentation.snapshot().suggestions[0]!;
    expect(line).toMatchObject({ kind: "say", question: "Is the license exclusive, and which territories does it cover?" });
    expect(f.presentation.snapshot().cues?.map(c => c.title)).toContain("OK · upfront");
    f.controller.markLineSaid(line.id);
    await vi.waitFor(() => expect(f.presentation.snapshot().suggestions).toEqual([]));
    await f.controller.disconnect();
    expect(f.controller.agendaPackText().entries).toBe(3);
  });

  it("does not call the judge when there is no prep, and clearing the prep removes it", async () => {
    const f = fixture(() => ({ updates: [], wrapUp: false }));
    await f.controller.initialize();
    await f.controller.connect(form);
    await f.say("Which territories matter to you?");
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect(f.judged).not.toHaveBeenCalled();
    await f.controller.setAgendaPack(PACK);
    expect(f.controller.agendaPackText().entries).toBe(3);
    await f.controller.setAgendaPack("");
    expect(f.controller.agendaPackText()).toEqual({ text: "", entries: 0, errors: [] });
    await f.controller.disconnect();
  });
});

describe("meeting prep survives and stays safe", () => {
  it("is still saved after Connect, so a cold reload finds it", async () => {
    const f = fixture(() => ({ updates: [], wrapUp: false }));
    await f.controller.initialize();
    await f.controller.setAgendaPack(PACK);
    await f.controller.connect(form);
    const reloaded = await loadPersistedConfig({ getLocalStorage: async key => f.storage.get(key) ?? "", setLocalStorage: async () => true });
    expect(reloaded.agendaPack).toBe(PACK);
    expect(f.storage.has(CONFIG_STORAGE_KEY)).toBe(true);
    await f.controller.disconnect();
  });

  it("refuses text that looks like a credential and keeps the previous prep", async () => {
    const f = fixture(() => ({ updates: [], wrapUp: false }));
    await f.controller.initialize();
    await f.controller.setAgendaPack(PACK);
    const result = await f.controller.setAgendaPack("RAISE | x | q: hello\napi_key: abcdefghijklmnop1234");
    expect(result.saved).toBe(false);
    expect(f.controller.agendaPackText().text).toBe(PACK);
  });

  it("keeps the lines to say when the mode is switched off and on again", async () => {
    const f = fixture(() => ({ updates: [{ id: "a2", state: "raised" }], wrapUp: false }));
    await f.controller.initialize();
    await f.controller.setAgendaPack(PACK);
    await f.controller.connect(form);
    await f.say("Which territories do you want?");
    await vi.waitFor(() => expect(f.presentation.snapshot().suggestions.length).toBe(1), { timeout: 6000, interval: 20 });
    await f.controller.setMode("notes");
    expect(f.presentation.snapshot().suggestions).toEqual([]);
    await f.controller.setMode("general");
    expect(f.presentation.snapshot().suggestions.length).toBe(1);
    await f.controller.disconnect();
  });
});

describe("meeting prep field on the phone", () => {
  it("is in the Setup markup and is read again after the saved settings are loaded", async () => {
    const { readFileSync } = await import("node:fs");
    const { companionMarkup } = await import("../src/ui");
    const markup = companionMarkup();
    for (const id of ["agenda-pack", "agenda-pack-save", "agenda-pack-clear", "agenda-pack-example", "agenda-pack-status"]) expect(markup).toContain(`id="${id}"`);
    const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    expect(app.indexOf("await controller.initialize();")).toBeGreaterThan(0);
    expect(app.indexOf("ui.refreshAgendaPack();")).toBeGreaterThan(app.indexOf("await controller.initialize();"));
  });
});

describe("Claude and ChatGPT on the phone", () => {
  it("offers Claude as an answer provider with its own key field, whitelisted origin and form plumbing", async () => {
    const { readFileSync } = await import("node:fs");
    const { companionMarkup } = await import("../src/ui");
    const { ANSWER_PROVIDERS, providerCredentialsFromForm } = await import("../src/config");
    const markup = companionMarkup();
    expect(ANSWER_PROVIDERS).toContain("anthropic");
    expect(markup).toContain('<option value="anthropic">');
    expect(markup).toContain('id="anthropic-api-key"');
    expect(markup).toContain('<option value="openai-responses">'); // OpenAI (ChatGPT API) stays the default
    const app = JSON.parse(readFileSync(new URL("../app.json", import.meta.url), "utf8")) as { permissions: { name: string; whitelist?: string[] }[] };
    const whitelist = app.permissions.flatMap(p => p.whitelist ?? []);
    expect(whitelist).toContain("https://api.anthropic.com");
    expect(providerCredentialsFromForm({ ...DEFAULT_CONFIG, openaiApiKey: "", deepgramApiKey: "", sonioxApiKey: "", omiApiKey: "", anthropicApiKey: "sk-ant-x", saveApiKeysOnPhone: false } as never)).toMatchObject({ anthropic: "sk-ant-x" });
  });
});

describe("Claude as the answer provider, end to end", () => {
  it("answers a detected question and runs the prep judge through /v1/messages, never through OpenAI", async () => {
    const storage = new Map<string, string>();
    let hubListener: ((event: EvenHubEvent) => void) | undefined;
    const bridge: G2BridgePort = {
      getLocalStorage: async key => storage.get(key) ?? "", setLocalStorage: async (key, value) => { storage.set(key, value); return true; },
      createStartUpPageContainer: async () => StartUpPageCreateResult.success, textContainerUpgrade: async () => true, audioControl: async () => true,
      shutDownPageContainer: async () => true, onEvenHubEvent: listener => { hubListener = listener; return () => { hubListener = undefined; }; },
    };
    const fake = createFakeOpenAI(), claudeCalls: { stream: boolean; headers: Record<string, string>; body: Record<string, unknown> }[] = [], openaiPaths: string[] = [];
    const sse = (events: object[]) => events.map(e => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
    const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://api.anthropic.com/v1/messages")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        claudeCalls.push({ stream: body.stream === true, headers: init?.headers as Record<string, string>, body });
        if (body.stream === true) {
          return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(sse([
            { type: "message_start", message: { usage: { input_tokens: 30, output_tokens: 1 } } },
            { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "We can share the data package next week." } },
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 11 } }, { type: "message_stop" }]))); c.close(); } }), { status: 200 });
        }
        return Response.json({ content: [{ type: "text", text: JSON.stringify({ updates: [{ id: "a2", state: "raised" }], wrapUp: false }) }], stop_reason: "end_turn", usage: { input_tokens: 20, output_tokens: 8 } });
      }
      if (/api\.openai\.com\/v1\/(responses|chat)/u.test(url)) openaiPaths.push(url);
      return fake.fetch(input, init);
    };
    const presentation = new ConversationPresentation();
    const controller = new G2ConversationController(bridge, new GlassesRenderer(bridge, { debounceMs: 0 }), presentation,
      (options?: DirectConversationOptions) => new DirectConversationTransport({ ...options, fetch: fetcher }));
    await controller.initialize();
    await controller.setAgendaPack(`${PACK}\nQA | q: When can you share the stability data? | a: We can share the data package next week.`);
    await controller.connect({ ...form, answerProvider: "anthropic", model: "claude-haiku-5-5", copilotModel: "claude-haiku-5-5", anthropicApiKey: mockAnthropicKey, autoQuestion: true, autoAnswer: true } as never);
    fake.queueTranscript("When can you share the stability data? And which territories do you want?");
    await controller.beginHold();
    const pcm = synthSpeechPcm(700);
    hubListener?.({ audioEvent: new AudioEvent({ audioPcm: new Uint8Array(pcm.buffer), source: AudioInputSource.Glasses, speakerRole: AudioSpeakerRole.Other }) } as EvenHubEvent);
    await controller.releaseHold();
    await vi.waitFor(() => expect(presentation.snapshot().feed.some(item => item.kind === "answer" && item.body.includes("data package next week"))).toBe(true), { timeout: 8000, interval: 20 });
    await vi.waitFor(() => expect(presentation.snapshot().suggestions.length).toBe(1), { timeout: 8000, interval: 20 });
    const stream = claudeCalls.find(call => call.stream)!, judge = claudeCalls.find(call => !call.stream)!;
    expect(stream.headers).toMatchObject({ "x-api-key": mockAnthropicKey, "anthropic-dangerous-direct-browser-access": "true" });
    expect(String(stream.body.system)).toContain("PREPARED BRIEF");
    expect(String(stream.body.system)).toContain("We can share the data package next week.");
    expect(judge.body).toMatchObject({ stream: false, output_config: { effort: "low" } });
    expect(openaiPaths).toEqual([]);
    expect(JSON.stringify([...storage.values()])).not.toContain(mockAnthropicKey); // keys are not written to settings
    await controller.disconnect();
  });

  it("sends only the Claude and Deepgram keys when Claude answers and Deepgram transcribes", async () => {
    const { providerCredentialsForSession } = await import("../src/config");
    const base = { ...DEFAULT_CONFIG, openaiApiKey: "", deepgramApiKey: "dg-key-123456789012", sonioxApiKey: "", omiApiKey: "", saveApiKeysOnPhone: false, anthropicApiKey: "sk-ant-key-1234567890", deepseekApiKey: "ds-should-not-travel-12345",
      answerProvider: "anthropic" as const, transcriptionProvider: "deepgram" as const };
    const sent = providerCredentialsForSession(base as never);
    expect(sent).toMatchObject({ anthropic: "sk-ant-key-1234567890", deepgram: "dg-key-123456789012" });
    expect(sent).not.toHaveProperty("deepseek");
    expect(sent).not.toHaveProperty("openai");
  });
});
