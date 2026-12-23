import { voiceRoomMarkup } from './voice-room';
import { clearDiagnostics, diagnosticsReport, previousPageExit } from "./diagnostics";
import {
  ANSWER_MODELS,
  ANSWER_LENGTHS,
  ANSWER_PROVIDER_CATALOG,
  PROVIDER_ANSWER_MODELS,
  DEFAULT_ANSWER_MODEL,
  DEFAULT_COPILOT_MODEL,
  answerLengthProfile,
  answerProviderInfo,
  cueGrounding,
  cueModelCanSearch,
  providerLimitations,
  providerModel,
  searchAvailability,
  MODE_PROFILES,
  PICKER_MODES,
  TRANSCRIPTION_CATALOG,
  SPEECH_LANGUAGES,
  TRANSCRIPTION_ACCURACIES,
  cleanSpeechLanguages,
  cleanTranscriptionAccuracy,
  cleanTranscriptionNoiseReduction,
  speechLanguageLabel,
  transcriptionDelay,
  modeProfile,
  formatMs,
  formatUsd,
  type AnswerMeta,
  type AnswerModelInfo,
  type Citation,
  type CopilotClaim,
  type HudMirror,
  type TranscriptionModelInfo,
} from "@helix/conversation-sdk";
import { feedBlocks, PARTIAL_TRANSCRIPT_ID, SAY_NEXT_TITLE, type PresentationSnapshot, type FeedItem, type FeedBlock, type CompanionTab } from "./presentation";
import { HistoryPanel, copyToClipboard, sourceLink } from "./history-panel";
import { KnowledgePanel } from "./knowledge-panel";
import { PeoplePanel } from "./people-panel";
import * as glassesHud from "./glasses-hud";
import { CUE_TAG } from "./glasses-hud";
import type { G2ConversationController } from "./controller";
import { SHORTCUT_ACTIONS, type ShortcutActionId } from "./shortcut-actions";
import { MAC_TAP_SOURCE, tapCaptureText, tapStateText, type TapConnectionMode, type TapView } from "./mac-tap";
import { parseAudioTapCode } from "@helix/conversation-sdk";
import {
  DEFAULT_TRANSCRIPTION_PROVIDER,
  TRANSCRIPTION_PROVIDERS,
  speechLanguageSettings,
  spokenLanguages,
  type PluginConfig,
  type ProviderCredentialLoadResult,
  type ProviderCredentialPersistenceResult,
  type SessionFormState,
  cuesEnabled,
} from "./config";
import { icon, mascotMarkup, modeIcon, pixelSvg, pixelText, MASCOT_FRAMES, type IconName, type MascotState } from "./pixel-art";
import { TAB_DEFINITIONS, defaultTabForHudView, shouldFollowHud, tabFromKey } from "./tabs";
import { renderNotebook } from "./notebook-panel";
import type { TodoOp, CopilotSuggestion } from "@helix/conversation-sdk";
import * as conversationSdk from "@helix/conversation-sdk";

/* v0.8 glasses mirror contract (glasses agent, src/glasses-mirror.ts). Resolved without a static
 * import so the phone UI builds before that module lands; falls back to a local text mirror. */
interface GlassesMirrorModule {
  readonly renderGlassesMirror?: (container: HTMLElement, mirror: HudMirror) => void;
  readonly tabForHudView?: (view: string) => CompanionTab | undefined;
}
const MIRROR_MODULES = import.meta.glob<GlassesMirrorModule>("./glasses-mirror.ts", { eager: true });
const MIRROR: GlassesMirrorModule = Object.values(MIRROR_MODULES)[0] ?? {};
export function tabForHud(view: string | undefined): CompanionTab | undefined {
  try { const mapped = view === undefined ? undefined : MIRROR.tabForHudView?.(view); if (mapped) return mapped; } catch { /* fall back */ }
  return defaultTabForHudView(view);
}
const FOLLOW_IDLE_MS = 8000;

/** GESTURE_HELP from glasses-hud.ts, whatever its exact shape (string, lines or {gesture, action} rows). */
export function gestureHelpLines(value: unknown = (glassesHud as unknown as Record<string, unknown>).GESTURE_HELP): string[] {
  const row = (item: unknown): string | undefined => {
    if (typeof item === "string") return item.trim() || undefined;
    if (Array.isArray(item) && item.length >= 2) return `${String(item[0])}: ${String(item[1])}`;
    if (item && typeof item === "object") {
      const record = item as Record<string, unknown>;
      const key = record.gesture ?? record.input ?? record.label ?? record.name ?? record.key;
      const action = record.action ?? record.does ?? record.description ?? record.text ?? record.value;
      if (key !== undefined && action !== undefined) return `${String(key)}: ${String(action)}`;
    }
    return undefined;
  };
  let lines: string[] = [];
  if (typeof value === "string") lines = splitOutsideParens(value).map(line => line.trim()).filter(Boolean);
  else if (Array.isArray(value)) lines = value.map(row).filter((line): line is string => Boolean(line));
  else if (value && typeof value === "object") lines = Object.entries(value as Record<string, unknown>).map(([key, action]) => `${key}: ${String(action)}`);
  return lines.length ? lines.slice(0, 12) : [
    "Press: select or ask about the last few sentences (on the blank ambient display a tap with nothing showing asks too; every ask is a billed request)",
    "Double press: open the glasses menu (whole-conversation answer is there)",
    "Swipe up/down: switch views or scroll",
    "Hold: talk, release to submit",
  ];
}

/** Splits "A: x (p · q) · B: y" on " · " or newlines, but not inside parentheses. */
function splitOutsideParens(text: string): string[] {
  const parts: string[] = [];
  let depth = 0, current = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === "(") depth++;
    if (char === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && (char === "\n" || (char === "·" && text[index - 1] === " " && text[index + 1] === " "))) { parts.push(current); current = ""; continue; }
    current += char;
  }
  parts.push(current);
  return parts;
}

export type RehearsalSpeed = 1 | 2 | 4;

/** Setup → Audio source → Mac audio tap fields. The code is held like an API key: masked, saved only with the opt-in. */
export interface TapFormState { readonly code: string; readonly mode: TapConnectionMode; readonly saveCodeOnPhone: boolean }

export interface CompanionUiActions {
  readonly onConnect: (form: SessionFormState) => Promise<void>;
  readonly onStart: () => Promise<void>;
  readonly onTogglePause: () => Promise<void>;
  readonly onDisconnect: () => Promise<void>;
  readonly onAsk: (question: string) => Promise<void>;
  /**
   * v0.16: the wearer tapped a line to say (suggestion kind "say") to mark it as said. Wire to
   * presentation.markSuggestionSaid so the glasses stop offering it; the phone strikes it out either way.
   */
  readonly onSayLine?: (id: string, text: string) => void | Promise<void>;
  readonly onAskLocal: () => Promise<void>;
  readonly onAskGlobal: () => Promise<void>;
  readonly onClearProviderKeys: () => Promise<ProviderCredentialPersistenceResult>;
  readonly onShortcut: (id: ShortcutActionId) => Promise<void>;
  readonly onAutoExplainTerms: (enabled: boolean) => Promise<void>;
  /** Debounced (~300 ms) after any setup change. API-key fields are always blank here. */
  readonly onSettingsChange?: (form: SessionFormState) => void | Promise<void>;
  /** Verify any point: an answer, summary bullet, concept or ask result. */
  readonly onVerify?: (target: string, id?: string) => void | Promise<void>;
  /** v0.8: verify a stored claim by id (controller.verifyClaim). Falls back to onVerify(text, id). */
  readonly onVerifyClaim?: (claimId: string) => void | Promise<void>;
  readonly onRehearse?: (scriptId: string, speed: RehearsalSpeed) => void | Promise<void>;
  readonly onStopRehearsal?: () => void | Promise<void>;
  /** v0.17 Mac audio tap: the pairing code (as typed), connection mode or the save opt-in changed. */
  readonly onTapSettings?: (settings: TapFormState) => void | Promise<{ readonly ok: boolean; readonly message: string } | void>;
  readonly onTapReconnect?: () => void;
  /** Notes mode: one to-do list operation from the phone (add / update / complete / remove / move). */
  readonly onTodoEdit?: (op: TodoOp) => void | Promise<unknown>;
  /** Run the copilot lane now (summary/concepts/suggestions refresh). */
  readonly onRunCopilot?: () => void | Promise<void>;
  /** Setup → Test key. Resolves to a short human-readable verdict. */
  readonly onTestKey?: (key: string, model: string) => Promise<{ readonly status: string; readonly message: string }>;
  /** Setup → Test provider key (DeepSeek, Qwen, Zhipu GLM, Moonshot Kimi): provider profile id, its key, the selected model. */
  readonly onTestProviderKey?: (provider: string, key: string, model: string) => Promise<{ readonly status: string; readonly message: string }>;
  /** Called when the wearer opens a tab that has unseen items; wire to presentation.markSeen. */
  readonly onTabSeen?: (tab: CompanionTab) => void;
  /** The wearer tapped a phone tab; the integrator moves the glasses HUD to the matching view. */
  readonly onTabSelect?: (tab: CompanionTab) => void;
  /** v0.11: the editable system prompt of a mode. `custom` = the user changed it. */
  readonly getModePrompt?: (mode: SessionFormState["conversationMode"]) => { readonly text: string; readonly custom: boolean };
  /** Save (or, with "", reset) the system prompt of a mode. */
  readonly onModePromptChange?: (mode: SessionFormState["conversationMode"], prompt: string) => void | Promise<void>;
  /** v0.18 meeting prep: the saved pack text with how many lines parsed and which did not. */
  readonly getAgendaPack?: () => { readonly text: string; readonly entries: number; readonly errors: readonly string[] };
  /** Save (or, with "", clear) the meeting prep; resolves with the parse result. */
  readonly onAgendaPackChange?: (text: string) => Promise<{ readonly entries: number; readonly errors: readonly string[]; readonly saved: boolean }>;
  /** v0.10: a mode chip (or the Setup mode select) was chosen; switches live. */
  readonly onModeChange?: (mode: SessionFormState["conversationMode"]) => void | Promise<void>;
}

export interface RehearsalScriptOption { readonly id: string; readonly title: string }

export interface CompanionUiOptions {
  readonly rehearsalScripts?: readonly RehearsalScriptOption[];
  /** Debounce for onSettingsChange. Default 300 ms. */
  readonly settingsDebounceMs?: number;
}

const CUSTOM_MODEL = "__custom__";
/** Fictional example of the meeting-prep text (Setup → Meeting prep → Insert example). */
const AGENDA_EXAMPLE = [
  "# Example (fictional licensing call)",
  "DONE | upfront | kw: upfront, signing fee | note: 사전 합의 - 우리 제안 유지 | a: Our proposal stands as we discussed.",
  "RAISE | territory | kw: territor, exclusiv | q: Is the license exclusive, and which territories does it cover? | ko: 독점 여부와 대상 지역은?",
  "RAISE | improvements | kw: improvement, ownership | q: Who owns improvements and data generated under the collaboration? | ko: 개선 발명과 데이터의 소유는?",
  "QA | q: When can you share the stability data? | a: We can share the data package next week. | ko: 안정성 자료 공유 시점",
].join("\n");
const MIRROR_OPEN_KEY = "helix.mirror.open.v1";
const CONTROLS_OPEN_KEY = "helix.controls.open.v1";
const ACTIVE = ["connected", "listening", "paused"];
const PEEK_MS = 4500;

export class CompanionUi {
  private historyPanel?: HistoryPanel;
  private knowledgePanel?: KnowledgePanel;
  private peoplePanel?: PeoplePanel;
  /** Transcript id -> paragraph element that contains it (merged transcript). */
  private readonly transcriptHosts = new Map<string, HTMLElement>();
  private lastTouchAt = Number.NEGATIVE_INFINITY;
  private lastHud?: { readonly view: string; readonly lastGesture?: string };
  private mirrorSignature = "";
  /** The mirror screen is scrolled out of view (IntersectionObserver; stays false where there is none). */
  private mirrorOffscreen = false;
  /** A frame changed while the mirror was off screen: repaint when it comes back. */
  private mirrorStale = false;
  private loadModePrompt?: () => void;
  private loadAgendaPack?: () => void;
  private controller?: G2ConversationController;
  private actions?: CompanionUiActions;
  private unsubscribeSettings?: () => void;
  private readonly memoryDefaults: Pick<PluginConfig, "useLocalMemory" | "liveWebFactCheck">;
  private readonly root: HTMLElement;
  private readonly options: CompanionUiOptions;
  private readonly sessionIdentity: Pick<
    PluginConfig,
    "endpointId" | "provider" | "model" | "promptId" | "promptVersion"
  >;
  private readonly feedElements = new Map<
    string,
    { readonly element: HTMLElement; signature: string }
  >();
  private readonly panelGate = new PanelGate();
  private activeTab: CompanionTab = "answers";
  private lastSnapshot?: PresentationSnapshot;
  /** v0.16: lines to say the wearer tapped as said on this phone (suggestion id -> when). */
  private readonly saidLines = new Map<string, string>();
  private lastPeekSeq = 0;
  private peekTimer?: ReturnType<typeof setTimeout>;
  private settingsTimer?: ReturnType<typeof setTimeout>;

  public constructor(
    root: HTMLElement,
    initial: PluginConfig,
    providerCredentials: ProviderCredentialLoadResult = {
      credentials: {},
      saveApiKeysOnPhone: false,
    },
    options: CompanionUiOptions = {},
  ) {
    this.root = root;
    this.options = options;
    this.memoryDefaults = initial;
    this.sessionIdentity = {
      endpointId: initial.endpointId,
      provider: initial.provider,
      model: initial.model,
      promptId: initial.promptId,
      promptVersion: initial.promptVersion,
    };
    this.mount();
    this.writeConfig(initial);
    this.writeProviderCredentials(providerCredentials);
    this.updateProfileSummary();
    this.updateModelNotes();
  }

  public get currentTab(): CompanionTab { return this.activeTab; }

