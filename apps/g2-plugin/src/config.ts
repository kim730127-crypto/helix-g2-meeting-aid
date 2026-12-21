import {
  CONVERSATION_MODES as SDK_CONVERSATION_MODES,
  DEFAULT_ANSWER_MODEL,
  DEFAULT_COPILOT_SETTINGS,
  DEFAULT_ANSWER_LENGTH,
  DEFAULT_TRANSCRIPTION_ACCURACY,
  DEFAULT_TRANSCRIPTION_NOISE_REDUCTION,
  answerProviderInfo,
  cleanAnswerLength,
  cleanSpeechLanguages,
  cleanTranscriptionAccuracy,
  cleanTranscriptionNoiseReduction,
  modeProfile,
  normalizeSessionStartCredentials,
  providerModel,
  type AnswerLength,
  type CopilotSettings,
  type SessionStartCredentials,
  type TranscriptionAccuracy,
  type TranscriptionNoiseReduction,
} from "@helix/conversation-sdk";

export const CONFIG_STORAGE_KEY = "helix.g2.plugin.config.v1";
export const PROVIDER_CREDENTIAL_STORAGE_KEY = "helix.g2.plugin.provider-credentials.v1";

/** Every protocol mode is loadable; the picker offers PICKER_MODES (v0.10). */
export const CONVERSATION_MODES = SDK_CONVERSATION_MODES;
export type ConversationMode = typeof CONVERSATION_MODES[number];

export const RESPONSE_STRATEGIES = ["reactive", "proactive", "both"] as const;
export type ResponseStrategy = typeof RESPONSE_STRATEGIES[number];

export const TRANSCRIPTION_PROVIDERS = [
  "gateway-default",
  "mock",
  "openai-realtime",
  "openai-transcribe",
  "openai-compatible",
  "openai-whisper",
  "deepgram",
  "soniox",
] as const;
export type TranscriptionProviderProfile = typeof TRANSCRIPTION_PROVIDERS[number];
/** Transcription profiles that use the OpenAI key. */
export const OPENAI_TRANSCRIPTION_PROFILES: readonly TranscriptionProviderProfile[] = [
  "openai-realtime", "openai-transcribe", "openai-compatible", "openai-whisper",
];
export const DEFAULT_TRANSCRIPTION_PROVIDER: TranscriptionProviderProfile = "openai-realtime";

export const ANSWER_PROVIDERS = [
  "gateway-default",
  "mock",
  "openai-responses",
  "openai-compatible",
  // Direct Chat Completions providers (SDK provider-registry.ts): own key field, fixed base URL.
  "deepseek",
  "qwen",
  "qwen-intl",
  "zhipu",
  "zai",
  "moonshot",
  // Native Messages API (SDK anthropic-provider.ts): Claude.
  "anthropic",
] as const;
export type AnswerProviderProfile = typeof ANSWER_PROVIDERS[number];

