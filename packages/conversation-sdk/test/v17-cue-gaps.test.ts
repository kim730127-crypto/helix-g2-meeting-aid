import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConversationCopilot, copilotInstructions } from "../src/copilot.js";
import {
  ANSWER_PROVIDER_CATALOG, CUE_PROMPT_VERSION, DEFAULT_COPILOT_SETTINGS, HISTORY_INDEX_KEY, LEGACY_HISTORY_KEY, LocalHistoryStore, OTHER_SPEAKER, SELF_SPEAKER, cueGrounding, cueHistoryEntry, cueModelCanSearch, cuePriority,
  markdownToSession, resolveCueSearch, resolveSearchRoute, savedCue, sessionToMarkdown,
  type CopilotAsk, type CopilotCue, type CopilotSettings, type HistoryEntry, type HistorySession,
} from "../src/index.js";

// All speech, cues and sources in this file are synthetic.
const T0 = Date.UTC(2026, 2, 2, 10, 0, 0); // Match the UTC history fixture in every test time zone.
const flush = async (ms = 0) => { await vi.advanceTimersByTimeAsync(ms); for (let i = 0; i < 10; i++) await vi.advanceTimersByTimeAsync(0); };
const usage = { input_tokens: 10, output_tokens: 10 };
const message = (text: string) => ({ status: "completed", usage, output: [{ type: "message", content: [{ type: "output_text", text }] }] });
const pass = (extra: Record<string, unknown>) => message(JSON.stringify({ summary: { bullets: ["Talk."], keyFacts: [] }, concepts: [], conflicts: [], suggestedQuestions: [], asks: [], claims: [], people: [], cues: [], ...extra }));
const propose = (trigger: string, topic = "which of the two vendors to choose, and why") => ({ kind: "propose", topic, trigger });
const answerCue = (trigger: string) => ({ type: "answer", title: "Marathon: 26.2 mi (42.195 km)", body: "The standard distance is 42.195 km, about 26 miles 385 yards.", trigger, needsWeb: false, query: "", confident: true });