  public bind(actions: CompanionUiActions): void {
    this.actions = actions;
    for (const tab of TAB_DEFINITIONS) {
      // User taps only (not programmatic follow-the-glasses switches): mirror the view to the glasses.
      this.button(`tab-${tab.id}`).addEventListener("click", () => { this.selectTab(tab.id); actions.onTabSelect?.(tab.id); });
    }
    this.element("tabbar").addEventListener("scroll", () => this.updateTabFade(), { passive: true });
    this.element("tabbar").addEventListener("keydown", (event) => {
      const next = tabFromKey(this.activeTab, event.key);
      if (!next) return;
      event.preventDefault();
      this.selectTab(next);
      this.button(`tab-${next}`).focus();
    });
    this.button("peek-button").addEventListener("click", () => {
      const tab = this.element("peek").dataset.tab as CompanionTab | undefined;
      this.hidePeek();
      if (tab) this.selectTab(tab);
    });
    const toggleShortcuts = () => {
      const panel = this.element("shortcut-panel"); panel.hidden = !panel.hidden;
      this.button("open-shortcuts-button").setAttribute("aria-expanded", String(!panel.hidden));
      this.button("gesture-strip").setAttribute("aria-expanded", String(!panel.hidden));
    };
    this.button("open-shortcuts-button").addEventListener("click", toggleShortcuts);
    this.button("gesture-strip").addEventListener("click", toggleShortcuts);
    for (const action of SHORTCUT_ACTIONS) this.button(`shortcut-${action.itemID}`).addEventListener("click", () => { void this.runAction(() => actions.onShortcut(action.itemID)); });
    this.input("auto-explain-terms").addEventListener("change", () => { void this.runAction(() => actions.onAutoExplainTerms(this.input("auto-explain-terms").checked)); });
    this.button("ask-local-button").addEventListener("click", () => { void this.runAction(actions.onAskLocal); });
    this.button("ask-global-button").addEventListener("click", () => { void this.runAction(actions.onAskGlobal); });
    this.button("connect-button").addEventListener("click", () => {
      void this.runAction(() => actions.onConnect(this.readForm()));
    });
    this.button("start-button").addEventListener("click", () => {
      void this.runAction(actions.onStart);
    });
    this.button("pause-button").addEventListener("click", () => {
      void this.runAction(actions.onTogglePause);
    });
    this.button("disconnect-button").addEventListener("click", () => {
      void this.runAction(actions.onDisconnect);
    });
    this.button("clear-provider-keys").addEventListener("click", () => {
      void actions.onClearProviderKeys().then((result) => {
        this.setProviderKeyNotice(result.message, !result.ok);
        if (result.ok) this.clearProviderKeys();
      }).catch(() => {
        this.setProviderKeyNotice("Saved API keys could not be cleared. They may remain on this phone.", true);
      });
    });
    // v0.11: Connect / Listen / Pause / Stop fold away to save space; the choice is remembered.
    const setControlsOpen = (open: boolean) => {
      this.root.querySelector<HTMLElement>(".hud")!.dataset.controls = open ? "open" : "closed";
      this.button("controls-toggle").setAttribute("aria-expanded", String(open));
    };
    try { if (globalThis.localStorage?.getItem(CONTROLS_OPEN_KEY) === "false") setControlsOpen(false); } catch { /* storage unavailable */ }
    this.button("controls-toggle").addEventListener("click", () => {
      const open = this.root.querySelector<HTMLElement>(".hud")!.dataset.controls === "closed";
      setControlsOpen(open);
      try { globalThis.localStorage?.setItem(CONTROLS_OPEN_KEY, String(open)); } catch { /* storage unavailable */ }
    });
    // v0.11: per-mode system prompt editor (Setup → How Helix should help).
    const promptMode = () => this.select("conversation-mode").value as SessionFormState["conversationMode"];
    this.loadModePrompt = () => {
      const current = actions.getModePrompt?.(promptMode());
      if (!current) return;
      this.textarea("mode-prompt").value = current.text;
      this.element("mode-prompt-status").textContent = current.custom ? `Your prompt for ${modeProfile(promptMode()).label}.` : `Built-in prompt for ${modeProfile(promptMode()).label}. Edit and save to change how Helix answers in this mode.`;
      this.button("mode-prompt-reset").disabled = !current.custom;
    };
    const savePrompt = (text: string) => void Promise.resolve(actions.onModePromptChange?.(promptMode(), text)).then(() => this.loadModePrompt?.(), () => { this.element("mode-prompt-status").textContent = "The prompt could not be saved."; });
    this.button("mode-prompt-save").addEventListener("click", () => savePrompt(this.textarea("mode-prompt").value));
    this.button("mode-prompt-reset").addEventListener("click", () => savePrompt(""));
    this.loadModePrompt();
    // v0.18 meeting prep editor
    const showAgenda = (result: { entries: number; errors: readonly string[]; saved: boolean }) => {
      if (!result.saved) { this.element("agenda-pack-status").textContent = `Not saved. ${result.errors.join(" ")}`; return; }
      const note = result.errors.length ? ` ${result.errors.length} line(s) not used: ${result.errors.slice(0, 2).join("; ")}` : "";
      this.element("agenda-pack-status").textContent = `${result.entries} item(s) saved. Applies from the next connection.${note}`;
    };
    // Read again after the controller has loaded the saved settings (bind runs before that), so the field never looks empty while a prep is active.
    this.loadAgendaPack = () => {
      const saved = actions.getAgendaPack?.();
      if (!saved) return;
      this.textarea("agenda-pack").value = saved.text;
      if (saved.text) this.element("agenda-pack-status").textContent = `${saved.entries} item(s) saved from earlier. Applies from the next connection. Clear it before a meeting that should not use it.`;
    };
    this.loadAgendaPack();
    const saveAgenda = (text: string) => void Promise.resolve(actions.onAgendaPackChange?.(text)).then(result => { if (result) showAgenda(result); }, () => { this.element("agenda-pack-status").textContent = "The prep could not be saved."; });
    this.button("agenda-pack-save").addEventListener("click", () => saveAgenda(this.textarea("agenda-pack").value));
    this.button("agenda-pack-clear").addEventListener("click", () => { this.textarea("agenda-pack").value = ""; saveAgenda(""); });
    this.button("agenda-pack-example").addEventListener("click", () => {
      this.textarea("agenda-pack").value = AGENDA_EXAMPLE;
      this.element("agenda-pack-status").textContent = "Example inserted (fictional). Edit it, then Save prep.";
    });
    // v0.10 mode chips: switch live; the controller applies the presets and echoes the config back.
    this.element("modebar").addEventListener("click", event => {
      const chip = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>("[data-mode]");
      if (!chip?.dataset.mode) return;
      this.showMode(chip.dataset.mode);
      void Promise.resolve(actions.onModeChange?.(chip.dataset.mode as SessionFormState["conversationMode"])).catch(() => undefined);
    });
    const configuration = this.element("configuration-panel");
    const onSetupChange = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.id === "conversation-mode" && actions.onModeChange) {
        const mode = this.select("conversation-mode").value as SessionFormState["conversationMode"];
        this.showMode(mode);
        void Promise.resolve(actions.onModeChange(mode)).catch(() => undefined);
        return; // the controller saves the mode with its presets
      }
      if (target?.id === "answer-provider") this.syncProviderModels();
      if (target?.id === "answer-model") this.syncCustomModel(true);
      this.updateProfileSummary();
      this.updateModelNotes();
      if (target?.closest("[data-no-persist]")) return;
      this.scheduleSettingsSave();
    };
    configuration.addEventListener("change", onSetupChange);
    configuration.addEventListener("input", (event) => {
      const target = event.target as HTMLElement | null;
      if (target instanceof HTMLInputElement && target.type === "checkbox") return; // handled by change
      if (target instanceof HTMLSelectElement) return;
      onSetupChange(event);
    });
    this.button("run-copilot-button").addEventListener("click", () => { void this.runAction(async () => { await actions.onRunCopilot?.(); }); });
    const testKey = async () => {
      const key = this.input("openai-api-key").value.trim();
      const status = this.element("key-test-status");
      if (!key) { status.dataset.state = "error"; status.textContent = "Enter an OpenAI API key first."; return; }
      if (!actions.onTestKey) return;
      const button = this.button("test-openai-key");
      button.disabled = true; status.dataset.state = "testing"; status.textContent = "Testing key…";
      try {
        const result = await actions.onTestKey(key, this.readSettings().model);
        status.dataset.state = result.status === "ok" ? "ok" : "error"; status.textContent = result.message;
      } catch (error) {
        status.dataset.state = "error"; status.textContent = error instanceof Error ? error.message : String(error);
      } finally { button.disabled = false; }
    };
    this.button("test-openai-key").addEventListener("click", () => { void testKey(); });
    const testProviderKey = async () => {
      const provider = answerProviderInfo(this.select("answer-provider").value), status = this.element("provider-key-test-status");
      if (!provider || provider.api === "openai") { status.dataset.state = "error"; status.textContent = "Pick Claude, DeepSeek, Qwen, Zhipu GLM or Moonshot Kimi under Models → Answer provider, then test its key here."; return; }
      const key = this.input(`${provider.credential}-api-key`).value.trim();
      if (!key) { status.dataset.state = "error"; status.textContent = `Enter a ${provider.label} API key first.`; return; }
      if (!actions.onTestProviderKey) return;
      const button = this.button("test-provider-key");
      button.disabled = true; status.dataset.state = "testing"; status.textContent = `Testing ${provider.label} key…`;
      try {
        const result = await actions.onTestProviderKey(provider.id, key, this.readSettings().model);
        status.dataset.state = result.status === "ok" ? "ok" : "error"; status.textContent = result.message;
      } catch (error) {
        status.dataset.state = "error"; status.textContent = error instanceof Error ? error.message : String(error);
      } finally { button.disabled = false; }
    };
    this.button("test-provider-key").addEventListener("click", () => { void testProviderKey(); });
    const showDiagnostics = () => { const log = this.element("diagnostics-log"); log.hidden = false; log.textContent = diagnosticsReport(); };
    // v0.9.1: say at a glance whether the phone killed the previous page (iOS memory pressure).
    const lastExit = previousPageExit(), exitNote = this.root.querySelector<HTMLElement>("#diagnostics-last-exit");
    if (exitNote && lastExit) { exitNote.hidden = false; exitNote.textContent = `Last run: ${lastExit}`; exitNote.classList.toggle("is-warning", lastExit.startsWith("ended unexpectedly")); }
    this.button("diagnostics-refresh").addEventListener("click", showDiagnostics);
    this.button("diagnostics-copy").addEventListener("click", () => { showDiagnostics(); void this.copyText(diagnosticsReport(), this.button("diagnostics-copy")); });
    this.button("diagnostics-clear").addEventListener("click", () => { clearDiagnostics(); showDiagnostics(); });
    // v0.17 Mac audio tap: the code is checked as it is typed (length, characters, checksum) before anything connects.
    const tapChanged = () => {
      this.showTapCodeCheck();
      void Promise.resolve(actions.onTapSettings?.(this.readTapForm())).then(result => {
        if (result && !result.ok) { const status = this.element("tap-code-status"); status.dataset.state = "error"; status.textContent = result.message; }
      }).catch(() => undefined);
    };
    this.input("tap-code").addEventListener("input", tapChanged);
    this.select("tap-mode").addEventListener("change", tapChanged);
    this.input("tap-save-code").addEventListener("change", tapChanged);
    this.select("mic-source").addEventListener("change", () => this.showTapPanel());
    this.button("tap-reconnect").addEventListener("click", () => actions.onTapReconnect?.());
    this.input("openai-api-key").addEventListener("change", () => { void testKey(); });
    this.button("rehearse-play").addEventListener("click", () => {
      const scriptId = this.select("rehearsal-script").value;
      const speed = Number.parseInt(this.select("rehearsal-speed").value, 10) as RehearsalSpeed;
      if (!scriptId) return;
      void this.runAction(async () => { await actions.onRehearse?.(scriptId, speed); });
    });
    this.button("rehearse-stop").addEventListener("click", () => { void this.runAction(async () => { await actions.onStopRehearsal?.(); }); });
    this.button("empty-setup-shortcut").addEventListener("click", () => this.openKeys());
    // Mirror-follow: any touch on the phone pauses following the glasses for 8 s.
    const touched = () => { this.lastTouchAt = Date.now(); };
    for (const type of ["pointerdown", "keydown", "wheel", "touchstart"] as const) this.root.addEventListener(type, touched, { passive: true, capture: true });
    // v0.10: the glasses display is shown on the phone by default; collapsing it is remembered.
    const setMirrorOpen = (open: boolean) => {
      this.element("mirror").dataset.open = String(open);
      this.button("mirror-toggle").setAttribute("aria-expanded", String(open));
      this.mirrorSignature = "";
      if (this.lastSnapshot) this.renderMirror(this.lastSnapshot);
    };
    try { if (globalThis.localStorage?.getItem(MIRROR_OPEN_KEY) === "false") setMirrorOpen(false); } catch { /* storage unavailable */ }
    // The page is one scroller: while the mirror is scrolled away its screen is not rebuilt.
    if (typeof IntersectionObserver === "function") {
      new IntersectionObserver(entries => {
        const entry = entries[entries.length - 1];
        if (!entry) return;
        this.mirrorOffscreen = !entry.isIntersecting;
        if (!entry.isIntersecting || !this.mirrorStale) return;
        this.mirrorStale = false;
        this.mirrorSignature = "";
        if (this.lastSnapshot) this.renderMirror(this.lastSnapshot);
      }).observe(this.element("mirror-screen"));
    }
    this.button("mirror-toggle").addEventListener("click", () => {
      const open = this.element("mirror").dataset.open !== "true";
      setMirrorOpen(open);
      try { globalThis.localStorage?.setItem(MIRROR_OPEN_KEY, String(open)); } catch { /* storage unavailable */ }
    });
    // Long-press (550 ms) on a suggestion (a question to ask or a line to say) copies it instead of acting on it.
    let pressTimer: ReturnType<typeof setTimeout> | undefined;
    let suppressClick: HTMLElement | undefined;
    this.root.addEventListener("pointerdown", (event) => {
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-longpress='copy']");
      if (!target) return;
      if (pressTimer) clearTimeout(pressTimer);
      pressTimer = setTimeout(() => { pressTimer = undefined; suppressClick = target; void this.copyText(target.dataset.target ?? "", target); }, 550);
    });
    for (const type of ["pointerup", "pointercancel", "pointerleave"] as const) {
      this.root.addEventListener(type, () => { if (pressTimer) { clearTimeout(pressTimer); pressTimer = undefined; } });
    }
    this.root.addEventListener("contextmenu", (event) => {
      if ((event.target as HTMLElement | null)?.closest("[data-longpress='copy']")) event.preventDefault();
    });
    // Delegated actions inside rendered lists.
    this.root.addEventListener("click", (event) => {
      const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-action]");
      if (!target || !this.root.contains(target)) return;
      if (suppressClick === target) { suppressClick = undefined; event.preventDefault(); return; }
      const { action, target: text = "", id } = target.dataset;
      if (action === "verify") {
        target.dataset.state = "sent";
        target.setAttribute("aria-label", "Verification requested");
        void this.runAction(async () => { await actions.onVerify?.(text, id); });
      } else if (action === "ask") {
        void this.runAction(() => actions.onAsk(text));
        this.selectTab("answers");
      } else if (action === "said" && id) {
        // v0.16: a line to say is marked as said. Nothing is asked of Helix and the tab stays.
        this.saidLines.set(id, new Date().toISOString());
        if (this.saidLines.size > 200) this.saidLines.delete(this.saidLines.keys().next().value!);
        if (actions.onSayLine) void this.runAction(async () => { await actions.onSayLine?.(id, text); });
        if (this.lastSnapshot) this.render(this.lastSnapshot);
      } else if (action === "verify-claim" && id) {
        target.dataset.state = "sent";
        target.setAttribute("aria-label", "Verification requested");
        void this.runAction(async () => { if (actions.onVerifyClaim) await actions.onVerifyClaim(id); else await actions.onVerify?.(text, id); });
      } else if (action === "copy") {
        void this.copyText(text, target);
      } else if ((action === "goto-transcript" || action === "goto-feed") && id) {
        this.selectTab("answers");
        const live = this.feedNode(id);
        if (live) { live.tabIndex = -1; live.focus({ preventScroll: true }); live.scrollIntoView?.({ block: "nearest" }); }
      }
    });
    this.form("question-form").addEventListener("submit", (event) => {
      event.preventDefault();
      const input = this.input("manual-question");
      const question = input.value.trim();
      if (!question) return;
      void this.runAction(async () => {
        await actions.onAsk(question);
        input.value = "";
      });
    });
  }

  /** Refreshes the Meeting prep field from the controller (call once the saved settings are loaded). */
  public refreshAgendaPack(): void { this.loadAgendaPack?.(); }

  public attachHistory(controller: G2ConversationController): void {
    this.controller = controller;
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = controller.subscribeHistory(state => {
      this.input("auto-explain-terms").checked = state.autoExplainTerms;
      this.element("explanation-settings-status").textContent = state.settingsError ?? "";
    });
    this.historyPanel?.dispose();
    this.historyPanel = new HistoryPanel(this.element("history-mount"), controller, {
      onAsk: question => this.actions?.onAsk(question) ?? Promise.resolve(),
      omiKey: () => this.input("omi-api-key").value,
      openaiKey: () => this.input("openai-api-key").value,
      onShowPeople: name => { this.selectTab("people"); this.peoplePanel?.focusPerson(name); },
    });
    this.knowledgePanel?.dispose();
    this.knowledgePanel = new KnowledgePanel(this.element("knowledge-mount"), controller, {
      omiKey: () => this.input("omi-api-key").value,
      openaiKey: () => this.input("openai-api-key").value,
      openSession: id => { this.selectTab("history"); this.historyPanel?.open(id); },
    });
    this.peoplePanel?.dispose();
    this.peoplePanel = new PeoplePanel(this.element("people-mount"), controller, {
      ask: question => { this.selectTab("answers"); void this.runAction(() => this.actions?.onAsk(question) ?? Promise.resolve()); },
      openSession: id => { this.selectTab("history"); this.historyPanel?.open(id); },
    });
    if (this.lastSnapshot) this.peoplePanel.renderLive(this.lastSnapshot);
  }
  public dispose(): void {
    this.historyPanel?.dispose(); this.knowledgePanel?.dispose(); this.peoplePanel?.dispose(); this.unsubscribeSettings?.();
    if (this.peekTimer) clearTimeout(this.peekTimer);
    if (this.settingsTimer) clearTimeout(this.settingsTimer);
  }

  /** Switch the visible panel (role=tab semantics). */
  /**
   * The page scroller. v0.13: the document itself (v0.11.5 scrolled the 100dvh shell, a second
   * scroller nested in the document); every tab, the header and the tab bar move as one page.
   */
  private scroller(): HTMLElement | null {
    const doc = this.root.ownerDocument;
    return (doc?.scrollingElement as HTMLElement | null) ?? doc?.documentElement ?? null;
  }
  /**
   * Tabs share one scroller: a newly shown panel starts at its top when the page was scrolled into the
   * previous one (the header stays where it is otherwise); Answers returns to the newest message.
   */
  private alignPanel(tab: CompanionTab, previous: CompanionTab): void {
    const scroller = this.scroller(), bar = this.root.querySelector<HTMLElement>("#tabbar-wrap"), panels = this.root.querySelector<HTMLElement>(".panels");
    if (!scroller || !bar || !panels || tab === previous) return;
    this.tabBarHeight(bar);
    // Where the page is scrolled exactly far enough for the tab bar to stick: the panels' own (never
    // sticky) top edge, minus what stays pinned above them. The bar's own offset is useless once it sticks.
    const top = panelScrollTop({ scrollTop: scroller.scrollTop, panelsTop: panels.getBoundingClientRect().top, pinnedBottom: bar.getBoundingClientRect().bottom });
    if (top !== undefined) scroller.scrollTop = top;
    if (tab === "answers" && this.lastSnapshot?.feed.length) { // back to the newest message
      const delta = feedFollowDelta(this.feedEdges(this.element("conversation-feed")));
      if (delta > 0 && Number.isFinite(delta)) scroller.scrollTop += delta;
    }
  }
  private tabBarHeight(bar: HTMLElement): void {
    const height = bar.offsetHeight;
    if (height) this.root.querySelector<HTMLElement>(".shell")?.style.setProperty("--tabbar-h", `${height}px`);
  }

  public selectTab(tab: CompanionTab): void {
    const previousTab = this.activeTab;
    this.activeTab = tab;
    for (const definition of TAB_DEFINITIONS) {
      const selected = definition.id === tab;
      const button = this.button(`tab-${definition.id}`);
      button.setAttribute("aria-selected", String(selected));
      button.tabIndex = selected ? 0 : -1;
      this.element(`panel-${definition.id}`).hidden = !selected;
    }
    this.root.querySelector<HTMLElement>(".shell")?.setAttribute("data-tab", tab);
    // A copilot panel is not built while hidden: bring it up to date before it is measured.
    if (this.lastSnapshot && this.panelGate.isStale(tab)) this.renderCopilotPanel(tab, this.lastSnapshot);
    this.alignPanel(tab, previousTab);
    this.revealTab(tab);
    if (tab === "history") this.historyPanel?.refresh();
    if (tab === "knowledge") this.knowledgePanel?.refresh();
    if (tab === "people") this.peoplePanel?.refresh();
    if (this.element("peek").dataset.tab === tab) this.hidePeek();
    if (this.lastSnapshot) this.renderBadges(this.lastSnapshot);
  }

  /** Keeps the selected tab visible in the scrollable tab bar; hides the edge fade at the end. */
  private revealTab(tab: CompanionTab): void {
    const bar = this.element("tabbar"), button = this.button(`tab-${tab}`);
    if (bar.scrollWidth > bar.clientWidth) {
      const left = button.offsetLeft, right = left + button.offsetWidth;
      if (left < bar.scrollLeft) bar.scrollLeft = Math.max(0, left - 24);
      else if (right > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = right - bar.clientWidth + 24;
    }
    this.updateTabFade();
  }
  private updateTabFade(): void {
    const bar = this.element("tabbar");
    this.element("tabbar-wrap").dataset.end = String(bar.scrollLeft + bar.clientWidth >= bar.scrollWidth - 2);
  }

  /** Integrator hook: reflect rehearsal playback in the controls. */
  public setRehearsalState(state: { readonly playing: boolean; readonly label?: string }): void {
    this.button("rehearse-play").disabled = state.playing;
    this.button("rehearse-stop").disabled = !state.playing;
    this.element("rehearsal-status").textContent = state.label ?? (state.playing ? "Rehearsal playing" : "");
    this.root.querySelector(".shell")?.classList.toggle("is-rehearsing", state.playing);
  }

  public render(input: PresentationSnapshot): void {
    const snapshot = withSaidLines(withSnapshotDefaults(input), this.saidLines);
    this.lastSnapshot = snapshot;
    const status = this.element("session-status");
    status.textContent = snapshot.status;
    status.className = `status status-${snapshot.status}`;
    this.element("session-status-detail").textContent = this.tapSelected ? tapStatusDetail(snapshot.status, snapshot.error) : statusDetail(snapshot.status, snapshot.error);

    const connected = ACTIVE.includes(snapshot.status);
    const connecting = ["connecting", "authorizing"].includes(snapshot.status);
    const listening = snapshot.status === "listening";
    this.button("connect-button").disabled = connected || connecting || snapshot.status === "exited";
    this.button("start-button").disabled = !connected || listening;
    this.button("pause-button").disabled = !connected || snapshot.status === "connected";
    setButtonLabel(this.button("pause-button"), snapshot.status === "paused" ? "Resume" : "Pause");
    this.button("disconnect-button").disabled = !connected && !connecting;
    this.input("manual-question").disabled = !connected;
    this.button("ask-button").disabled = !connected;
    this.button("ask-local-button").disabled = !connected;
    this.button("ask-global-button").disabled = !connected;

    if (snapshot.glasses.mode) this.showMode(snapshot.glasses.mode);
    const glasses = this.element("glasses-state");
    glasses.className = `chip glasses-state glasses-state-${snapshot.status}`;
    const glassesValue = glasses.querySelector<HTMLElement>("strong");
    if (glassesValue) glassesValue.textContent = glassesDetail(snapshot.status);

    this.renderHud(snapshot);
    this.renderMirror(snapshot);
    this.renderFeed(snapshot, connected, connecting);
    for (const tab of COPILOT_PANELS) this.renderCopilotPanel(tab, snapshot);
    this.peoplePanel?.renderLive(snapshot);
    this.followGlasses(snapshot);
    this.renderBadges(snapshot);
    this.renderPeek(snapshot);
  }

  /* ---------------------------------------------------- glasses mirror */

  private renderMirror(snapshot: PresentationSnapshot): void {
    const hud = snapshotHud(snapshot);
    const strip = this.element("mirror");
    const stripWasHidden = strip.hidden;
    strip.hidden = !hud;
    if (!hud) return;
    const open = strip.dataset.open === "true";
    const signature = JSON.stringify([open, hud.view, hud.header, hud.title, hud.status, hud.images, hud.body, hud.caption, hud.menuOpen, hud.selection]);
    if (signature === this.mirrorSignature) return;
    this.mirrorSignature = signature;
    const view = hud.menuOpen ? "MENU" : (hud.view || "live").toUpperCase();
    this.element("mirror-view").textContent = view;
    const firstBody = hud.body.split("\n").map(line => line.replace(/^▶\s*/u, "").trim()).find(Boolean);
    this.element("mirror-line").textContent = oneLine(firstBody || hud.caption || hud.header || "");
    const screen = this.element("mirror-screen");
    const wasHidden = stripWasHidden || screen.hidden;
    screen.hidden = !open;
    if (!open) return;
    this.mirrorStale = !shouldPaintMirror({ offscreen: this.mirrorOffscreen, wasHidden, painted: screen.childElementCount > 0 });
    if (this.mirrorStale) return;
    if (MIRROR.renderGlassesMirror) {
      try { MIRROR.renderGlassesMirror(screen, hud); return; } catch { /* fall back to the text mirror */ }
    }
    const header = el("p", "mirror-header", hud.header);
    const body = el("p", "mirror-body");
    hud.body.split("\n").slice(0, 7).forEach((line, index) => {
      const row = el("span", `mirror-row${hud.selection === index ? " is-selected" : ""}`, line || " ");
      body.append(row);
    });
    const caption = el("p", "mirror-caption", hud.caption);
    screen.replaceChildren(header, body, ...(hud.caption ? [caption] : []));
  }

  /** Follow ring/temple operations: switch tab when a glasses gesture changed the HUD and the phone is idle. */
  private followGlasses(snapshot: PresentationSnapshot): void {
    const hud = snapshotHud(snapshot);
    if (!hud) return;
    const target = tabForHud(hud.view);
    const follow = shouldFollowHud({ hud, ...(this.lastHud ? { previous: this.lastHud } : {}), lastTouchAt: this.lastTouchAt,
      now: Date.now(), currentTab: this.activeTab, target, idleMs: FOLLOW_IDLE_MS });
    this.lastHud = { view: hud.view, ...(hud.lastGesture ? { lastGesture: hud.lastGesture } : {}) };
    if (follow && target) this.selectTab(target);
  }

  private feedNode(id: string): HTMLElement | undefined {
    return this.feedElements.get(id)?.element
      ?? this.transcriptHosts.get(id)?.querySelector<HTMLElement>(`[data-transcript-id="${cssEscape(id)}"]`)
      ?? this.transcriptHosts.get(id);
  }

  private async copyText(text: string, target?: HTMLElement): Promise<boolean> {
    const ok = await copyToClipboard(text);
    if (target) {
      target.dataset.copied = ok ? "true" : "false";
      setTimeout(() => { delete target.dataset.copied; }, 1600);
    }
    this.element("copy-status").textContent = ok ? "Copied" : "Copy blocked: long-press the text to select it";
    return ok;
  }

  public clearToken(): void {
    // Compatibility hook: phone-only sessions have no Helix access token.
  }

  public clearProviderKeys(preserveImportKey = false): void {
    for (const id of ["openai-api-key", "deepgram-api-key", "soniox-api-key", "omi-api-key", "deepseek-api-key", "dashscope-api-key", "zhipu-api-key", "moonshot-api-key", "anthropic-api-key"]) {
      if (preserveImportKey && id === "omi-api-key") continue;
      this.input(id).value = "";
    }
    this.input("save-api-keys").checked = false;
  }

  public setProviderKeyNotice(message: string, warning = false): void {
    const notice = this.element("provider-key-status");
    notice.textContent = message;
    notice.className = `field-note provider-key-status${warning ? " is-warning" : ""}`;
  }

  // ---- v0.17 Mac audio tap ----
  public readTapForm(): TapFormState {
    return { code: this.input("tap-code").value, mode: this.select("tap-mode").value as TapConnectionMode, saveCodeOnPhone: this.input("tap-save-code").checked };
  }
  public writeTapForm(state: TapFormState): void {
    this.input("tap-code").value = state.code;
    this.select("tap-mode").value = state.mode;
    this.input("tap-save-code").checked = state.saveCodeOnPhone;
    this.showTapCodeCheck(); this.showTapPanel();
  }
  /** "Clear saved API keys" also forgets the saved pairing code; the typed one stays for this run. */
  public clearTapCodeSaving(): void { this.input("tap-save-code").checked = false; }
  /** Live connection state, the Mac's capture state, and which source the status line names. */
  public setTapView(view: TapView & { selected: boolean; listening: boolean }): void {
    this.tapSelected = view.selected;
    const state = tapStateText(view, view.listening), line = this.element("tap-state");
    line.dataset.state = state.tone; line.textContent = state.text;
    const capture = view.state === "streaming" && !view.paused ? tapCaptureText(view.capture) : undefined, captureLine = this.element("tap-capture");
    captureLine.hidden = !capture; captureLine.textContent = capture ?? "";
    captureLine.classList.toggle("is-warning", view.capture?.systemAudio === "unavailable" || view.capture?.microphone === "unavailable");
    this.button("tap-reconnect").disabled = !view.listening || !view.codeOk;
    this.showTapPanel();
    if (this.lastSnapshot) this.element("session-status-detail").textContent = view.selected ? tapStatusDetail(this.lastSnapshot.status, this.lastSnapshot.error) : statusDetail(this.lastSnapshot.status, this.lastSnapshot.error);
  }
  private tapSelected = false;
  private showTapPanel(): void { this.element("tap-panel").hidden = this.select("mic-source").value !== MAC_TAP_SOURCE; }
  private showTapCodeCheck(): void {
    const typed = this.input("tap-code").value.trim(), status = this.element("tap-code-status");
    if (!typed) { status.dataset.state = "idle"; status.textContent = ""; return; }
    const parsed = parseAudioTapCode(typed);
    status.dataset.state = parsed.ok ? "ok" : "error";
    status.textContent = parsed.ok ? "The code checks out." : parsed.message;
  }
  // ---- end Mac audio tap ----

  public readForm(): SessionFormState {
    return {
      gatewayUrl: "",
      accessToken: "",
      openaiApiKey: this.input("openai-api-key").value,
      deepgramApiKey: this.input("deepgram-api-key").value,
      sonioxApiKey: this.input("soniox-api-key").value,
      omiApiKey: this.input("omi-api-key").value,
      saveApiKeysOnPhone: this.input("save-api-keys").checked,
      deepseekApiKey: this.input("deepseek-api-key").value,
      dashscopeApiKey: this.input("dashscope-api-key").value,
      zhipuApiKey: this.input("zhipu-api-key").value,
      moonshotApiKey: this.input("moonshot-api-key").value,
      anthropicApiKey: this.input("anthropic-api-key").value,
      answerLength: this.select("answer-length").value as NonNullable<SessionFormState["answerLength"]>,
      newsSearch: this.input("news-search").checked,
      ...this.sessionIdentity,
      model: this.selectedAnswerModel(),
      instructions: this.textarea("instructions").value.trim(),
      // v0.16.1: the ticked spoken languages (none ticked = no language hint) and the recognition options.
      ...speechLanguageSettings(this.checkedSpeechLanguages()),
      speechAccuracy: cleanTranscriptionAccuracy(this.select("speech-accuracy").value),
      speechNoiseReduction: cleanTranscriptionNoiseReduction(this.select("speech-noise").value),
      speechKeywords: this.input("speech-keywords").checked,
      speechSilenceGate: this.input("speech-silence-gate").checked,
      maxResponseSentences: Number.parseInt(this.input("sentence-limit").value, 10),
      conversationMode: this.select("conversation-mode").value as SessionFormState["conversationMode"],
      responseStrategy: this.select("response-strategy").value as SessionFormState["responseStrategy"],
      transcriptionProvider: this.select("transcription-provider").value as SessionFormState["transcriptionProvider"],
      answerProvider: this.select("answer-provider").value as SessionFormState["answerProvider"],
      autoQuestion: this.input("auto-question").checked,
      autoAnswer: this.input("auto-answer").checked,
      autoNotes: this.input("auto-notes").checked,
      readOmiContext: false,
      syncOmiNotes: false,
      useLocalMemory: this.root.querySelector<HTMLInputElement>("#use-local-memory")?.checked ?? this.memoryDefaults.useLocalMemory,
      liveWebFactCheck: this.root.querySelector<HTMLInputElement>("#live-web-fact-check")?.checked ?? this.memoryDefaults.liveWebFactCheck,
      autoExplainTerms: this.input("auto-explain-terms").checked,
      copilotModel: this.select("copilot-model").value || modelForProvider(this.select("answer-provider").value, undefined, "copilot"),
      copilotSummarize: this.input("copilot-summarize").checked,
      copilotConcepts: this.input("copilot-concepts").checked,
      copilotConflicts: this.input("copilot-conflicts").checked,
      copilotSuggestions: this.input("copilot-suggestions").checked,
      copilotImplicitAsks: this.input("copilot-implicit-asks").checked,
      copilotWebGrounding: this.input("copilot-web-grounding").checked,
      copilotClaims: this.input("copilot-claims").checked,
      copilotPeople: this.input("copilot-people").checked,
      copilotCues: this.input("copilot-cues").checked,
      cueModel: this.select("cue-model").value || modelForProvider(this.select("answer-provider").value, undefined, "answer"),
    };
  }

  /** The settings-persistence payload: identical to readForm but never carries keys. */
  public readSettings(): SessionFormState {
    return { ...this.readForm(), openaiApiKey: "", deepgramApiKey: "", sonioxApiKey: "", omiApiKey: "", deepseekApiKey: "", dashscopeApiKey: "", zhipuApiKey: "", moonshotApiKey: "", anthropicApiKey: "", accessToken: "" };
  }

  private scheduleSettingsSave(): void {
    if (!this.actions?.onSettingsChange) return;
    if (this.settingsTimer) clearTimeout(this.settingsTimer);
    this.settingsTimer = setTimeout(() => {
      this.settingsTimer = undefined;
      const save = this.actions?.onSettingsChange;
      if (!save) return;
      void Promise.resolve().then(() => save(this.readSettings())).catch(() => {
        this.setSettingsNotice("Settings could not be saved on this phone. They apply to this session only.", true);
      });
      this.setSettingsNotice("Saved on this phone");
    }, this.options.settingsDebounceMs ?? 300);
  }

  private setSettingsNotice(message: string, warning = false): void {
    const notice = this.element("settings-save-status");
    notice.textContent = message;
    notice.classList.toggle("is-warning", warning);
  }

  private mount(): void {
    this.root.innerHTML = companionMarkup(this.options.rehearsalScripts ?? []);
  }

  /** Marks catalog models the key's project cannot call, and reflects a fallback selection. */
  public setModelAccess(accessible: readonly string[], selected?: { readonly model: string; readonly copilotModel: string }): void {
    // The OpenAI model list says nothing about another provider's models.
    if ((this.select("answer-model").dataset.family ?? "openai") !== "openai") return;
    const ids = new Set(accessible);
    for (const id of ["answer-model", "copilot-model", "cue-model"]) {
      for (const option of this.select(id).options) {
        if (!option.value || option.value === CUSTOM_MODEL) continue;
        const base = option.dataset.label ?? option.textContent ?? option.value;
        option.dataset.label = base;
        const blocked = !ids.has(option.value);
        option.disabled = blocked;
        option.textContent = blocked ? `${base} · no access` : base;
      }
    }
    if (selected) {
      if (ANSWER_MODELS.some(model => model.id === selected.model)) this.select("answer-model").value = selected.model;
      this.select("copilot-model").value = selected.copilotModel;
      this.updateModelNotes();
    }
  }

  /** v0.10: highlight the active mode chip and show its one-liner. */
  public showMode(mode: string | undefined): void {
    const profile = modeProfile(mode);
    const bar = this.root.querySelector<HTMLElement>("#modebar");
    if (!bar || bar.dataset.mode === profile.id) return;
    bar.dataset.mode = profile.id;
    for (const chip of bar.querySelectorAll<HTMLButtonElement>("[data-mode]")) chip.setAttribute("aria-pressed", String(chip.dataset.mode === profile.id));
    const blurb = this.root.querySelector<HTMLElement>("#mode-blurb");
    if (blurb) blurb.textContent = profile.blurb;
    const select = this.root.querySelector<HTMLSelectElement>("#conversation-mode");
    if (select && select.value !== profile.id && [...select.options].some(option => option.value === profile.id)) select.value = profile.id;
    this.loadModePrompt?.();
    bar.querySelector<HTMLElement>(`[data-mode="${profile.id}"]`)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  /** v0.10: after a live mode switch, re-read the mode's presets into Setup (no save is triggered). */
  public applyModeConfig(config: PluginConfig): void {
    this.writeConfig(config);
    this.showMode(config.conversationMode);
    this.updateProfileSummary();
  }

  private writeConfig(config: PluginConfig): void {
    this.input("auto-explain-terms").checked = config.autoExplainTerms;
    // Provider first: it decides which models the two pickers offer.
    this.select("answer-provider").value = config.answerProvider;
    if (this.select("answer-provider").value !== config.answerProvider) this.select("answer-provider").value = "openai-responses";
    this.syncProviderModels(config.model, config.copilotModel, config.cueModel);
    this.select("answer-length").value = answerLengthProfile(config.answerLength).id;
    this.input("news-search").checked = config.newsSearch !== false;
    this.textarea("instructions").value = config.instructions;
    const spoken = spokenLanguages(config);
    // A language kept from an older setting that the list does not offer gets its own switch, so it is not lost.
    const list = this.element("speech-languages");
    for (const tag of spoken) if (!this.speechLanguageInput(tag)) list.insertAdjacentHTML("beforeend", speechLanguageToggle(tag));
    for (const input of list.querySelectorAll<HTMLInputElement>("input[data-speech-language]")) input.checked = spoken.includes(input.dataset.speechLanguage ?? "");
    this.select("speech-accuracy").value = cleanTranscriptionAccuracy(config.speechAccuracy);
    this.select("speech-noise").value = cleanTranscriptionNoiseReduction(config.speechNoiseReduction);
    this.input("speech-keywords").checked = config.speechKeywords !== false;
    this.input("speech-silence-gate").checked = config.speechSilenceGate !== false;
    this.input("sentence-limit").value = String(config.maxResponseSentences);
    // The saved mode is shown as itself whenever the picker offers it (Candidate is `interviewee`);
    // only an id with no option (the legacy `office-discussion` name of Meeting) falls back to Meeting.
    const modeSelect = this.select("conversation-mode"), savedMode = modeProfile(config.conversationMode).id;
    modeSelect.value = [...modeSelect.options].some(option => option.value === savedMode) ? savedMode : "general";
    this.showMode(config.conversationMode);
    this.select("response-strategy").value = config.responseStrategy;
    this.select("transcription-provider").value = config.transcriptionProvider;
    if (this.select("transcription-provider").value !== config.transcriptionProvider) this.select("transcription-provider").value = DEFAULT_TRANSCRIPTION_PROVIDER;
    this.input("auto-question").checked = config.autoQuestion;
    this.input("auto-answer").checked = config.autoAnswer;
    this.input("auto-notes").checked = config.autoNotes;
    this.input("copilot-summarize").checked = config.copilotSummarize;
    this.input("copilot-concepts").checked = config.copilotConcepts;
    this.input("copilot-conflicts").checked = config.copilotConflicts;
    this.input("copilot-suggestions").checked = config.copilotSuggestions;
    this.input("copilot-implicit-asks").checked = config.copilotImplicitAsks;
    this.input("copilot-web-grounding").checked = config.copilotWebGrounding;
    this.input("copilot-claims").checked = config.copilotClaims !== false;
    this.input("copilot-people").checked = config.copilotPeople !== false;
    this.input("copilot-cues").checked = cuesEnabled(config);
  }

  private selectedAnswerModel(): string {
    const value = this.select("answer-model").value, fallback = modelForProvider(this.select("answer-provider").value, undefined, "answer");
    if (value !== CUSTOM_MODEL) return value || fallback;
    return this.input("answer-model-custom").value.trim() || fallback;
  }

  /**
   * Shows the selected answer provider's models in the answer and copilot pickers. A selection that
   * belongs to another provider is replaced by this provider's default; custom ids are kept.
   */
  private syncProviderModels(model?: string, copilotModel?: string, cueModel?: string): void {
    const providerId = this.select("answer-provider").value, provider = answerProviderInfo(providerId);
    const family = !provider || provider.api === "openai" ? "openai" : provider.id;
    const answer = this.select("answer-model"), copilot = this.select("copilot-model"), cue = this.select("cue-model");
    const wantedModel = model ?? this.selectedAnswerModel(), wantedCopilot = copilotModel ?? copilot.value, wantedCue = cueModel ?? cue.value;
    if ((answer.dataset.family ?? "openai") !== family) {
      answer.innerHTML = providerModelOptionsMarkup(providerId, "answer");
      copilot.innerHTML = providerModelOptionsMarkup(providerId, "copilot");
      cue.innerHTML = cueModelOptionsMarkup(providerId);
    }
    answer.dataset.family = copilot.dataset.family = family;
    const selected = modelForProvider(providerId, wantedModel, "answer");
    const known = providerModels(providerId).some(item => item.id === selected);
    answer.value = known ? selected : CUSTOM_MODEL;
    this.input("answer-model-custom").value = known ? "" : selected;
    this.syncCustomModel(false);
    const selectedCopilot = modelForProvider(providerId, wantedCopilot, "copilot");
    if (![...copilot.options].some(option => option.value === selectedCopilot)) {
      const option = document.createElement("option"); option.value = selectedCopilot; option.textContent = `${selectedCopilot} (saved)`;
      copilot.append(option);
    }
    copilot.value = selectedCopilot;
    // The cue model is one of the provider's answer models (it writes the web-grounded cues).
    const selectedCue = modelForProvider(providerId, wantedCue, "answer");
    if (![...cue.options].some(option => option.value === selectedCue)) {
      const option = document.createElement("option"); option.value = selectedCue; option.textContent = `${selectedCue} (saved)`;
      cue.append(option);
    }
    cue.value = selectedCue;
  }

  private syncCustomModel(focus: boolean): void {
    const custom = this.select("answer-model").value === CUSTOM_MODEL;
    const field = this.element("answer-model-custom-field");
    field.hidden = !custom;
    if (custom && focus) this.input("answer-model-custom").focus({ preventScroll: true });
  }

  private writeProviderCredentials(state: ProviderCredentialLoadResult): void {
    this.input("openai-api-key").value = state.credentials.openai ?? "";
    this.input("deepgram-api-key").value = state.credentials.deepgram ?? "";
    this.input("soniox-api-key").value = state.credentials.soniox ?? "";
    this.input("omi-api-key").value = state.credentials.omi ?? "";
    this.input("deepseek-api-key").value = state.credentials.deepseek ?? "";
    this.input("dashscope-api-key").value = state.credentials.dashscope ?? "";
    this.input("zhipu-api-key").value = state.credentials.zhipu ?? "";
    this.input("moonshot-api-key").value = state.credentials.moonshot ?? "";
    this.input("anthropic-api-key").value = state.credentials.anthropic ?? "";
    this.input("save-api-keys").checked = state.saveApiKeysOnPhone;
    if (state.warning !== undefined) this.setProviderKeyNotice(state.warning, true);
    this.updateModelNotes(); // search availability depends on which keys are present
  }

  private updateProfileSummary(): void {
    const mode = selectLabel(this.select("conversation-mode"));
    const strategy = selectLabel(this.select("response-strategy"));
    const sttProfile = this.select("transcription-provider").value;
    const transcription = transcriptionCatalog().find(item => item.profileId === sttProfile)?.model ?? selectLabel(this.select("transcription-provider"));
    const answer = this.selectedAnswerModel();
    this.element("session-profile-summary").textContent =
      `${mode} · ${strategy} · ${transcription} → ${answer}`;
  }

  private updateModelNotes(): void {
    const providerId = this.select("answer-provider").value, direct = (answerProviderInfo(providerId)?.api ?? "openai") !== "openai";
    const model = providerModels(providerId).find(item => item.id === this.selectedAnswerModel());
    this.element("answer-model-note").textContent = model
      ? `${model.price ? `$${model.price.input} in · $${model.price.output} out per 1M tokens${direct ? " (peak list price)" : ""}` : direct ? "price n/a: no USD list price verified, cost shows as n/a" : "No published price: cost shows as n/a"}${model.reasoning ? " · reasoning model" : ""}${model.responsesOnly ? " · Responses API" : ""}`
      : "Custom id: sent as-is. Cost shows as n/a unless the id matches a known model.";
    // Which keys are entered decides where fact checks can search; say it plainly, including "nowhere".
    const has = { openai: this.hasKey("openai-api-key"), deepseek: this.hasKey("deepseek-api-key"), dashscope: this.hasKey("dashscope-api-key"), zhipu: this.hasKey("zhipu-api-key"), moonshot: this.hasKey("moonshot-api-key"), anthropic: this.hasKey("anthropic-api-key") };
    const search = searchAvailability(providerId, has);
    const searchNote = this.element("search-provider-note");
    searchNote.textContent = search.message; searchNote.classList.toggle("is-warning", !search.available);
    // Live cues: who searches for and writes the sourced cards with this cue model, or that none will be sourced.
    const cueNote = this.element("cue-model-note"), cuesOn = this.input("copilot-cues").checked;
    const grounding = cueGrounding(providerId, this.select("cue-model").value, has, { copilotModel: this.select("copilot-model").value, webGrounding: this.input("copilot-web-grounding").checked });
    cueNote.textContent = cuesOn ? grounding.message : ""; cueNote.hidden = !cuesOn;
    cueNote.classList.toggle("is-warning", cuesOn && !grounding.grounded);
    const limits = providerLimitations(providerId, has), providerNote = this.element("answer-provider-note");
    providerNote.textContent = limits.join(" "); providerNote.hidden = limits.length === 0;
    this.element("answer-length-note").textContent = answerLengthProfile(this.select("answer-length").value).blurb;
    const stt = transcriptionCatalog().find(item => item.profileId === this.select("transcription-provider").value);
    this.element("transcription-note").textContent = stt ? transcriptionNote(stt) : "";
    this.element("transcription-note").classList.toggle("is-warning", Boolean(stt?.deprecated));
    const speech = speechSetupNotes(this.checkedSpeechLanguages(), this.select("transcription-provider").value, this.select("speech-accuracy").value);
    this.element("speech-languages-note").textContent = speech.languages;
    this.element("speech-languages-note").classList.toggle("is-warning", speech.single);
    this.element("speech-accuracy-note").textContent = speech.accuracy;
  }

  private hasKey(id: string): boolean { return this.input(id).value.trim().length > 0; }

  private speechLanguageInput(tag: string): HTMLInputElement | null {
    return [...this.element("speech-languages").querySelectorAll<HTMLInputElement>("input[data-speech-language]")].find(input => input.dataset.speechLanguage === tag) ?? null;
  }
  /** The ticked spoken languages, in list order. */
  private checkedSpeechLanguages(): string[] {
    return cleanSpeechLanguages([...this.element("speech-languages").querySelectorAll<HTMLInputElement>("input[data-speech-language]")].filter(input => input.checked).map(input => input.dataset.speechLanguage ?? ""));
  }

  private openKeys(): void {
    this.selectTab("setup");
    this.input("openai-api-key").focus({ preventScroll: true });
    this.element("provider-keys-title").scrollIntoView?.({ block: "start" });
  }

  /* ------------------------------------------------------------- HUD */

  private renderHud(snapshot: PresentationSnapshot): void {
    const mascot = this.element("mascot");
    const state = mascotStateFor(snapshot);
    if (mascot.dataset.mascot !== state) mascot.dataset.mascot = state;
    const streaming = snapshot.feed.some(item => item.id === "transcript-partial" && item.streaming);
    const mic = this.element("mic-state");
    const micState = streaming ? "streaming" : snapshot.status === "listening" ? "on" : snapshot.status === "paused" ? "paused" : "off";
    if (mic.dataset.state !== micState) {
      mic.dataset.state = micState;
      this.element("mic-state-text").textContent = { streaming: "Streaming", on: "Mic on", paused: "Mic paused", off: "Mic off" }[micState];
    }
    const usage = snapshot.usage;
    const cost = usage.requests === 0 ? "$0" : `${formatUsd(usage.costUsd)}${usage.unknownCostCount ? "+" : ""}`;
    this.element("cost-value").textContent = cost;
    this.element("hud-cost").title = usage.unknownCostCount
      ? `${usage.unknownCostCount} request(s) used a model without a published price and are not included.`
      : "Estimated from provider usage × list price";
    this.element("token-value").textContent = `${formatTokens(usage.inputTokens + usage.outputTokens)} tok`;
    this.element("latency-value").textContent = snapshot.lastLatencyMs === undefined ? "–" : formatMs(snapshot.lastLatencyMs);
  }

  private renderBadges(snapshot: PresentationSnapshot): void {
    for (const tab of TAB_DEFINITIONS) {
      const count = tab.id === this.activeTab ? 0 : snapshot.unseen[tab.id] ?? 0;
      const badge = this.element(`badge-${tab.id}`);
      const text = count > 9 ? "9+" : String(count);
      badge.hidden = count === 0;
      if (badge.textContent !== text) badge.textContent = text;
      this.button(`tab-${tab.id}`).setAttribute("aria-label", count ? `${tab.label}, ${count} new` : tab.label);
    }
    if ((snapshot.unseen[this.activeTab] ?? 0) > 0) this.actions?.onTabSeen?.(this.activeTab);
  }

  private renderPeek(snapshot: PresentationSnapshot): void {
    const peek = snapshot.peek;
    if (!peek || peek.seq <= this.lastPeekSeq) return;
    this.lastPeekSeq = peek.seq;
    if (peek.tab === this.activeTab) return;
    const strip = this.element("peek");
    strip.dataset.tab = peek.tab;
    strip.dataset.kind = peek.kind;
    const iconName: IconName = { concept: "bulb", conflict: "warning", ask: "magnifier", verification: "shield", suggestion: "question", cue: "bulb" }[peek.kind] as IconName;
    this.element("peek-icon").innerHTML = icon(iconName);
    this.element("peek-title").textContent = peek.title;
    this.element("peek-text").textContent = peek.text;
    strip.hidden = false;
    strip.classList.remove("is-in"); void strip.offsetWidth; strip.classList.add("is-in");
    if (this.peekTimer) clearTimeout(this.peekTimer);
    this.peekTimer = setTimeout(() => this.hidePeek(), PEEK_MS);
  }

  private hidePeek(): void {
    const strip = this.element("peek");
    strip.hidden = true; delete strip.dataset.tab;
    if (this.peekTimer) { clearTimeout(this.peekTimer); this.peekTimer = undefined; }
  }

  /* ------------------------------------------------------------ feed */

  private renderFeed(snapshot: PresentationSnapshot, connected: boolean, connecting: boolean): void {
    const feed = this.element("conversation-feed");
    // v0.11.5: the page is the scroller (the feed has no scrollbar of its own).
    const scroller = this.scroller() ?? feed;
    // v0.13: follow new messages when the reader is at the end of the page or can see the end of the
    // feed (e.g. at the top of the page with a short feed); never while they have scrolled away to read.
    const followUpdates = this.activeTab === "answers" && (shouldAutoScrollConversationFeed({
      scrollHeight: scroller.scrollHeight,
      scrollTop: scroller.scrollTop,
      clientHeight: scroller.clientHeight,
    }) || feedFollowDelta(this.feedEdges(feed)) <= FEED_FOLLOW_SLACK_PX);
    feed.setAttribute("aria-busy", String(connecting));
    let contentChanged = false;
    const empty = this.element("feed-empty");
    if (snapshot.feed.length === 0) {
      for (const rendered of this.feedElements.values()) rendered.element.remove();
      contentChanged = this.feedElements.size > 0;
      this.feedElements.clear();
      this.transcriptHosts.clear();
      empty.hidden = false;
      contentChanged = this.updateEmptyState(empty, connected) || contentChanged;
    } else {
      empty.hidden = true;
      // v0.8 continuous transcript: same-speaker finals (+ the live partial) render as one paragraph.
      const blocks = feedBlocks(snapshot.feed);
      const nextIds = new Set(blocks.map((block) => block.id));
      // A paragraph that began as the live partial keeps its element when its first final lands.
      const livePara = this.feedElements.get(`para:${PARTIAL_TRANSCRIPT_ID}`);
      if (livePara && !nextIds.has(`para:${PARTIAL_TRANSCRIPT_ID}`)) {
        const adopt = blocks.find(block => block.type === "paragraph" && !this.feedElements.has(block.id));
        this.feedElements.delete(`para:${PARTIAL_TRANSCRIPT_ID}`);
        if (adopt) { livePara.element.dataset.messageId = adopt.id; this.feedElements.set(adopt.id, livePara); }
        else livePara.element.remove();
      }
      for (const [id, rendered] of this.feedElements) {
        if (nextIds.has(id)) continue;
        rendered.element.remove();
        this.feedElements.delete(id);
        contentChanged = true;
      }
      this.transcriptHosts.clear();

      blocks.forEach((block, index) => {
        const rendered = block.type === "card" ? this.renderCardBlock(block.item, snapshot) : this.renderParagraphBlock(block);
        if (rendered.changed) contentChanged = true;
        // Child 0 is the persistent empty-state block.
        const nodeAtIndex = feed.children.item(index + 1);
        if (nodeAtIndex !== rendered.element) {
          feed.insertBefore(rendered.element, nodeAtIndex);
          contentChanged = true;
        }
      });
    }
    if (contentChanged && followUpdates) {
      // Scroll only as far as the newest message needs: a short feed leaves the header where it is.
      const follow = () => { const delta = feedFollowDelta(this.feedEdges(feed)); if (delta > 0 && Number.isFinite(delta)) scroller.scrollTop += delta; };
      follow();
      // Late layout (fonts, the live caret line) can grow the feed after this frame: follow it once more.
      globalThis.requestAnimationFrame?.(() => { if (this.activeTab === "answers") follow(); });
    }
  }
  /** Viewport geometry of the feed's last message and the sticky composer under it. */
  private feedEdges(feed: HTMLElement): FeedEdges {
    const last = feed.lastElementChild as HTMLElement | null, composer = this.root.querySelector<HTMLElement>(".composer");
    const rect = last && !last.hidden ? last.getBoundingClientRect?.() : undefined;
    return { endBottom: rect && (rect.width || rect.height) ? rect.bottom : undefined, viewportHeight: globalThis.innerHeight ?? 0, composerHeight: composer?.offsetHeight ?? 0 };
  }

  private renderCardBlock(item: FeedItem, snapshot: PresentationSnapshot): { element: HTMLElement; changed: boolean } {
    const meta = snapshot.answerMeta[item.id];
    const signature = feedItemSignature(item, meta);
    let rendered = this.feedElements.get(item.id);
    if (!rendered) {
      rendered = { element: this.feedElement(item, meta), signature };
      this.feedElements.set(item.id, rendered);
      return { element: rendered.element, changed: true };
    }
    if (rendered.signature === signature) return { element: rendered.element, changed: false };
    this.updateFeedElement(rendered.element, item, meta);
    rendered.signature = signature;
    return { element: rendered.element, changed: true };
  }

  /** One flowing paragraph: a span per final (stable, so text never jumps) plus the live partial with a caret. */
  private renderParagraphBlock(block: Extract<FeedBlock, { type: "paragraph" }>): { element: HTMLElement; changed: boolean } {
    const signature = paragraphSignature(block);
    let rendered = this.feedElements.get(block.id);
    let changed = false;
    if (!rendered) {
      const article = document.createElement("article");
      article.dataset.messageId = block.id;
      article.setAttribute("aria-atomic", "false");
      const header = el("header", "message-header");
      header.append(el("strong", "", block.speaker), el("span", "message-time"));
      article.append(header, el("p", "paragraph"));
      rendered = { element: article, signature: "" };
      this.feedElements.set(block.id, rendered);
      changed = true;
    }
    const article = rendered.element;
    for (const segment of block.segments) this.transcriptHosts.set(segment.id, article);
    if (rendered.signature === signature) return { element: article, changed };
    rendered.signature = signature;
    const live = Boolean(block.partial);
    article.className = `message message-transcript message-paragraph role-${block.role}${live ? " is-live" : ""}`;
    article.setAttribute("aria-label", `${block.speaker} said`);
    const label = article.querySelector<HTMLElement>(".message-header strong");
    if (label && label.textContent !== block.speaker) label.textContent = block.speaker;
    const time = article.querySelector<HTMLElement>(".message-time");
    const first = block.segments[0]?.occurredAt ?? block.partial?.occurredAt;
    const clock = first ? formatClock(first) : "";
    if (time && time.textContent !== clock) time.textContent = clock;
    const body = article.querySelector<HTMLElement>("p.paragraph")!;
    const existing = new Map([...body.querySelectorAll<HTMLElement>("span.seg[data-transcript-id]")].map(node => [node.dataset.transcriptId!, node]));
    const wanted: HTMLElement[] = [];
    block.segments.forEach((segment, index) => {
      const text = `${index ? " " : ""}${segment.body.trim()}`;
      let node = existing.get(segment.id);
      if (!node) { node = el("span", "seg"); node.dataset.transcriptId = segment.id; }
      if (node.textContent !== text) node.textContent = text;
      wanted.push(node);
    });
    if (block.partial) {
      let node = body.querySelector<HTMLElement>("span.seg-live");
      if (!node) node = el("span", "seg seg-live");
      const text = `${block.segments.length ? " " : ""}${block.partial.body.trim()}`;
      if (node.textContent !== text) node.textContent = text;
      wanted.push(node);
    }
    for (const node of [...body.children]) if (!wanted.includes(node as HTMLElement)) node.remove();
    wanted.forEach((node, index) => { if (body.children.item(index) !== node) body.insertBefore(node, body.children.item(index)); });
    return { element: article, changed: true };
  }

  private updateEmptyState(empty: HTMLElement, connected: boolean): boolean {
    const title = empty.querySelector<HTMLElement>("strong");
    const copy = empty.querySelector<HTMLElement>("p");
    if (!title || !copy) return false;

    const nextTitle = connected ? "Ready when you are" : "A little help, in the moment";
    const nextCopy = connected
      ? "Start listening on G2, or ask below. Your conversation, answers, and notes will appear here."
      : "Add your OpenAI API key in Setup, then connect and start listening. No Helix server needed.";
    const changed = title.textContent !== nextTitle || copy.textContent !== nextCopy;
    if (title.textContent !== nextTitle) title.textContent = nextTitle;
    if (copy.textContent !== nextCopy) copy.textContent = nextCopy;
    this.button("empty-setup-shortcut").hidden = connected;
    return changed;
  }

  private feedElement(item: FeedItem, meta?: AnswerMeta): HTMLElement {
    const article = document.createElement("article");
    article.dataset.messageId = item.id;
    article.setAttribute("aria-atomic", "false");

    const header = document.createElement("header");
    header.className = "message-header";
    const label = document.createElement("strong");
    header.append(label);

    const body = document.createElement("p");
    article.append(header, body);
    this.updateFeedElement(article, item, meta);
    if (item.kind === "insight") {
      const details = document.createElement("details");
      const summary = document.createElement("summary"); summary.textContent = "Explanation";
      details.append(summary, body);
      const source = document.createElement("button"); source.type = "button"; source.textContent = "Original transcript";
      source.addEventListener("click", () => {
        const live = item.sourceTranscriptId ? this.feedNode(item.sourceTranscriptId) : undefined;
        if (live) { live.tabIndex = -1; live.focus({ preventScroll: true }); live.scrollIntoView({ block: "nearest" }); return; }
        const saved = item.sourceSessionId ? this.controller?.openHistorySession(item.sourceSessionId) : undefined;
        const entry = saved?.entries.find(entry => entry.id === `${item.sourceSessionId}:${item.sourceTranscriptId}`);
        if (saved && entry) { this.selectTab("history"); this.historyPanel?.openSource({ session: saved.session, entry, score: 1 }); }
        else source.textContent = "Original transcript unavailable";
      });
      const dismiss = document.createElement("button"); dismiss.type = "button"; dismiss.textContent = "Dismiss";
      dismiss.setAttribute("aria-label", `Dismiss explanation for ${item.label}`);
      dismiss.addEventListener("click", () => this.controller?.dismissInsight(item.id));
      const controls = document.createElement("div"); controls.className = "insight-controls"; controls.append(source, dismiss);
      article.append(details, controls);
    }
    return article;
  }

  private updateFeedElement(article: HTMLElement, item: FeedItem, meta?: AnswerMeta): void {
    const partial = item.id === "transcript-partial";
    const kind = item.kind === "question" && item.questionKind ? ` question-${item.questionKind}` : "";
    const className = `message message-${item.kind}${kind}${item.streaming ? " is-streaming" : ""}${partial ? " is-partial" : ""}${item.partial ? " is-cut-off" : ""}`;
    if (article.className !== className) article.className = className;
    const ariaLabel = `${item.label} message`;
    if (article.getAttribute("aria-label") !== ariaLabel) {
      article.setAttribute("aria-label", ariaLabel);
    }

    const header = article.querySelector<HTMLElement>(".message-header");
    const label = header?.querySelector<HTMLElement>("strong");
    const body = article.querySelector<HTMLElement>("p");
    if (!header || !label || !body) return;
    if (label.textContent !== item.label) label.textContent = item.label;
    if (body.textContent !== item.body) body.textContent = item.body;

    article.querySelector(".message-sources")?.remove();
    article.querySelector(".message-footer")?.remove();
    const webSources = mergeSources(item.sources ?? [], meta?.sources ?? []);
    if (webSources.length || item.memorySources?.length) {
      const sources = document.createElement("div"); sources.className = "message-sources";
      for (const source of webSources) { const link = sourceLink(source); if (link) { link.className = "source-link"; sources.append(link); } }
      for (const source of item.memorySources ?? []) {
        const chip = document.createElement("button"); chip.type = "button"; chip.className = "memory-chip";
        chip.textContent = `Memory · ${source.session.title} · ${source.entry.speaker ?? source.session.source}`;
        chip.addEventListener("click", () => { this.selectTab("history"); this.historyPanel?.openSource(source); }); sources.append(chip);
      }
      article.append(sources);
    }
    if (item.kind === "answer" && !item.streaming) {
      const footer = document.createElement("div"); footer.className = "message-footer";
      const line = answerMetaLine(meta, item.meta);
      if (line) { const metaLine = document.createElement("small"); metaLine.className = "answer-meta"; metaLine.textContent = line; footer.append(metaLine); }
      if (item.partial) footer.append(el("small", "cut-off-note", CUT_OFF_NOTE));
      const retrieval = retrievalNote(meta);
      if (retrieval) { const note = document.createElement("small"); note.className = "retrieval-note"; note.textContent = retrieval; footer.append(note); }
      if (item.materialEvidence?.length) {
        const details=document.createElement('details'), summary=document.createElement('summary');
        summary.textContent='근거 원문 보기';details.append(summary);details.className='material-evidence';
        for(const {page,quote} of item.materialEvidence)details.append(el('p','field-note','p.'+page+' · '+quote));
        footer.append(details);
      }
      if (!item.prepared) footer.append(verifyButton(item.body, item.id, "answer"));
      article.append(footer);
    }
    if (item.kind === "question" && item.questionKind === "you" && !item.answered) {
      // The wearer's own question is not auto-answered outside Interviewer mode; offer it explicitly.
      const footer = el("div", "message-footer");
      footer.append(el("small", "answer-meta", "Not auto-answered"), actionButton("ask", "Ask Helix", { target: item.body }, "button button-secondary button-small"));
      article.append(footer);
    }

    let headerMeta = header.querySelector<HTMLElement>("span");
    // Answers carry their meta in the footer line.
    const showHeaderMeta = item.meta && item.kind !== "answer" ? item.meta : undefined;
    if (!showHeaderMeta) {
      headerMeta?.remove();
      return;
    }
    if (!headerMeta) {
      headerMeta = document.createElement("span");
      header.append(headerMeta);
    }
    if (headerMeta.textContent !== showHeaderMeta) headerMeta.textContent = showHeaderMeta;
  }

  /* ---------------------------------------------------- copilot tabs */

  private renderPanel(tab: CompanionTab, snapshot: PresentationSnapshot, build: () => Node[]): void {
    if (!this.panelGate.due(tab, tab === this.activeTab, () => panelSignature(tab, snapshot))) return;
    this.element(`${tab}-content`).replaceChildren(...build());
  }
  private renderCopilotPanel(tab: CompanionTab, snapshot: PresentationSnapshot): void {
    switch (tab) {
      case "concepts": this.renderPanel(tab, snapshot, () => this.renderConcepts(snapshot)); break;
      case "summary": this.renderPanel(tab, snapshot, () => this.renderSummary(snapshot)); break;
      case "qa": this.renderPanel(tab, snapshot, () => this.renderQa(snapshot, ACTIVE.includes(snapshot.status))); break;
      case "checks": this.renderPanel(tab, snapshot, () => this.renderChecks(snapshot)); break;
      default: break;
    }
  }

  private renderConcepts(snapshot: PresentationSnapshot): Node[] {
    if (!snapshot.concepts.length) return [emptyBlock("bulb", "No concepts yet", "When someone uses a technical term or acronym, Helix explains it here.")];
    const list = el("ol", "card-list concept-list");
    for (const concept of [...snapshot.concepts].reverse()) {
      const card = el("li", "card concept-card");
      card.dataset.id = concept.id;
      const head = el("div", "card-head");
      head.append(iconNode("bulb"), el("h3", "card-title", concept.term), el("span", `origin-chip origin-${concept.origin}`, originLabel(concept.origin)));
      const actions = el("div", "card-actions");
      if (concept.transcriptId && snapshot.feed.some(item => item.id === concept.transcriptId)) {
        actions.append(actionButton("goto-transcript", "Show in transcript", { id: concept.transcriptId }));
      }
      actions.append(verifyButton(`${concept.term}: ${concept.explanation}`, concept.id, "concept"));
      card.append(head, el("p", "card-body", concept.explanation), actions);
      list.append(card);
    }
    return [list];
  }

  private renderSummary(snapshot: PresentationSnapshot): Node[] {
    const summary = snapshot.summary;
    // Notes mode: the editable to-do list and running notes lead the Summary tab.
    const notebook = snapshot.notebook ?? (modeProfile(snapshot.glasses.mode).presets.noteTaking ? { todos: [], notes: [] } : undefined);
    const lead: Node[] = notebook ? [renderNotebook(notebook, op => { void Promise.resolve(this.actions?.onTodoEdit?.(op)).catch(() => undefined); },
      { editable: ACTIVE.includes(snapshot.status), readOnlyNote: "Session ended. Edit this list in History." })] : [];
    if (!summary || (!summary.bullets.length && !summary.keyFacts.length)) {
      return notebook ? lead : [emptyBlock("scroll", "No summary yet", "A rolling summary builds as the conversation goes. Use Refresh to build one now.")];
    }
    const nodes: Node[] = [...lead, el("p", "panel-meta", `Updated ${formatClock(summary.updatedAt)} · ${formatTokens(summary.transcriptChars)} characters heard`)];
    if (summary.bullets.length) {
      const list = el("ul", "card-list summary-list");
      summary.bullets.forEach((bullet, index) => {
        const row = el("li", "card summary-bullet");
        row.append(el("span", "bullet-mark"), el("p", "card-body", bullet), verifyButton(bullet, `summary-${index}`, "point"));
        list.append(row);
      });
      nodes.push(list);
    }
    if (summary.keyFacts.length) {
      nodes.push(el("h3", "section-label", "Key facts"));
      const facts = el("ul", "fact-list");
      for (const fact of summary.keyFacts) {
        const row = el("li", "fact-row");
        row.append(el("span", "fact-text", fact), verifyButton(fact, undefined, "fact"));
        facts.append(row);
      }
      nodes.push(facts);
    }
    return nodes;
  }

  private renderQa(snapshot: PresentationSnapshot, connected: boolean): Node[] {
    const nodes: Node[] = [...this.renderCues(snapshot)];
    // Suggestions, headed for what they are: "Say next" for lines to read aloud (v0.16), else for the mode:
    // "Ask them", "Probes to ask" (Interviewer), or the "They may ask" / "Ask them" groups of Candidate mode.
    // Asked or said ones stay struck out until the SDK drops them.
    for (const group of suggestionGroups(snapshot.glasses.mode, snapshot.suggestions)) {
      nodes.push(el("h3", "section-label", group.heading));
      if (!group.items.length) { nodes.push(el("p", "field-note", group.empty)); continue; }
      nodes.push(el("p", "field-note", group.note));
      const list = el("ul", "card-list suggestion-list");
      for (const suggestion of group.items) {
        const asked = Boolean(suggestion.askedAt);
        const row = el("li", `suggestion${asked ? " is-asked" : ""}`);
        // A line to say is marked as said by its tap (works offline); a question is sent to Helix.
        const line = group.action === "said";
        const button = actionButton(group.action === "said" ? "said" : "ask", "", { target: suggestion.question, id: suggestion.id }, "suggestion-button");
        button.dataset.longpress = "copy";
        button.disabled = line ? asked : !connected;
        button.append(iconNode(asked ? "check" : line ? "bubble" : "question"), el("span", "suggestion-text", suggestion.question));
        const why = suggestionWhyText(suggestion.why);
        if (asked) button.append(el("small", "suggestion-why suggestion-asked", group.doneLabel ?? "Asked"));
        else if (why) button.append(el("small", "suggestion-why", why));
        button.setAttribute("aria-label", `${asked ? `Already ${(group.doneLabel ?? "Asked").toLowerCase()}. ` : ""}${group.tapLabel}: ${suggestion.question}`);
        const copy = actionButton("copy", "", { target: suggestion.question }, "copy-button");
        copy.innerHTML = `${icon("copy", "icon copy-icon")}<span>Copy</span>`;
        copy.setAttribute("aria-label", `Copy: ${suggestion.question}`);
        row.append(button, copy);
        list.append(row);
      }
      nodes.push(list);
    }
    if (snapshot.suggestions.some(item => item.kind !== "say") && !connected) nodes.push(el("p", "field-note", "Connect to ask Helix a suggested question. Copy works offline."));
    // v0.8 kind "answer": questions others asked the wearer (answered on the glasses).
    const asked = snapshot.feed.filter(item => item.kind === "question" && (item.questionKind === "they" || item.questionKind === "you"));
    if (asked.length) {
      nodes.push(el("h3", "section-label", "Asked in conversation"));
      const list = el("ol", "card-list asked-list");
      for (const item of [...asked].reverse().slice(0, 12)) {
        const row = el("li", `asked-row asked-${item.questionKind}`);
        const go = actionButton("goto-feed", "", { id: item.id }, "asked-button");
        go.append(el("span", `asked-kind kind-${item.questionKind}`, item.questionKind === "you" ? "You asked" : "They asked"), el("span", "asked-text", item.body));
        go.setAttribute("aria-label", `${item.questionKind === "you" ? "You asked" : "They asked"}: ${item.body}. Show in Answers`);
        row.append(go);
        list.append(row);
      }
      nodes.push(list);
    }
    // v0.8 kind "implicit": information needs inside statements.
    // Live cues supersede the lookups: the section stays only while it has something to show.
    if (snapshot.cuesEnabled && !snapshot.asks.length) return nodes;
    nodes.push(el("h3", "section-label", "Heard in conversation"));
    if (!snapshot.asks.length) {
      nodes.push(el("p", "field-note", "When someone mentions something to look up or decide (a lead time, a price, a design choice), Helix picks it up here."));
      return nodes;
    }
    const list = el("ol", "card-list ask-list");
    for (const ask of [...snapshot.asks].reverse()) {
      const card = el("li", `card ask-card status-${ask.status}`);
      card.dataset.id = ask.id;
      const head = el("div", "card-head");
      head.append(iconNode(ask.kind === "lookup" ? "magnifier" : ask.kind === "propose" ? "bulb" : "question"),
        el("h3", "card-title", ask.topic), el("span", `status-pill pill-${ask.status}`, askStatusLabel(ask.status)));
      card.append(head, el("p", "ask-kind", `${askKindLabel(ask.kind)} · “${ask.trigger}”`));
      if (ask.status === "pending") card.append(el("p", "card-body is-working", ask.kind === "lookup" ? "Searching the web" : "Drafting an answer"));
      if (ask.answer) card.append(el("p", "card-body", ask.answer));
      if (ask.status === "failed" && !ask.answer) card.append(el("p", "card-body", "No answer. Check the connection or ask it directly."));
      const sources = sourceList(ask.sources ?? []);
      if (sources) card.append(sources);
      if (ask.status === "done" && ask.answer) {
        const actions = el("div", "card-actions"); actions.append(verifyButton(`${ask.topic}: ${ask.answer}`, ask.id, "answer")); card.append(actions);
      }
      list.append(card);
    }
    nodes.push(list);
    return nodes;
  }

  /** v0.17 live cues, newest first: what the glasses were offered (they show only the best few). */
  private renderCues(snapshot: PresentationSnapshot): Node[] {
    const cues = snapshot.cues ?? [];
    if (!cues.length && !snapshot.cuesEnabled) return [];
    const nodes: Node[] = [el("h3", "section-label", "Cues")];
    if (!cues.length) {
      nodes.push(el("p", "field-note", "Corrections, quick sums and sourced facts about what was just said appear here. The most useful ones pop up on the glasses."));
      return nodes;
    }
    const list = el("ol", "card-list cue-list");
    for (const cue of [...cues].reverse()) {
      const card = el("li", `card ask-card cue-card cue-${cue.type}`);
      card.dataset.id = cue.id;
      const head = el("div", "card-head");
      head.append(el("span", "status-pill cue-tag", CUE_TAG[cue.type] ?? "CUE"), el("h3", "card-title", cue.title));
      card.append(head);
      if (cue.body) card.append(el("p", "card-body", cue.body));
      if (cue.trigger?.trim()) card.append(el("p", "ask-kind", `${cue.speaker?.trim() ? `${cue.speaker.trim()}: ` : ""}“${cue.trigger.trim()}”`));
      const sources = sourceList(cue.sources ?? []);
      if (sources) card.append(sources);
      const spoken = Number.isFinite(cue.spokenAt) ? new Date(cue.spokenAt) : undefined;
      const latency = Number.isFinite(cue.latencyMs) ? `${(Math.max(0, cue.latencyMs) / 1000).toFixed(1)} s` : "";
      card.append(el("p", "panel-meta cue-meta", [spoken && !Number.isNaN(spoken.getTime()) ? formatClock(spoken.toISOString()) : "", cue.grounded === "web" ? "web search" : "model knowledge", cue.model, latency].filter(Boolean).join(" · ")));
      list.append(card);
    }
    nodes.push(list);
    return nodes;
  }

  private renderChecks(snapshot: PresentationSnapshot): Node[] {
    const nodes: Node[] = [];
    const claims = snapshotClaims(snapshot);
    if (!claims.length && !snapshot.conflicts.length && !snapshot.verifications.length && !snapshot.factChecks.length) {
      return [emptyBlock("shield", "Nothing to check yet", "Checkable claims, conflicting statements and verification results land here. Tap Verify on any claim, answer or summary point.")];
    }
    if (claims.length) {
      nodes.push(el("h3", "section-label", "Claims"));
      const results = new Map(snapshot.verifications.map(result => [result.id, result]));
      const verifying = new Set((snapshot as PresentationSnapshot & { verifying?: readonly string[] }).verifying ?? []);
      const list = el("ol", "card-list claim-list");
      for (const claim of [...claims].reverse()) {
        const result = results.get(claim.id);
        const row = el("li", `card claim-card${result ? ` tone-${result.status}` : ""}`);
        row.dataset.id = claim.id;
        const head = el("div", "card-head");
        head.append(iconNode(claim.scope === "public" ? "magnifier" : "bubble"), el("p", "claim-text", claim.text));
        const meta = el("div", "claim-meta");
        meta.append(el("span", `origin-chip scope-${claim.scope}`, claim.scope === "public" ? "Web-checkable" : "Said earlier"));
        if (claim.speaker) meta.append(el("span", "claim-speaker", claim.speaker));
        if (result) meta.append(el("span", `status-pill pill-${result.status}`, verificationLabel(result.status)));
        const pending = verifying.has(claim.id);
        if (pending) meta.append(el("span", "status-pill pill-pending", "Verifying…"));
        const verify = verifyButton(claim.text, claim.id, "claim");
        verify.dataset.action = "verify-claim";
        if (result || pending) verify.dataset.state = "sent";
        meta.append(verify);
        row.append(head, meta);
        if (result?.summary) row.append(el("p", "card-body claim-result", result.summary));
        const sources = result ? sourceList(result.sources) : undefined;
        if (sources) row.append(sources);
        list.append(row);
      }
      nodes.push(list);
    }
    if (snapshot.conflicts.length) {
      nodes.push(el("h3", "section-label", "Conflicts"));
      const list = el("ol", "card-list");
      for (const conflict of [...snapshot.conflicts].reverse()) {
        const card = el("li", "card check-card tone-conflict");
        const head = el("div", "card-head");
        head.append(iconNode("warning"), el("h3", "card-title", "Statements disagree"), el("span", "status-pill pill-conflict", "Conflict"));
        const pair = el("dl", "conflict-pair");
        pair.append(el("dt", "", "Earlier"), el("dd", "", conflict.earlier), el("dt", "", "Later"), el("dd", "", conflict.later));
        card.append(head, pair, el("p", "card-body", conflict.explanation));
        list.append(card);
      }
      nodes.push(list);
    }
    const checks = [
      ...snapshot.verifications.filter(item => !claims.some(claim => claim.id === item.id)).map(item => ({ id: item.id, title: item.target, status: item.status, summary: item.summary, sources: item.sources, at: item.checkedAt, by: item.requestedBy === "user" ? "You asked" : "Auto", recency: item.recency, via: item.via })),
      ...snapshot.factChecks.map(item => ({ id: item.id, title: item.claim, status: item.status, summary: item.summary, sources: item.sources, at: item.checkedAt, by: "Live web check", recency: item.recency, via: item.via })),
    ].sort((a, b) => b.at.localeCompare(a.at));
    if (checks.length) {
      nodes.push(el("h3", "section-label", "Verification"));
      const list = el("ol", "card-list");
      for (const check of checks) {
        const card = el("li", `card check-card tone-${check.status}`);
        const head = el("div", "card-head");
        head.append(iconNode(check.status === "supported" ? "check" : check.status === "contradicted" ? "cross" : "shield"),
          el("h3", "card-title", check.title), el("span", `status-pill pill-${check.status}`, verificationLabel(check.status)));
        card.append(head, el("p", "card-body", check.summary || "No summary returned."));
        const sources = sourceList(check.sources);
        if (sources) card.append(sources);
        card.append(el("p", "panel-meta", `${check.by}${check.recency === "news" ? " · latest news" : ""}${check.via ? ` · via ${check.via}` : ""} · ${formatClock(check.at)}`));
        list.append(card);
      }
      nodes.push(list);
    }
    return nodes;
  }

  private async runAction(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const status = this.element("session-status");
      status.textContent = "failed";
      status.className = "status status-failed";
      this.element("session-status-detail").textContent = message;
    }
  }

  private element(id: string): HTMLElement {
    const element = this.root.querySelector<HTMLElement>(`#${id}`);
    if (!element) throw new Error(`Missing UI element #${id}`);
    return element;
  }

  private input(id: string): HTMLInputElement {
    const element = this.root.querySelector<HTMLInputElement>(`#${id}`);
    if (!element) throw new Error(`Missing input #${id}`);
    return element;
  }

  private select(id: string): HTMLSelectElement {
    const element = this.root.querySelector<HTMLSelectElement>(`#${id}`);
    if (!element) throw new Error(`Missing select #${id}`);
    return element;
  }

  private textarea(id: string): HTMLTextAreaElement {
    const element = this.root.querySelector<HTMLTextAreaElement>(`#${id}`);
    if (!element) throw new Error(`Missing textarea #${id}`);
    return element;
  }

  private button(id: string): HTMLButtonElement {
    const element = this.root.querySelector<HTMLButtonElement>(`#${id}`);
    if (!element) throw new Error(`Missing button #${id}`);
    return element;
  }

  private form(id: string): HTMLFormElement {
    const element = this.root.querySelector<HTMLFormElement>(`#${id}`);
    if (!element) throw new Error(`Missing form #${id}`);
    return element;
  }
}