export interface PluginConfig {
  readonly gatewayUrl: string;
  readonly endpointId: string;
  readonly provider: string;
  readonly model: string;
  readonly promptId: string;
  readonly promptVersion: string;
  readonly instructions: string;
  /**
   * The first spoken language, or "auto" when none is selected. Kept for the session protocol and for
   * versions before 0.16.1, which read only this; `speechLanguages` is what speech recognition uses.
   */
  readonly locale: string;
  /**
   * v0.16.1: the languages spoken in the wearer's conversations, as tags ("en", "zh-CN", "yue"). Empty means
   * no language hint. Optional so older literals stay valid; absent = the one language of `locale`.
   */
  readonly speechLanguages?: readonly string[];
  /** v0.16.1 realtime transcription: how long the model may wait before writing words. Absent = fast. */
  readonly speechAccuracy?: TranscriptionAccuracy;
  /** v0.16.1 realtime transcription: provider-side noise reduction. Absent = far-field. */
  readonly speechNoiseReduction?: TranscriptionNoiseReduction;
  /** v0.16.1: names from People and terms of the conversation go to the transcription provider as spelling hints. Absent = on. */
  readonly speechKeywords?: boolean;
  /** v0.16.1 realtime transcription: stop sending audio during silence (the v0.12.1 idle gate). Absent = on. */
  readonly speechSilenceGate?: boolean;
  readonly maxResponseSentences: number;
  readonly conversationMode: ConversationMode;
  readonly responseStrategy: ResponseStrategy;
  readonly transcriptionProvider: TranscriptionProviderProfile;
  readonly answerProvider: AnswerProviderProfile;
  readonly autoQuestion: boolean;
  readonly autoAnswer: boolean;
  readonly autoNotes: boolean;
  readonly readOmiContext: boolean;
  readonly syncOmiNotes: boolean;
  readonly useLocalMemory: boolean;
  readonly liveWebFactCheck: boolean;
  readonly autoExplainTerms: boolean;
  /** v0.7 background copilot lane. Flat fields keep old v1 records loadable. */
  readonly copilotModel: string;
  readonly copilotSummarize: boolean;
  readonly copilotConcepts: boolean;
  readonly copilotConflicts: boolean;
  readonly copilotSuggestions: boolean;
  readonly copilotImplicitAsks: boolean;
  readonly copilotWebGrounding: boolean;
  /** v0.8: checkable claims (Checks tab + glasses Verify) and People. Optional so older literals stay valid; absent = on. */
  readonly copilotClaims?: boolean;
  readonly copilotPeople?: boolean;
  /** v0.11: the user's edited system prompt per mode (absent = the built-in prompt). */
  readonly modePrompts?: Readonly<Record<string, string>>;
  /** v0.18 meeting prep (agenda pack text, see the SDK agenda.ts). Absent = no prep. */
  readonly agendaPack?: string;
  /** Answer length: brief | standard | detailed. Optional so older literals stay valid; absent = standard. */
  readonly answerLength?: AnswerLength;
  /** Fact checks prefer the latest news and show dated sources. Absent = on. */
  readonly newsSearch?: boolean;
  /** v0.17 live cues. Optional so older literals stay valid; absent = what the conversation mode presets. */
  readonly copilotCues?: boolean;
  /** Model that writes web-grounded cues. Absent = the default answer model. */
  readonly cueModel?: string;
}

export interface SessionFormState extends PluginConfig {
  readonly accessToken: string;
  readonly openaiApiKey: string;
  readonly deepgramApiKey: string;
  readonly sonioxApiKey: string;
  readonly omiApiKey: string;
  readonly saveApiKeysOnPhone: boolean;
  /** Keys of the direct Chat Completions providers. Optional so older form literals stay valid. */
  readonly deepseekApiKey?: string;
  /** Alibaba Cloud Model Studio (DashScope) key for Qwen; region-bound. */
  readonly dashscopeApiKey?: string;
  readonly zhipuApiKey?: string;
  readonly moonshotApiKey?: string;
  /** Anthropic (Claude) key. */
  readonly anthropicApiKey?: string;
}

export interface ProviderCredentialLoadResult {
  readonly credentials: SessionStartCredentials;
  readonly saveApiKeysOnPhone: boolean;
  readonly warning?: string;
}

export interface ProviderCredentialPersistenceResult {
  readonly ok: boolean;
  readonly message: string;
}

export interface LocalConfigStore {
  getLocalStorage(key: string): Promise<string>;
  setLocalStorage(key: string, value: string): Promise<boolean>;
}

/**
 * The base prompt shipped up to v0.15. "Preserve uncertainty" made models comment on unclear speech, and
 * "the detected question" is wrong for a line to say. Saved configs that still hold it move to the new default.
 */
export const LEGACY_DEFAULT_INSTRUCTIONS = "Answer the detected question directly and concisely. Preserve uncertainty and prefer useful next actions.";
const LEGACY_PROMPT_VERSION = "1";