describe("a question put to the wearer while live cues are on", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(T0); });
  afterEach(() => { vi.useRealTimers(); });
  function harness(detect: (input: { newSpeech: string }) => Record<string, unknown>, settings: Partial<CopilotSettings> = {}) {
    const cues: CopilotCue[] = [], asks: CopilotAsk[] = [], proposals: string[] = [];
    const fetch = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string) as { input: string; instructions: string; text?: unknown };
      if (body.text) return Response.json(pass(detect(JSON.parse(body.input) as { newSpeech: string })));
      proposals.push(body.instructions);
      return Response.json(message("Go with the second vendor: their lead time is shorter and the price gap is small."));
    });
    const copilot = new ConversationCopilot({ fetch, key: "k", sessionId: "s", settleMs: 0, cueCooldownMs: 0,
      callbacks: { enabled: () => true, settings: () => ({ ...DEFAULT_COPILOT_SETTINGS, cues: true, ...settings }), onCue: cue => cues.push(cue), onAsk: ask => asks.push(ask) } });
    return { copilot, cues, asks, proposals, fetch };
  }
  const question = "So which of the two vendors would you go with?";

  it("tells the model to raise only proposals, and only for questions that are not answer cues", () => {
    const text = copilotInstructions({ ...DEFAULT_COPILOT_SETTINGS, cues: true });
    expect(text).toContain("asks: a question or request in newSpeech that another participant put to the wearer");
    expect(text).toContain("that is an answer cue, never both");
    expect(text).not.toContain("kind lookup");
    expect(copilotInstructions({ ...DEFAULT_COPILOT_SETTINGS, cues: true, implicitAsks: false })).not.toContain("asks:");
  });
  it("an opinion question from the other party gets one proposal the wearer could say", async () => {
    const h = harness(() => ({ asks: [propose(question)] }));
    h.copilot.submit("t1", question, OTHER_SPEAKER);
    await flush();
    expect(h.proposals).toHaveLength(1);
    expect(h.proposals[0]).toContain("Propose a concrete answer or recommendation the wearer could say");
    expect(h.asks.map(ask => ask.status)).toEqual(["pending", "done"]);
    expect(h.asks[1]).toMatchObject({ kind: "propose", trigger: question, transcriptId: "t1", answer: expect.stringContaining("second vendor") });
    expect(h.cues).toEqual([]);
  });
  it("never a second response: nothing for the wearer's own question or one the answer lane is answering", async () => {
    const own = harness(() => ({ asks: [propose(question)] }));
    own.copilot.submit("t1", question, SELF_SPEAKER);
    await flush();
    expect(own.asks).toEqual([]); expect(own.fetch).toHaveBeenCalledTimes(1);
    const answered = harness(() => ({ asks: [propose(question)] }));
    answered.copilot.submit("t1", question, OTHER_SPEAKER);
    answered.copilot.noteAnswered("t1");
    await flush();
    expect(answered.asks).toEqual([]); expect(answered.fetch).toHaveBeenCalledTimes(1);
  });
  it("a question that gets an answer cue in the same pass gets no proposal; lookups stay superseded", async () => {
    const marathon = "How long is a marathon exactly, 26 miles?";
    const h = harness(() => ({ cues: [answerCue("How long is a marathon exactly")], asks: [propose(marathon, "how long a marathon is"), { kind: "lookup", topic: "marathon distance", trigger: marathon }] }));
    h.copilot.submit("t1", marathon, OTHER_SPEAKER);
    await flush();
    expect(h.cues.map(cue => cue.type)).toEqual(["answer"]);
    expect(h.asks).toEqual([]); expect(h.fetch).toHaveBeenCalledTimes(1);
  });
  it("a question that already got a proposal does not later get an answer cue as well", async () => {
    let calls = 0;
    const h = harness(() => ++calls === 1 ? { asks: [propose("which of the two vendors would you")] } : { cues: [{ ...answerCue("which of the two vendors would you go with"), title: "Vendor B quotes 6 weeks" }] });
    h.copilot.submit("t1", "So which of the two vendors would you", OTHER_SPEAKER, { cut: true });
    await flush();
    h.copilot.submit("t2", "go with?", OTHER_SPEAKER, { continues: true }); // the line is read again, whole
    await flush();
    expect(calls).toBe(2);
    expect(h.asks.filter(ask => ask.status === "pending")).toHaveLength(1);
    expect(h.cues).toEqual([]);
  });
  it("a proposal must quote this pass's new speech", async () => {
    const h = harness(input => input.newSpeech.includes("lunch") ? { asks: [propose(question)] } : {});
    h.copilot.submit("t1", question, OTHER_SPEAKER);
    await flush();
    h.copilot.submit("t2", "Anyway, shall we break for lunch around one today?", OTHER_SPEAKER);
    await flush();
    expect(h.fetch).toHaveBeenCalledTimes(2); expect(h.asks).toEqual([]);
  });
});