/* ------------------------------------------------------------ markup */

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[char]!));
}

/** Catalog plus the realtime profile, which may land in the SDK catalog separately. */
export function transcriptionCatalog(): TranscriptionModelInfo[] {
  const items = TRANSCRIPTION_CATALOG.filter(item => (TRANSCRIPTION_PROVIDERS as readonly string[]).includes(item.profileId));
  if (!items.some(item => item.profileId === "openai-realtime")) {
    items.unshift({ profileId: "openai-realtime", model: "gpt-live-transcribe", label: "OpenAI Realtime · gpt-live-transcribe", pricePerMinute: 0.017 });
  }
  return items;
}

export function transcriptionNote(item: TranscriptionModelInfo): string {
  const parts = [item.model];
  if (item.profileId === "openai-realtime") parts.push("streaming · lowest latency");
  if (item.profileId === "soniox" && !/stream/i.test(item.label)) parts.push("streaming · mixed languages");
  parts.push(item.pricePerMinute === undefined ? "price n/a" : `$${item.pricePerMinute}/min`);
  if (item.deprecated) parts.push(item.deprecated);
  return parts.join(" · ");
}

export function answerModelOptionsMarkup(): string {
  const group = (tier: "current" | "legacy", label: string) => `<optgroup label="${label}">${ANSWER_MODELS.filter(model => model.tier === tier)
    .map(model => `<option value="${model.id}">${escapeHtml(model.label)}</option>`).join("")}</optgroup>`;
  return `${group("current", "Current")}${group("legacy", "Legacy")}<option value="${CUSTOM_MODEL}">Custom model id…</option>`;
}