export const DEFAULT_CONFIG: PluginConfig = Object.freeze({
  gatewayUrl: "", // Legacy field retained only for old config compatibility; never used.
  endpointId: "openai-direct",
  provider: "openai",
  model: DEFAULT_ANSWER_MODEL,
  promptId: "helix-direct",
  // "2" (v0.16): base prompt limited to facts; speech-recognition and spoken-language rules; lines to say.
  promptVersion: "2",
  instructions:
    "Be direct and concise. Never invent facts: when a fact is not known, say so briefly. Prefer useful next actions.",
  locale: "en",
  speechLanguages: Object.freeze(["en"]),
  speechAccuracy: DEFAULT_TRANSCRIPTION_ACCURACY,
  speechNoiseReduction: DEFAULT_TRANSCRIPTION_NOISE_REDUCTION,
  speechKeywords: true,
  speechSilenceGate: true,
  maxResponseSentences: 3,
  conversationMode: "general",
  responseStrategy: "reactive",
  transcriptionProvider: DEFAULT_TRANSCRIPTION_PROVIDER,
  answerProvider: "openai-responses",
  autoQuestion: true,
  autoAnswer: true,
  autoNotes: true,
  readOmiContext: false,
  syncOmiNotes: false,
  useLocalMemory: true,
  liveWebFactCheck: false,
  autoExplainTerms: true,
  copilotModel: DEFAULT_COPILOT_SETTINGS.copilotModel,
  copilotSummarize: DEFAULT_COPILOT_SETTINGS.summarize,
  copilotConcepts: DEFAULT_COPILOT_SETTINGS.concepts,
  copilotConflicts: DEFAULT_COPILOT_SETTINGS.conflicts,
  copilotSuggestions: DEFAULT_COPILOT_SETTINGS.suggestions,
  copilotImplicitAsks: DEFAULT_COPILOT_SETTINGS.implicitAsks,
  copilotWebGrounding: DEFAULT_COPILOT_SETTINGS.webGrounding,
  copilotClaims: true,
  copilotPeople: true,
  answerLength: DEFAULT_ANSWER_LENGTH,
  newsSearch: true,
  copilotCues: true,
  cueModel: DEFAULT_ANSWER_MODEL,
});

/** Live cues for a config: the stored switch, else the conversation mode's preset (configs saved before v0.17). */
export function cuesEnabled(config: Pick<PluginConfig, "copilotCues" | "conversationMode">): boolean {
  return typeof config.copilotCues === "boolean" ? config.copilotCues : modeProfile(config.conversationMode).presets.cues === true;
}

/** Contract shape consumed by the SDK copilot lane. */
/**
 * Speech language. v0.16.1: `PluginConfig.speechLanguages` is the list of spoken languages and is what
 * speech recognition uses; an empty list sends no language hint (recognition follows what is spoken).
 * `PluginConfig.locale` mirrors it for the session protocol and older versions: the first language, or
 * SPEECH_LANGUAGE_AUTO ("auto") for an empty list. Answers and lines follow the spoken language in every case.
 */
export const SPEECH_LANGUAGE_AUTO = "auto";
/** True when the config (or a locale string) has no single speech language ("auto"). */
export function isMixedSpeechLanguage(value: Pick<PluginConfig, "locale"> | string | undefined): boolean {
  const locale = typeof value === "string" ? value : value?.locale;
  return locale?.trim().toLowerCase() === SPEECH_LANGUAGE_AUTO;
}
/**
 * The `locale` to store for a "mixed languages" switch: on gives "auto"; off gives `pinned` (the language
 * the user typed), or the default language when that is blank or itself "auto".
 */
export function speechLocale(mixed: boolean, pinned?: string): string {
  if (mixed) return SPEECH_LANGUAGE_AUTO;
  const locale = pinned?.trim().slice(0, 32) ?? "";
  return locale && !isMixedSpeechLanguage(locale) ? locale : DEFAULT_CONFIG.locale;
}
/** Language tag for services that need one language (e.g. an export): undefined unless exactly one language is set. */
export function pinnedSpeechLanguage(config: Pick<PluginConfig, "locale" | "speechLanguages">): string | undefined {
  if (config.speechLanguages) return config.speechLanguages.length === 1 ? config.speechLanguages[0] : undefined;
  const locale = config.locale.trim();
  return locale && !isMixedSpeechLanguage(locale) ? locale : undefined;
}
/** The spoken languages of a config: its list, else the one language of its `locale` (none for "auto"). */
export function spokenLanguages(config: Pick<PluginConfig, "locale" | "speechLanguages">): string[] {
  return config.speechLanguages ? cleanSpeechLanguages(config.speechLanguages) : cleanSpeechLanguages([config.locale]);
}
/** What to store for a list of spoken languages: the cleaned list and the `locale` that mirrors it. */
export function speechLanguageSettings(languages: readonly string[]): Pick<PluginConfig, "locale" | "speechLanguages"> {
  const speechLanguages = cleanSpeechLanguages(languages);
  return { locale: speechLanguages[0] ?? SPEECH_LANGUAGE_AUTO, speechLanguages };
}
/** At most this many languages are chosen for the wearer; they can tick more. */
const MAX_DEFAULT_LANGUAGES = 4;
/** The phone's own languages (`navigator.languages`; iOS reports only the first). Empty when unavailable. */
export function deviceLanguages(): string[] {
  try {
    const nav = (globalThis as { navigator?: { languages?: readonly string[]; language?: string } }).navigator;
    return cleanSpeechLanguages([...(nav?.languages ?? []), ...(nav?.language ? [nav.language] : [])]);
  } catch { return []; }
}
/**
 * The spoken languages when the wearer has never chosen any.
 * - Nothing saved (`saved` undefined): the phone's languages plus English, because English is what is most
 *   often mixed into another language; an English-only phone gets English alone.
 * - A single language saved by an older version: that language plus the phone's languages. A saved "en" was
 *   the default, so it does not show that only English is spoken; a phone set to another language does show
 *   that the other language is likely.
 * - "auto" saved (v0.16.0 "Mixed languages"): no hint, as it was.
 */