describe("cue model and web grounding (Setup note = what the lane does)", () => {
  it("OpenAI: any catalog model searches itself; no key or web search off means no sourced cues", () => {
    expect(cueGrounding("openai-responses", "gpt-6.1-terra", { openai: true })).toEqual({ grounded: true, model: "gpt-6.1-terra", via: "OpenAI", substituted: false,
      message: "Sourced cues are searched and written by GPT-6.1 Terra (OpenAI web search)." });
    expect(cueGrounding("openai-responses", "gpt-6.1-terra", {})).toMatchObject({ grounded: false, message: "Sourced cues need your OpenAI API key." });
    expect(cueGrounding("openai-responses", "gpt-6.1-terra", { openai: true }, { webGrounding: false })).toMatchObject({ grounded: false, message: expect.stringContaining("Use web search is off") });
    expect(cueModelCanSearch("openai-responses", "gpt-6.1-terra")).toBe(true);
    expect(cueModelCanSearch(undefined, "a-custom-model-id")).toBe(true); // unknown ids are assumed able, as in the lane
  });
  it("DeepSeek: only the search-capable model writes sourced cues, and Setup says which", () => {
    expect(cueModelCanSearch("deepseek", "deepseek-flash")).toBe(true);
    expect(cueModelCanSearch("deepseek", "deepseek-v4-pro")).toBe(false);
    expect(cueGrounding("deepseek", "deepseek-flash", { deepseek: true })).toMatchObject({ grounded: true, model: "deepseek-flash", via: "DeepSeek", substituted: false });
    const pro = cueGrounding("deepseek", "deepseek-v4-pro", { deepseek: true });
    expect(pro).toMatchObject({ grounded: true, model: "deepseek-flash", substituted: true });
    expect(pro.message).toBe("DeepSeek V4 Pro cannot search the web here: sourced cues are searched and written by DeepSeek Flash (DeepSeek) instead.");
  });
  it("providers without a search: OpenAI stands in when its key is present, otherwise cues are ungrounded", () => {
    for (const id of ["qwen", "qwen-intl", "zai", "moonshot"]) {
      const provider = ANSWER_PROVIDER_CATALOG.find(item => item.id === id)!;
      for (const model of provider.models) expect(cueModelCanSearch(id, model.id)).toBe(false);
      const alone = cueGrounding(id, provider.defaultModel, { [provider.credential]: true });
      expect(alone).toMatchObject({ grounded: false, substituted: false });
      expect(alone.message).toContain("Live cues then come from model knowledge only, without sources.");
      expect(cueGrounding(id, provider.defaultModel, { [provider.credential]: true, openai: true })).toMatchObject({ grounded: true, via: "OpenAI", model: "gpt-6-luna", substituted: true });
    }
    expect(cueGrounding("zhipu", "glm-5.3", { zhipu: true })).toMatchObject({ grounded: true, model: "glm-5.3", via: "Zhipu GLM", substituted: false });
  });
  it("agrees with the live resolution for every provider, model and key combination", () => {
    for (const provider of ANSWER_PROVIDER_CATALOG.filter(item => item.api === "chat")) {
      for (const model of provider.models) for (const openai of [true, false]) {
        const has = { [provider.credential]: true, ...(openai ? { openai: true } : {}) };
        const credentials = { [provider.credential]: "key", ...(openai ? { openai: "sk" } : {}) };
        // What DirectConversationTransport hands the lane: the session's search route for the copilot model.
        const live = resolveCueSearch({ wanted: model.id, copilotModel: provider.defaultCopilotModel, key: "key", route: resolveSearchRoute(provider.id, credentials, provider.defaultCopilotModel) ?? null, chat: provider });
        const note = cueGrounding(provider.id, model.id, has);
        expect([provider.id, model.id, openai, note.grounded, note.model]).toEqual([provider.id, model.id, openai, live !== undefined, live?.model]);
        if (note.grounded && !note.substituted) expect(cueModelCanSearch(provider.id, model.id)).toBe(true);
      }
    }
  });
});