/** Catalog models of an answer provider: OpenAI's catalog, or the direct provider's own list. */
function providerModels(providerId: string): readonly AnswerModelInfo[] {
  const provider = answerProviderInfo(providerId);
  return provider && provider.api !== "openai" ? provider.models : ANSWER_MODELS;
}

/** The model id a provider's picker should show for a wanted id (another provider's id becomes this provider's default). */
export function modelForProvider(providerId: string, wanted: string | undefined, kind: "answer" | "copilot"): string {
  const provider = answerProviderInfo(providerId);
  if (provider && provider.api !== "openai") return providerModel(provider, wanted, kind);
  const fallback = kind === "answer" ? DEFAULT_ANSWER_MODEL : DEFAULT_COPILOT_MODEL;
  return wanted && !PROVIDER_ANSWER_MODELS.some(item => item.id === wanted) ? wanted : fallback;
}

export function providerModelOptionsMarkup(providerId: string, kind: "answer" | "copilot"): string {
  const provider = answerProviderInfo(providerId);
  if (!provider || provider.api === "openai") return kind === "answer" ? answerModelOptionsMarkup() : copilotModelOptionsMarkup();
  const options = provider.models.map(model => `<option value="${escapeHtml(model.id)}">${escapeHtml(model.label)}${kind === "copilot" && model.id === provider.defaultCopilotModel ? " · default" : ""}</option>`).join("");
  return kind === "answer" ? `${options}<option value="${CUSTOM_MODEL}">Custom model id…</option>` : options;
}