export function defaultSpeechLanguages(saved: string | undefined, device: readonly string[] = deviceLanguages()): string[] {
  if (saved !== undefined && isMixedSpeechLanguage(saved)) return [];
  const own = saved === undefined ? [] : cleanSpeechLanguages([saved]);
  const base = saved === undefined ? [...device, "en"] : [...own, ...device];
  const languages = cleanSpeechLanguages(base).slice(0, MAX_DEFAULT_LANGUAGES);
  return languages.length ? languages : ["en"];
}

/**
 * v0.10: a mode switch applies the mode's presets (copilot toggles, auto-answer, strategy) on top
 * of the current config; everything else (models, keys, memory, fact-check) is kept.
 */
export function applyModePreset<T extends PluginConfig>(config: T, mode: ConversationMode): T {
  const presets = modeProfile(mode).presets;
  return {
    ...config, conversationMode: mode, autoAnswer: presets.autoAnswer, responseStrategy: presets.responseStrategy,
    copilotSummarize: presets.summarize, copilotConcepts: presets.concepts, copilotConflicts: presets.conflicts,
    copilotSuggestions: presets.suggestions, copilotImplicitAsks: presets.implicitAsks, copilotWebGrounding: presets.webGrounding,
    copilotClaims: presets.claims, copilotPeople: presets.people, copilotCues: presets.cues === true,
  };
}

/** The meeting-prep text: trimmed, at most 20 000 characters, dropped when it looks like it holds an API key. */
export function cleanAgendaPack(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/\u0000/gu, "").trim().slice(0, 20_000);
  return text && !agendaPackProblem(text) ? text : undefined;
}

/** Why a prep text must not be saved (it looks like it holds a credential), or undefined when it is fine. */
export function agendaPackProblem(value: string): string | undefined {
  return SECRET_VALUE_PATTERNS.some(pattern => pattern.test(value))
    ? "The prep looks like it contains a credential (API key, token or password). It was not saved. Enter keys only in the provider key fields."
    : undefined;
}

/** Keeps only known modes with a non-empty prompt (<= 4000 chars) that differs from the built-in one. */
export function cleanModePrompts(value: unknown): Record<string, string> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const result: Record<string, string> = {};
  for (const mode of CONVERSATION_MODES) {
    const text = (value as Record<string, unknown>)[mode];
    if (typeof text !== "string") continue;
    const clean = text.trim().slice(0, 4000);
    if (clean && clean !== modeProfile(mode).answer && !/\b(?:sk|rk)-[A-Za-z0-9_-]{16,}/u.test(clean)) result[mode] = clean;
  }
  return Object.keys(result).length ? result : undefined;
}

/** The cue model as the selected answer provider can call it (another provider's id becomes this provider's default answer model). */
export function cueModelFromConfig(config: Pick<PluginConfig, "cueModel" | "answerProvider">): string {
  const provider = answerProviderInfo(config.answerProvider);
  const wanted = config.cueModel?.trim() || undefined;
  return provider && provider.api !== "openai" ? providerModel(provider, wanted, "answer") : wanted ?? DEFAULT_CONFIG.cueModel!;
}