describe("live cues are saved with the session", () => {
  const session = (id: string): HistorySession => ({ id, source: "helix", title: "Helix · 2026-03-02T10:00:00.000Z", startedAt: "2026-03-02T10:00:00.000Z", updatedAt: "2026-03-02T10:06:00.000Z" });
  const disk = (initial: Record<string, string> = {}) => {
    const values = new Map(Object.entries(initial));
    return { values, getLocalStorage: async (key: string) => values.get(key) ?? "", setLocalStorage: async (key: string, value: string) => { values.set(key, value); return true; } };
  };
  const cue: CopilotCue = { id: "cue-1", type: "correct", title: "Tower is 330 m, not 500 m", body: "The tower stands about 330 m with its antennas, per the operator's published figures. The spoken 500 m is well above that.",
    trigger: "the tower is 500 meters tall", transcriptId: "t1", speaker: "Other speaker", spokenAt: T0, createdAt: new Date(T0 + 3200).toISOString(), latencyMs: 3200,
    grounded: "web", sources: [{ url: "https://example.org/tower", title: "Tower facts", publishedAt: "2026-01-05" }, { url: "javascript:alert(1)", title: "bad" }], priority: cuePriority("correct"), model: "gpt-6.1-terra", promptVersion: CUE_PROMPT_VERSION };

  it("keeps full provenance in a bounded entry and reads it back after a reload", async () => {
    const entry = cueHistoryEntry("s", cue);
    expect(entry).toEqual({ id: "s:cue:cue-1", sessionId: "s", kind: "cue", speaker: "Helix", occurredAt: cue.createdAt,
      text: `${cue.title}\n${cue.body}`, sources: [{ url: "https://example.org/tower", title: "Tower facts" }],
      metadata: { cueType: "correct", grounded: "web", trigger: "the tower is 500 meters tall", triggerSpeaker: "Other speaker", model: "gpt-6.1-terra", promptVersion: CUE_PROMPT_VERSION,
        spokenAt: new Date(T0).toISOString(), latencyMs: "3200", transcriptId: "t1" } });
    const huge = cueHistoryEntry("s", { ...cue, title: "T".repeat(5000), body: "B".repeat(5000), trigger: "x".repeat(5000) });
    expect(JSON.stringify(huge).length).toBeLessThan(2500);
    const storage = disk(), store = new LocalHistoryStore(storage);
    await store.upsertSession(session("s"));
    await store.upsertEntries([{ id: "s:t1", sessionId: "s", kind: "transcript", text: "I think the tower is 500 meters tall.", occurredAt: new Date(T0).toISOString(), speaker: "Other speaker" }, entry]);
    const reloaded = new LocalHistoryStore(storage); await reloaded.load();
    const saved = reloaded.getEntries("s").find(item => item.kind === "cue")!;
    expect(saved).toEqual(entry);
    expect(savedCue(saved)).toEqual({ type: "correct", title: cue.title, body: cue.body, trigger: cue.trigger, speaker: "Other speaker", grounded: "web", model: "gpt-6.1-terra", promptVersion: CUE_PROMPT_VERSION,
      spokenAt: new Date(T0).toISOString(), latencyMs: 3200, transcriptId: "t1", sources: [{ url: "https://example.org/tower", title: "Tower facts" }] });
    expect(savedCue(reloaded.getEntries("s")[0]!)).toBeUndefined();
    // A cue is Helix's own card: it is shown in History but never quoted back to a model as saved knowledge.
    expect(reloaded.retrieve("tower 330 m antennas operator figures").map(item => item.entry.kind)).not.toContain("cue");
  });
  it("archives written before v0.17 (v2 shards and the v1 single value) still load, and new cues can be added to them", async () => {
    const old: HistoryEntry = { id: "s:t1", sessionId: "s", kind: "transcript", text: "We ship on Friday.", occurredAt: "2026-03-02T10:00:00.000Z", speaker: "Other speaker" };
    const v1 = new LocalHistoryStore(disk({ [LEGACY_HISTORY_KEY]: JSON.stringify({ version: 1, sessions: [session("s")], entries: [old, { ...old, id: "s:f1", kind: "fact-check", occurredAt: "2026-03-02T10:00:05.000Z", text: "We ship on Friday.\nNo public source.", metadata: { status: "uncertain" } }] }) }));
    await v1.load();
    expect(v1.getEntries("s").map(item => item.kind)).toEqual(["transcript", "fact-check"]);
    const storage = disk(), writer = new LocalHistoryStore(storage);
    await writer.upsertSession(session("s")); await writer.upsertEntries([old]);
    expect(storage.values.has(HISTORY_INDEX_KEY)).toBe(true);
    const v2 = new LocalHistoryStore(storage); await v2.load();
    await v2.upsertEntries([cueHistoryEntry("s", cue)]);
    expect(v2.getEntries("s").map(item => item.kind)).toEqual(["transcript", "cue"]);
  });
  it("exports a cue to Markdown as its own line and imports it back as a cue", () => {
    const markdown = sessionToMarkdown(session("s"), [cueHistoryEntry("s", cue)]);
    expect(markdown).toContain("> Helix cue: Tower is 330 m, not 500 m — The tower stands about 330 m");
    const imported = markdownToSession(markdown, "session.md");
    expect(imported.entries.filter(item => item.kind === "cue").map(item => item.text)).toEqual([expect.stringContaining("Tower is 330 m, not 500 m")]);
  });
});