/** Direct providers for the Answer provider picker, after the two OpenAI APIs. */
function directProviderOptionsMarkup(): string {
  return `<optgroup label="Direct providers · Claude, DeepSeek, Qwen, GLM, Kimi">${ANSWER_PROVIDER_CATALOG.filter(provider => provider.api !== "openai")
    .map(provider => `<option value="${escapeHtml(provider.id)}">${escapeHtml(provider.title)}</option>`).join("")}</optgroup>`;
}

/**
 * Cue model picker: the provider's answer models (no custom id). A model that cannot itself search the web
 * (model catalog / provider registry) says so in its label; the note under the picker says what then happens.
 */
export function cueModelOptionsMarkup(providerId = "openai-responses"): string {
  const fallback = modelForProvider(providerId, undefined, "answer");
  return providerModels(providerId).map(model => `<option value="${escapeHtml(model.id)}">${escapeHtml(model.label)}${model.id === fallback ? " · default" : ""}${cueModelCanSearch(providerId, model.id) ? "" : " · no web search"}</option>`).join("");
}

function copilotModelOptionsMarkup(): string {
  return ANSWER_MODELS.map(model => `<option value="${model.id}">${escapeHtml(model.label)}${model.id === DEFAULT_COPILOT_MODEL ? " · default" : ""}</option>`).join("");
}