export function copilotSettingsFromConfig(config: PluginConfig): CopilotSettings {
  return {
    mode: config.conversationMode,
    summarize: config.copilotSummarize,
    concepts: config.copilotConcepts,
    conflicts: config.copilotConflicts,
    suggestions: config.copilotSuggestions,
    implicitAsks: config.copilotImplicitAsks,
    webGrounding: config.copilotWebGrounding,
    copilotModel: config.copilotModel,
    // v0.8 lanes default on in the SDK; only an explicit opt-out is sent.
    ...(config.copilotClaims === false ? { claims: false } : {}),
    ...(config.copilotPeople === false ? { people: false } : {}),
    // Standard length and the default mode-independent prompts send nothing extra.
    ...(cleanAnswerLength(config.answerLength) === DEFAULT_ANSWER_LENGTH ? {} : { answerLength: cleanAnswerLength(config.answerLength) }),
    ...(config.newsSearch === false ? {} : { newsSearch: true }),
    // Live cues: absent = off in the SDK, so only an enabled switch is sent, with the model that writes web-grounded cues.
    ...(cuesEnabled(config) ? { cues: true, cueModel: cueModelFromConfig(config) } : {}),
  };
}

const PERSISTED_STRING_FIELDS = [
  "gatewayUrl",
  "endpointId",
  "provider",
  "model",
  "promptId",
  "promptVersion",
  "instructions",
  "locale",
  "copilotModel",
  "cueModel",
] as const satisfies readonly (keyof PluginConfig)[];

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{16,}/iu,
  /\b(?:api[-_ ]?key|access[-_ ]?token|client[-_ ]?secret|authorization)\s*[:=]\s*["']?\S{12,}/iu,
  /\b(?:sk|rk|pk)-(?:proj-)?[a-z0-9_-]{16,}\b/iu,
  /\b(?:akia|asia)[a-z0-9]{16}\b/iu,
  /\bAIza[a-z0-9_-]{20,}\b/iu,
  /\b(?:gh[opsu]_|github_pat_)[a-z0-9_]{20,}\b/iu,
  /\bxox[baprs]-[a-z0-9-]{16,}\b/iu,
  /\b[a-z0-9_-]{16,}\.[a-z0-9_-]{16,}\.[a-z0-9_-]{16,}\b/iu,
];

function assertPersistedStringValuesAreSafe(value: unknown): void {
  const candidate = typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : {};

  for (const field of PERSISTED_STRING_FIELDS) {
    const fieldValue = candidate[field];
    if (
      typeof fieldValue === "string"
      && SECRET_VALUE_PATTERNS.some((pattern) => pattern.test(fieldValue))
    ) {
      throw new Error(
        `${field} looks like a credential. Use the dedicated provider API-key fields.`,
      );
    }
  }
}

function cleanString(value: unknown, fallback: string, maxLength: number): string {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, maxLength)
    : fallback;
}

function cleanBoolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function cleanSentenceLimit(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value)
    ? Math.min(10, Math.max(1, value))
    : DEFAULT_CONFIG.maxResponseSentences;
}

function cleanChoice<T extends string>(
  value: unknown,
  choices: readonly T[],
  fallback: T,
): T {
  return typeof value === "string" && choices.includes(value as T)
    ? value as T
    : fallback;
}

/**
 * `device`: the phone's languages, given only when a saved config is loaded (loadPersistedConfig). They
 * widen a single language saved by a version before 0.16.1; without them that language is kept alone.
 */
export function normalizePluginConfig(value: unknown, device?: readonly string[]): PluginConfig {
  const candidate = typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : {};

  const promptId = cleanString(candidate.promptId, DEFAULT_CONFIG.promptId, 100);
  const promptVersion = cleanString(candidate.promptVersion, DEFAULT_CONFIG.promptVersion, 32);
  const instructions = cleanString(candidate.instructions, DEFAULT_CONFIG.instructions, 8_000);
  const savedLocale = typeof candidate.locale === "string" && candidate.locale.trim() ? candidate.locale.trim().slice(0, 32) : DEFAULT_CONFIG.locale;
  const listed = Array.isArray(candidate.speechLanguages);
  // A saved list is the wearer's choice and is kept as it is, empty included. Without one: the single
  // `locale` of an older version, widened by the phone's languages when they are given.
  const speechLanguages = listed ? cleanSpeechLanguages(candidate.speechLanguages)
    : device ? defaultSpeechLanguages(savedLocale, device)
    : isMixedSpeechLanguage(savedLocale) ? [] : cleanSpeechLanguages([savedLocale]);
  // `locale` mirrors the list. With neither a list nor a migration it stays as the older version stored it ("ko-KR").
  const locale = listed || device ? speechLanguages[0] ?? SPEECH_LANGUAGE_AUTO : isMixedSpeechLanguage(savedLocale) ? SPEECH_LANGUAGE_AUTO : savedLocale;
  // "office-discussion" was the old name of Meeting (v0.10).
  const mode = cleanChoice(
    candidate.conversationMode === "office-discussion" ? "general" : candidate.conversationMode,
    CONVERSATION_MODES,
    DEFAULT_CONFIG.conversationMode,
  );
  return {
    gatewayUrl: cleanString(candidate.gatewayUrl, DEFAULT_CONFIG.gatewayUrl, 2_048),
    endpointId: cleanString(candidate.endpointId, DEFAULT_CONFIG.endpointId, 100),
    provider: cleanString(candidate.provider, DEFAULT_CONFIG.provider, 100),
    model: cleanString(candidate.model, DEFAULT_CONFIG.model, 100),
    promptId,
    // v0.16: the built-in prompt changed for everyone (mode and speech rules), so a saved built-in version
    // "1" is recorded as the current one; a host's own prompt id or version is kept.
    promptVersion: promptId === DEFAULT_CONFIG.promptId && promptVersion === LEGACY_PROMPT_VERSION ? DEFAULT_CONFIG.promptVersion : promptVersion,
    // The old default base prompt is replaced; a prompt the user wrote is kept as it is.
    instructions: instructions === LEGACY_DEFAULT_INSTRUCTIONS ? DEFAULT_CONFIG.instructions : instructions,
    // Mirrors the list: its first language, or "auto" (in one spelling) when it is empty.
    locale,
    speechLanguages,
    speechAccuracy: cleanTranscriptionAccuracy(candidate.speechAccuracy),
    speechNoiseReduction: cleanTranscriptionNoiseReduction(candidate.speechNoiseReduction),
    speechKeywords: cleanBoolean(candidate.speechKeywords, true),
    speechSilenceGate: cleanBoolean(candidate.speechSilenceGate, true),
    maxResponseSentences: cleanSentenceLimit(candidate.maxResponseSentences),
    conversationMode: mode,
    responseStrategy: cleanChoice(
      candidate.responseStrategy,
      RESPONSE_STRATEGIES,
      DEFAULT_CONFIG.responseStrategy,
    ),
    transcriptionProvider: cleanChoice(
      candidate.transcriptionProvider,
      TRANSCRIPTION_PROVIDERS,
      DEFAULT_CONFIG.transcriptionProvider,
    ),
    answerProvider: cleanChoice(
      candidate.answerProvider,
      ANSWER_PROVIDERS,
      DEFAULT_CONFIG.answerProvider,
    ),
    autoQuestion: cleanBoolean(candidate.autoQuestion, DEFAULT_CONFIG.autoQuestion),
    autoAnswer: cleanBoolean(candidate.autoAnswer, DEFAULT_CONFIG.autoAnswer),
    autoNotes: cleanBoolean(candidate.autoNotes, DEFAULT_CONFIG.autoNotes),
    readOmiContext: false,
    syncOmiNotes: false,
    useLocalMemory: cleanBoolean(candidate.useLocalMemory, DEFAULT_CONFIG.useLocalMemory),
    liveWebFactCheck: cleanBoolean(candidate.liveWebFactCheck, DEFAULT_CONFIG.liveWebFactCheck),
    autoExplainTerms: cleanBoolean(candidate.autoExplainTerms, DEFAULT_CONFIG.autoExplainTerms),
    copilotModel: cleanString(candidate.copilotModel, DEFAULT_CONFIG.copilotModel, 100),
    copilotSummarize: cleanBoolean(candidate.copilotSummarize, DEFAULT_CONFIG.copilotSummarize),
    copilotConcepts: cleanBoolean(candidate.copilotConcepts, DEFAULT_CONFIG.copilotConcepts),
    copilotConflicts: cleanBoolean(candidate.copilotConflicts, DEFAULT_CONFIG.copilotConflicts),
    copilotSuggestions: cleanBoolean(candidate.copilotSuggestions, DEFAULT_CONFIG.copilotSuggestions),
    copilotImplicitAsks: cleanBoolean(candidate.copilotImplicitAsks, DEFAULT_CONFIG.copilotImplicitAsks),
    copilotWebGrounding: cleanBoolean(candidate.copilotWebGrounding, DEFAULT_CONFIG.copilotWebGrounding),
    copilotClaims: cleanBoolean(candidate.copilotClaims, true),
    copilotPeople: cleanBoolean(candidate.copilotPeople, true),
    answerLength: cleanAnswerLength(candidate.answerLength),
    newsSearch: cleanBoolean(candidate.newsSearch, true),
    // Stored before v0.17: no switch yet, so the saved conversation mode decides (on for Meeting, off for Partner, Quiet, Notes…).
    copilotCues: cuesEnabled({ copilotCues: candidate.copilotCues as boolean | undefined, conversationMode: mode }),
    cueModel: cleanString(candidate.cueModel, DEFAULT_CONFIG.cueModel!, 100),
    ...(cleanModePrompts(candidate.modePrompts) ? { modePrompts: cleanModePrompts(candidate.modePrompts)! } : {}),
    ...(cleanAgendaPack(candidate.agendaPack) ? { agendaPack: cleanAgendaPack(candidate.agendaPack)! } : {}),
  };
}