function transcriptionOptionsMarkup(): string {
  return transcriptionCatalog().map(item => `<option value="${item.profileId}">${escapeHtml(item.label)}${item.profileId === "openai-realtime" && !/stream|latency/i.test(item.label) ? " · streaming" : ""}${item.deprecated ? " · retiring 2027" : ""}</option>`).join("");
}

function gestureLineMarkup(line: string): string {
  const at = line.indexOf(":");
  return at > 0 && at < 40 ? `<strong>${escapeHtml(line.slice(0, at))}</strong> ${escapeHtml(line.slice(at + 1).trim())}` : escapeHtml(line);
}
/** One-line summary for the Answers footer: "Press: select · Double press: menu · …". */
export function gestureStrip(lines: readonly string[] = gestureHelpLines()): string {
  return lines.slice(0, 5).map(line => {
    const at = line.indexOf(":");
    if (at <= 0) return line.split(/\s+/u).slice(0, 4).join(" ");
    const action = line.slice(at + 1).trim().split(/[,;(]/u)[0]!.trim().split(/\s+/u).slice(0, 3).join(" ");
    return `${line.slice(0, at).trim()} ${action.toLowerCase()}`;
  }).join(" · ");
}

function tabButton(tab: typeof TAB_DEFINITIONS[number], selected: boolean): string {
  return `<button id="tab-${tab.id}" class="tab" type="button" role="tab" aria-selected="${selected}" aria-controls="panel-${tab.id}" tabindex="${selected ? 0 : -1}">
    <span class="tab-icon">${icon(tab.icon)}</span><span class="tab-label">${tab.label}</span><span id="badge-${tab.id}" class="badge" hidden>0</span>
  </button>`;
}

function controlButton(id: string, label: string, iconName: IconName, variant: string, disabled = false): string {
  return `<button id="${id}" class="button ${variant}" type="button"${disabled ? " disabled" : ""}><span class="button-icon">${icon(iconName)}</span><span class="button-label">${label}</span></button>`;
}

function toggle(id: string, label: string, note?: string): string {
  return `<label class="toggle" for="${id}"><input id="${id}" type="checkbox" /><span>${label}${note ? `<small>${note}</small>` : ""}</span></label>`;
}

function panelHeading(title: string, iconName: IconName, aside = ""): string {
  return `<header class="panel-heading">${icon(iconName, "icon panel-icon")}<h2>${pixelText(title, "pixel-text panel-title")}</h2>${aside}</header>`;
}

export function companionMarkup(rehearsalScripts: readonly RehearsalScriptOption[] = []): string {
  const rehearsalHidden = rehearsalScripts.length === 0 ? " hidden" : "";
  return `
    <main class="shell" data-tab="answers">
      <header class="hud" aria-label="Helix status">
        <div class="hud-top">
          <div id="mascot" class="mascot" data-mascot="idle" aria-hidden="true">${mascotMarkup()}</div>
          <div class="hud-id">
            <h1 class="wordmark">${pixelText("Helix", "pixel-text wordmark-text")}</h1>
            <div class="session-state" role="status" aria-live="polite">
              <span id="session-status" class="status status-starting">starting</span>
              <span id="session-status-detail" class="status-detail">Preparing the G2 display</span>
            </div>
          </div>
          <dl class="hud-meters">
            <div id="hud-cost" class="meter meter-cost">${icon("coin", "icon meter-icon")}<dt class="sr-only">Session cost</dt><dd><span id="cost-value">$0</span><small id="token-value">0 tok</small></dd></div>
            <div id="hud-latency" class="meter meter-latency">${icon("hourglass", "icon meter-icon")}<dt class="sr-only">Last answer latency</dt><dd><span id="latency-value">–</span><small>last answer</small></dd></div>
          </dl>
        </div>
        <div class="hud-chips">
          <span id="mic-state" class="chip mic-state" data-state="off">${icon("mic", "icon chip-icon")}<span class="eq" aria-hidden="true"><i></i><i></i><i></i><i></i><i></i></span><span id="mic-state-text">Mic off</span></span>
          <div id="glasses-state" class="chip glasses-state glasses-state-starting">${icon("glasses", "icon chip-icon")}<span>G2</span><strong>Preparing</strong></div>
          <button id="controls-toggle" class="chip controls-toggle" type="button" aria-expanded="true" aria-controls="transport" aria-label="Show or hide Connect, Listen, Pause and Stop"><span>Controls</span><span class="controls-chevron" aria-hidden="true"></span></button>
        </div>
        <nav id="transport" class="transport" aria-label="Conversation controls">
          ${controlButton("connect-button", "Connect", "plug", "button-primary")}
          ${controlButton("start-button", "Listen", "mic", "button-secondary", true)}
          ${controlButton("pause-button", "Pause", "pause", "button-secondary", true)}
          ${controlButton("disconnect-button", "Stop", "stop", "button-quiet", true)}
        </nav>
      </header>

      <section id="modebar-wrap" class="modebar-wrap" aria-label="Conversation mode">
        <div id="modebar" class="modebar" role="group" aria-label="Mode">
          ${PICKER_MODES.map(mode => `<button type="button" class="mode-chip" data-mode="${mode}" aria-pressed="${mode === "general"}">${icon(modeIcon(mode), "icon mode-icon")}<span>${MODE_PROFILES[mode].label}</span></button>`).join("")}
        </div>
        <p id="mode-blurb" class="mode-blurb">${MODE_PROFILES.general.blurb}</p>
      </section>

      <section id="mirror" class="mirror" data-open="true" aria-label="On your glasses" hidden>
        <button id="mirror-toggle" class="mirror-toggle" type="button" aria-expanded="true" aria-controls="mirror-screen">
          ${icon("glasses", "icon mirror-icon")}<span class="mirror-title">On your glasses</span><span id="mirror-view" class="mirror-view">LIVE</span><span id="mirror-line" class="mirror-line"></span><span class="mirror-chevron" aria-hidden="true"></span>
        </button>
        <div id="mirror-screen" class="mirror-screen" role="img" aria-label="Glasses display mirror" hidden></div>
      </section>

      <div id="tabbar-wrap" class="tabbar-wrap"><nav id="tabbar" class="tabbar" role="tablist" aria-label="Helix panels">
        ${TAB_DEFINITIONS.map((tab, index) => tabButton(tab, index === 0)).join("")}
      </nav></div>

      <div class="panels">
        <div id="peek" class="peek" role="status" aria-live="polite" hidden>
          <button id="peek-button" class="peek-button" type="button"><span id="peek-icon" class="peek-icon"></span><span class="peek-copy"><strong id="peek-title"></strong><span id="peek-text"></span></span><span class="peek-go">Open</span></button>
        </div>

        <section id="panel-answers" class="tabpanel conversation-card" role="tabpanel" aria-labelledby="tab-answers">
          <h2 id="conversation-title" class="sr-only">Live conversation</h2>
          <div
            id="conversation-feed"
            class="conversation-feed"
            role="log"
            aria-live="polite"
            aria-atomic="false"
            aria-relevant="additions text"
            aria-label="Live conversation messages"
            tabindex="0"
          ><div id="feed-empty" class="empty-state">
              <div class="empty-mascot" aria-hidden="true">${pixelSvg(MASCOT_FRAMES.idle[0]!, "empty-sprite")}</div>
              <strong>A little help, in the moment</strong>
              <p>Add your OpenAI API key in Setup, then connect and start listening. No Helix server needed.</p>
              <button id="empty-setup-shortcut" class="button button-secondary" type="button">${icon("gear", "icon button-icon")}<span>Open setup</span></button>
            </div></div>

          <div class="composer">
            <nav class="context-actions" aria-label="Ask using conversation context">
              <button id="ask-local-button" class="button button-secondary button-small" type="button" disabled>Ask local context</button>
              <button id="ask-global-button" class="button button-secondary button-small" type="button" disabled>Ask whole conversation</button>
              <button id="open-shortcuts-button" class="button button-quiet button-small button-square" type="button" aria-controls="shortcut-panel" aria-expanded="false" aria-label="Shortcuts">${icon("gear")}</button>
            </nav>
            <section id="shortcut-panel" class="shortcut-panel" aria-label="Shortcuts" hidden>
              <div class="shortcut-actions">${SHORTCUT_ACTIONS.map(action => `<button id="shortcut-${action.itemID}" class="button button-secondary button-small" type="button">${action.itemName}</button>`).join("")}</div>
              <ul class="gesture-list" aria-label="Glasses controls">${gestureHelpLines().map(line => `<li>${gestureLineMarkup(line)}</li>`).join("")}</ul>
            </section>
            <button id="gesture-strip" class="gesture-strip" type="button" aria-controls="shortcut-panel" aria-label="Glasses controls: ${escapeHtml(gestureStrip())}">${icon("glasses", "icon gesture-icon")}<span>${escapeHtml(gestureStrip())}</span></button>
            <p id="copy-status" class="sr-only" role="status" aria-live="polite"></p>
            <form id="question-form" class="question-form">
              <label class="sr-only" for="manual-question">Ask Helix a manual question</label>
              <input id="manual-question" type="text" placeholder="Ask Helix a question" autocomplete="off" disabled />
              <button id="ask-button" class="button button-primary" type="submit" disabled>Ask</button>
            </form>
          </div>
        </section>

        <section id="panel-concepts" class="tabpanel" role="tabpanel" aria-labelledby="tab-concepts" hidden>
          ${panelHeading("Concepts", "bulb", `<span class="ai-label">AI-generated · not web-verified</span>`)}
          <div id="concepts-content" class="panel-content"></div>
        </section>

        <section id="panel-summary" class="tabpanel" role="tabpanel" aria-labelledby="tab-summary" hidden>
          ${panelHeading("Summary", "scroll", `<button id="run-copilot-button" class="button button-secondary button-small" type="button">Refresh</button>`)}
          <div id="summary-content" class="panel-content"></div>
        </section>

        <section id="panel-qa" class="tabpanel" role="tabpanel" aria-labelledby="tab-qa" hidden>
          ${panelHeading("Q&A", "question")}
          <div id="qa-content" class="panel-content"></div>
        </section>

        <section id="panel-checks" class="tabpanel" role="tabpanel" aria-labelledby="tab-checks" hidden>
          ${panelHeading("Checks", "shield")}
          <div id="checks-content" class="panel-content"></div>
        </section>

        <section id="panel-setup" class="tabpanel" role="tabpanel" aria-labelledby="tab-setup" hidden>
          ${panelHeading("Setup", "gear", `<span id="settings-save-status" class="save-status" role="status" aria-live="polite"></span>`)}
          <div id="configuration-panel" class="configuration-panel">
            <p id="session-profile-summary" class="profile-summary">General · Reactive · Realtime → ${DEFAULT_ANSWER_MODEL}</p>

            ${voiceRoomMarkup}
            <section id="rehearsal-group" class="config-group rehearsal-group" aria-labelledby="rehearsal-title" data-no-persist${rehearsalHidden}>
              <div class="config-group-heading"><h3 id="rehearsal-title">Scripted rehearsal</h3><p>Play a scripted conversation through the live pipeline to try Helix without speaking. Connect first.</p></div>
              <div class="field-grid rehearsal-grid">
                <label for="rehearsal-script">Script
                  <select id="rehearsal-script">${rehearsalScripts.map(script => `<option value="${escapeHtml(script.id)}">${escapeHtml(script.title)}</option>`).join("")}</select>
                </label>
                <label for="rehearsal-speed">Speed
                  <select id="rehearsal-speed"><option value="1">1×</option><option value="2">2×</option><option value="4">4×</option></select>
                </label>
              </div>
              <div class="button-row">
                ${controlButton("rehearse-play", "Play rehearsal", "play", "button-primary")}
                ${controlButton("rehearse-stop", "Stop", "stop", "button-quiet", true)}
              </div>
              <p id="rehearsal-status" class="field-note" role="status" aria-live="polite"></p>
            </section>

            <section class="config-group" aria-labelledby="models-title">
              <div class="config-group-heading"><h3 id="models-title">Models</h3><p>Prices are list prices checked Nov 2026. Session cost in the header is estimated from provider usage.</p></div>
              <label for="answer-model">Answer model
                <select id="answer-model">${answerModelOptionsMarkup()}</select>
              </label>
              <label id="answer-model-custom-field" for="answer-model-custom" hidden>Custom model id
                <input id="answer-model-custom" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="100" placeholder="e.g. gpt-6.1-terra-2026-10-01" />
              </label>
              <p id="answer-model-note" class="field-note"></p>
              <label for="transcription-provider">Transcription
                <select id="transcription-provider">${transcriptionOptionsMarkup()}</select>
              </label>
              <p id="transcription-note" class="field-note"></p>
              <label for="copilot-model">Copilot model (summary, concepts, lookups)
                <select id="copilot-model">${copilotModelOptionsMarkup()}</select>
              </label>
              <label for="cue-model">Cue model (web-grounded live cues)
                <select id="cue-model">${cueModelOptionsMarkup()}</select>
              </label>
              <p id="cue-model-note" class="field-note" role="status"></p>
              <label for="answer-provider">Answer provider
                <select id="answer-provider">
                  <option value="openai-responses">OpenAI Responses</option>
                  <option value="openai-compatible">OpenAI Chat Completions</option>
                  ${directProviderOptionsMarkup()}
                </select>
              </label>
              <p id="answer-provider-note" class="field-note" hidden></p>
              <p class="field-note">Audio goes directly from your phone to the selected provider. It is cloud transcription, not offline speech recognition. OpenAI answers use the same OpenAI key; DeepSeek, Qwen, Zhipu GLM and Moonshot Kimi answers and copilot use that provider's own key (API keys below), sent only to that provider.</p>
            </section>

            <section class="config-group" aria-labelledby="copilot-title">
              <div class="config-group-heading"><h3 id="copilot-title">Copilot</h3><p>Runs in the background. Results appear in these tabs and on the glasses: as pop-ups on the default ambient display, and in the HUD views (Q&amp;A, Concepts, Summary, Checks) once the HUD is woken with a double-tap or set to always show.</p></div>
              <div class="explanation-settings">
                <label class="toggle" for="auto-explain-terms"><input id="auto-explain-terms" type="checkbox"><span>Explain technical terms automatically</span></label>
                <p class="field-note">Uses your selected answer model and incurs provider charges. AI-generated explanations are not web-verified.</p>
                <p id="explanation-settings-status" class="field-note" role="status"></p>
              </div>
              <fieldset class="toggle-group">
                <legend>Background features</legend>
                ${toggle("copilot-cues", "Live cues", "Short corrections, sums and sourced facts about what was just said pop up on the glasses, in place of the concept and lookup pop-ups")}
                ${toggle("copilot-summarize", "Rolling summary")}
                ${toggle("copilot-concepts", "Concept cards")}
                ${toggle("copilot-conflicts", "Flag conflicting statements")}
                ${toggle("copilot-suggestions", "Suggest questions")}
                ${toggle("copilot-implicit-asks", "Answer things people mention", "Lead times, prices, design choices")}
                ${toggle("copilot-web-grounding", "Use web search", "Billed by the search provider; see the note below")}
                ${toggle("news-search", "Prefer latest news in fact checks", "Recent reporting first, with dated sources. Applies to Live web fact check and Verify")}
                ${toggle("copilot-claims", "Find claims to verify", "Checks tab and the glasses Verify action")}
                ${toggle("copilot-people", "Track people", "People tab; saved with each session")}
              </fieldset>
              <p id="search-provider-note" class="field-note" role="status"></p>
            </section>

            <section class="config-group" aria-labelledby="experience-title">
              <div class="config-group-heading"><h3 id="experience-title">How Helix should help</h3><p>Everything runs on your phone. It connects directly to your selected AI providers.</p></div>
              <div class="field-grid profile-grid">
                <label for="conversation-mode">Conversation mode
                  <select id="conversation-mode">
                    ${PICKER_MODES.map(mode => `<option value="${mode}">${MODE_PROFILES[mode].label}</option>`).join("")}
                  </select>
                </label>
                <label for="response-strategy">Response strategy
                  <select id="response-strategy">
                    <option value="reactive">Reactive</option>
                    <option value="proactive">Proactive</option>
                    <option value="both">Both</option>
                  </select>
                </label>
                <label for="answer-length">Answer length
                  <select id="answer-length">
                    ${ANSWER_LENGTHS.map(id => `<option value="${id}"${id === "standard" ? " selected" : ""}>${answerLengthProfile(id).label}</option>`).join("")}
                  </select>
                </label>
              </div>
              <p id="answer-length-note" class="field-note">${answerLengthProfile("standard").blurb}</p>
              <div class="mode-prompt" data-no-persist>
                <label for="mode-prompt">System prompt for this mode</label>
                <textarea id="mode-prompt" rows="5" maxlength="4000" spellcheck="true"></textarea>
                <p id="mode-prompt-status" class="field-note" role="status"></p>
                <div class="mode-prompt-actions">
                  <button id="mode-prompt-save" class="button button-secondary button-small" type="button">Save prompt</button>
                  <button id="mode-prompt-reset" class="button button-quiet button-small" type="button" disabled>Reset to built-in</button>
                </div>
              </div>
              <div class="mode-prompt" data-no-persist>
                <label for="agenda-pack">Meeting prep (agenda, prepared answers)</label>
                <textarea id="agenda-pack" rows="8" maxlength="20000" spellcheck="false" placeholder="DONE | topic | kw: words | note: reminder | a: prepared answer&#10;RAISE | topic | kw: words | q: English question | ko: Korean meaning&#10;QA | q: question they may ask | a: prepared answer"></textarea>
                <p id="agenda-pack-status" class="field-note" role="status">One line per item. OPINION: approved voice practice (optional in document mode). DONE: settled in prep, shows a light OK note. RAISE: you must bring it up, shows the English line to say. QA: a question they may ask, with your prepared answer. Applies from the next connection.</p>
                <div class="mode-prompt-actions">
                  <button id="agenda-pack-save" class="button button-secondary button-small" type="button">Save prep</button>
                  <button id="agenda-pack-example" class="button button-quiet button-small" type="button">Insert example</button>
                  <button id="agenda-pack-clear" class="button button-quiet button-small" type="button">Clear</button>
                </div>
              </div>
              <fieldset class="toggle-group">
                <legend>Conversation automation</legend>
                <label class="toggle"><input id="auto-question" type="checkbox" /><span>Detect questions</span></label>
                <label class="toggle"><input id="auto-answer" type="checkbox" /><span>Answer automatically</span></label>
                <label class="toggle"><input id="auto-notes" type="checkbox" /><span>Capture useful notes</span></label>
              </fieldset>
            </section>

            <section class="config-group provider-key-group" aria-labelledby="provider-keys-title" data-no-persist>
              <div class="config-group-heading"><h3 id="provider-keys-title">API keys</h3><p>Bring your own keys. No server setup required.</p></div>
              <div class="field-grid provider-key-grid">
                <div class="key-test-field">
                  <label for="openai-api-key">OpenAI API key
                    <input id="openai-api-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="8192" />
                  </label>
                  <div class="key-test-row">
                    <button id="test-openai-key" class="button button-secondary button-small" type="button">Test key</button>
                    <p id="key-test-status" class="field-note key-test-status" role="status" aria-live="polite" data-state="idle">Paste a key, then Test key. Helix checks access, credits and the selected model.</p>
                  </div>
                </div>
                <label for="deepgram-api-key">Deepgram API key
                  <input id="deepgram-api-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="8192" />
                </label>
                <label for="soniox-api-key">Soniox API key
                  <input id="soniox-api-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="8192" />
                </label>
                <label for="omi-api-key">Omi API key (import and automatic import)
                  <input id="omi-api-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="8192" />
                </label>
                <label for="anthropic-api-key">Anthropic (Claude) API key
                  <input id="anthropic-api-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="8192" />
                </label>
                <label for="deepseek-api-key">DeepSeek API key
                  <input id="deepseek-api-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="8192" />
                </label>
                <label for="dashscope-api-key">Alibaba Qwen (Model Studio / DashScope) API key
                  <input id="dashscope-api-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="8192" />
                </label>
                <label for="zhipu-api-key">Zhipu GLM (bigmodel.cn or Z.ai) API key
                  <input id="zhipu-api-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="8192" />
                </label>
                <label for="moonshot-api-key">Moonshot Kimi API key
                  <input id="moonshot-api-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="8192" />
                </label>
                <div class="key-test-row">
                  <button id="test-provider-key" class="button button-secondary button-small" type="button">Test provider key</button>
                  <p id="provider-key-test-status" class="field-note key-test-status" role="status" aria-live="polite" data-state="idle">Qwen and Zhipu keys are region-bound: pick the matching China or International provider. Test sends one tiny request to the selected answer provider.</p>
                </div>
              </div>
              <label class="toggle credential-save-toggle">
                <input id="save-api-keys" type="checkbox" />
                <span>Save API keys on this phone when connecting</span>
              </label>
              <p class="field-note provider-key-disclosure">
                Keys go only to their selected provider over encrypted connections, directly from your phone. Saving uses Even App plugin local storage for convenience; it is not described as Keychain or encrypted secure storage. Keys are never built into the .ehpk. Leave saving off for memory-only use.
              </p>
              <div class="provider-key-actions">
                <button id="clear-provider-keys" class="button button-quiet button-small" type="button">Clear saved API keys</button>
                <p id="provider-key-status" class="field-note provider-key-status" role="status" aria-live="polite"></p>
              </div>
            </section>

            <section class="config-group" aria-labelledby="prompt-title">
              <div class="config-group-heading"><h3 id="prompt-title">Response guidance</h3><p>Your phone applies these instructions directly to model responses.</p></div>
              <label for="instructions">Instructions
                <textarea id="instructions" rows="4" maxlength="8000"></textarea>
              </label>
              <div class="field-grid prompt-grid">
                <label for="sentence-limit">Max answer sentences<input id="sentence-limit" type="number" min="1" max="10" inputmode="numeric" /></label>
              </div>
            </section>

            <section class="config-group" aria-labelledby="audio-source-title" data-no-persist>
              <div class="config-group-heading"><h3 id="audio-source-title">Audio source</h3><p>Where Helix listens. The glasses microphone is the default.</p></div>
              <label for="mic-source">Microphone
                <select id="mic-source" data-no-persist>
                  <option value="glasses">Glasses (default)</option><option value="phone">Phone (untested on hardware)</option><option value="${MAC_TAP_SOURCE}">Mac audio tap (untested on a phone)</option>
                </select>
              </label>
              <p class="field-note">Phone listens with this phone's microphone instead of the glasses. It has not been tested on real hardware, needs the Even app's phone-microphone permission, and cannot tell who is speaking. Use it as a fallback, or to see whether a freeze follows the glasses audio.</p>
              <div id="tap-panel" class="tap-panel" hidden>
                <p class="field-note">Mac audio tap is for calls you take on a Mac with headphones, where the glasses hear neither side. A helper on the Mac sends the call audio (the other party) and the Mac microphone (you) to this phone over the local network, encrypted with the pairing code. The glasses microphone stays off. On the Mac, in the Helix folder, run "npm run tap" and type the code it prints here. The Mac captures only while Helix is listening. For tap audio the far-field noise reduction below is replaced by near-field; Off stays off. Not tested on a phone yet: the Even app may refuse this kind of local connection (docs/AUDIO_TAP.md).</p>
                <label for="tap-code">Pairing code from the Mac helper
                  <input id="tap-code" type="password" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="80" placeholder="six groups of five characters" />
                </label>
                <p id="tap-code-status" class="field-note key-test-status" role="status" aria-live="polite" data-state="idle"></p>
                <label for="tap-mode">How the Mac reaches this phone
                  <select id="tap-mode">
                    <option value="auto">Try both (default)</option><option value="wifi">Same Wi-Fi (helix-tap.local)</option><option value="hotspot">Mac on this iPhone's Personal Hotspot (Wi-Fi or USB)</option>
                  </select>
                </label>
                <label class="toggle" for="tap-save-code"><input id="tap-save-code" type="checkbox" /><span>Save the pairing code on this phone<small>Uses Even App plugin local storage, like saved API keys; not Keychain or encrypted storage. Off: the code is kept in memory until Helix closes.</small></span></label>
                <div class="key-test-row">
                  <button id="tap-reconnect" class="button button-secondary button-small" type="button">Reconnect</button>
                  <p id="tap-state" class="field-note key-test-status" role="status" aria-live="polite" data-state="idle">Enter the pairing code shown by the Mac helper.</p>
                </div>
                <p id="tap-capture" class="field-note" role="status" aria-live="polite" hidden></p>
              </div>
            </section>
            <section class="config-group" aria-labelledby="speech-title">
              <div class="config-group-heading"><h3 id="speech-title">Speech recognition</h3><p>Tell the recogniser what to expect. A change takes effect at the next Connect; during a conversation, at the next quiet moment.</p></div>
              <fieldset id="speech-languages" class="toggle-group speech-languages">
                <legend>Languages spoken in your conversations</legend>
                ${SPEECH_LANGUAGES.filter(item => item.listed).map(item => speechLanguageToggle(item.tag)).join("")}
              </fieldset>
              <p id="speech-languages-note" class="field-note"></p>
              <label for="speech-accuracy">Accuracy
                <select id="speech-accuracy">
                  ${TRANSCRIPTION_ACCURACIES.map(id => `<option value="${id}">${SPEECH_ACCURACY_LABELS[id]}</option>`).join("")}
                </select>
              </label>
              <p id="speech-accuracy-note" class="field-note"></p>
              <label for="speech-noise">Noise reduction
                <select id="speech-noise">
                  <option value="far_field">Far-field (glasses in a room)</option><option value="near_field">Near-field (microphone close to the mouth)</option><option value="off">Off</option>
                </select>
              </label>
              <p class="field-note">OpenAI cleans the audio before recognising it. Far-field is its setting for microphones away from the speaker. Try Off if a distant or quiet speaker goes missing. OpenAI Realtime transcription only.</p>
              ${toggle("speech-keywords", "Spelling hints from People and this conversation", "Names from the People tab and terms explained in the current conversation are sent to OpenAI with the audio as hints for spelling names. At most 40 short terms. OpenAI Realtime transcription only.")}
              ${toggle("speech-silence-gate", "Pause the audio upload during silence", "On (default): nothing is sent while nobody speaks, which saves data and battery. Turn off to send everything if the start of a sentence or a quiet speaker goes missing. OpenAI Realtime transcription only.")}
            </section>

            <section class="config-group" aria-labelledby="diagnostics-title" data-no-persist>
              <div class="config-group-heading"><h3 id="diagnostics-title">Diagnostics</h3><p>If Helix freezes or disappears, reopen it, then copy this and send it to the developer. It keeps the previous run: lifecycle events, stalls, control names, microphone timing and errors. No keys, no transcripts, no audio.</p></div>
              <div class="provider-key-actions">
                <button id="diagnostics-refresh" class="button button-secondary button-small" type="button">Show log</button>
                <button id="diagnostics-copy" class="button button-quiet button-small" type="button">Copy</button>
                <button id="diagnostics-clear" class="button button-quiet button-small" type="button">Clear</button>
              </div>
              <label class="toggle" for="glasses-pixel-art"><input id="glasses-pixel-art" type="checkbox" checked data-no-persist /><span>Pixel art on the glasses<small>Turn off for a text-only glasses display with fewer writes to the glasses. Try this if Helix freezes or the glasses lag.</small></span></label>
              <label for="glasses-write-gap">Pause between glasses updates
                <select id="glasses-write-gap" data-no-persist>
                  <option value="80">Default (80 ms)</option><option value="250">250 ms</option><option value="500">500 ms</option><option value="1000">1 s</option>
                </select>
              </label>
              <p class="field-note">A longer pause puts less load on the glasses link; captions on the glasses update more slowly. Try it if Helix freezes.</p>
              <label class="toggle" for="sdk-audio-log"><input id="sdk-audio-log" type="checkbox" data-no-persist /><span>Let the Even SDK log every audio frame<small>Off by default: the SDK writes each microphone frame to the console, which the Even app forwards to the phone. Turn on only to compare; the log lines "mic" and "mic-sdk" show the cost.</small></span></label>
              <p id="diagnostics-last-exit" class="diagnostics-last-exit" hidden></p>
              <div id="diagnostics-log" class="diagnostics-log" role="log" hidden></div>
            </section>

            <section class="config-group" aria-labelledby="gesture-title">
              <div class="config-group-heading"><h3 id="gesture-title">G2 controls</h3><p>Temple touchpad and R1 ring share the same gestures. Start, pause or disconnect on this phone.</p></div>
              <label class="toggle" for="glasses-always-on"><input id="glasses-always-on" type="checkbox" data-no-persist /><span>Always show the glasses HUD<small>Off (default): the glasses stay blank during a conversation. Answers and cues pop up and disappear when done. Double-tap wakes the full HUD with its menu; double-tap on the menu, or 20 seconds without a gesture, hides it again.</small></span></label>
              <ul class="gesture-list gesture-help" aria-label="Glasses gestures">${gestureHelpLines().map(line => `<li>${gestureLineMarkup(line)}</li>`).join("")}</ul>
              <p class="field-note">The phone follows the glasses: when you switch views with the ring or temple, the matching tab opens here unless you touched the phone in the last 8 seconds.</p>
            </section>
          </div>
        </section>

        <section id="panel-people" class="tabpanel" role="tabpanel" aria-labelledby="tab-people" hidden>
          ${panelHeading("People", "people", `<span class="ai-label">From what was said · AI-extracted</span>`)}
          <div id="people-mount" class="panel-content"></div>
        </section>

        <section id="panel-history" class="tabpanel" role="tabpanel" aria-labelledby="tab-history" hidden>
          ${panelHeading("History", "clock")}
          <div id="history-mount"></div>
        </section>

        <section id="panel-knowledge" class="tabpanel" role="tabpanel" aria-labelledby="tab-knowledge" hidden>
          ${panelHeading("Knowledge", "database")}
          <div id="knowledge-mount"></div>
        </section>
      </div>
    </main>
  `;
}

/* ----------------------------------------------------------- helpers */

/** Tolerates pre-v0.7 snapshot literals (QA fixtures) that lack copilot fields. */
function withSnapshotDefaults(snapshot: PresentationSnapshot): PresentationSnapshot {
  if (snapshot.usage && snapshot.unseen && snapshot.people && snapshot.unseen.knowledge !== undefined) return snapshot;
  const partial: Partial<PresentationSnapshot> = snapshot;
  return {
    ...snapshot,
    people: partial.people ?? [],
    concepts: partial.concepts ?? [], conflicts: partial.conflicts ?? [], suggestions: partial.suggestions ?? [],
    asks: partial.asks ?? [], verifications: partial.verifications ?? [], factChecks: partial.factChecks ?? [],
    answerMeta: partial.answerMeta ?? {},
    usage: partial.usage ?? { costUsd: 0, unknownCostCount: 0, inputTokens: 0, outputTokens: 0, requests: 0, byKind: {} },
    unseen: { answers: 0, concepts: 0, summary: 0, qa: 0, checks: 0, people: 0, history: 0, knowledge: 0, setup: 0, ...partial.unseen },
  };
}

/** v0.8 fields owned by the glasses agent; read defensively so the phone works before/without them. */
export function snapshotHud(snapshot: PresentationSnapshot): HudMirror | undefined {
  const hud = (snapshot as PresentationSnapshot & { hud?: HudMirror }).hud;
  return hud && typeof hud === "object" && typeof hud.view === "string" && typeof hud.updatedAt === "number"
    ? { ...hud, header: String(hud.header ?? ""), body: String(hud.body ?? ""), caption: String(hud.caption ?? "") } : undefined;
}
export function snapshotClaims(snapshot: PresentationSnapshot): CopilotClaim[] {
  const claims = (snapshot as PresentationSnapshot & { claims?: readonly CopilotClaim[] }).claims;
  return Array.isArray(claims) ? claims.filter(claim => claim && typeof claim.id === "string" && typeof claim.text === "string" && claim.text.trim()) : [];
}

function oneLine(text: string): string { return text.replace(/\s+/gu, " ").trim(); }
function cssEscape(value: string): string {
  return typeof CSS !== "undefined" && CSS.escape ? CSS.escape(value) : value.replace(/["\\]/gu, "\\$&");
}
function paragraphSignature(block: Extract<FeedBlock, { type: "paragraph" }>): string {
  return [block.speaker, block.role, ...block.segments.map(item => `${item.id}\u001e${item.body}\u001e${item.occurredAt ?? ""}`), block.partial?.body ?? ""].join("\u001f");
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function iconNode(name: IconName): HTMLElement {
  const wrap = el("span", "card-icon"); wrap.setAttribute("aria-hidden", "true"); wrap.innerHTML = icon(name); return wrap;
}

function actionButton(action: string, label: string, data: { target?: string; id?: string }, className = "button button-quiet button-small"): HTMLButtonElement {
  const button = el("button", className, label || undefined);
  button.type = "button";
  button.dataset.action = action;
  if (data.target !== undefined) button.dataset.target = data.target;
  if (data.id !== undefined) button.dataset.id = data.id;
  return button;
}

function verifyButton(target: string, id: string | undefined, what: string): HTMLButtonElement {
  const button = actionButton("verify", "", { target, ...(id ? { id } : {}) }, "verify-button");
  button.innerHTML = `${icon("shield", "icon verify-icon")}<span>Verify</span>`;
  button.setAttribute("aria-label", `Verify this ${what}`);
  return button;
}

function emptyBlock(iconName: IconName, title: string, copy: string): HTMLElement {
  const block = el("div", "panel-empty");
  const art = el("span", "panel-empty-icon"); art.setAttribute("aria-hidden", "true"); art.innerHTML = icon(iconName);
  block.append(art, el("strong", "", title), el("p", "", copy));
  return block;
}

function sourceList(sources: readonly Citation[]): HTMLElement | undefined {
  const links = sources.map(source => sourceLink(source)).filter((link): link is HTMLAnchorElement => Boolean(link));
  if (!links.length) return;
  const wrap = el("div", "message-sources");
  for (const link of links) { link.className = "source-link"; wrap.append(link); }
  return wrap;
}

function mergeSources(a: readonly Citation[], b: readonly Citation[]): Citation[] {
  const seen = new Set<string>();
  return [...a, ...b].filter(source => !seen.has(source.url) && Boolean(seen.add(source.url)));
}

function setButtonLabel(button: HTMLButtonElement, label: string): void {
  const node = button.querySelector<HTMLElement>(".button-label") ?? button;
  if (node.textContent !== label) node.textContent = label;
}

function originLabel(origin: "copilot" | "insight" | "user"): string {
  return origin === "insight" ? "Term explainer" : origin === "user" ? "You asked" : "Copilot";
}
function askKindLabel(kind: "lookup" | "propose" | "question"): string {
  return kind === "lookup" ? "Web lookup" : kind === "propose" ? "Proposed answer" : "Question";
}
function askStatusLabel(status: "pending" | "done" | "failed"): string {
  return status === "pending" ? "Working" : status === "done" ? "Done" : "Failed";
}
function verificationLabel(status: string): string {
  return ({ supported: "Supported", contradicted: "Contradicted", uncertain: "Uncertain", unavailable: "Unavailable" } as Record<string, string>)[status] ?? status;
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 1_000_000) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  return `${(count / 1_000_000).toFixed(1)}M`;
}

function formatClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

/** "speech→text 1.2 s · first word 0.8 s · total 2.4 s · $0.0012 · gpt-6.1-terra" */
export function answerMetaLine(meta: AnswerMeta | undefined, fallback?: string): string | undefined {
  if (!meta) return fallback;
  const parts: string[] = [];
  if (meta.timing.transcriptionMs !== undefined) parts.push(`speech→text ${formatMs(meta.timing.transcriptionMs)}`);
  if (meta.timing.firstTokenMs !== undefined) parts.push(`first word ${formatMs(meta.timing.firstTokenMs)}`);
  parts.push(`total ${formatMs(meta.timing.endToEndMs)}`);
  if (meta.usage) {
    parts.push(formatUsd(meta.usage.costUsd));
    parts.push(meta.usage.model);
  }
  return parts.join(" · ");
}

/** Phone note under an answer the provider cut short (`answer.completed` with `partial`). */
export const CUT_OFF_NOTE = "Cut off: the provider stopped early. This is what arrived.";

/** One headed group of suggested questions on the Q&A tab. */
export interface SuggestionGroup {
  readonly heading: string;
  /** Shown above the list. */
  readonly note: string;
  /** Shown instead of the list while the group is empty. */
  readonly empty: string;
  /** What a tap does, for the accessible name ("Ask Helix"). */
  readonly tapLabel: string;
  /** Open questions first, the ones already said aloud last. */
  readonly items: readonly CopilotSuggestion[];
  /**
   * What a tap does. "ask" (default): send the question to Helix. "said" (v0.16, lines to say): mark the
   * line as said; nothing is sent.
   */
  readonly action?: "ask" | "said";
  /** Label on an item that is done: "Asked" (default) or "Said". */
  readonly doneLabel?: string;
}
const SDK_KIND_LABELS = (conversationSdk as unknown as { SUGGESTION_KIND_LABELS?: Readonly<Record<string, string>> }).SUGGESTION_KIND_LABELS;
const kindLabel = (kind: "they-ask" | "ask-them") => SDK_KIND_LABELS?.[kind] ?? (kind === "they-ask" ? "They may ask" : "Ask them");
const askedLast = (items: readonly CopilotSuggestion[]) => [...items.filter(item => !item.askedAt), ...items.filter(item => item.askedAt)];
const labelCase = (text: string) => { const lower = text.trim().toLowerCase(); return lower.charAt(0).toUpperCase() + lower.slice(1); };
/** Candidate mode: the SDK prefixes `why` with the kind; the group heading already says it. */
export function suggestionWhyText(why: string | undefined): string {
  return (why ?? "").replace(/^\s*(they may ask|ask them)\s*[:\-–—]\s*/iu, "").trim();
}

/**
 * Q&A tab groups for a mode. Interviewer: probes to ask the candidate. Candidate (`interviewee`):
 * what the interviewer may ask next and what the candidate could ask, by the SDK's optional `kind`
 * ("they-ask" | "ask-them", absent = ask-them). Every other mode: one group named by the mode's ask label.
 * Lines to say (kind "say", v0.16) come first under "Say next" in any mode.
 */
export function suggestionGroups(mode: string | undefined, all: readonly CopilotSuggestion[]): SuggestionGroup[] {
  const profile = modeProfile(mode);
  // v0.16: lines to say (kind "say") are their own group whatever the mode; a tap marks one as said.
  const lines = all.filter(item => item.kind === "say"), suggestions = all.filter(item => item.kind !== "say");
  const sayNext: SuggestionGroup = { heading: SAY_NEXT_TITLE, tapLabel: "Mark as said", action: "said", doneLabel: "Said", items: askedLast(lines),
    note: "Lines you can read out as they are. Tap one when you have said it; hold or use Copy to copy.",
    empty: "Lines you can say next appear here as the conversation develops." };
  if (lines.length) return suggestions.length ? [sayNext, ...questionGroups(profile, suggestions)] : [sayNext];
  // Nothing yet in a mode whose suggestions are lines (Meeting, Learning, Social, Partner).
  if (!suggestions.length && profile.sayLines === true) return [sayNext];
  return questionGroups(profile, suggestions);
}
function questionGroups(profile: ReturnType<typeof modeProfile>, suggestions: readonly CopilotSuggestion[]): SuggestionGroup[] {
  const say = "Tap to ask Helix instead; hold or use Copy to copy.";
  if (profile.id === "interviewee") {
    const theirs = suggestions.filter(item => (item as { kind?: string }).kind === "they-ask");
    const mine = suggestions.filter(item => (item as { kind?: string }).kind !== "they-ask");
    const they: SuggestionGroup = { heading: kindLabel("they-ask"), tapLabel: "Get a reply from Helix", items: askedLast(theirs),
      note: "Questions the interviewer may ask next. Tap one to get a reply you could give; hold or use Copy to copy.",
      empty: "Questions the interviewer is likely to ask next appear here as the interview develops." };
    const ask: SuggestionGroup = { heading: kindLabel("ask-them"), tapLabel: "Ask Helix", items: askedLast(mine),
      note: `Questions you could ask the interviewer. ${say}`,
      empty: "Questions worth asking the interviewer appear here as the interview develops." };
    // Only the groups that have something, in the order the interview needs them; both headings while empty.
    return theirs.length && !mine.length ? [they] : !theirs.length && mine.length ? [ask] : [they, ask];
  }
  if (profile.id === "interviewer") {
    return [{ heading: "Probes to ask", tapLabel: "Ask Helix", items: askedLast(suggestions),
      note: `Follow-up probes for the candidate. Say one aloud. ${say}`,
      empty: "Follow-up probes for the candidate appear here as the interview develops." }];
  }
  return [{ heading: labelCase(profile.askLabel) || "Ask them", tapLabel: "Ask Helix", items: askedLast(suggestions),
    note: `Say these to the other person. ${say}`,
    empty: "Questions worth asking the other person appear here as the conversation develops." }];
}

/** v0.16: the snapshot with the lines the wearer tapped as said marked so (`askedAt`). Same object when nothing changes. */
export function withSaidLines(snapshot: PresentationSnapshot, said: ReadonlyMap<string, string>): PresentationSnapshot {
  if (!said.size || !snapshot.suggestions.some(item => !item.askedAt && said.has(item.id))) return snapshot;
  return { ...snapshot, suggestions: snapshot.suggestions.map(item => !item.askedAt && said.has(item.id) ? { ...item, askedAt: said.get(item.id)! } : item) };
}

/** v0.16.1 Setup "Accuracy" option labels. */
export const SPEECH_ACCURACY_LABELS: Readonly<Record<typeof TRANSCRIPTION_ACCURACIES[number], string>> = { fast: "Fast (words soonest)", balanced: "Balanced", accurate: "Accurate (words later)" };
function speechLanguageToggle(tag: string): string {
  const id = `speech-language-${tag.toLowerCase().replace(/[^a-z0-9]/gu, "-")}`;
  return `<label class="toggle" for="${id}"><input id="${id}" type="checkbox" data-speech-language="${escapeHtml(tag)}" /><span>${escapeHtml(speechLanguageLabel(tag))}</span></label>`;
}
/**
 * v0.16.1 Setup "Speech recognition": the notes under the language list and the accuracy choice, for the
 * ticked languages and the selected transcription. They say what is sent and what is not known; `single`
 * marks the one case that loses speech (one language ticked, so anything else is not expected).
 */
export function speechSetupNotes(languages: readonly string[], provider: string, accuracy: string): { readonly languages: string; readonly single: boolean; readonly accuracy: string } {
  const tags = cleanSpeechLanguages(languages), names = tags.map(speechLanguageLabel);
  const joined = names.length <= 1 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)!}`;
  const expects = tags.length === 0 ? "No language is ticked: recognition gets no hint and follows whatever is spoken. Ticking the languages you speak usually helps."
    : tags.length === 1 ? `Recognition expects ${joined} only. Speech in any other language may be written wrongly or left out. Tick every language spoken in your conversations.`
    : `Recognition expects ${joined}, including switches inside a sentence.`;
  const how = provider === "openai-realtime" ? ""
    : provider === "openai-transcribe" ? " GPT Transcribe takes no language setting: it detects the language of each segment itself."
    : provider === "deepgram" ? " Deepgram is asked for English alone, or for its multilingual mode in every other case; whether that mode covers each ticked language has not been checked."
    : provider === "soniox" ? (tags.length ? " Sent to Soniox as language hints; it still writes other languages it hears." : " Soniox identifies the language itself.")
    : tags.length === 1 ? "" : " This model takes one language at most, so it detects the language of each segment itself.";
  const level = cleanTranscriptionAccuracy(accuracy), delay = transcriptionDelay(level);
  const effect = level === "fast" ? `Words appear soonest (delay "${delay}", as in earlier versions).`
    : `The model waits longer before it writes words (delay "${delay}"). OpenAI says a higher delay can improve accuracy at the cost of latency; how much of either on the glasses has not been measured.`;
  if (provider === "soniox") {
    const wait = level === "accurate" ? "2" : level === "balanced" ? "1.2" : "0.8";
    return { languages: expects + how, single: tags.length === 1,
      accuracy: `Soniox writes words as they are spoken at every setting. This choice sets how long a pause ends a sentence: up to ${wait} s here. A longer wait splits sentences less often; answers and cues start that much later.` };
  }
  const scope = provider === "openai-realtime"
    ? " If OpenAI rejects the setting, Helix drops it, keeps transcribing and notes it in Diagnostics. For text only after each finished sentence, choose GPT Transcribe under Transcription."
    : " Has no effect with the selected transcription: it applies to OpenAI Realtime only.";
  return { languages: expects + how, single: tags.length === 1, accuracy: effect + scope };
}

export function retrievalNote(meta: AnswerMeta | undefined): string | undefined {
  if (!meta) return;
  const { searchedEntries, matched, webUsed } = meta.retrieval;
  if (webUsed && !meta.sources.length) return "web searched · no citations returned";
  if (matched === 0 && !webUsed) return `no memory match (searched ${searchedEntries})`;
  if (matched > 0 && meta.retrieval.knowledge === "openai") return `${matched} passage${matched === 1 ? "" : "s"} from OpenAI knowledge base`;
  if (matched > 0) return `${matched} memory match${matched === 1 ? "" : "es"} of ${searchedEntries}`;
  return;
}

export function mascotStateFor(snapshot: Pick<PresentationSnapshot, "status" | "error" | "feed" | "asks">): MascotState {
  if (snapshot.status === "failed" || snapshot.error) return "error";
  if (snapshot.feed.some(item => item.kind === "answer" && item.streaming)) return "speaking";
  const last = [...snapshot.feed].reverse().find(item => item.kind === "question" || item.kind === "answer");
  if (ACTIVE.includes(snapshot.status) && (last?.kind === "question" || snapshot.asks.some(ask => ask.status === "pending"))) return "thinking";
  if (snapshot.status === "listening") return "listening";
  return "idle";
}

/** Copilot tabs whose content is built from the snapshot (renderPanel). */
const COPILOT_PANELS = ["concepts", "summary", "qa", "checks"] as const satisfies readonly CompanionTab[];

/**
 * Decides when a copilot panel is rebuilt. A hidden tab's panel is neither signed nor built: it is
 * marked stale and built when the tab is shown. A shown one is built when its signature changed.
 */
export class PanelGate {
  private readonly signatures = new Map<string, string>();
  private readonly stale = new Set<string>();
  /** True when the panel must be rebuilt now. `signature` is only called for a shown tab. */
  public due(tab: string, shown: boolean, signature: () => string): boolean {
    if (!shown) { this.stale.add(tab); return false; }
    this.stale.delete(tab);
    const next = signature();
    if (this.signatures.get(tab) === next) return false;
    this.signatures.set(tab, next);
    return true;
  }
  /** The tab was skipped while hidden since it was last shown. */
  public isStale(tab: string): boolean { return this.stale.has(tab); }
}

/** The mirror screen is rebuilt unless it is already painted, was visible before, and is scrolled out of view. */
export function shouldPaintMirror(state: { readonly offscreen: boolean; readonly wasHidden: boolean; readonly painted: boolean }): boolean {
  return !(state.offscreen && !state.wasHidden && state.painted);
}

export function panelSignature(tab: CompanionTab, snapshot: PresentationSnapshot): string {
  const connected = ACTIVE.includes(snapshot.status);
  switch (tab) {
    case "concepts": {
      // What renderConcepts reads from the feed: whether each concept's transcript line is still there.
      const ids = snapshot.concepts.some(concept => concept.transcriptId) ? new Set(snapshot.feed.map(item => item.id)) : undefined;
      return JSON.stringify([snapshot.concepts, snapshot.concepts.map(concept => !!concept.transcriptId && !!ids?.has(concept.transcriptId))]);
    }
    case "summary": return JSON.stringify([snapshot.summary ?? null, snapshot.notebook?.todos, snapshot.notebook?.notes, snapshot.glasses.mode, connected]);
    case "qa": return JSON.stringify([snapshot.suggestions, snapshot.asks, connected, snapshot.cues ?? [], snapshot.cuesEnabled === true, modeProfile(snapshot.glasses.mode).id,
      snapshot.feed.filter(item => item.kind === "question").map(item => [item.id, item.questionKind, item.body])]);
    case "checks": return JSON.stringify([snapshotClaims(snapshot), (snapshot as PresentationSnapshot & { verifying?: readonly string[] }).verifying ?? [], snapshot.conflicts, snapshot.verifications, snapshot.factChecks]);
    default: return "";
  }
}

function selectLabel(select: HTMLSelectElement): string {
  return select.selectedOptions[0]?.textContent?.trim() || select.value;
}

export interface ConversationFeedScrollMetrics {
  readonly scrollHeight: number;
  readonly scrollTop: number;
  readonly clientHeight: number;
}

export function shouldAutoScrollConversationFeed(
  metrics: ConversationFeedScrollMetrics,
  threshold = 48,
): boolean {
  const distanceFromBottom = metrics.scrollHeight - metrics.clientHeight - metrics.scrollTop;
  return distanceFromBottom <= threshold;
}

/** v0.13 page scroll helpers (pure). */
export interface FeedEdges { readonly endBottom: number | undefined; readonly viewportHeight: number; readonly composerHeight: number }
/** A message this far below the composer still counts as "the reader sees the end of the feed". */
export const FEED_FOLLOW_SLACK_PX = 48;
/**
 * How far the page must scroll (px) for the feed's last message to sit just above the sticky composer.
 * <= 0: already visible. Infinity: nothing is laid out (empty feed or hidden tab), so never follow.
 */
export function feedFollowDelta(edges: FeedEdges): number {
  if (edges.endBottom === undefined || !(edges.viewportHeight > 0)) return Number.POSITIVE_INFINITY;
  return edges.endBottom - (edges.viewportHeight - edges.composerHeight - 8);
}
/**
 * After a tab switch: the scroll position that puts the new panel's top right under the stuck tab bar,
 * or undefined when the page is not scrolled into the panels (the header stays where it is).
 * `panelsTop` and `pinnedBottom` (bottom edge of the tab bar) are viewport coordinates.
 */
export function panelScrollTop(metrics: { readonly scrollTop: number; readonly panelsTop: number; readonly pinnedBottom: number }): number | undefined {
  const overshoot = metrics.pinnedBottom - metrics.panelsTop;
  return overshoot > 1 ? Math.max(0, metrics.scrollTop - overshoot) : undefined;
}

/**
 * JSON of a snapshot array / object, serialized once per reference. The presentation keeps the
 * same sources, memory sources and meta objects between snapshots and replaces them on change.
 */
const jsonByReference = new WeakMap<object, string>();
function stableJson(value: object): string {
  let json = jsonByReference.get(value);
  if (json === undefined) { json = JSON.stringify(value); jsonByReference.set(value, json); }
  return json;
}

export function feedItemSignature(item: FeedItem, meta?: AnswerMeta): string {
  return [
    item.kind,
    item.partial ? "cut-off" : "",
    item.label,
    item.body,
    item.meta ?? "",
    item.streaming ? "streaming" : "settled",
    item.sources ? stableJson(item.sources) : "[]",
    item.memorySources ? stableJson(item.memorySources) : "[]",
    meta ? stableJson(meta) : "",
  ].join("\u001f");
}

/** Status line while the Mac audio tap is the audio source: the same copy, except that it names what Helix listens through. */
export function tapStatusDetail(status: string, error?: string): string {
  return !error && status === "listening" ? "Listening through the Mac audio tap" : statusDetail(status, error);
}

export function statusDetail(status: string, error?: string): string {
  if (error) return error;
  switch (status) {
    case "ready": return "Glasses ready. Connect to begin.";
    case "connecting": return "Preparing direct provider connections";
    case "authorizing": return "Starting the conversation session";
    case "connected": return "Connected. Start listening when ready.";
    case "listening": return "Listening through the G2 microphone";
    case "paused": return "Paused. Resume when you are ready.";
    case "stopped": return "Conversation ended";
    case "exited": return "Session stopped. Reopen Helix to connect again.";
    case "failed": return "Something needs attention";
    default: return "Preparing the G2 display";
  }
}

function glassesDetail(status: string): string {
  switch (status) {
    case "ready": return "HUD ready · connect to start";
    case "connected":
    case "listening":
    case "paused": return "Live HUD · swipe for views";
    case "failed":
    case "stopped":
    case "exited": return "Display blank";
    default: return "Preparing";
  }
}