export function persistedConfigFromForm(form: SessionFormState): PluginConfig {
  assertPersistedStringValuesAreSafe(form);
  return normalizePluginConfig(form);
}

export function serializePersistedConfig(form: SessionFormState): string {
  return JSON.stringify(persistedConfigFromForm(form));
}

/** The defaults for a phone with nothing saved: DEFAULT_CONFIG with the spoken languages chosen from the phone's own. */
export function defaultConfigFor(device: readonly string[] = deviceLanguages()): PluginConfig {
  const languages = defaultSpeechLanguages(undefined, device);
  return languages.length === 1 && languages[0] === DEFAULT_CONFIG.locale ? DEFAULT_CONFIG : { ...DEFAULT_CONFIG, ...speechLanguageSettings(languages) };
}

export async function loadPersistedConfig(store: LocalConfigStore, device: readonly string[] = deviceLanguages()): Promise<PluginConfig> {
  const raw = await store.getLocalStorage(CONFIG_STORAGE_KEY);
  if (!raw) return defaultConfigFor(device);

  try {
    const stored: unknown = JSON.parse(raw);
    assertPersistedStringValuesAreSafe(stored);
    const normalized = normalizePluginConfig(stored, device);
    return {
      ...normalized,
      gatewayUrl: "",
      // Gateway/mock profiles cannot run phone-only; real saved choices are kept as-is.
      transcriptionProvider: ["gateway-default", "mock"].includes(normalized.transcriptionProvider) ? DEFAULT_TRANSCRIPTION_PROVIDER : normalized.transcriptionProvider,
      answerProvider: ["gateway-default", "mock"].includes(normalized.answerProvider) ? "openai-responses" : normalized.answerProvider,
    };
  } catch {
    return defaultConfigFor(device);
  }
}

export async function savePersistedConfig(
  store: LocalConfigStore,
  form: SessionFormState,
): Promise<boolean> {
  return store.setLocalStorage(CONFIG_STORAGE_KEY, serializePersistedConfig(form));
}

export function providerCredentialsFromForm(form: SessionFormState): SessionStartCredentials | undefined {
  return normalizeSessionStartCredentials({
    openai: form.openaiApiKey,
    deepgram: form.deepgramApiKey,
    soniox: form.sonioxApiKey,
    omi: form.omiApiKey,
    ...(form.deepseekApiKey === undefined ? {} : { deepseek: form.deepseekApiKey }),
    ...(form.dashscopeApiKey === undefined ? {} : { dashscope: form.dashscopeApiKey }),
    ...(form.zhipuApiKey === undefined ? {} : { zhipu: form.zhipuApiKey }),
    ...(form.moonshotApiKey === undefined ? {} : { moonshot: form.moonshotApiKey }),
    ...(form.anthropicApiKey === undefined ? {} : { anthropic: form.anthropicApiKey }),
  });
}

/** Sends only credentials that the selected session can consume. */
export function providerCredentialsForSession(form: SessionFormState): SessionStartCredentials | undefined {
  const available = providerCredentialsFromForm(form);
  if (available === undefined) return undefined;
  const selected: Partial<Record<keyof SessionStartCredentials, string>> = {};
  if (form.transcriptionProvider === "gateway-default") {
    if (available.openai !== undefined) selected.openai = available.openai;
    if (available.deepgram !== undefined) selected.deepgram = available.deepgram;
    if (available.soniox !== undefined) selected.soniox = available.soniox;
  } else if (form.transcriptionProvider === "deepgram" && available.deepgram !== undefined) {
    selected.deepgram = available.deepgram;
  } else if (form.transcriptionProvider === "soniox" && available.soniox !== undefined) {
    selected.soniox = available.soniox;
  } else if (OPENAI_TRANSCRIPTION_PROFILES.includes(form.transcriptionProvider) && available.openai !== undefined) {
    selected.openai = available.openai;
  }
  if (
    form.answerProvider !== "mock"
    && available.openai !== undefined
  ) selected.openai = available.openai;
  // A direct provider's key joins the session only when that provider is selected for answers.
  const answer = answerProviderInfo(form.answerProvider);
  if (answer && answer.api !== "openai" && available[answer.credential] !== undefined) selected[answer.credential] = available[answer.credential]!;
  return normalizeSessionStartCredentials(selected);
}

export function hasProviderCredentials(credentials: SessionStartCredentials | undefined): boolean {
  return credentials !== undefined && Object.keys(credentials).length > 0;
}

export async function loadPersistedProviderCredentials(
  store: LocalConfigStore,
): Promise<ProviderCredentialLoadResult> {
  let raw: string;
  try {
    raw = await store.getLocalStorage(PROVIDER_CREDENTIAL_STORAGE_KEY);
  } catch {
    return {
      credentials: {},
      saveApiKeysOnPhone: false,
      warning: "Saved API keys could not be read. You can enter them again for this session.",
    };
  }
  if (!raw) return { credentials: {}, saveApiKeysOnPhone: false };
  if (raw.length > 40_000) return { credentials: {}, saveApiKeysOnPhone: false };

  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid record");
    const record = value as Record<string, unknown>;
    if (
      Object.keys(record).some((key) => !["version", "optIn", "credentials"].includes(key))
      || record.version !== 1
      || record.optIn !== true
    ) throw new Error("invalid record");
    const credentials = normalizeSessionStartCredentials(record.credentials) ?? {};
    return { credentials, saveApiKeysOnPhone: true };
  } catch {
    return { credentials: {}, saveApiKeysOnPhone: false };
  }
}

export async function persistProviderCredentials(
  store: LocalConfigStore,
  credentials: SessionStartCredentials | undefined,
  saveApiKeysOnPhone: boolean,
): Promise<ProviderCredentialPersistenceResult> {
  const value = saveApiKeysOnPhone
    ? JSON.stringify({ version: 1, optIn: true, credentials: credentials ?? {} })
    : "";
  try {
    const saved = await store.setLocalStorage(PROVIDER_CREDENTIAL_STORAGE_KEY, value);
    if (!saved) {
      return { ok: false, message: "API-key storage was not updated. The current session can continue in memory." };
    }
    return {
      ok: true,
      message: saveApiKeysOnPhone
        ? "API keys saved in Even App plugin local storage on this phone."
        : "Saved API keys cleared. Current values are memory-only.",
    };
  } catch {
    return { ok: false, message: "API-key storage could not be updated. The current session can continue in memory." };
  }
}

export async function clearPersistedProviderCredentials(
  store: LocalConfigStore,
): Promise<ProviderCredentialPersistenceResult> {
  return persistProviderCredentials(store, undefined, false);
}

function isLocalDevelopmentHost(hostname: string): boolean {
  return hostname === "localhost"
    || hostname === "127.0.0.1"
    || hostname === "[::1]"
    || /^10\./.test(hostname)
    || /^192\.168\./.test(hostname)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(hostname);
}

export function validateGatewayUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Gateway URL must be a valid ws:// or wss:// URL");
  }

  if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error("Gateway URL must use ws:// or wss://");
  }
  if (url.username || url.password) {
    throw new Error("Put the gateway token in the token field, not in the gateway URL");
  }
  if (url.search || url.hash) {
    throw new Error("Gateway URL must not contain query parameters or a fragment");
  }
  if (url.protocol === "ws:" && !isLocalDevelopmentHost(url.hostname)) {
    throw new Error("Non-local gateways must use encrypted wss://");
  }
  return url;
}

export function validateProviderCredentialTransport(
  gatewayUrl: URL,
  credentials: SessionStartCredentials | undefined,
): void {
  if (hasProviderCredentials(credentials) && gatewayUrl.protocol !== "wss:") {
    throw new Error("Provider API keys require an encrypted wss:// Helix server connection");
  }
}
