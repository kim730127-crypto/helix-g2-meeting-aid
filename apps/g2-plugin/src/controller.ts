import { PracticeMic } from './practice-mic';
import {
  AudioInputSource,
  AudioSpeakerRole,
  type AudioEvent,
  type EvenHubEvent,
} from "@evenrealities/even_hub_sdk";
import { countDiagnostic, mainThreadPressure, recordDiagnostic, setDiagnosticsLine } from "./diagnostics";
import { micHandlerBegin, micHandlerEnd, noteMicDropped, noteMicSend } from "./mic-probe";
import {
  HelixConversationClient,
  InMemoryNoteSink,
  DirectConversationTransport,
  buildTranscriptionKeywords,
  describeTranscriptionStats,
  type TranscriptionSettings,
  type TranscriptionStats,
  type ConversationTransport,
  type ConversationClientState,
  type Speaker,
  type ContextScope,
  LocalHistoryStore,
  importOmiConversations,
  type HistorySession,
  type HistoryEntry,
  type RetrievedMemory,
  type RetrievalStats,
  type RetrievalTiming,
  type OmiImportOptions,
  type FactCheckResult,
  type ContextInsight,
  type DirectConversationOptions,
  type GatewayEvent,
  type CopilotTransport,
  type CopilotCallbacks,
  type KeyTestResult,
  testOpenAIKey,
  type CopilotPerson,
  type KnowledgeStats,
  type PersonAggregate,
  type SessionKnowledge,
  type OmiExportResult,
  exportToOmi,
} from "@helix/conversation-sdk";
import { markdownImportText, markdownSession, omiExportSummary, omiImportErrorText, omiImportText, sessionMarkdown as toSessionMarkdown, vaultFiles as toVaultFiles, type MarkdownFile, type MarkdownFileOutcome } from "./knowledge-panel"; // phone agent
import { MarkdownImportPlanner, withSavedAdditions, type OmiImportProgress } from "@helix/conversation-sdk"; // v0.16 imports
import { MAC_TAP_SOURCE, MacTapLink, tapCaptureBroken, tapCaptureText, tapDiagnosticsLine, tapReasonText, type MicSource, type TapSettings, type TapView } from "./mac-tap"; // v0.17 Mac audio tap
import { SpeakerRoleTally, normalizedRms, type AudioTapClientOptions, type AudioTapFrame, type AudioTapSocketFactory } from "@helix/conversation-sdk";
import { joinConcept } from "./history-panel";
import { historyScopeIds, proposeHistoryCleanup, type HistoryCleanupProposal, type HistoryRemoveScope } from "@helix/conversation-sdk"; // v0.16 history clean-up
import { firstAccessibleModel } from "@helix/conversation-sdk";
import { DEFAULT_COPILOT_MODEL, answerProviderInfo, directEndpoint, providerModel, testProviderKey, type ProviderKeyTestResult } from "@helix/conversation-sdk";
import { RehearsalPlayer, rehearsalScript, type RehearsalResult } from "./rehearsal";
import {
  pcmS16LeBytesToSamples,
  routeEvenHubEvent,
} from "./even-event-router";
import type { GlassesRenderBridge } from "./glasses-renderer";
import type { GlassesSurface, HudCommand, HudGesture, HudView } from "./glasses-hud";
import type { ConversationPresentation } from "./presentation";
import {
  providerCredentialsForSession,
  persistedConfigFromForm,
  type LocalConfigStore,
  type SessionFormState,
  loadPersistedConfig,
  CONFIG_STORAGE_KEY,
  DEFAULT_CONFIG,
  type PluginConfig,
  copilotSettingsFromConfig,
  cuesEnabled,
  applyModePreset,
  CONVERSATION_MODES,
  type ConversationMode,
  pinnedSpeechLanguage,
  spokenLanguages,
} from "./config";
import { cueHistoryEntry, modeProfile, summarizeSession, parseAgendaPack, type AgendaParseResult, type CopilotCue, type CopilotSuggestion } from "@helix/conversation-sdk";
import { agendaNoticeCue } from "./agenda-cue";
import { agendaPackProblem, cleanAgendaPack } from "./config";
import { SessionNotebook, applyTodoOp, type SessionNotebookData, type TodoOp } from "@helix/conversation-sdk";
import { EMPTY_OPENAI_KNOWLEDGE, cleanOpenAIKnowledgeState, deleteOpenAIKnowledge, syncOpenAIKnowledge, type KnowledgeDocument, type KnowledgeSyncProgress, type OpenAIKnowledgeState } from "@helix/conversation-sdk";
import { MIN_RECAP_TRANSCRIPT_CHARS, SESSION_DIGEST_ENDPOINT, SESSION_DIGEST_PROMPT_VERSION, fallbackSessionRecap, isAutoSessionTitle, removeOpenAIKnowledgeDocument, sessionHasContent, sessionRecap, spokenChars, type SessionDigest, type UsageRecord } from "@helix/conversation-sdk";
import type { ShortcutActionId } from "./shortcut-actions";
import { ingestPdfs, type PdfDocumentText, type PdfFileStatus, type PdfInput, type PdfParser } from "@helix/conversation-sdk"; // v0.13 knowledge I/O

/** Where answers look up saved knowledge: on this phone (BM25) or in the user's OpenAI vector store. */
export type KnowledgeSource = "local" | "openai";
/** v0.12 knowledge base status for the Knowledge tab. */
export interface KnowledgeBaseView {
  readonly source: KnowledgeSource;
  /** Sessions currently in the OpenAI store / sessions saved on this phone that are not in it or changed since. */
  readonly synced: number; readonly pending: number;
  /** v0.13: sessions removed on this phone whose file is still in the OpenAI store (removed there by the next sync). */
  readonly removals: number;
  readonly hasStore: boolean; readonly syncedAt?: string;
  readonly syncing?: KnowledgeSyncProgress;
  readonly notice?: string;
}
export const OPENAI_KNOWLEDGE_STORAGE_KEY = "helix.openai.knowledge.v1";
// ---- v0.13 knowledge I/O: Omi auto-import and PDF ingestion ----
/** Holds the switch and the last outcome only. Never a key and never conversation text. */
export const OMI_AUTO_IMPORT_STORAGE_KEY = "helix.omi.auto-import.v1";
/** Gap between automatic Omi imports while the app is open, and before a retry after a failure. */
export const OMI_AUTO_IMPORT_INTERVAL_MS = 30 * 60_000;
export const OMI_AUTO_IMPORT_RETRY_MS = 5 * 60_000;
/** The first automatic import reads this many days back; later ones start a day before the last success. */
export const OMI_AUTO_IMPORT_FIRST_DAYS = 14;
export type AutoImportReason = "startup" | "interval" | "resume" | "enabled" | "manual";
export type AutoImportOutcome = "disabled" | "not-ready" | "no-key" | "busy" | "not-due" | "imported" | "failed";
export interface AutoImportView {
  readonly enabled: boolean; readonly running: boolean;
  readonly lastAttemptAt?: string; readonly lastSuccessAt?: string; readonly lastImported?: number;
  /** Why the last attempt did not import (missing key, Omi error, storage full). */
  readonly lastError?: string;
  /** v0.16: Omi imports (automatic and by hand) keep summaries and no transcripts. Absent: off. */
  readonly summariesOnly?: boolean;
}
// ---- v0.16 imports ----
/** The Omi import card: its own progress and outcome, whatever else the status line says. */
export interface OmiImportView {
  readonly running: boolean;
  /** Progress while running, then the outcome with counts and reasons. "" before the first import. */
  readonly message: string;
  readonly imported: number; readonly skipped: number; readonly failed: number;
}
/** One note to import. `text` may be a function, so a file is read only when its turn comes. */
export interface MarkdownImportItem {
  readonly name: string; readonly text: string | (() => Promise<string>);
  /** Path inside the vault, or the link the note came from. */ readonly path?: string;
  /** File.lastModified (ms): the date of a note that has none of its own. */ readonly lastModified?: number;
  /** Pasted text: never replaces another note with the same title. */ readonly pasted?: boolean;
}
export interface MarkdownImportProgress { /** Notes finished so far. */ readonly done: number; readonly total: number; /** The note being read now. */ readonly name: string }
export interface MarkdownImportResult {
  readonly imported: number; readonly sessionIds: string[]; readonly failed: { name: string; error: string }[];
  /** Notes left out without an error (the same note twice in one import). */
  readonly skipped: { name: string; reason: string }[];
  /** Imported notes that the import limits shortened, with what was cut. */
  readonly truncated: { name: string; detail: string }[];
  /** One outcome per note, in the order given. */
  readonly files: MarkdownFileOutcome[];
  /** The outcome as one line for the card. */
  readonly message: string;
}
// ---- end v0.16 imports ----
export interface PdfImportView { readonly running: boolean; readonly parser?: PdfParser; readonly files: readonly PdfFileStatus[] }
export interface PdfImportRequest {
  readonly parser: PdfParser;
  /** OpenAI key from Setup (in memory). Needed for the OpenAI parser; also used to sync the result to the OpenAI knowledge base when that is selected. */
  readonly openaiKey?: string;
  /** On-phone text extractor (pdf-local.ts, lazy-loaded by the panel). Needed for the local parser. */
  readonly extractLocal?: (data: Uint8Array, options: { signal?: AbortSignal; maxPages: number }) => Promise<PdfDocumentText>;
}
// ---- end v0.13 knowledge I/O ----
export interface HistoryState {
  readonly knowledge: KnowledgeBaseView;
  readonly autoImport: AutoImportView;
  readonly pdfImport: PdfImportView;
  readonly omiImport: OmiImportView;
  readonly sessions: HistorySession[];
  readonly status: string;
  readonly importing: boolean;
  readonly useLocalMemory: boolean;
  readonly liveWebFactCheck: boolean;
  readonly autoExplainTerms: boolean;
  readonly settingsError?: string;
}
export type ImportOmiRequest = Omit<OmiImportOptions, "store" | "signal" | "onProgress">;

export interface G2BridgePort extends GlassesRenderBridge, LocalConfigStore {
  audioControl(isOpen: boolean, source?: AudioInputSource): Promise<boolean>;
  shutDownPageContainer(exitMode?: number): Promise<boolean>;
  onEvenHubEvent(callback: (event: EvenHubEvent) => void): () => void;
}

/** v0.8 lifecycle: survives a WebView reclaim (Even docs: localStorage survives). Never holds keys. */
export const LIFECYCLE_STORAGE_KEY = "helix.lifecycle.v1";
export interface LifecycleFlag {
  readonly connected: boolean; readonly listening: boolean; readonly at: number;
  /** v0.13: history record of the interrupted session, so tap-to-resume continues it instead of starting another. */
  readonly sessionId?: string;
}
/** v0.13: a resume within this long of the interrupted session's last saved line continues that session in History. */
export const RESUME_SAME_SESSION_MS = 30 * 60 * 1000;
/** What History removal reports back to the panel. */
export interface HistoryRemoval { readonly removed: number; readonly failed: number; readonly pendingInOpenAI: number; readonly message: string }
/** v0.16: what the wearer ticked in History -> Clean up. A merge moves `fromId` (the later session) into `intoId`. */
export interface HistoryCleanupPlan { readonly remove: readonly string[]; readonly merge: readonly { readonly fromId: string; readonly intoId: string }[] }
export interface HistoryCleanupResult extends HistoryRemoval {
  readonly merged: number;
  /** Ticked removals and merges left alone because the session no longer qualifies (it gained a summary, a to-do, more speech). */
  readonly skipped: number;
}
/** One model call over a saved transcript (the transport's own fetch, or the Setup key path). */
type DigestRunner = (session: { title: string; lines: readonly { speaker: string; text: string }[] }) => Promise<SessionDigest>;
export const RESUME_PROMPT = "Session paused while Helix was in the background · tap to resume";
export const CONNECT_PROMPT = "Helix is not connected · tap to connect";
/** A flag older than this is not offered for resume. */
const LIFECYCLE_MAX_AGE_MS = 12 * 60 * 60 * 1000;
/** v0.15: the microphone is paused after this long with no detected speech (G2ConversationController.micIdlePauseMs; 0 turns it off). */
export const MIC_IDLE_PAUSE_MS = 10 * 60 * 1000;
/** Glasses line for the idle auto-pause. A glasses tap, or Resume on the phone, starts listening again. */
export const MIC_IDLE_INTERACTION = "PAUSED · NO SPEECH · TAP TO RESUME";

export class G2ConversationController {
  private client?: HelixConversationClient;
  private unsubscribeClientEvent?: () => void;
  private unsubscribeClientState?: () => void;
  private unsubscribeHub?: () => void;
  private unsubscribePresentation?: () => void;
  private audioSendChain: Promise<void> = Promise.resolve();
  private lastFrameSpeaker: Speaker = { label: "Speaker", role: "unknown" };
  private micOn = false;
  private initialized = false;
  private disposed = false;
  private controlChain: Promise<void> = Promise.resolve();
  private holding = false;
  private holdOpenedMic = false;
  private exiting = false;
  private clickTimer?: ReturnType<typeof setTimeout>;
  private readonly history: LocalHistoryStore;
  private historyStatus = "Loading local history…";
  private settingsError?: string;
  private readonly historyListeners = new Set<(state: HistoryState) => void>();
  private importAbort?: AbortController;
  private importCompletion?: Promise<void>;
  private archiveQueue: Promise<void> = Promise.resolve();
  private readonly historyDeletions = new Map<string, Promise<void>>();
  // ---- history write coalescing (v0.9) ----
  /** Explicit bulk history writes (imports) in progress: they write through instead of coalescing. */
  private bulkHistoryWrites = 0;
  /**
   * Coalescing window for live-session history writes (LocalHistoryStore.writeDelayMs). 0 (default, tests)
   * writes through; app bootstrap sets LIVE_HISTORY_WRITE_DELAY_MS. Pending writes are saved by
   * flushHistory() (page hidden/frozen), disconnect(), dispose(), deletions and imports.
   */
  public liveHistoryWriteDelayMs = 0;
  /** v0.15: longest Stop / exit wait for history to be saved. Past it the save goes on in the background and Stop still completes. */
  public historyTeardownWaitMs = 5000;
  /** v0.15: the saved session list (a copy and a sort of every session), kept until the store saves a change. */
  private savedSessionsCache?: { revision: number; sessions: readonly HistorySession[] };
  private readonly knowledgeStamps = new WeakMap<HistorySession, string>();
  /** Longest an answer waits for the saved-knowledge search before going out without it (0: no limit). */
  public knowledgeSearchDeadlineMs = 2500;
  // ---- end history write coalescing ----
  private settingsQueue: Promise<void> = Promise.resolve();
  private config: PluginConfig = DEFAULT_CONFIG;
  private localMemoryEnabled = true;
  private knowledgeSource: KnowledgeSource = "local";
  private openaiKnowledge: OpenAIKnowledgeState = EMPTY_OPENAI_KNOWLEDGE;
  private knowledgeSync?: { abort: AbortController; progress: KnowledgeSyncProgress };
  private knowledgeNotice?: string;
  private knowledgeWrite: Promise<void> = Promise.resolve();
  private webCheckEnabled = false;
  private autoExplainEnabled = true;
  private transport?: ConversationTransport;
  private session?: HistorySession;
  // Live callbacks retain session identity after its archive is deleted.
  private archiveSessionId?: string;
  private manualRevision = 0;
  private readonly transcriptRevisions = new Map<string, number>();
  private readonly memoryByQuestion = new Map<string, RetrievedMemory[]>();
  // ---- v0.13 post-conversation summary ----
  /** OpenAI key of the live session (memory only), for the summary written when it ends. */
  private sessionKey?: string;
  /** The live session once its history record has been issued (it is saved with its first content). */
  private recordedSessionId?: string;
  /** Sessions whose summary call is in flight. */
  private readonly recapJobs = new Map<string, Promise<void>>();
  /** Sessions merged into another this run (interrupted + resumed): old id -> the record that now holds it. */
  private readonly mergedInto = new Map<string, string>();
  /** False: sessions end with the on-phone fallback title only (no model call). */
  public summarizeOnEnd = true;
  // ---- end post-conversation summary ----
  private rehearsal?: RehearsalPlayer;
  private modelAccess?: { key: string; ids: Promise<string[] | undefined> };
  private readonly modelAccessListeners = new Set<(access: { accessible: string[]; model: string; copilotModel: string }) => void>();
  // ---- lifecycle state (glasses agent) ----
  private resumeHandler?: (flag: LifecycleFlag) => Promise<void> | void;
  private resumeFlag?: LifecycleFlag;
  private lastResumeAt = 0;
  private overlayAt = 0;
  private lifecycleWrite: Promise<void> = Promise.resolve();
  private lastLifecycle?: string;

  public constructor(
    private readonly bridge: G2BridgePort,
    /** GlassesHud (default) or GlassesRenderer (answers-only layout). */
    private readonly renderer: GlassesSurface,
    private readonly presentation: ConversationPresentation,
    private readonly transportFactory: (options?: DirectConversationOptions) => ConversationTransport = options => new DirectConversationTransport(options),
  ) { this.history = new LocalHistoryStore(bridge); }

  public historySnapshot(): HistoryState {
    return { knowledge: this.knowledgeBase(), autoImport: this.autoImportView(), pdfImport: this.pdfImportView(), omiImport: this.omiImportView(), sessions: this.savedSessions().slice(), status: this.settingsError ?? this.historyStatus, settingsError: this.settingsError, importing: !!this.importAbort,
      useLocalMemory: this.localMemoryEnabled, liveWebFactCheck: this.webCheckEnabled, autoExplainTerms: this.autoExplainEnabled };
  }
  /**
   * v0.15: one archive pass per saved change, not per emit: status-only emits (one or two per archived
   * line) and the knowledge-base counts reuse it. The objects are shared with listeners: read only.
   */
  private savedSessions(): readonly HistorySession[] {
    const revision = this.history.revision;
    if (this.savedSessionsCache?.revision !== revision) this.savedSessionsCache = { revision, sessions: this.history.listSessions() };
    return this.savedSessionsCache.sessions;
  }
  public subscribeHistory(listener: (state: HistoryState) => void): () => void {
    this.historyListeners.add(listener); listener(this.historySnapshot());
    return () => this.historyListeners.delete(listener);
  }
  public listHistorySessions(): HistorySession[] { return this.history.listSessions(); }
  public searchHistory(query: string): RetrievedMemory[] { return this.history.search(query); }
  public openHistorySession(id: string): { session: HistorySession; entries: HistoryEntry[] } | undefined {
    const session = this.history.getSession(id); // v0.11.1: not listSessions(), which clones the whole archive per call
    return session ? { session, entries: this.history.getEntries(id) } : undefined;
  }
  /** Cheap change stamp for list rows: saved entry count of a session. */
  public historyEntryCount(id: string): number { return this.history.entryCount(id); }
  /** The session an entry was saved in (memory provenance), or undefined. */
  public historySessionOfEntry(entryId: string): HistorySession | undefined {
    const id = this.history.sessionIdOfEntry(entryId);
    return id ? this.history.getSession(id) : undefined;
  }
  // ---- v0.13 history: content, recap and removal ----
  /** False for a Helix record with nothing in it (kept out of the list; pruned on load). */
  public historySessionHasContent(session: HistorySession): boolean {
    return session.source !== "helix" || sessionHasContent(session, this.history.entryCount(session.id));
  }
  /** True while the post-conversation summary of this session is being written. */
  public sessionSummaryPending(id: string): boolean { return this.recapJobs.has(id); }
  /** Resolves when no post-conversation summary is running (tests, and before the page goes away). */
  public async recapSettled(): Promise<void> { while (this.recapJobs.size) await Promise.all([...this.recapJobs.values()]); }
  /**
   * Removes sessions everywhere they are kept: the history index and every shard chunk (so local
   * retrieval, People and the knowledge map no longer see them) and, when a session was synced, its
   * file in the OpenAI knowledge base. `key` is the OpenAI key from Setup; without it, or when OpenAI
   * cannot be reached, the file stays listed as pending removal and the next Sync removes it.
   * Caller confirms the user-triggered removal before calling this API.
   */
  public async removeHistorySessions(ids: readonly string[], key = ""): Promise<HistoryRemoval> {
    let removed = 0, failed = 0;
    const gone: string[] = [];
    for (const id of new Set(ids)) {
      try { await this.deleteHistorySession(id); removed++; gone.push(id); } catch { failed++; }
    }
    const pendingInOpenAI = await this.forgetOpenAIKnowledge(gone, key);
    const message = `${removed === 1 ? "Session" : `${removed} sessions`} removed from this phone and local retrieval.`
      + (failed ? ` ${failed} could not be removed.` : "")
      + (pendingInOpenAI ? ` ${pendingInOpenAI === 1 ? "It is" : `${pendingInOpenAI} are`} still in your OpenAI knowledge base until the next Sync (Knowledge tab).` : "");
    if (removed || failed) this.setHistoryStatus(message);
    return { removed, failed, pendingInOpenAI, message };
  }
  /** Removes the uploaded files of deleted sessions now when a key is at hand; returns how many are left for the next sync. */
  private async forgetOpenAIKnowledge(ids: readonly string[], key: string): Promise<number> {
    const synced = ids.filter(id => this.openaiKnowledge.files[id]);
    if (!synced.length) return 0;
    let left = synced.length;
    if (key.trim() && !this.knowledgeSync) {
      const fetcher = this.keyTestFetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
      for (const id of synced) {
        try { this.openaiKnowledge = await removeOpenAIKnowledgeDocument(fetcher, key, this.openaiKnowledge, id); left--; } catch { /* stays pending: the next sync removes it */ }
      }
      await this.saveKnowledge();
    }
    this.emitHistory();
    return left;
  }
  // ---- end v0.13 history ----
  // ---- v0.16 history: clean-up and remove all ----
  /** Sessions a bulk action leaves alone: the live one, ones being removed or summarised, and ones whose saved lines cannot be read. */
  private historyBulkSkip(): Set<string> {
    return new Set([...(this.session ? [this.session.id] : []), ...this.historyDeletions.keys(), ...this.recapJobs.keys(), ...this.history.corruptSessionIds()]);
  }
  /** What History -> Clean up would do (see proposeHistoryCleanup). Nothing changes until applyHistoryCleanup. */
  public historyCleanupProposal(): HistoryCleanupProposal {
    return proposeHistoryCleanup(this.savedSessions().map(session => ({ session, entries: this.history.getEntries(session.id) })), { skip: this.historyBulkSkip() });
  }
  /**
   * Carries out the ticked part of a clean-up: merges first (oldest first, so a chain A + B + C ends
   * up in A), then removals through removeHistorySessions. Only what is in `plan` is touched, and only
   * what clean-up would still propose now: the preview may be minutes old, and a session that gained a
   * summary, a to-do or more speech since is left alone and counted in `skipped`.
   * A merge drops the two generated summaries (they no longer cover the session): the two overviews stay,
   * joined, and with a key and summaries on, one new summary of the whole session is written.
   * Caller shows the preview and confirms before calling this API.
   */
  public async applyHistoryCleanup(plan: HistoryCleanupPlan, key = ""): Promise<HistoryCleanupResult> {
    const skip = this.historyBulkSkip(), moved = new Map<string, string>(), gone: string[] = [], survivors = new Set<string>();
    let mergeFailed = 0, stale = 0;
    const offered = new Set(this.historyCleanupProposal().merges.map(merge => `${merge.fromId}\n${merge.intoId}`));
    const startOf = (id: string) => Date.parse(this.history.getSession(id)?.startedAt ?? "");
    const pairs = [...plan.merge].sort((a, b) => startOf(a.fromId) - startOf(b.fromId));
    for (const pair of pairs) {
      const into = moved.get(pair.intoId) ?? pair.intoId, from = this.history.getSession(pair.fromId), target = this.history.getSession(into);
      if (!from || !target || from.id === target.id || from.source !== "helix" || target.source !== "helix" || skip.has(from.id) || skip.has(target.id)) { mergeFailed++; continue; }
      if (!offered.has(`${pair.fromId}\n${pair.intoId}`)) { stale++; continue; }
      try {
        const titled = !!target.recap || !isAutoSessionTitle(target, this.history.getEntries(into));
        await this.history.mergeSession(from.id, into);
        moved.set(from.id, into); gone.push(from.id); survivors.add(into); this.mergedInto.set(from.id, into); this.titles.delete(from.id); this.titles.delete(into);
        // mergeSession drops both overviews and recaps: keep what they said (and a generated title) until a new summary is written.
        const overview = [target.overview, from.overview].map(text => text?.trim()).filter(Boolean).join(" ");
        const record = overview || target.recap || from.recap ? this.openHistorySession(into) : undefined;
        if (record) await this.history.updateSessionRecap(into, { ...(overview ? { overview } : {}), recap: { origin: "fallback" as const, generatedAt: new Date().toISOString() },
          ...(titled ? {} : { title: from.recap ? from.title : fallbackSessionRecap(record.session, record.entries).title }) }).catch(() => undefined);
      } catch { mergeFailed++; }
    }
    if (gone.length) { try { await this.history.flush(); } catch { /* reported by the next save */ } }
    // A merged-away session's file in the OpenAI knowledge base goes too; the surviving session is re-sent by the next Sync.
    const mergedPending = gone.length ? await this.forgetOpenAIKnowledge(gone, key) : 0;
    // One summary call per surviving session, as at a session end (same switch, same minimum of speech).
    if (key.trim() && this.summarizeOnEnd && !this.disposed) for (const id of survivors) {
      const record = this.openHistorySession(id);
      if (!record || this.recapJobs.has(id) || spokenChars(record.entries) < MIN_RECAP_TRANSCRIPT_CHARS) continue;
      const fetcher = this.keyTestFetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init)), model = this.digestModel();
      const job = this.writeRecap(id, model, session => summarizeSession(fetcher, key, model, session, { onUsage: usage => this.presentation.applyUsage(usage) })).catch(() => undefined) // the joined overviews stay
        .finally(() => { if (this.recapJobs.get(id) === job) this.recapJobs.delete(id); if (!this.disposed) this.emitHistory(); });
      this.recapJobs.set(id, job);
    }
    // Removals are checked against what is true now, after the merges: a session a merge just filled stays.
    const still = new Set(this.historyCleanupProposal().removals.map(item => item.id));
    const wanted = [...new Set(plan.remove)].filter(id => !moved.has(id) && !skip.has(id));
    const remove = wanted.filter(id => still.has(id) || !this.history.getSession(id));
    stale += wanted.length - remove.length;
    const removal: HistoryRemoval = remove.length ? await this.removeHistorySessions(remove, key) : { removed: 0, failed: 0, pendingInOpenAI: 0, message: "" };
    const merged = gone.length, pendingInOpenAI = removal.pendingInOpenAI + mergedPending;
    const message = [merged ? `${merged === 1 ? "1 session" : `${merged} sessions`} merged into the one before.` : "", mergeFailed ? `${mergeFailed} could not be merged.` : "",
      removal.message || (merged || mergeFailed || stale ? "" : "Nothing was changed."),
      stale ? `${stale} left as ${stale === 1 ? "it is: it" : "they are: they"} changed after the list was made.` : "",
      mergedPending && !removal.pendingInOpenAI ? "The OpenAI knowledge base catches up at the next Sync (Knowledge tab)." : ""].filter(Boolean).join(" ");
    this.setHistoryStatus(message);
    return { removed: removal.removed, failed: removal.failed + mergeFailed, pendingInOpenAI, merged, skipped: stale, message };
  }
  /** Sessions History -> Remove all would remove for a scope ("all" includes PDF documents). The live session always stays. */
  public historyScopeIds(scope: HistoryRemoveScope): string[] { return historyScopeIds(this.savedSessions(), scope, this.session ? [this.session.id] : []); }
  /** Removes every saved session of a scope, through removeHistorySessions. Caller confirms with the count first. */
  public removeAllHistory(scope: HistoryRemoveScope, key = ""): Promise<HistoryRemoval> {
    const ids = this.historyScopeIds(scope);
    if (!ids.length) return Promise.resolve({ removed: 0, failed: 0, pendingInOpenAI: 0, message: "Nothing to remove." });
    return this.removeHistorySessions(ids, key);
  }
  // ---- end v0.16 history ----
  /** Caller confirms user-triggered deletion before calling this API. */
  public async deleteHistorySession(id: string): Promise<void> {
    const pending = this.historyDeletions.get(id);
    if (pending) return pending;
    // An import accepted before deletion may still upsert this Omi record.
    // Finish it first; later explicit imports wait for this deletion instead.
    const importing = id.startsWith("omi:") ? this.importCompletion : undefined;
    const deletion = this.archiveQueue.then(async () => {
      await importing;
      const deleted = this.history.deleteSession(id);
      void this.history.flush().catch(() => undefined); // Saved now, not after the live write window.
      await deleted;
      if (this.archiveSessionId === id) this.archiveSessionId = undefined;
      this.setHistoryStatus("Session deleted from this phone and local retrieval.");
    }).catch(error => {
      this.setHistoryStatus(errorMessage(error)); throw error;
    }).finally(() => { this.historyDeletions.delete(id); });
    // Suspend new target writes synchronously, before draining accepted writes.
    // On failure the store retains its snapshot and future live writes resume;
    // events received while deletion is pending are not archived or replayed.
    this.historyDeletions.set(id, deletion);
    this.archiveQueue = deletion.catch(() => undefined);
    return deletion;
  }
  public async importOmi(request: ImportOmiRequest): Promise<void> {
    if (this.disposed || this.exiting) throw new Error("Helix has exited.");
    if (this.importAbort) throw new Error("An Omi import is already running.");
    const abort = new AbortController(); this.importAbort = abort;
    this.bulkHistoryWrites++; this.syncHistoryWriteDelay(); // Sequential awaited writes: no coalescing window.
    // v0.16: the card has its own line (omiImport), so an error that names neither Omi nor conversations still shows there.
    let latest: OmiImportProgress | undefined;
    const report = (message: string, running: boolean) => {
      this.omiImport = { running, message, imported: latest?.imported ?? 0, skipped: latest?.skipped ?? 0, failed: latest?.failed ?? 0 };
      this.setHistoryStatus(message);
    };
    report("Importing Omi conversations…", true);
    const archives = this.archiveQueue;
    const completion = (async () => {
      try {
        await archives;
        // v0.13 skipInvalid: one conversation Helix cannot read is counted and skipped instead of failing every import.
        const result = await importOmiConversations({ skipInvalid: true, ...(this.autoImport.summariesOnly ? { summariesOnly: true } : {}), ...request, store: this.history, signal: abort.signal,
          onProgress: progress => { latest = progress; report(omiImportText(progress, false), true); } });
        latest = result;
        const message = omiImportText(result, true);
        // A conversation that could not be saved (the import budget is full) makes the run a failure with that reason.
        this.lastOmiImport = result.failed ? { ok: false, message } : { ok: true, imported: result.imported, skipped: result.skipped ?? 0 };
        report(message, false);
      } catch (error) {
        const message = omiImportErrorText(errorMessage(error), latest);
        this.lastOmiImport = { ok: false, message }; report(message, false);
      }
      finally { this.importAbort = undefined; this.importCompletion = undefined; this.bulkHistoryWrites--; this.syncHistoryWriteDelay(); this.emitHistory(); }
    })();
    this.importCompletion = completion;
    await completion;
  }
  public cancelImport(): void { this.importAbort?.abort(); }
  // ---- v0.16 imports ----
  private omiImport: OmiImportView = { running: false, message: "", imported: 0, skipped: 0, failed: 0 };
  public omiImportView(): OmiImportView { return this.omiImport; }
  /** Omi imports keep summaries and no transcripts (saved with the auto-import switch; used by automatic imports too). */
  public async setOmiSummariesOnly(enabled: boolean): Promise<void> {
    const { summariesOnly: _old, ...kept } = this.autoImport;
    this.autoImport = enabled ? { ...kept, summariesOnly: true } : kept;
    this.emitHistory();
    await this.saveAutoImport();
  }
  // ---- end v0.16 imports ----

  // ---- v0.13 Omi auto-import ----
  /** Outcome of the most recent importOmi() run (it reports through the status line and never throws). */
  private lastOmiImport?: { ok: true; imported: number; skipped: number } | { ok: false; message: string };
  private autoImport: { enabled: boolean; lastAttemptAt?: string; lastSuccessAt?: string; lastImported?: number; lastError?: string; summariesOnly?: boolean } = { enabled: false };
  private autoImportRunning = false;
  private autoImportKey?: () => string;
  private autoImportTimer?: ReturnType<typeof setInterval>;
  private autoImportWrite: Promise<void> = Promise.resolve();
  /** Test hook: the fetch used by automatic Omi imports. */
  public omiImportFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  public autoImportView(): AutoImportView { return { ...this.autoImport, running: this.autoImportRunning }; }
  private saveAutoImport(): Promise<void> {
    const value = JSON.stringify(this.autoImport);
    this.autoImportWrite = this.autoImportWrite.then(async () => { try { await this.bridge.setLocalStorage(OMI_AUTO_IMPORT_STORAGE_KEY, value); } catch { /* best effort: the switch still applies until the app closes */ } });
    return this.autoImportWrite;
  }
  /**
   * Gives the controller the Omi key source (the Setup field) and starts the schedule: one check now,
   * then one a minute, each of which imports only when the switch is on and an import is due.
   * Called by the Knowledge panel; without it nothing runs automatically.
   */
  public configureAutoImport(key: () => string, checkEveryMs = 60_000): void {
    this.autoImportKey = key;
    if (this.autoImportTimer !== undefined) clearInterval(this.autoImportTimer);
    this.autoImportTimer = setInterval(() => { void this.maybeAutoImport("interval"); }, checkEveryMs);
    void this.maybeAutoImport("startup");
  }
  public async setAutoImportEnabled(enabled: boolean): Promise<AutoImportOutcome> {
    const { lastError: _cleared, ...kept } = this.autoImport;
    this.autoImport = { ...kept, enabled };
    this.emitHistory();
    await this.saveAutoImport();
    return enabled ? this.maybeAutoImport("enabled") : "disabled";
  }
  /**
   * Runs an Omi import when the switch is on, the app is ready, a key is present, no import is
   * running and one is due ("enabled" and "manual" skip the due check). Incremental: from a day
   * before the last success, or OMI_AUTO_IMPORT_FIRST_DAYS back the first time. Never throws; the
   * outcome is stored (without the key) and shown in the Knowledge tab.
   */
  public async maybeAutoImport(reason: AutoImportReason, now = Date.now()): Promise<AutoImportOutcome> {
    if (!this.autoImport.enabled) return "disabled";
    if (!this.initialized || !this.autoImportKey || this.disposed || this.exiting) return "not-ready";
    if (this.autoImportRunning || this.importAbort) return "busy";
    const last = Date.parse(this.autoImport.lastAttemptAt ?? ""), failed = !!this.autoImport.lastError;
    if (reason !== "enabled" && reason !== "manual" && Number.isFinite(last) && now - last < (failed ? OMI_AUTO_IMPORT_RETRY_MS : OMI_AUTO_IMPORT_INTERVAL_MS)) return "not-due";
    const key = (this.autoImportKey?.() ?? "").trim();
    if (!key) {
      // Not counted as an attempt: the next check imports as soon as a key is there.
      const message = "Auto-import is on, but there is no Omi key. Enter your Omi developer key in Setup → API keys, and turn on “Save API keys on this phone” so it is still there after a restart.";
      if (this.autoImport.lastError !== message) { this.autoImport = { ...this.autoImport, lastError: message }; this.emitHistory(); await this.saveAutoImport(); }
      return "no-key";
    }
    this.autoImportRunning = true;
    const since = Date.parse(this.autoImport.lastSuccessAt ?? "");
    const startDate = new Date(Number.isFinite(since) ? since - 24 * 60 * 60_000 : now - OMI_AUTO_IMPORT_FIRST_DAYS * 24 * 60 * 60_000).toISOString();
    this.lastOmiImport = undefined;
    try {
      await this.importOmi({ key, startDate, ...(this.omiImportFetch ? { fetch: this.omiImportFetch } : {}) });
    } catch (error) { this.lastOmiImport = { ok: false, message: errorMessage(error) }; }
    const result = this.lastOmiImport as { ok: true; imported: number; skipped: number } | { ok: false; message: string } | undefined;
    const at = new Date(now).toISOString();
    const { lastError: _cleared, ...kept } = this.autoImport;
    this.autoImport = result?.ok ? { ...kept, lastAttemptAt: at, lastSuccessAt: at, lastImported: result.imported }
      : { ...kept, lastAttemptAt: at, lastError: result?.message ?? "The Omi import did not finish." };
    this.autoImportRunning = false;
    this.emitHistory();
    await this.saveAutoImport();
    return result?.ok ? "imported" : "failed";
  }
  // ---- end v0.13 Omi auto-import ----

  // ---- v0.13 PDF ingestion ----
  private pdfImport: { abort: AbortController; parser: PdfParser } | undefined;
  private pdfFiles: readonly PdfFileStatus[] = [];
  public pdfImportView(): PdfImportView { return { running: !!this.pdfImport, ...(this.pdfImport ? { parser: this.pdfImport.parser } : {}), files: this.pdfFiles }; }
  public cancelPdfImport(): void { this.pdfImport?.abort.abort(); }
  /**
   * Parses PDFs (on this phone, or in the user's OpenAI project) and saves each as a knowledge
   * session that on-phone retrieval searches. One failing file never loses the others. When the
   * OpenAI knowledge base is selected and already created, the new documents are synced to it too.
   */
  public async importPdfs(inputs: readonly PdfInput[], request: PdfImportRequest): Promise<PdfFileStatus[]> {
    if (this.disposed || this.exiting) throw new Error("Helix has exited.");
    if (this.pdfImport) throw new Error("PDFs are already being added. Wait for them to finish or cancel first.");
    if (!inputs.length) return [];
    const key = (request.openaiKey ?? "").trim();
    if (request.parser === "openai" && !key) throw new Error("The OpenAI parser needs your OpenAI API key. Enter it in Setup → API keys, or choose “On this phone”.");
    const run = { abort: new AbortController(), parser: request.parser };
    this.pdfImport = run; this.pdfFiles = inputs.map(input => ({ name: input.name, state: "queued" as const })); this.emitHistory();
    const fetcher = this.keyTestFetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
    this.bulkHistoryWrites++; this.syncHistoryWriteDelay();
    let files: PdfFileStatus[] = [];
    try {
      files = await ingestPdfs(inputs, {
        parser: request.parser, signal: run.abort.signal,
        ...(request.extractLocal ? { extractLocal: request.extractLocal } : {}),
        ...(request.parser === "openai" ? { openai: { fetch: fetcher, key, model: (answerProviderInfo(this.config.answerProvider)?.api ?? "openai") !== "openai" ? DEFAULT_COPILOT_MODEL : this.config.copilotModel } } : {}),
        onStatus: status => { this.pdfFiles = status; this.emitHistory(); },
        save: async ({ session, entries }) => {
          await this.archiveQueue;
          // One all-or-nothing save. Re-adding the same PDF replaces it (passages of an old, longer version
          // must not stay); when the save fails (archive full) no empty document is left and the old copy stays.
          await this.history.replaceSession(session, entries);
        },
      });
    } finally {
      this.bulkHistoryWrites--; this.syncHistoryWriteDelay();
      this.pdfImport = undefined;
      if (files.length) this.pdfFiles = files;
      const done = files.filter(file => file.state === "done").length, failed = files.filter(file => file.state === "failed").length, cancelled = files.filter(file => file.state === "cancelled").length;
      this.setHistoryStatus(`Added ${done} of ${inputs.length} PDF${inputs.length === 1 ? "" : "s"} to the knowledge base${failed ? ` · ${failed} failed` : ""}${cancelled ? ` · ${cancelled} cancelled` : ""}.`);
    }
    // The OpenAI knowledge base, when in use, gets the new documents too (same Files API the user already opted into).
    if (files.some(file => file.state === "done") && key && this.knowledgeSource === "openai" && this.openaiKnowledge.vectorStoreId && !this.knowledgeSync) {
      await this.syncOpenAIKnowledge(key).catch(() => undefined); // the outcome is in the knowledge base status line
    }
    return files;
  }
  // ---- end v0.13 PDF ingestion ----
  public setLocalMemoryEnabled(enabled: boolean): Promise<void> {
    this.localMemoryEnabled = enabled; return this.saveMemorySettings();
  }
  public setLiveWebFactCheckEnabled(enabled: boolean): Promise<void> {
    this.webCheckEnabled = enabled;
    if (!enabled) this.cancelFactChecks();
    return this.saveMemorySettings();
  }
  public setAutoExplainTermsEnabled(enabled: boolean): Promise<void> {
    this.autoExplainEnabled = enabled;
    if (!enabled) this.cancelInsights();
    return this.saveMemorySettings();
  }
  // ---- v0.12 knowledge base: local (on this phone) or OpenAI (vector store in the user's project) ----
  /** Saved sessions as knowledge documents (the live session is still changing and is left out). */
  private knowledgeDocuments(): KnowledgeDocument[] {
    const live = this.session?.id;
    return this.history.listSessions().filter(session => session.id !== live).map(session => this.titled(session)).map(session => ({
      id: session.id, stamp: this.knowledgeStamp(session), title: session.title, date: session.startedAt,
      markdown: knowledgeText(toSessionMarkdown(session, this.history.getEntries(session.id)), session),
    }));
  }
  /**
   * Change stamp of a session's uploaded file. To-dos and notes are edited after a session ended
   * without touching its lines or updatedAt, so they are part of the stamp: an edit in History marks
   * the session as changed for the next Sync. Sessions without a notebook keep the v0.12 stamp.
   */
  private knowledgeStamp(session: HistorySession): string {
    const base = `${this.history.entryCount(session.id)}|${session.updatedAt}`;
    if (!session.todos?.length && !session.notes?.length) return base;
    let hash = 0x811c9dc5;
    for (const char of JSON.stringify([session.todos ?? [], session.notes ?? []])) hash = Math.imul(hash ^ char.codePointAt(0)!, 0x01000193) >>> 0;
    return `${base}|n${hash.toString(36)}`;
  }
  public knowledgeBase(): KnowledgeBaseView {
    const files = this.openaiKnowledge.files, live = this.session?.id;
    let pending = 0, removals = 0;
    // Only worth an archive pass when the OpenAI store is in use.
    if (this.knowledgeSource === "openai" || this.openaiKnowledge.vectorStoreId) {
      const saved = new Set<string>();
      for (const session of this.savedSessions()) {
        saved.add(session.id);
        if (session.id === live) continue;
        // v0.15: these objects live for one saved revision, so their stamp (entry count included) is computed once.
        let stamp = this.knowledgeStamps.get(session);
        if (stamp === undefined) this.knowledgeStamps.set(session, stamp = this.knowledgeStamp(session));
        if (files[session.id]?.stamp !== stamp) pending++;
      }
      for (const id of Object.keys(files)) if (!saved.has(id)) removals++;
    }
    return { source: this.knowledgeSource, synced: Object.keys(files).length, pending, removals, hasStore: !!this.openaiKnowledge.vectorStoreId,
      ...(this.openaiKnowledge.syncedAt ? { syncedAt: this.openaiKnowledge.syncedAt } : {}),
      ...(this.knowledgeSync ? { syncing: this.knowledgeSync.progress } : {}), ...(this.knowledgeNotice ? { notice: this.knowledgeNotice } : {}) };
  }
  /** The store answers should search, when OpenAI is selected, memory is on and something is uploaded. */
  private openaiKnowledgeSource(): { vectorStoreId: string; resolveSession: (id: string) => HistorySession | undefined } | undefined {
    const id = this.openaiKnowledge.vectorStoreId;
    if (this.knowledgeSource !== "openai" || !this.localMemoryEnabled || !id || !Object.keys(this.openaiKnowledge.files).length) return undefined;
    return { vectorStoreId: id, resolveSession: sessionId => this.history.getSession(sessionId) };
  }
  private saveKnowledge(): Promise<void> {
    const value = JSON.stringify({ source: this.knowledgeSource, state: this.openaiKnowledge });
    this.knowledgeWrite = this.knowledgeWrite.then(async () => { try { await this.bridge.setLocalStorage(OPENAI_KNOWLEDGE_STORAGE_KEY, value); } catch { /* best effort */ } });
    return this.knowledgeWrite;
  }
  public async setKnowledgeSource(source: KnowledgeSource): Promise<void> {
    this.knowledgeSource = source === "openai" ? "openai" : "local";
    this.knowledgeNotice = undefined;
    this.emitHistory();
    await this.saveKnowledge();
  }
  /** Uploads new and changed sessions to the OpenAI vector store and removes deleted ones. User-triggered only. */
  public async syncOpenAIKnowledge(key: string): Promise<KnowledgeSyncProgress> {
    if (this.knowledgeSync) throw new Error("A knowledge sync is already running.");
    // v0.13: with the History switch off, saved sessions are not read for answers and not uploaded either.
    if (!this.localMemoryEnabled) {
      this.knowledgeNotice = "The knowledge base may not read history. Turn on “Let the knowledge base read history” in History, then sync.";
      this.emitHistory();
      throw new Error(this.knowledgeNotice);
    }
    const fetcher = this.keyTestFetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
    const sync = { abort: new AbortController(), progress: { done: 0, total: 0, uploaded: 0, removed: 0, failed: 0 } };
    this.knowledgeSync = sync; this.knowledgeNotice = undefined; this.emitHistory();
    let lastSave = 0;
    try {
      const result = await syncOpenAIKnowledge(fetcher, key, this.knowledgeDocuments(), this.openaiKnowledge, {
        signal: sync.abort.signal,
        onProgress: progress => { sync.progress = progress; this.emitHistory(); },
        // Persist as it goes: an interrupted sync resumes instead of uploading everything again.
        onState: state => { this.openaiKnowledge = state; if (Date.now() - lastSave > 2000) { lastSave = Date.now(); void this.saveKnowledge(); } },
      });
      this.openaiKnowledge = result.state;
      const { uploaded, removed, failed } = result.progress;
      this.knowledgeNotice = sync.abort.signal.aborted ? "Sync stopped. Tap Sync to continue."
        : `Synced: ${uploaded} uploaded, ${removed} removed${failed ? `, ${failed} failed (tap Sync to retry)` : ""}.`;
      return result.progress;
    } catch (error) {
      this.knowledgeNotice = errorMessage(error);
      throw error;
    } finally {
      this.knowledgeSync = undefined;
      await this.saveKnowledge();
      this.emitHistory();
    }
  }
  public cancelKnowledgeSync(): void { this.knowledgeSync?.abort.abort(); }
  /** Deletes the OpenAI vector store and the uploaded files, and returns answers to the local lookup. */
  public async deleteOpenAIKnowledge(key: string): Promise<void> {
    this.cancelKnowledgeSync();
    const fetcher = this.keyTestFetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
    try {
      await deleteOpenAIKnowledge(fetcher, key, this.openaiKnowledge);
      this.openaiKnowledge = EMPTY_OPENAI_KNOWLEDGE; this.knowledgeSource = "local";
      this.knowledgeNotice = "Removed from OpenAI. Answers use the knowledge on this phone.";
    } catch (error) { this.knowledgeNotice = errorMessage(error); throw error; }
    finally { await this.saveKnowledge(); this.emitHistory(); }
  }
  // ---- end knowledge base ----

  public dismissCue(): void { this.presentation.dismissCue(); }
  /** v0.16: the wearer marked a line to say as said (phone tap or glasses tap): phone, glasses and copilot all drop it. */
  public markLineSaid(id: string): void {
    this.presentation.markSuggestionSaid(id);
    (this.transport as (ConversationTransport & { markSuggestionSaid?: (id: string) => boolean }) | undefined)?.markSuggestionSaid?.(id);
  }
  public dismissInsight(id: string): void { this.presentation.dismissInsight(id); }
  public async explainTerm(): Promise<void> {
    await this.ask("Using the whole captured conversation, directly explain one recent technical term in the speech language. Preserve ambiguity. If there is no clear technical term, say so briefly.");
  }
  public async runShortcut(id: ShortcutActionId): Promise<void> {
    this.cancelClick();
    switch (id) {
      case 1: return this.explainTerm();
      case 2: return this.askContext("local");
      case 3: return this.askContext("global");
      case 4: this.dismissCue(); return;
      case 5: return this.togglePause();
    }
  }
  /**
   * Saved-knowledge search for an answer. It runs in slices of a few ms (a whole-archive search in one
   * task froze the page behind queued microphone events). Diagnostics: "memory-search Nx max S s" is how
   * long answers waited for it; "memory-block" counts a slice that held the page for 50 ms or more.
   * A search that is not done by knowledgeSearchDeadlineMs (cold index, or a page too busy to get its
   * slices) is given up: that answer goes out without saved knowledge ("memory-search-timeout Nx"),
   * and the index keeps building for the next one. The blocking search is never used instead.
   */
  private async searchKnowledge(query: string, sessionId: string, signal?: AbortSignal): Promise<RetrievalStats> {
    if (!this.localMemoryEnabled) return { items: [], searchedEntries: 0, matched: 0 };
    const result = await this.history.retrieveAsync(query, { excludeSessionId: sessionId, deadlineMs: this.knowledgeSearchDeadlineMs, ...(signal ? { signal } : {}),
      onTiming: timing => this.countKnowledgeWork("memory-search", timing) });
    if (result.timedOut) countDiagnostic("memory-search-timeout", this.knowledgeSearchDeadlineMs);
    return result;
  }
  /** Builds the search index ahead of the first answer (after load and at session start), also in slices. */
  private warmKnowledge(): void {
    if (this.localMemoryEnabled) void this.history.warmRetrieval(timing => { if (timing.slices > 1) this.countKnowledgeWork("memory-index", timing); });
  }
  private countKnowledgeWork(name: string, timing: RetrievalTiming): void {
    countDiagnostic(name, timing.totalMs);
    if (timing.maxSliceMs >= 50) countDiagnostic("memory-block", timing.maxSliceMs);
  }
  private cancelInsights(): void {
    (this.transport as (ConversationTransport & { cancelInsights?: () => void }) | undefined)?.cancelInsights?.();
    this.presentation.dismissCue();
  }
  private saveMemorySettings(): Promise<void> {
    this.config = { ...this.config, useLocalMemory: this.localMemoryEnabled, liveWebFactCheck: this.webCheckEnabled, autoExplainTerms: this.autoExplainEnabled };
    const config = this.config; this.emitHistory();
    const save = this.settingsQueue.then(async () => {
      try {
        if (!await this.bridge.setLocalStorage(CONFIG_STORAGE_KEY, JSON.stringify(config))) throw new Error("settings save failed");
        this.settingsError = undefined; this.emitHistory();
      } catch { this.settingsError = "Memory settings could not be saved. Current toggles still apply."; this.emitHistory(); }
    });
    this.settingsQueue = save; return save;
  }
  private cancelFactChecks(): void {
    const transport = this.transport as (ConversationTransport & { cancelFactChecks?: () => void }) | undefined;
    transport?.cancelFactChecks?.();
  }
  private setHistoryStatus(status: string): void { this.historyStatus = status; this.emitHistory(); }
  private emitHistory(): void {
    if (!this.historyListeners.size) return;
    const snapshot = this.historySnapshot(); // one archive pass per change, shared by all panels
    for (const listener of this.historyListeners) listener({ ...snapshot, sessions: snapshot.sessions.slice() });
  }

  public async initialize(): Promise<void> {
    if (this.initialized) return;
    this.config = await loadPersistedConfig(this.bridge);
    this.localMemoryEnabled = this.config.useLocalMemory;
    this.webCheckEnabled = this.config.liveWebFactCheck;
    this.autoExplainEnabled = this.config.autoExplainTerms;
    this.presentation.setMode(this.config.conversationMode);
    this.syncCues();
    setDiagnosticsLine("audio tap", () => tapDiagnosticsLine(this.tap.view(), this.micSource === MAC_TAP_SOURCE));
    try {
      const saved = JSON.parse(await this.bridge.getLocalStorage(OPENAI_KNOWLEDGE_STORAGE_KEY) || "{}") as { source?: unknown; state?: unknown };
      this.openaiKnowledge = cleanOpenAIKnowledgeState(saved.state);
      this.knowledgeSource = saved.source === "openai" ? "openai" : "local";
    } catch { /* no knowledge base yet */ }
    try { // v0.13 Omi auto-import switch and last outcome
      const saved = JSON.parse(await this.bridge.getLocalStorage(OMI_AUTO_IMPORT_STORAGE_KEY) || "{}") as Record<string, unknown>;
      const text = (value: unknown) => typeof value === "string" && value.length <= 600 ? value : undefined;
      const lastAttemptAt = text(saved.lastAttemptAt), lastSuccessAt = text(saved.lastSuccessAt), lastError = text(saved.lastError);
      this.autoImport = { enabled: saved.enabled === true, ...(lastAttemptAt ? { lastAttemptAt } : {}), ...(lastSuccessAt ? { lastSuccessAt } : {}), ...(lastError ? { lastError } : {}),
        ...(typeof saved.lastImported === "number" && Number.isSafeInteger(saved.lastImported) ? { lastImported: saved.lastImported } : {}),
        ...(saved.summariesOnly === true ? { summariesOnly: true } : {}) };
    } catch { /* auto-import stays off */ }
    try { await this.history.load(); await this.tidyHistory(); this.setHistoryStatus("History is saved only on this phone."); }
    catch (error) { this.setHistoryStatus(errorMessage(error)); }
    this.warmKnowledge();
    this.presentation.setStatus("starting");
    this.unsubscribePresentation = this.presentation.subscribe((snapshot) => {
      this.renderer.render(snapshot.glasses, snapshot);
    });

    // v0.8 glasses -> phone mirror (asynchronous, deduped by the HUD and the presentation).
    this.renderer.setMirrorListener?.(mirror => { if (!this.disposed) this.presentation.setHud(mirror); });
    // Official G2 ordering: the 576x288 startup page must exist before the
    // glasses microphone can be opened. A warm/cold WebView restart finds the page already
    // there; the HUD then takes it over with rebuildPageContainer instead of failing.
    await this.renderer.initialize();
    this.unsubscribeHub = this.bridge.onEvenHubEvent(this.handleEvenHubEvent);
    this.initialized = true;
    this.presentation.setStatus("ready");
    void this.maybeAutoImport("startup"); // v0.13: no-op unless the Omi auto-import switch is on
    await this.offerResume();
  }

  private connectingPracticeGuard = false;
  private briefingSource?: { take:()=>import('@helix/conversation-sdk').LiveMaterial|undefined; clear:()=>void };
  public registerBriefing(source:NonNullable<G2ConversationController['briefingSource']>) { this.briefingSource=source; }
  public get meetingBusy() {return !!(this.session || this.client || this.connectingPracticeGuard || this.disposed || this.exiting);}
  private practiceExit?: () => void;
  private readonly practiceMic = new PracticeMic((open,source)=>this.bridge.audioControl(open,source));
  public beginPractice(onExit:()=>void):boolean {
    if (!this.initialized || this.disposed || this.exiting || this.connectingPracticeGuard || this.practiceExit || this.session || this.client || this.micOn || this.micOpening || this.practiceMic.busy) return false;
    this.practiceExit = onExit; return true;
  }
  public async recordPractice(limit:()=>void) {
    if (!this.practiceExit || this.disposed || this.exiting) throw new Error('Practice not active');
    await this.practiceMic.start(limit);
  }
  public finishPracticeReply() { return this.practiceMic.stop(true); }
  public async endPractice() {
    try { await this.practiceMic.stop(); } finally { this.practiceExit = undefined; }
  }
  public async connect(form: SessionFormState): Promise<void> {
    if (this.connectingPracticeGuard) throw new Error("Connection already in progress.");
    if (this.practiceExit || this.practiceMic.busy) throw new Error('먼저 음성 리허설을 종료하세요. 마이크가 꺼지지 않으면 앱을 다시 여세요.');
    this.connectingPracticeGuard = true;
    try { await this.connectMeeting(form); } finally { this.connectingPracticeGuard = false; }
  }
  private async connectMeeting(form: SessionFormState): Promise<void> {
    this.requireInitialized();
    const hasMaterial=!!this.briefingSource?.take();
    if(hasMaterial && (form.conversationMode !== 'general' || form.answerProvider !== 'openai-responses')) throw new Error('발표자료를 연결하려면 Meeting 모드와 OpenAI Responses를 선택하세요.');
    if(hasMaterial && !providerCredentialsForSession(form)?.openai) throw new Error('자료 기반 답변에는 OpenAI 키가 필요합니다.');
    if(hasMaterial && (this.session || this.client)) throw new Error('기존 회의를 종료하고 자료를 다시 선택하세요.');
    await this.disconnect();
    this.presentation.reset();
    this.agendaSay = []; this.copilotSay = []; this.agendaFrozen = false;

    let config: PluginConfig = { ...persistedConfigFromForm(form), ...(this.config.modePrompts ? { modePrompts: this.config.modePrompts } : {}), ...(this.config.agendaPack ? { agendaPack: this.config.agendaPack } : {}) };
    this.config = config;
    this.syncCues();
    this.localMemoryEnabled = config.useLocalMemory;
    this.webCheckEnabled = config.liveWebFactCheck;
    this.autoExplainEnabled = config.autoExplainTerms;
    const providerCredentials = providerCredentialsForSession(form);
    // Through the settings queue and from the merged config: the saved prep and custom mode prompts survive Connect, and a newer save is never overwritten.
    try { await this.saveMemorySettings(); } catch { /* connecting never waits on settings storage */ }
    this.presentation.setStatus("connecting");

    const now = new Date().toISOString();
    // v0.13: tap-to-resume shortly after an interruption continues the interrupted session in History
    // (the two records are merged when this one ends); anything else starts a new one.
    const continues = this.resumeTarget(this.resumeFlag?.sessionId, Date.parse(now));
    const session: HistorySession = { id: createId("session"), source: "helix", title: `Helix · ${now}`, startedAt: now, updatedAt: now, ...(continues ? { continues } : {}) };
    this.session = session;
    this.archiveSessionId = session.id;
    this.startNotebook(session.id, continues ? this.resumeFlag?.sessionId : undefined, continues);
    this.sessionKey = providerCredentials?.openai;
    this.recordedSessionId = undefined;
    this.transcriptRevisions.clear();
    this.memoryByQuestion.clear();
    this.manualRevision = 0;
    this.warmKnowledge(); // the first answer must not wait for (or be stalled by) the search index
    // v0.13: no history record until something is said or answered (archiveEvent / flushSessionKnowledge
    // save it with the first line). Connecting, resuming and reconnecting used to leave an empty
    // "<1 min · 0 · 0" session behind each time.
    const transport = this.transportFactory({
      retrieveMemory: (query, sessionId) => this.localMemoryEnabled ? this.history.retrieve(query, { excludeSessionId: sessionId }) : [],
      retrieveMemoryWithStats: (query, sessionId) => this.localMemoryEnabled
        ? this.history.retrieveWithStats(query, { excludeSessionId: sessionId })
        : { items: [], searchedEntries: 0, matched: 0 },
      retrieveMemoryAsync: (query, sessionId, signal) => this.searchKnowledge(query, sessionId, signal),
      openaiKnowledge: () => this.openaiKnowledgeSource(),
      onUplink: state => { countDiagnostic(state === "paused" ? "uplink-pause" : "uplink-resume"); if (this.session?.id === session.id) this.noteUplink(state); },
      // v0.16.1 speech recognition, read live from Setup: spoken languages, accuracy, noise reduction, spelling hints.
      transcription: () => this.transcriptionSettings(session.id),
      idleGate: () => this.config.speechSilenceGate !== false,
      onTranscriptionNotice: (kind, detail) => { if (this.session?.id === session.id) this.noteTranscription(kind, detail); },
      copilot: this.copilotCallbacks(session.id),
      onUsage: usage => { if (this.session?.id === session.id) this.presentation.applyUsage(usage); },
      onAnswerMeta: meta => { if (this.session?.id === session.id) this.presentation.applyAnswerMeta(meta); },
      onMemoryRetrieved: (items, questionId) => {
        if (this.session?.id !== session.id) return;
        // Kept for the most recent 50 questions (archiveEvent reads it when the answer completes).
        this.memoryByQuestion.delete(questionId ?? "");
        this.memoryByQuestion.set(questionId ?? "", items);
        if (this.memoryByQuestion.size > 50) this.memoryByQuestion.delete(this.memoryByQuestion.keys().next().value!);
        this.presentation.setMemorySources(items, questionId);
      },
      factCheck: { enabled: () => this.webCheckEnabled, onResult: result => this.handleFactCheck(result), news: () => this.config.newsSearch !== false },
      answerLength: () => this.config.answerLength,
      insights: { enabled: () => this.autoExplainEnabled, onResult: result => this.handleInsight(result) },
      // v0.10: modes switch live (phone chips or the glasses menu) without reconnecting.
      mode: () => this.config.conversationMode,
      automation: () => ({ answerQuestions: this.config.autoAnswer, detectQuestions: this.config.autoQuestion }),
      responseStrategy: () => this.config.responseStrategy,
      modeInstructions: mode => this.config.modePrompts?.[mode],
      // v0.18 meeting prep: prepared answers feed the answer brief; must-raise lines arrive as "say" suggestions; settled topics as light cues.
      liveMaterial: () => {
        const material=this.briefingSource?.take();
        if(hasMaterial && !material) throw new Error('발표자료가 해제되었습니다. 다시 연결하세요.');
        return material;
      },
      agenda: {
        pack: () => this.agendaPackParsed()?.pack,
        enabled: () => this.agendaOn() && !this.agendaFrozen && !this.disposed && !this.exiting,
        onSay: lines => { if (this.agendaFrozen) return; this.agendaSay = lines; this.pushSuggestions(); },
        onNotice: notice => { if (this.agendaOn()) this.presentation.applyCue(agendaNoticeCue(notice, ++this.agendaNoticeSeq)); },
      },
    });
    this.transport = transport;
    this.uplinkIdle = false; // idle auto-pause: a new session has not reported silence yet
    this.startTranscriptionLog(session.id);
    // Respect the selection when the project can call it; otherwise switch visibly
    // (never silently) to the best accessible model and save that choice.
    // The OpenAI model-list check only applies when OpenAI answers; a direct provider (DeepSeek, Qwen, GLM, Kimi)
    // must never be "switched" to an OpenAI model. A model id from another provider's catalog is replaced visibly.
    const directProvider = answerProviderInfo(config.answerProvider);
    const direct = directProvider !== undefined && directProvider.api !== "openai";
    if (direct) {
      const model = providerModel(directProvider, config.model, "answer"), copilotModel = providerModel(directProvider, config.copilotModel, "copilot");
      if (model !== config.model || copilotModel !== config.copilotModel) {
        const changes = [model !== config.model ? `answers ${config.model} → ${model}` : "", copilotModel !== config.copilotModel ? `copilot ${config.copilotModel} → ${copilotModel}` : ""].filter(Boolean).join(", ");
        this.presentation.notice(`model-provider-${session.id}`, "Model switched", `${directProvider.label} can't run the selected model. Using ${changes}. Change it in Setup.`);
        config = { ...config, model, copilotModel };
        this.config = { ...this.config, model, copilotModel }; // the live config: a prep saved meanwhile is kept
        void this.saveSettings({ ...form, model, copilotModel }).catch(() => undefined);
      }
    }
    const accessible = !direct && providerCredentials?.openai ? await this.accessibleModels(providerCredentials.openai, transport, 1500) : undefined;
    if (accessible) {
      const has = new Set(accessible);
      const model = has.has(config.model) ? config.model : firstAccessibleModel("answer", accessible) ?? config.model;
      const copilotModel = has.has(config.copilotModel) ? config.copilotModel : firstAccessibleModel("copilot", accessible) ?? config.copilotModel;
      // Live cues: a cue model the project cannot call follows the answer model.
      const cueModel = !config.cueModel || has.has(config.cueModel) ? config.cueModel : model;
      if (model !== config.model || copilotModel !== config.copilotModel || cueModel !== config.cueModel) {
        const changes = [model !== config.model ? `answers ${config.model} → ${model}` : "", copilotModel !== config.copilotModel ? `copilot ${config.copilotModel} → ${copilotModel}` : "",
          cueModel !== config.cueModel ? `cues ${config.cueModel} → ${cueModel}` : ""].filter(Boolean).join(", ");
        this.presentation.notice(`model-access-${session.id}`, "Model switched", `Your OpenAI project can't use the selected model. Using ${changes}. Change it in Setup.`);
        config = { ...config, model, copilotModel, ...(cueModel ? { cueModel } : {}) };
        this.config = { ...this.config, model, copilotModel, ...(cueModel ? { cueModel } : {}) };
        void this.saveSettings({ ...form, model, copilotModel, ...(cueModel ? { cueModel } : {}) }).catch(() => undefined);
      }
      for (const listener of this.modelAccessListeners) listener({ accessible, model, copilotModel });
    }
    const noteSink = new InMemoryNoteSink();
    const providerPreferences = {
      ...(config.transcriptionProvider === "gateway-default"
        ? {}
        : { transcriptionProvider: config.transcriptionProvider }),
      ...(config.answerProvider === "gateway-default"
        ? {}
        : { answerProvider: config.answerProvider }),
    };
    const client = new HelixConversationClient(transport, {
      noteSink,
      autoSaveSuggestedNotes: config.autoNotes,
      onNoteSaved: (event, result) => {
        if (result.status === "saved" || result.status === "duplicate") {
          this.presentation.markNoteSaved(event.note.id);
        }
      },
      onNoteError: (_event, error) => this.handleError(error),
      onListenerError: (error) => this.handleError(error),
    });
    this.client = client;
    this.unsubscribeClientEvent = client.subscribe((event) => { this.micQuietSince = Date.now(); this.presentation.apply(event); this.archiveEvent(event); this.notebookTranscript(event); });
    this.unsubscribeClientState = client.subscribeState(this.handleClientState);

    try {
      await client.start({
        sessionId: session.id,
        // Provenance of the selected provider (OpenAI: id "openai-direct", .../v1/responses, provider "openai").
        // Never substitute a different model: the selected id is sent as-is.
        endpoint: directEndpoint(config.answerProvider, config.model),
        prompt: {
          id: config.promptId,
          version: config.promptVersion,
          system: config.instructions,
          mode: config.conversationMode,
          maxResponseSentences: config.maxResponseSentences,
        },
        mode: config.conversationMode,
        responseStrategy: config.responseStrategy,
        ...(Object.keys(providerPreferences).length === 0
          ? {}
          : { providers: providerPreferences }),
        memory: {
          readOmiContext: false,
          syncNotes: false,
        },
        audio: {
          encoding: "pcm_s16le",
          sampleRateHz: 16000,
          channels: 1,
        },
        locale: config.locale,
        speaker: { label: "G2 conversation", role: "unknown" },
        automation: {
          detectQuestions: config.autoQuestion,
          answerQuestions: config.autoAnswer,
          saveNotes: config.autoNotes,
        },
        client: {
          name: "@helix/g2-plugin",
          version: "0.7.0",
          device: "Even Realities G2",
        },
      }, providerCredentials);
    } catch (error) {
      this.presentation.setStatus("failed", errorMessage(error));
      await this.releaseClient();
      if(hasMaterial && this.session===session){
        this.session=undefined;this.sessionKey=undefined;this.archiveSessionId=undefined;this.agendaFrozen=true;
      }
      throw error;
    }
    this.resumeFlag = undefined;
    this.presentation.setResumePrompt(undefined);
    this.persistLifecycle();
  }

  public async startListening(): Promise<void> {
    return this.control(() => this.openMic());
  }

  private async openMic(): Promise<void> {
    this.requireInitialized();
    const client = this.requireActiveClient();
    if (this.micOn) {
      // Listening, but the overload guard has the microphone closed: an explicit start wins.
      if (this.audioGuardClosed) await this.reopenAudioNow("start");
      return;
    }
    const source = this.micSource;
    let opened: boolean | "timeout";
    const attempt = ++this.micOpenSeq;
    if (source === MAC_TAP_SOURCE) {
      // The Mac audio tap is not an Even microphone: the glasses microphone stays closed (battery, the BLE
      // audio path, and the audio-event queue the overload guard exists for). Throws when no valid code is set.
      this.tap.listen();
      this.tapPageSuspended = false;
      opened = true;
    } else {
      this.micOpening++; // audio that arrives before the reply is not "audio while the microphone is off"
      try { opened = await this.micControl(true, source, MIC_OPEN_DEADLINE_MS, ok => this.lateOpenReply(attempt, ok)); } finally { this.micOpening--; }
      // No reply in time (replies wait behind queued audio events): carry on as open so the control chain is
      // never held. The open stays unconfirmed: the reply is still read when it comes, and a microphone that
      // delivers nothing is opened once more and then reported (noteUnconfirmedOpen, micWatch).
      if (opened === "timeout") recordDiagnostic("mic-open-unconfirmed", `no reply in ${MIC_OPEN_DEADLINE_MS / 1000} s · treated as open`);
      else if (!opened) throw new Error(`G2 refused to start the ${source === AudioInputSource.Phone ? "phone" : "glasses"} microphone`);
      if (client !== this.client || this.disposed || this.exiting) {
        await this.micControl(false, source, MIC_CLOSE_DEADLINE_MS);
        return;
      }
    }
    this.micOn = true; this.audioLastAt = 0; this.micWrongSource = 0; this.micRightSource = 0;
    this.micIdlePaused = false; this.micQuietSince = Date.now(); this.micHeardAt = 0; this.micSilentTried = false; this.micUnconfirmed = 0;
    this.uplinkOpenAt = this.uplinkIdle ? 0 : Date.now(); // until the gate reports otherwise the uplink is open from here
    if (opened === "timeout") this.noteUnconfirmedOpen(attempt);
    this.startMicWatch();
    this.presentation.setStatus("listening");
    this.persistLifecycle();
    this.watchTap();
    this.watchTap();
  }

  /** One audioControl call that cannot hold its caller forever: "timeout" when the host has not answered by the deadline. */
  private async micControl(open: boolean, source: MicSource, deadlineMs: number, onLate?: (ok: boolean) => void): Promise<boolean | "timeout"> {
    // v0.17: with the Mac audio tap selected there is no Even microphone to open or close. Every guard,
    // retry and watchdog path ends here or in sendMic, so none of them can open the glasses microphone
    // behind the wearer's back (they cannot run for tap audio anyway: it never enters trackAudioLoad).
    if (source === MAC_TAP_SOURCE) return true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"timeout">(done => { timer = setTimeout(() => done("timeout"), deadlineMs); });
    const call = this.bridge.audioControl(open, source);
    try {
      const reply = await Promise.race([call, late]);
      // The call is still queued in the host: its answer, when it comes, goes to onLate (a failure counts as a refusal).
      if (reply === "timeout" && onLate) void call.then(ok => onLate(ok === true), () => onLate(false));
      return reply;
    } finally { clearTimeout(timer); }
  }
  /** Best-effort microphone command: not awaited, never throws. */
  private sendMic(open: boolean): void {
    const source = this.micSource;
    if (source === MAC_TAP_SOURCE) return; // not an Even microphone (see micControl)
    try { void this.bridge.audioControl(open, source).catch(() => undefined); } catch { /* best effort */ }
  }

  public async togglePause(): Promise<void> {
    return this.control(async () => {
      if (this.holding) return;
      if (!this.micOn) {
        await this.openMic();
        this.presentation.setInteraction("MIC ON / PAUSE ON PHONE");
        return;
      }
      await this.closeMic();
      await this.audioDrained();
      await this.commitIfAudioAvailable();
      this.logTranscription("pause");
      this.presentation.setStatus("paused");
      this.presentation.setInteraction("PAUSED / RESUME ON PHONE");
    });
  }

  private control(action: () => Promise<void>): Promise<void> {
    const next = this.controlChain.catch(() => undefined).then(async () => {
      if (this.disposed || this.exiting) return;
      await action();
    });
    this.controlChain = next;
    return next;
  }

  private async closeMic(): Promise<void> {
    if (!this.micOn) return;
    this.micOn = false; this.clearAudioPause();
    const source = this.micSource;
    if (source === MAC_TAP_SOURCE) {
      // Not listening (pause, hold released, idle auto-pause): the Mac must stop capturing. A live link is
      // paused (resuming is instant), any other is closed. There is no Even microphone to close.
      this.tapPageSuspended = false;
      this.tap.pause();
      this.watchTap();
      this.persistLifecycle();
      return;
    }
    try {
      // The SDK sends "glasses" when no source is given, which would leave the phone microphone running.
      const closed = await this.micControl(false, source, MIC_CLOSE_DEADLINE_MS);
      // No reply in time: the microphone stays off here and the control chain moves on. If audio keeps
      // arriving, receiveAudio sends the close again. An explicit refusal is still reported to the user.
      if (closed === "timeout") recordDiagnostic("mic-close-unconfirmed", `pause · no reply in ${MIC_CLOSE_DEADLINE_MS / 1000} s`);
      else if (!closed) throw new Error("G2 refused to stop the microphone");
    } catch (error) { this.micOn = true; this.startMicWatch(); throw error; }
    this.persistLifecycle();
  }

  /**
   * Stop / exit: the microphone close never gates the teardown (a refused, failed or unanswered close used to
   * leave the provider session running under status "stopped"). False when the host did not confirm it.
   */
  private async closeMicForTeardown(context: "stop" | "exit"): Promise<boolean> {
    const wasOn = this.micOn;
    this.micOn = false; this.clearAudioPause(); this.micIdlePaused = false;
    if (!wasOn) return true;
    let detail: string;
    try {
      const closed = await this.micControl(false, this.micSource, MIC_TEARDOWN_DEADLINE_MS);
      if (closed === true) return true;
      detail = closed === "timeout" ? `no reply in ${MIC_TEARDOWN_DEADLINE_MS / 1000} s` : "refused";
    } catch (error) { detail = errorMessage(error); }
    recordDiagnostic("mic-close-unconfirmed", `${context} · ${detail}`);
    return false;
  }

  public async beginHold(): Promise<void> {
    return this.control(async () => {
      this.requireActiveClient();
      if (this.holding) return;
      this.holdOpenedMic = !this.micOn;
      if (!this.micOn) await this.openMic();
      else if (this.audioGuardClosed) await this.reopenAudioNow("hold"); // the wearer's hold beats the overload guard
      this.holding = true;
      this.presentation.setInteraction("[ HOLDING ] RELEASE TO SUBMIT");
    });
  }

  public async releaseHold(): Promise<void> {
    return this.control(async () => {
      if (!this.holding) return; // Duplicate/orphan release must not send twice.
      this.holding = false;
      this.micQuietSince = Date.now(); // a hold is the wearer using Helix: the idle auto-pause counts from here
      const pauseAfter = this.holdOpenedMic;
      this.holdOpenedMic = false;
      if (pauseAfter) await this.closeMic();
      await this.audioDrained();
      const committed = await this.commitIfAudioAvailable();
      if (pauseAfter) this.presentation.setStatus("paused");
      this.presentation.setInteraction(committed ? "SENT / WAITING FOR RESPONSE" : "NO NEW AUDIO / HOLD AND SPEAK");
    });
  }

  public async requestExit(): Promise<void> {
    if (this.exiting || this.disposed) return;
    this.exiting = true; // Reject new gestures immediately, including queued ones.
    this.cancelInsights();
    this.cancelImport();
    this.cancelFactChecks();
    this.cancelClick();
    this.holding = false;
    this.presentation.setInteraction("STOPPING / EXIT");
    this.clearLifecycle();
    try {
      await this.controlChain.catch(() => undefined);
      await this.disconnect();
      this.presentation.setInteraction("STOPPED / EXIT");
      await this.renderer.flush();
      if (!await this.bridge.shutDownPageContainer(1)) throw new Error("G2 declined the exit request");
      this.presentation.setStatus("exited");
      await this.dispose();
    } catch (error) {
      this.exiting = false;
      this.handleError(error);
    }
  }

  public async ask(question: string): Promise<void> {
    const text = question.trim();
    if (!text) throw new Error("Type a question first");
    const client = this.requireActiveClient();
    this.manualRevision++;
    this.cancelInsights();
    this.cancelFactChecks();
    this.cancelClick();
    this.presentation.beginRequest();
    await client.ask(text, {
      label: "You",
      role: "self",
    });
  }

  public async askContext(scope: ContextScope): Promise<void> {
    if (this.disposed || this.exiting) return;
    const client = this.requireActiveClient();
    this.manualRevision++;
    this.cancelInsights();
    this.cancelFactChecks();
    this.cancelClick();
    this.presentation.beginRequest();
    await client.askContext(scope, {
      label: scope === "local" ? "Local context" : "Whole conversation", role: "self",
    });
  }

  private cancelClick(): void {
    if (this.clickTimer !== undefined) clearTimeout(this.clickTimer);
    this.clickTimer = undefined;
  }

  private queueLocalClick(): void {
    if (this.disposed || this.exiting) return;
    this.cancelClick();
    this.clickTimer = setTimeout(() => {
      this.clickTimer = undefined;
      // Idle auto-pause: the glasses said "tap to resume", so this tap is the existing pause/resume action.
      if (this.micIdlePaused && !this.micOn && this.client?.state === "active") { void this.togglePause().catch(error => this.handleError(error)); return; }
      if (this.routeHudGesture("click")) return; // HUD: context-sensitive tap
      void this.askContext("local").catch(error => this.handleError(error));
    }, 250);
  }

  /** Persist setup immediately (not only on Connect). Keys never travel this path. */
  public async saveSettings(form: SessionFormState): Promise<void> {
    const config = persistedConfigFromForm(form);
    this.config = { ...config, useLocalMemory: this.localMemoryEnabled, liveWebFactCheck: this.webCheckEnabled, autoExplainTerms: this.autoExplainEnabled,
      ...(this.config.modePrompts ? { modePrompts: this.config.modePrompts } : {}), ...(this.config.agendaPack ? { agendaPack: this.config.agendaPack } : {}) };
    this.syncCues();
    const save = this.settingsQueue.then(async () => {
      try {
        if (!await this.bridge.setLocalStorage(CONFIG_STORAGE_KEY, JSON.stringify(this.config))) throw new Error("settings save failed");
        this.settingsError = undefined;
      } catch { this.settingsError = "Settings could not be saved on this phone. Current values still apply."; }
      this.emitHistory();
    });
    this.settingsQueue = save; return save;
  }

  /** Pre-check (e.g. when a key is entered) so Connect never waits on the network. Memory-only cache. */
  public async checkModelAccess(key: string): Promise<string[] | undefined> {
    const trimmed = key.trim();
    if (!trimmed) return undefined;
    const ids = await this.accessibleModels(trimmed, this.transportFactory(), 5000);
    if (ids) for (const listener of this.modelAccessListeners) listener({ accessible: ids, model: this.config.model, copilotModel: this.config.copilotModel });
    return ids;
  }

  private accessibleModels(key: string, transport: ConversationTransport, timeoutMs: number): Promise<string[] | undefined> {
    if (this.modelAccess?.key === key) return this.modelAccess.ids;
    const lister = (transport as ConversationTransport & { listModels?: (key: string, timeoutMs?: number) => Promise<string[] | undefined> }).listModels;
    if (!lister) return Promise.resolve(undefined);
    const ids = lister.call(transport, key, timeoutMs).then(result => {
      if (!result && this.modelAccess?.ids === ids) this.modelAccess = undefined; // retry later
      return result;
    });
    this.modelAccess = { key, ids };
    return ids;
  }

  public subscribeModelAccess(listener: (access: { accessible: string[]; model: string; copilotModel: string }) => void): () => void {
    this.modelAccessListeners.add(listener); return () => this.modelAccessListeners.delete(listener);
  }

  /** Interactive verification of any point (answer sentence, summary bullet, claim). */
  public verify(target: string, id?: string): void {
    const text = target.trim();
    if (!text) throw new Error("Nothing to verify");
    this.requireActiveClient();
    const transport = this.copilotTransport();
    if (!transport) throw new Error("Verification needs the phone conversation transport.");
    // v0.8: the glasses/phone show "Verifying…" until a VerificationResult with this id arrives.
    if (id) this.presentation.beginVerification(id);
    transport.verify(text.slice(0, 2000), id);
  }

  /** v0.8: verify one claim by id. The result is a VerificationResult whose id is the claim id. */
  public verifyClaim(claimId: string): void {
    this.requireActiveClient();
    // SDK v0.8: verifies with the claim's own transcript context; the result id is the claim id.
    // Returns false for claims the copilot does not know (e.g. added by the host).
    const transport = this.copilotTransport();
    if (transport?.verifyClaim?.(claimId)) { this.presentation.beginVerification(claimId); return; }
    const claim = this.presentation.snapshot().claims.find(item => item.id === claimId);
    if (!claim) throw new Error("That claim is no longer available");
    this.verify(claim.text, claim.id);
  }

  public runCopilot(): void {
    this.requireActiveClient();
    this.copilotTransport()?.runCopilotNow();
  }

  /** Plays a scripted conversation through the live pipeline (no microphone, no STT). */
  public async rehearse(scriptId: string, speed = 1): Promise<RehearsalResult> {
    const script = rehearsalScript(scriptId);
    if (!script) throw new Error(`Unknown rehearsal script: ${scriptId}`);
    this.requireActiveClient();
    const transport = this.copilotTransport();
    if (!transport) throw new Error("Rehearsal needs the phone conversation transport.");
    this.rehearsal?.stop();
    const sessionId = this.session?.id;
    const player = new RehearsalPlayer({
      inject: (text, speaker) => {
        if (this.session?.id !== sessionId || this.disposed || this.exiting) { player.stop(); return Promise.resolve(); }
        this.lastFrameSpeaker = speaker;
        return transport.injectTranscript(text, speaker);
      },
      onProgress: (index, total) => this.presentation.setInteraction(`REHEARSAL ${index + 1}/${total}`),
    });
    this.rehearsal = player;
    try {
      const result = await player.play(script, speed);
      // Flush trailing speech through the copilot instead of waiting out its cooldown.
      if (this.session?.id === sessionId) this.copilotTransport()?.runCopilotNow();
      if (this.rehearsal === player) this.presentation.setInteraction(result.completed ? undefined : "REHEARSAL STOPPED");
      return result;
    } finally { if (this.rehearsal === player) this.rehearsal = undefined; }
  }

  public stopRehearsal(): void { this.rehearsal?.stop(); }
  public get rehearsing(): boolean { return this.rehearsal?.state === "playing"; }
  /** True while a provider session is active (Connect succeeded and not stopped). */
  public get connected(): boolean { return this.client?.state === "active"; }

  /** Setup → Test key: auth, accessible models, a tiny paid probe (credits) and realtime access.
   * Also refreshes the per-key model-access cache and marks inaccessible models in Setup. */
  public async testKey(key: string, model: string): Promise<KeyTestResult> {
    const fetcher = this.keyTestFetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
    const result = await testOpenAIKey(fetcher, key, model);
    if (result.models.length) {
      this.modelAccess = { key: key.trim(), ids: Promise.resolve([...result.models]) };
      for (const listener of this.modelAccessListeners) listener({ accessible: [...result.models], model: result.model ?? this.config.model, copilotModel: this.config.copilotModel });
    }
    return result;
  }
  /**
   * v0.11 History → Generate summary: one model call over a saved session's transcript; the result
   * is stored as that session's summary, key facts and concepts.
   */
  public async generateSessionKnowledge(sessionId: string, key: string): Promise<void> {
    if (!this.history.getSession(sessionId)) throw new Error("This session is no longer on this phone.");
    const fetcher = this.keyTestFetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
    const model = this.digestModel();
    await this.writeRecap(sessionId, model, session => summarizeSession(fetcher, key, model, session, { onUsage: usage => this.presentation.applyUsage(usage) }));
  }

  // ---- v0.13 post-conversation summary (title + overview + summary, with provenance) ----
  /**
   * One model call over a saved session's transcript; stores the title, the one-to-two sentence
   * overview, the summary bullets, key facts and concepts, and who wrote them (model, prompt version,
   * endpoint, latency, time). Rejects when the call fails: the stored fallback then stays.
   */
  private async writeRecap(sessionId: string, model: string, run: DigestRunner): Promise<void> {
    const record = this.openHistorySession(sessionId);
    if (!record) throw new Error("This session is no longer on this phone.");
    const lines = record.entries.filter(entry => entry.kind === "transcript" && entry.text.trim()).map(entry => ({ speaker: entry.speaker?.trim() || "Speaker", text: entry.text }));
    const started = Date.now();
    // Only a real title is a hint: not the live placeholder, a first utterance, or the on-phone fallback.
    const hint = record.session.recap?.origin === "fallback" || isAutoSessionTitle(record.session, record.entries) ? "" : record.session.title;
    const digest = await run({ title: hint, lines });
    const latencyMs = Date.now() - started, generatedAt = new Date().toISOString();
    if (this.historyDeletions.has(sessionId) || !this.history.getSession(sessionId)) return;
    const concepts = new Map((record.session.concepts ?? []).map(item => [item.split(/\s*(?::|—|–| - )\s+/u)[0]!.trim().toLowerCase(), item]));
    for (const concept of digest.concepts) if (!concepts.has(concept.term.toLowerCase())) concepts.set(concept.term.toLowerCase(), joinConcept(concept.term, concept.explanation));
    await this.history.updateSessionKnowledge(sessionId, { summary: digest.summary, keyFacts: digest.keyFacts,
      ...(concepts.size ? { concepts: [...concepts.values()].slice(-20) } : {}) });
    const latest = this.openHistorySession(sessionId);
    if (!latest) return;
    await this.history.updateSessionRecap(sessionId, {
      // Only a Helix conversation is titled by the summary; an imported note, Omi conversation or PDF keeps the title it came with.
      ...(latest.session.source === "helix" ? { title: digest.title || fallbackSessionRecap(latest.session, latest.entries).title } : {}),
      overview: digest.overview || digest.summary.slice(0, 2).join(" "),
      recap: { origin: "model", generatedAt, model, provider: "openai", endpoint: SESSION_DIGEST_ENDPOINT, promptVersion: SESSION_DIGEST_PROMPT_VERSION, latencyMs },
    });
    this.titles.delete(sessionId);
    this.emitHistory();
  }
  /**
   * A session ended (Stop, disconnect, reconnect, exit). Local part, awaited: fold a resumed session
   * into the one it continues, record the end time and a title derived on the phone. Then, not
   * awaited: one summary call with the session's own key and the selected copilot model, which
   * replaces that fallback; without a key, with too little speech, or when the call fails, the
   * fallback stays (History → open the session → Generate summary retries).
   */
  private finalizeSession(ended: HistorySession, run?: { model: string; digest: DigestRunner }): Promise<void> {
    // v0.15: Stop does not hang on an unanswered save. The end time, title and summary are still worked out
    // from the whole saved session: behind the session-end save, also when that outlasts the wait.
    return this.withinTeardown(this.historySettled.then(() => this.finalizeSessionNow(ended, run)));
  }
  private async finalizeSessionNow(ended: HistorySession, run?: { model: string; digest: DigestRunner }): Promise<void> {
    let id = ended.id;
    try {
      const saved = this.history.getSession(id);
      if (!saved) return; // nothing was said or answered: no record and no summary call
      if (saved.continues) id = await this.mergeContinuation(saved) ?? id;
      const record = this.openHistorySession(id);
      if (!record) return;
      const endedAt = new Date().toISOString();
      await this.history.updateSessionRecap(id, { endedAt, ...(record.session.recap ? {} : {
        title: fallbackSessionRecap(record.session, record.entries).title, recap: { origin: "fallback" as const, generatedAt: endedAt } }) });
      this.titles.delete(id);
      this.emitHistory();
      if (!run || !this.summarizeOnEnd || spokenChars(record.entries) < MIN_RECAP_TRANSCRIPT_CHARS) return;
    } catch (error) { this.setHistoryStatus(errorMessage(error)); return; }
    const job = this.writeRecap(id, run.model, run.digest).catch(() => undefined) // the fallback recap stays
      .finally(() => { if (this.recapJobs.get(id) === job) this.recapJobs.delete(id); if (!this.disposed) this.emitHistory(); });
    this.recapJobs.set(id, job);
    this.emitHistory();
  }
  /** The session digest is an OpenAI Responses call with the OpenAI key; a direct provider's copilot model cannot run it. */
  private digestModel(): string {
    return (answerProviderInfo(this.config.answerProvider)?.api ?? "openai") !== "openai" ? DEFAULT_COPILOT_MODEL : this.config.copilotModel;
  }
  /** The summary call for a session that is ending, bound to its transport (its fetch) and its key. */
  private sessionDigestRunner(): { model: string; digest: DigestRunner } | undefined {
    const key = this.sessionKey?.trim(), model = this.digestModel();
    const transport = this.transport as (ConversationTransport & { summarizeSession?: (key: string, model: string, session: Parameters<DigestRunner>[0], options?: { onUsage?: (usage: UsageRecord) => void }) => Promise<SessionDigest> }) | undefined;
    if (!key || !model || typeof transport?.summarizeSession !== "function") return undefined;
    return { model, digest: session => transport.summarizeSession!(key, model, session, { onUsage: usage => { if (!this.disposed) this.presentation.applyUsage(usage); } }) };
  }
  /** The record a resume should continue: the interrupted session (or what it was merged into), if recent. */
  private resumeTarget(sessionId: string | undefined, now: number): string | undefined {
    if (!sessionId) return undefined;
    const id = this.mergedInto.get(sessionId) ?? sessionId, session = this.history.getSession(id);
    if (!session || session.source !== "helix") return undefined;
    return now - Date.parse(session.updatedAt) <= RESUME_SAME_SESSION_MS ? session.continues ?? id : undefined;
  }
  /** Moves a resumed session's lines into the session it continues. Returns the surviving id. */
  private async mergeContinuation(session: HistorySession): Promise<string | undefined> {
    const target = session.continues ? this.mergedInto.get(session.continues) ?? session.continues : undefined;
    if (!target || target === session.id || this.history.getSession(target)?.source !== "helix") return undefined;
    // Oldest part first: an earlier part that was itself interrupted (and so never merged) goes in
    // before this one, so the later notebook state and line order win.
    const earlier = this.history.listSessions().filter(other => other.id !== session.id && other.id !== target && other.continues
      && (this.mergedInto.get(other.continues) ?? other.continues) === target && Date.parse(other.startedAt) < Date.parse(session.startedAt))
      .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    for (const part of earlier) {
      try { await this.history.mergeSession(part.id, target); this.mergedInto.set(part.id, target); this.titles.delete(part.id); } catch { /* stays a separate record */ }
    }
    try { await this.history.mergeSession(session.id, target); } catch { return undefined; }
    this.mergedInto.set(session.id, target); this.titles.delete(target); this.titles.delete(session.id);
    return target;
  }
  /**
   * Startup clean-up of what earlier versions left behind: Helix records with nothing in them (one was
   * saved at every Connect / resume) are pruned, and a resumed session that was itself interrupted is
   * folded into the session it continues. Imported title-only records and unreadable shards are kept.
   */
  private async tidyHistory(): Promise<void> {
    try {
      const empty = this.history.emptySessionIds("helix");
      if (empty.length) await this.history.deleteSessions(empty);
      const resumed = this.history.listSessions().filter(session => session.continues).sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
      for (const session of resumed) await this.mergeContinuation(session);
    } catch { /* history stays as stored */ }
  }
  private readonly titles = new Map<string, { stamp: string; title: string }>();
  /** Title to show for a session anywhere on the phone (generated, imported, or the on-phone fallback). Cached per change. */
  public historyTitle(session: HistorySession): string {
    const stamp = `${this.history.entryCount(session.id)}|${session.title}|${session.recap?.generatedAt ?? ""}|${session.summary?.[0] ?? ""}`, cached = this.titles.get(session.id);
    if (cached?.stamp === stamp) return cached.title;
    const title = sessionRecap(session, session.recap ? [] : this.history.getEntries(session.id)).title;
    this.titles.set(session.id, { stamp, title });
    return title;
  }
  // ---- end post-conversation summary ----
  // ---- v0.18 meeting prep ----
  private agendaSay: readonly CopilotSuggestion[] = [];
  private copilotSay: readonly CopilotSuggestion[] = [];
  private agendaNoticeSeq = 0;
  /** True from the moment Stop begins: no new judge work or lines until the next Connect. */
  private agendaFrozen = false;
  private agendaCache?: { text: string; parsed: AgendaParseResult };
  /** The parsed prep pack (cached per text); undefined without prep or when no line was usable. */
  private agendaPackParsed(): AgendaParseResult | undefined {
    const text = this.config.agendaPack;
    if (!text) return undefined;
    if (this.agendaCache?.text !== text) this.agendaCache = { text, parsed: parseAgendaPack(text) };
    return this.agendaCache.parsed.pack.entries.length ? this.agendaCache.parsed : undefined;
  }
  /** Lines the wearer must say come first (at most two), then the copilot's own suggestions, within the five the presentation keeps. */
  private agendaOn(): boolean { return modeProfile(this.config.conversationMode).presets.suggestions; }
  private pushSuggestions(): void { this.presentation.setSuggestions(this.agendaOn() ? [...this.agendaSay, ...this.copilotSay].slice(0, 5) : []); }
  public agendaPackText(): { readonly text: string; readonly entries: number; readonly errors: readonly string[] } {
    const text = this.config.agendaPack ?? "", parsed = parseAgendaPack(text);
    return { text, entries: parsed.pack.entries.length, errors: parsed.errors };
  }
  /** Saves (or, with "", clears) the meeting prep; it applies to the next connection (a running session keeps the pack it started with). */
  public async setAgendaPack(text: string): Promise<{ readonly entries: number; readonly errors: readonly string[]; readonly saved: boolean }> {
    const problem = agendaPackProblem(text);
    if (problem) { const kept = this.agendaPackText(); return { entries: kept.entries, errors: [problem], saved: false }; } // the previous prep stays
    const clean = cleanAgendaPack(text);
    const { agendaPack: _old, ...rest } = this.config;
    this.config = { ...rest, ...(clean ? { agendaPack: clean } : {}) };
    const parsed = parseAgendaPack(clean ?? "");
    this.settingsError = undefined;
    await this.saveMemorySettings();
    if (this.settingsError) return { entries: parsed.pack.entries.length, errors: [...parsed.errors, "The prep could not be stored on this phone; it applies until the app closes."], saved: false };
    return { entries: parsed.pack.entries.length, errors: parsed.errors, saved: true };
  }
  // ---- end meeting prep ----

  /** v0.11: edit (or reset with "") the system prompt of one mode; applies to the next answer. */
  public setModePrompt(mode: ConversationMode, prompt: string): Promise<void> {
    const prompts = { ...this.config.modePrompts };
    const text = prompt.trim().slice(0, 4000);
    if (text && text !== modeProfile(mode).answer) prompts[mode] = text; else delete prompts[mode];
    const { modePrompts: _old, ...rest } = this.config;
    this.config = { ...rest, ...(Object.keys(prompts).length ? { modePrompts: prompts } : {}) };
    return this.saveMemorySettings();
  }
  public modePrompt(mode: ConversationMode): { text: string; custom: boolean } {
    const custom = this.config.modePrompts?.[mode];
    return { text: custom ?? modeProfile(mode).answer, custom: !!custom };
  }
  /** v0.11 glasses menu "Connect": the same path as tap-to-resume (keys already on this phone). */
  public async connectFromGlasses(): Promise<void> {
    if (this.client || !this.resumeHandler) return;
    this.presentation.setInteraction("CONNECTING");
    await this.resumeHandler({ connected: true, listening: true, at: Date.now() });
  }
  /** Setup → Test provider key: one tiny completion against the selected direct provider (DeepSeek, Qwen, GLM, Kimi). */
  public async testProviderKey(providerId: string, key: string, model: string): Promise<ProviderKeyTestResult> {
    const provider = answerProviderInfo(providerId);
    if (!provider || provider.api === "openai") return { status: "error", message: "Select Claude, DeepSeek, Qwen, Zhipu GLM or Moonshot Kimi as the answer provider first.", model };
    const fetcher = this.keyTestFetch ?? ((url: string, init?: RequestInit) => globalThis.fetch(url, init));
    return testProviderKey(fetcher, provider, key, providerModel(provider, model, "answer"));
  }
  /** Test seam for testKey; production uses the global fetch. */
  public keyTestFetch?: (url: string, init?: RequestInit) => Promise<Response>;

  private copilotTransport(): (ConversationTransport & Partial<CopilotTransport>) & CopilotTransport | undefined {
    const transport = this.transport as (ConversationTransport & Partial<CopilotTransport>) | undefined;
    return transport && typeof transport.injectTranscript === "function" ? transport as ConversationTransport & CopilotTransport : undefined;
  }

  /** The glasses and the phone follow the Live cues switch (concept and lookup pop-ups give way to cues). */
  private syncCues(): void { this.presentation.setCuesEnabled(cuesEnabled(this.config)); }

  private copilotCallbacks(sessionId: string): CopilotCallbacks {
    const live = () => this.session?.id === sessionId && !this.disposed && !this.exiting;
    return {
      enabled: () => live(),
      settings: () => copilotSettingsFromConfig(this.config),
      onSummary: summary => { if (live()) { this.presentation.applySummary(summary); this.noteSessionSummary(sessionId, summary.bullets, summary.keyFacts); } },
      onConcept: concept => { if (live()) { this.presentation.applyConcept(concept); this.noteSessionConcept(sessionId, concept.term, concept.explanation); } },
      onConflict: conflict => { if (live()) this.presentation.applyConflict(conflict, !this.holding); },
      onSuggestions: items => { if (live()) { this.copilotSay = items; this.pushSuggestions(); } },
      onAsk: ask => { if (live()) this.presentation.applyAsk(ask); },
      onVerification: result => { if (live()) this.presentation.applyVerification(result); },
      onClaim: claim => { if (live()) this.presentation.applyClaim(claim); },
      // v0.8 People (phone agent): live People tab + persisted session people.
      onPerson: person => { if (live()) { this.presentation.applyPerson(person); this.noteSessionPerson(sessionId, person); } },
      // v0.17 live cues: the phone Cues list and the glasses pop-up scheduler (ranking, pacing and age are the HUD's).
      // v0.17: a delivered cue is also saved with the session (History → AI cues), with its full provenance.
      onCue: cue => { if (live()) { this.presentation.applyCue(cue); this.archiveCue(cue); } },
      // Notes mode: the copilot edits the session notebook (to-do operations, running notes).
      notebook: () => live() ? this.notebook : undefined,
    };
  }

  // ---- History / knowledge / people (phone agent) ----
  private readonly knowledgeDrafts = new Map<string, { summary?: string[]; keyFacts?: string[]; concepts: Map<string, string>; people: Map<string, { name: string; role?: string; mentions?: number }> }>();
  private knowledgeTimer?: ReturnType<typeof setTimeout>;
  /** Debounce for persisting copilot knowledge into the live session's history record. */
  public knowledgeFlushMs = 1500;

  private knowledgeDraft(sessionId: string) {
    let draft = this.knowledgeDrafts.get(sessionId);
    if (!draft) { draft = { concepts: new Map(), people: new Map() }; this.knowledgeDrafts.set(sessionId, draft); }
    return draft;
  }
  private noteSessionSummary(sessionId: string, bullets: readonly string[], keyFacts: readonly string[]): void {
    const draft = this.knowledgeDraft(sessionId);
    draft.summary = [...bullets]; draft.keyFacts = [...keyFacts];
    this.scheduleKnowledgeFlush();
  }
  private noteSessionConcept(sessionId: string, term: string, explanation: string): void {
    if (!term?.trim()) return;
    if (sessionId === this.keywordSessionId) { this.keywordTerms.delete(term.trim().toLowerCase()); this.keywordTerms.set(term.trim().toLowerCase(), term.trim()); }
    this.knowledgeDraft(sessionId).concepts.set(term.trim().toLowerCase(), joinConcept(term, explanation ?? ""));
    this.scheduleKnowledgeFlush();
  }
  private noteSessionPerson(sessionId: string, person: CopilotPerson): void {
    const name = person.name?.trim().replace(/\s+/gu, " ");
    if (!name) return;
    const people = this.knowledgeDraft(sessionId).people;
    const key = personKey(name);
    const previous = people.get(key);
    const role = person.role?.trim() || previous?.role;
    people.set(key, { name: previous && previous.name.length >= name.length ? previous.name : name, ...(role ? { role } : {}),
      mentions: Math.max(previous?.mentions ?? 0, Number.isFinite(person.mentions) ? person.mentions : 1, 1) });
    this.scheduleKnowledgeFlush();
  }
  private scheduleKnowledgeFlush(): void {
    if (this.knowledgeTimer !== undefined) return;
    this.knowledgeTimer = setTimeout(() => { this.knowledgeTimer = undefined; this.flushSessionKnowledge(); }, this.knowledgeFlushMs);
  }
  /** Queues summary/keyFacts/people/concepts into the session's history record (after its upsert). */
  public flushSessionKnowledge(): void {
    if (this.knowledgeTimer !== undefined) { clearTimeout(this.knowledgeTimer); this.knowledgeTimer = undefined; }
    this.flushNotebook();
    for (const [sessionId, draft] of this.knowledgeDrafts) {
      if (this.historyDeletions.has(sessionId)) { this.knowledgeDrafts.delete(sessionId); continue; }
      const patch: SessionKnowledge = {
        ...(draft.summary ? { summary: draft.summary.slice(0, 20) } : {}),
        ...(draft.keyFacts ? { keyFacts: draft.keyFacts.slice(0, 20) } : {}),
        ...(draft.concepts.size ? { concepts: [...draft.concepts.values()].slice(-20) } : {}),
        ...(draft.people.size ? { people: [...draft.people.values()].sort((a, b) => (b.mentions ?? 0) - (a.mentions ?? 0)).slice(0, 20) } : {}),
      };
      // Live sessions keep accumulating; ended sessions are written once and dropped.
      if (this.session?.id !== sessionId) this.knowledgeDrafts.delete(sessionId);
      if (!Object.keys(patch).length) continue;
      // The live record may still be in the store's pending (coalesced) write, where the update is validated.
      const live = this.archiveSessionId === sessionId;
      // v0.13: the record is saved with its first content. Knowledge can be that first content (a
      // rehearsal, or speech the copilot summarised before a line was archived), so save it here too.
      const record = live && this.session?.id === sessionId && Object.values(patch).some(value => Array.isArray(value) && value.length) ? this.session : undefined;
      if (record) this.recordedSessionId = sessionId;
      const recorded = this.recordedSessionId === sessionId;
      this.enqueueArchive(async () => {
        if (this.historyDeletions.has(sessionId)) return;
        if (!record && !(live ? recorded : this.history.getSession(sessionId))) return;
        // Issued together: both land in the same (coalesced) write, the record first.
        await Promise.all([record ? this.history.upsertSession(record) : undefined, this.history.updateSessionKnowledge(sessionId, patch)]);
      });
    }
  }
  /** Saves pending history writes now (call when the page is hidden or frozen). Rejects if they could not be saved. */
  public async flushHistory(): Promise<void> {
    this.flushSessionKnowledge();
    await this.archiveQueue;
    await this.history.flush();
  }
  /** Id of the live session's history record, when connected. */
  public liveSessionId(): string | undefined { return this.session?.id; }
  public knowledgeStats(): KnowledgeStats { return this.history.stats(); }
  public listPeople(): PersonAggregate[] { return this.history.listPeople(); }
  /** Sessions (newest first) that list a person, by normalized name. */
  public sessionsForPerson(name: string): HistorySession[] {
    const key = personKey(name);
    const ids = new Set(this.history.listPeople().find(person => personKey(person.name) === key)?.sessionIds ?? []);
    return this.history.listSessions().filter(session => ids.has(session.id));
  }
  public sessionMarkdown(id: string): string | undefined {
    const record = this.openHistorySession(id);
    return record ? toSessionMarkdown(this.titled(record.session), record.entries) : undefined;
  }
  /** The session with the title History shows (exports and the knowledge base never carry a placeholder title). */
  private titled(session: HistorySession): HistorySession {
    const title = this.historyTitle(session);
    return title === session.title ? session : { ...session, title };
  }
  /** Obsidian vault bundle: one note per session (all sessions, or `ids`). */
  public vaultFiles(ids?: readonly string[]): MarkdownFile[] {
    const wanted = ids ? new Set(ids) : undefined;
    const sessions = this.history.listSessions().filter(session => !wanted || wanted.has(session.id));
    return sessions.length ? toVaultFiles(sessions.map(session => ({ session: this.titled(session), entries: this.history.getEntries(session.id) }))) : [];
  }
  /**
   * Obsidian -> Helix: parse .md notes and store them as source "obsidian" sessions.
   * v0.16: notes are read, parsed and saved one at a time (`text` may be a function that reads the file),
   * with progress per note. Each note replaces its earlier copy as a whole, so lines removed from the note
   * do not stay; when it does not fit (the import budget is full) the earlier copy stays and the note is
   * reported as failed with that reason. Two notes with one file name are both kept, and a note saved by
   * an earlier version under its old id is replaced, not doubled (MarkdownImportPlanner).
   */
  public async importMarkdownFiles(files: readonly MarkdownImportItem[], options: { onProgress?: (progress: MarkdownImportProgress) => void } = {}): Promise<MarkdownImportResult> {
    if (this.disposed || this.exiting) throw new Error("Helix has exited.");
    const batch = files.slice(0, 200), outcomes: MarkdownFileOutcome[] = [];
    const sessionIds: string[] = [], failed: { name: string; error: string }[] = [], skipped: { name: string; reason: string }[] = [], truncated: { name: string; detail: string }[] = [], superseded: string[] = [];
    await this.archiveQueue;
    this.bulkHistoryWrites++; this.syncHistoryWriteDelay();
    const planner = new MarkdownImportPlanner(this.history);
    try {
      for (const [index, file] of batch.entries()) {
        try { options.onProgress?.({ done: index, total: batch.length, name: file.name }); } catch { /* progress display only */ }
        try {
          const text = typeof file.text === "function" ? await file.text() : file.text;
          const parsed = markdownSession(file.name, text, { ...(file.path ? { path: file.path } : {}), ...(file.lastModified ? { lastModified: file.lastModified } : {}), ...(file.pasted ? { pasted: true } : {}) });
          const placed = planner.place(parsed, { pasted: !!file.pasted });
          if (placed.duplicate) {
            const reason = "The same note is in this import twice";
            skipped.push({ name: file.name, reason }); outcomes.push({ name: file.name, state: "skipped", detail: reason });
            continue;
          }
          const { session, entries } = placed.note;
          // One all-or-nothing save: when it fails, nothing of the new version exists and the earlier copy is untouched.
          // What was added to the saved copy on this phone (a generated summary, to-dos, notes) stays unless the note defines it.
          const saved = this.history.getSession(session.id) ?? (placed.supersedes ? this.history.getSession(placed.supersedes) : undefined);
          await this.history.replaceSession(withSavedAdditions({ ...session, source: "obsidian" }, saved?.source === "obsidian" ? saved : undefined), entries, placed.supersedes ? { supersedes: placed.supersedes } : {});
          sessionIds.push(session.id);
          if (placed.supersedes) superseded.push(placed.supersedes);
          if (placed.note.truncated) truncated.push({ name: file.name, detail: placed.note.truncated });
          outcomes.push({ name: file.name, state: "imported", ...(placed.note.truncated ? { detail: placed.note.truncated } : {}) });
        } catch (error) {
          const message = errorMessage(error);
          failed.push({ name: file.name, error: message });
          outcomes.push({ name: file.name, state: "failed", detail: message.replace(`${file.name}: `, "") });
        }
      }
    } finally { this.bulkHistoryWrites--; this.syncHistoryWriteDelay(); }
    // v0.13: files past the batch limit are reported, not silently dropped.
    for (const file of files.slice(200)) {
      const error = "Only 200 notes can be imported at once. Import this one in the next batch.";
      failed.push({ name: file.name, error }); outcomes.push({ name: file.name, state: "failed", detail: error });
    }
    // A note that moved to its new id leaves no copy behind in the OpenAI knowledge base: the next Sync removes the old file.
    if (superseded.length) await this.forgetOpenAIKnowledge(superseded, "").catch(() => 0);
    const message = markdownImportText(outcomes);
    this.setHistoryStatus(message);
    return { imported: sessionIds.length, sessionIds, failed, skipped, truncated, files: outcomes, message };
  }
  public omiExportSupport(): { supported: boolean; reason: string } {
    return { supported: true, reason: "" };
  }
  /**
   * Helix/Obsidian -> Omi through the SDK's exportToOmi (explicit, user-triggered only), one
   * conversation per session, sequentially. Omi limits writes to ~25 conversations per hour.
   */
  public async exportSessionsToOmi(ids: readonly string[], key?: string, signal?: AbortSignal): Promise<{ exported: number; message: string }> {
    if (this.disposed || this.exiting) throw new Error("Helix has exited.");
    const sessions = ids.map(id => this.openHistorySession(id)).filter((item): item is { session: HistorySession; entries: HistoryEntry[] } => Boolean(item));
    if (!sessions.length) throw new Error("Choose a saved session to send.");
    const omiKey = (key ?? "").trim();
    if (!omiKey) throw new Error("Enter your Omi developer API key in Setup → API keys first.");
    const batch = sessions.slice(0, 20);
    const results: OmiExportResult[] = [];
    for (const [index, { session, entries }] of batch.entries()) {
      this.setHistoryStatus(`Sending to Omi… ${index + 1}/${batch.length}`);
      const result = await exportToOmi({ key: omiKey, session, entries, ...(signal ? { signal } : {}), ...(pinnedSpeechLanguage(this.config) ? { language: pinnedSpeechLanguage(this.config)! } : {}) });
      results.push(result);
      if (result.status === "failed" && ["invalid-key", "auth", "rate-limited"].includes(result.code)) break;
    }
    const summary = omiExportSummary(results);
    const message = sessions.length > batch.length ? `${summary.message} Sent the first ${batch.length}; send the rest later (Omi write limit).` : summary.message;
    this.setHistoryStatus(message);
    return { exported: summary.exported, message };
  }
  // ---- end history / knowledge / people ----

  public async disconnect(): Promise<void> {
    const hadClient = !!this.client;
    if (this.transport instanceof DirectConversationTransport) this.transport.cancelPreparedLookup();
    if (hadClient || this.session) this.briefingSource?.clear();
    this.flushSessionKnowledge(); // phone agent: save copilot knowledge before the session ends
    this.rehearsal?.stop();
    this.cancelInsights();
    this.cancelFactChecks();
    // v0.13: what ended, and the summary call bound to its transport and key (both are released below).
    const ended = this.session, digest = ended ? this.sessionDigestRunner() : undefined;
    this.session = undefined;
    this.agendaFrozen = true;
    this.archiveSessionId = undefined;
    this.sessionKey = undefined;
    this.cancelClick();
    this.presentation.setStatus("stopped");
    this.holding = false;
    const micClosed = await this.closeMicForTeardown("stop");
    this.closeTap(); // session over: no paused link to the Mac is kept
    this.resetAudioLoad(); // the next session learns its own delivery rate and starts with no flush history
    await this.audioDrained();
    this.logTranscription("stop");
    try { await this.releaseClient(); } finally { if (!micClosed) this.sendMic(false); } // one more try once the session is gone
    if (hadClient) this.clearLifecycle(); // a user disconnect is not an interrupted session
    await this.settleHistory(); // failures are reported in history status
    if (ended) await this.finalizeSession(ended, digest);
    if (this.initialized && !this.disposed) this.presentation.setStatus("ready");
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.flushSessionKnowledge(); // phone agent: save copilot knowledge before teardown
    this.disposed = true;
    this.practiceExit?.();
    this.briefingSource?.clear();
    this.cancelInsights();
    this.cancelImport();
    this.cancelPdfImport(); if (this.autoImportTimer !== undefined) { clearInterval(this.autoImportTimer); this.autoImportTimer = undefined; } // v0.13
    this.cancelFactChecks();
    const ended = this.session, digest = ended ? this.sessionDigestRunner() : undefined;
    this.session = undefined;
    this.archiveSessionId = undefined;
    this.sessionKey = undefined;
    this.cancelClick();
    this.presentation.setStatus("exited");
    this.unsubscribeHub?.();
    this.unsubscribeHub = undefined;
    this.unsubscribePresentation?.();
    this.unsubscribePresentation = undefined;
    this.renderer.dispose(); // Stop display traffic before asynchronous teardown.
    // First and synchronously: the Mac stops capturing even if the rest of the teardown throws or the page goes away.
    this.closeTap(); this.tapListeners.clear(); setDiagnosticsLine("audio tap", undefined);
    try {
      // Guard timers go first: if the close below throws, nothing of the guard may outlive the controller.
      // The close is sent before the first await (pagehide has no time to wait) and waits at most 2 s for its reply.
      const micClosed = await this.closeMicForTeardown("exit");
      await this.audioDrained();
      this.logTranscription("exit");
      try { await this.releaseClient("shutdown"); } finally { if (!micClosed) this.sendMic(false); }
      await this.settleHistory();
      // The page may be going away: the on-phone title is saved first; the summary call may not finish.
      if (ended) await this.finalizeSession(ended, digest);
      this.historyListeners.clear();
    } finally {
      this.holding = false;
    }
  }

  private readonly handleEvenHubEvent = (event: EvenHubEvent): void => {
    routeEvenHubEvent(event, {
      onAudio: (audio) => this.receiveAudio(audio),
      onClick: () => this.queueLocalClick(),
      // v0.8: double press opens/closes the glasses MENU; answers-only layout keeps "whole conversation".
      onDoubleClick: () => {
        this.cancelClick();
        if (!this.routeHudGesture("double")) void this.askContext("global").catch((error: unknown) => this.handleError(error));
      },
      onListSelect: (index, name) => this.queueListSelect(index, name),
      onScrollUp: () => { this.routeHudGesture("up"); },
      onScrollDown: () => { this.routeHudGesture("down"); },
      onHold: () => { this.cancelClick(); void this.beginHold().catch((error: unknown) => this.handleError(error)); },
      onCommit: () => void this.releaseHold().catch((error: unknown) => this.handleError(error)),
      onExit: kind => {
        // The wearer closed Helix: no resume prompt next time. Abnormal exits keep the flag.
        if (kind !== "abnormal") this.clearLifecycle();
        void this.dispose().catch((error: unknown) => this.handleError(error));
      },
      onMenu: id => void this.runShortcut(id).catch((error: unknown) => this.handleError(error)),
      onForeground: kind => { this.cancelClick(); this.handleForeground(kind); },
    });
  };

  // ---- Glasses HUD gesture routing (glasses-hud.ts) ----
  /** True when the glasses surface consumed the gesture; false = use the default action. */
  private routeHudGesture(gesture: HudGesture): boolean {
    if (this.disposed || this.exiting) return true;
    let command: HudCommand | undefined;
    try { command = this.renderer.handleGesture?.(gesture); } catch { return false; }
    if (!command) return false;
    this.runHudCommand(command);
    return true;
  }

  private runHudCommand(command: HudCommand): void {
    const fail = (error: unknown) => this.handleError(error);
    switch (command.type) {
      case "ask": void this.ask(command.text).catch(fail); break;
      case "askLocal": void this.askContext("local").catch(fail); break;
      case "askGlobal": void this.askContext("global").catch(fail); break;
      case "verify":
        try { if (command.kind === "claim") this.verifyClaim(command.id); else this.verify(command.target, command.id); } catch (error) { fail(error); }
        break;
      case "togglePause": void this.togglePause().catch(fail); break;
      case "resume": void this.requestResume().catch(fail); break;
      case "mode": void this.setMode(command.mode as ConversationMode).catch(fail); break;
      case "stop": void this.disconnect().catch(fail); break;
      case "connect": void this.connectFromGlasses().catch(fail); break;
      case "handled": break;
    }
  }

  /** MENU list click; waits out the double-press window like a tap (double closes the menu). */
  private queueListSelect(index: number, name?: string): void {
    if (this.disposed || this.exiting) return;
    this.cancelClick();
    this.clickTimer = setTimeout(() => {
      this.clickTimer = undefined;
      if (this.disposed || this.exiting) return;
      let command: HudCommand | undefined;
      try { command = this.renderer.selectListItem?.(index, name); } catch { command = undefined; }
      if (command) this.runHudCommand(command);
      else if (!this.routeHudGesture("click")) void this.askContext("local").catch((error: unknown) => this.handleError(error));
    }, 250);
  }

  // ---- v0.10 conversation modes ----
  private readonly modeListeners = new Set<(config: PluginConfig) => void>();
  public get mode(): ConversationMode { return this.config.conversationMode; }
  /** Called with the new config after a mode switch (the phone form re-reads its toggles). */
  public subscribeMode(listener: (config: PluginConfig) => void): () => void {
    this.modeListeners.add(listener); return () => this.modeListeners.delete(listener);
  }
  /**
   * Switch modes live: applies the mode's presets (copilot features, auto-answer, strategy), keeps
   * models/keys/memory, saves, and updates the phone and the glasses. A running session continues.
   */
  public setMode(mode: ConversationMode): Promise<void> {
    if (!(CONVERSATION_MODES as readonly string[]).includes(mode)) return Promise.resolve();
    const presets = modeProfile(mode).presets;
    // The older insight lane explains terms only when copilot concepts are off: keep it off with them.
    this.autoExplainEnabled = presets.concepts && this.autoExplainEnabled;
    if (!presets.claims && this.webCheckEnabled) { this.webCheckEnabled = false; this.cancelFactChecks(); }
    if (!this.autoExplainEnabled) this.cancelInsights();
    this.config = applyModePreset({ ...this.config, liveWebFactCheck: this.webCheckEnabled, autoExplainTerms: this.autoExplainEnabled }, mode);
    this.presentation.setMode(mode);
    this.syncCues();
    this.presentation.setInteraction(`MODE · ${modeProfile(mode).label.toUpperCase()}`);
    if (!presets.suggestions) { this.copilotSay = []; this.presentation.setSuggestions([]); } else this.pushSuggestions();
    for (const listener of this.modeListeners) { try { listener(this.config); } catch { /* isolate UI */ } }
    return this.saveMemorySettings();
  }
  // ---- end v0.10 modes ----

  // ---- Notes mode: session notebook (to-do list + running notes) ----
  private notebook?: SessionNotebook;
  private readonly notebookDrafts = new Map<string, SessionNotebookData>();
  /** One notebook per live session; every change reaches the phone, the glasses (confirmation) and the session's history record. */
  private startNotebook(sessionId: string, interruptedId?: string, continuesId?: string): void {
    this.notebookDrafts.delete(sessionId);
    // A resumed session continues the notebook of the conversation it belongs to: the interrupted part's
    // lists when it had any (it started from the earlier ones), else those of the session it continues.
    const interrupted = interruptedId ? this.history.getSession(interruptedId) : undefined, root = continuesId ? this.history.getSession(continuesId) : undefined;
    const todos = interrupted?.todos ?? root?.todos ?? [], notes = interrupted?.notes ?? root?.notes ?? [];
    if (todos.length || notes.length) this.presentation.applyNotebook(todos, notes);
    this.notebook = new SessionNotebook({ todos, notes, onChange: event => {
      if (this.session?.id !== sessionId || this.disposed) return;
      this.presentation.applyNotebook(event.todos, event.notes, this.exiting ? undefined : event.confirmation);
      this.notebookDrafts.set(sessionId, { todos: [...event.todos], notes: [...event.notes] });
      this.scheduleKnowledgeFlush();
    } });
  }
  /** Spoken to-do commands ("add a to-do ...", "mark the vendor call done") while Notes mode is on. */
  private notebookTranscript(event: GatewayEvent): void {
    if (event.type !== "transcript.final" || !this.notebook || event.sessionId !== this.session?.id) return;
    if (modeProfile(this.config.conversationMode).presets.noteTaking !== true) return;
    try { this.notebook.handleTranscript(event.transcriptId, event.text, event.context.speaker); } catch (error) { console.warn("Helix to-do command failed", error); }
  }
  /** Queues the notebook into the session's history record (same queue and debounce as session knowledge). */
  private flushNotebook(): void {
    for (const [sessionId, patch] of this.notebookDrafts) {
      this.notebookDrafts.delete(sessionId);
      if (this.historyDeletions.has(sessionId)) continue;
      const live = this.archiveSessionId === sessionId;
      // v0.13: the record is saved with its first content, and a to-do or note can be that first content
      // (added on the phone, or captured before any line was archived): save the record here too. A
      // resumed session that emptied the lists it started from is saved as well, so the merge sees it.
      const record = live && this.session?.id === sessionId && (patch.todos?.length || patch.notes?.length || this.session.continues) ? this.session : undefined;
      if (record) this.recordedSessionId = sessionId;
      const recorded = this.recordedSessionId === sessionId;
      this.enqueueArchive(async () => {
        if (this.historyDeletions.has(sessionId)) return;
        if (!record && !(live ? recorded : this.history.getSession(sessionId))) return;
        // Issued together: both land in the same (coalesced) write, the record first.
        await Promise.all([record ? this.history.upsertSession(record) : undefined, this.history.updateSessionNotebook(sessionId, patch)]);
      });
    }
  }
  /**
   * Phone edit of a to-do list (add / update / complete / remove / move): the live session's notebook,
   * or a saved session in History. Resolves false when nothing changed.
   */
  public async editTodo(op: TodoOp, sessionId?: string): Promise<boolean> {
    const id = sessionId ?? this.session?.id;
    if (!id) return false;
    if (this.session?.id === id && this.notebook) return this.notebook.apply(op, { origin: "user" }) !== undefined;
    const saved = this.history.getSession(id);
    if (!saved) return false;
    const result = applyTodoOp(saved.todos ?? [], op, { origin: "user" });
    if (!result.change) return false;
    await this.history.updateSessionNotebook(id, { todos: result.list });
    this.emitHistory();
    return true;
  }
  // ---- end Notes mode ----

  /** Phone -> glasses: move the HUD to `view` (e.g. when a phone tab is tapped). */
  public setHudView(view: HudView): void {
    if (this.disposed || this.exiting) return;
    this.renderer.setView?.(view);
  }
  // ---- end glasses HUD gesture routing ----

  // ---- lifecycle (glasses agent): WebView suspension / reclaim, foreground return ----
  /**
   * Re-push the glasses page and re-open the microphone after Android suspended the WebView
   * or the OS foreground layer closed. Idempotent and debounced (one per 1.5 s).
   * Main wires document visibilitychange -> visible and pageshow here.
   */
  public async resumeFromBackground(reason = "visible"): Promise<void> {
    if (!this.initialized || this.disposed || this.exiting) return;
    this.resumeTapForPage(); // before the debounce: a link paused for a freeze must never stay paused
    const now = Date.now();
    if (now - this.lastResumeAt < 1500) return;
    this.lastResumeAt = now;
    recordDiagnostic("glasses-repush", reason);
    // The microphone re-open below is this function's: the silent-microphone check must not send one of its
    // own while the re-push is awaited, so its clock starts over now.
    if (this.micHeardAt) this.micHeardAt = now;
    this.micWasHidden = false;
    // First, because it is local and needs nothing from the glasses: a socket that looks open after
    // suspension may be dead, and the transport replaces it when no server event arrived for 10 s (optional
    // SDK method; reconnect-on-close still applies). A glasses overlay (foreground-*) does not suspend the
    // page, and 10 s without a server event is normal in silence, so those never replace a working socket.
    if (!reason.startsWith("foreground-")) {
      const transport = this.transport as (ConversationTransport & { resumeAfterSuspend?: (idleMs: number) => void }) | undefined;
      try { transport?.resumeAfterSuspend?.(10_000); } catch { /* optional */ }
    }
    // The re-push normally finishes first. When its reply is late or lost (glasses asleep, link reconnecting,
    // host queue draining) the microphone is not kept waiting for it for more than 3 s.
    let repushTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const repush = this.renderer.repush?.();
      if (repush) {
        const late = new Promise<"late">(done => { repushTimer = setTimeout(() => done("late"), RESUME_REPUSH_DEADLINE_MS); });
        if (await Promise.race([repush, late]) === "late") recordDiagnostic("glasses-repush-slow", `${reason} · no reply in ${RESUME_REPUSH_DEADLINE_MS / 1000} s · microphone not kept waiting`);
      }
    } catch (error) { console.warn("Helix glasses re-push failed", reason, error); } finally { clearTimeout(repushTimer); }
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    if (this.audioSuspended) {
      // Paused for load while hidden: only a visible page (or the retry timer) turns the microphone back on.
      // A pause that began on screen is not undone by a glasses event (foreground-enter / -exit).
      // Coming back from hidden (unlock, app switch, WebView resume) re-opens either kind: the phone had a rest,
      // and waiting out a retry timer of up to 240 s after an unlock would look broken. A new overload is
      // caught again by the guard (not sooner than 4 s after this re-open).
      if (!hidden && (this.audioSuspendedHidden || !reason.startsWith("foreground-"))) await this.resumeAudioAfterLoad("visible");
    } else if (this.micOn && this.micSource === MAC_TAP_SOURCE) {
      // Nothing to open on the glasses. A link paused by suspendTapForPage was resumed above; one whose socket
      // died while the page was suspended is noticed by the client itself (no frame for 7 s) and re-established.
      this.watchTap();
    } else if (this.micOn && !this.audioFlushing && this.client?.state === "active") {
      // Android stops the mic while suspended; re-enable with the same source. Not in the middle of an overload flush.
      if (this.micHeardAt) this.micHeardAt = Date.now(); // this is the re-open: the silent-microphone check starts over
      const source = this.micSource;
      try { if (source !== MAC_TAP_SOURCE) await this.bridge.audioControl(true, source); } catch (error) { console.warn("Helix mic re-enable failed", error); }
    }
  }

  /** Main wires the "tap to resume" prompt to the existing connect path (in-memory/saved keys only). */
  public setResumeHandler(handler: ((flag: LifecycleFlag) => Promise<void> | void) | undefined): void { this.resumeHandler = handler; }
  /** The interrupted session found at startup, if any (cleared once resumed or dismissed). */
  public get pendingResume(): LifecycleFlag | undefined { return this.resumeFlag; }

  public async requestResume(): Promise<void> {
    const flag = this.resumeFlag;
    if (!flag || !this.resumeHandler) return;
    this.presentation.setInteraction("RESUMING");
    await this.resumeHandler(flag);
  }

  public dismissResume(): void {
    this.resumeFlag = undefined;
    this.presentation.setResumePrompt(undefined);
    this.clearLifecycle();
  }

  private handleForeground(kind?: "enter" | "exit"): void {
    // Simulator 0.9.5: the OS context menu sends ENTER when it opens and EXIT when it closes, and
    // a rebuild under the overlay is harmless. Ignore the echo of our own page rebuilds.
    const now = Date.now();
    if (kind === "enter") {
      this.overlayAt = now;
      if (now - (this.renderer.lastRebuildAt ?? 0) < 1500) return;
      void this.resumeFromBackground("foreground-enter");
    } else if (kind === "exit") {
      // Back from a long absence (another glasses app, system UI): redraw as well.
      if (this.overlayAt && now - this.overlayAt > 20_000) void this.resumeFromBackground("foreground-exit");
      this.overlayAt = 0;
    }
  }

  private async offerResume(): Promise<void> {
    let flag: LifecycleFlag | undefined;
    try {
      const raw = await this.bridge.getLocalStorage(LIFECYCLE_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) as Partial<LifecycleFlag> : undefined;
      if (parsed?.connected && typeof parsed.at === "number" && Date.now() - parsed.at < LIFECYCLE_MAX_AGE_MS) {
        flag = { connected: true, listening: !!parsed.listening, at: parsed.at, ...(typeof parsed.sessionId === "string" && parsed.sessionId ? { sessionId: parsed.sessionId } : {}) };
      }
    } catch { /* unreadable flag: no prompt */ }
    if (!flag || this.client) return;
    this.resumeFlag = flag;
    this.presentation.setResumePrompt(RESUME_PROMPT);
  }

  private persistLifecycle(): void {
    const connected = this.client?.state === "active";
    if (!connected) return;
    this.writeLifecycle(JSON.stringify({ connected: true, listening: this.micOn, at: Date.now(), ...(this.session ? { sessionId: this.session.continues ?? this.session.id } : {}) }));
  }

  private clearLifecycle(): void { this.writeLifecycle(""); }

  private writeLifecycle(value: string): void {
    const state = value ? value.replace(/"at":\d+/u, "") : "";
    if (state === this.lastLifecycle) return;
    this.lastLifecycle = state;
    this.lifecycleWrite = this.lifecycleWrite.then(async () => {
      try { await this.bridge.setLocalStorage(LIFECYCLE_STORAGE_KEY, value); } catch { /* best effort */ }
    });
  }
  // ---- end lifecycle ----

  private readonly handleClientState = (state: ConversationClientState): void => {
    if (state === "connecting") this.presentation.setStatus("connecting");
    if (state === "starting") this.presentation.setStatus("authorizing");
    if (state === "active" && !this.micOn) this.presentation.setStatus("connected");
    // The guard wanted to re-open the microphone while the session was not active: do it now, not at the retry timer.
    if (state === "active" && this.micOn && this.audioSuspended && this.audioReopenFails > 0) void this.resumeAudioAfterLoad("retry");
    if (state === "failed") {
      this.presentation.setStatus("failed", "Direct provider connection failed");
      this.micOn = false; this.clearAudioPause(); this.resetAudioLoad();
      this.holding = false; this.micIdlePaused = false;
      if (this.micSource === MAC_TAP_SOURCE) this.closeTap(); // nothing is transcribed any more: the Mac must not keep capturing
      else this.sendMic(false);
    }
  };

  // ---- v0.12.2 audio intake: batched, bounded, and never replaying a backlog ----
  // The Even app delivers the microphone as 20 ms events (50 a second). When the WebView was suspended
  // (phone locked, app in the background) the events queued up natively and all arrive at once on resume:
  // measured in qa/perf.html, 5 minutes of backlog meant 21 MB of stale audio uploaded in a burst and a
  // main thread blocked for seconds, on a phone that was already hot. Only audio that can be live is kept.
  /** App bootstrap turns this on. Off, every frame is accepted at any rate (tests, offline replays). */
  public audioRealtimeGuard = false;
  private audioBudget = AUDIO_BURST_SAMPLES;
  private audioBudgetAt = 0;
  private audioDropped = 0;
  private audioBatch: Int16Array[] = [];
  private audioBatchSamples = 0;
  private audioBatchMeta?: { source: AudioEvent["source"] | typeof MAC_TAP_SOURCE; direction: AudioEvent["direction"] | undefined; speakerRole: ReturnType<typeof normalizeSpeakerRole> };
  private audioBatchTimer?: ReturnType<typeof setTimeout>;
  private audioPending = 0;

  // ---- v0.13.2 microphone source ----
  /**
   * What feeds the session: the glasses microphone (default), this phone's microphone, or the Mac audio tap
   * (v0.17, not an Even input: see mac-tap.ts). Phone and tap are untested on hardware; Setup says so.
   */
  public micSource: MicSource = AudioInputSource.Glasses;
  private micWrongSource = 0;
  private micRightSource = 0;
  /** Switches the source, re-opening it on the new one when it was on. Serialized with pause / hold. */
  public setMicSource(source: MicSource): Promise<void> {
    return this.control(async () => {
      if (source === this.micSource) return;
      const wasOn = this.micOn;
      if (wasOn) { await this.closeMic(); await this.audioDrained(); await this.commitIfAudioAvailable(); }
      // Leaving the tap: close the link, not just pause it. The Mac is told at once and nothing keeps pinging it.
      if (this.micSource === MAC_TAP_SOURCE) this.closeTap();
      this.micSource = source;
      this.resetAudioLoad(); // the other microphone has its own delivery rate
      recordDiagnostic("mic-source", source);
      this.emitTap();
      if (!wasOn || this.client?.state !== "active") return;
      try { await this.openMic(); }
      catch (error) {
        // The old source is closed and the new one did not start: say "paused", which is what is true.
        this.presentation.setStatus("paused");
        this.presentation.setInteraction(source === MAC_TAP_SOURCE ? "MAC AUDIO TAP DID NOT START" : "MICROPHONE DID NOT START");
        throw error;
      }
    });
  }

  // ---- v0.17 Mac audio tap ----
  // Call audio the glasses microphone cannot hear (the wearer has headphones on): a Mac helper captures the
  // other party (system audio) and the wearer (Mac microphone) and serves 20 ms frames over a local
  // WebSocket, encrypted and authenticated by a pairing code (SDK: audio-tap.ts; link lifetime: mac-tap.ts).
  //
  // Lifecycle, decided per mechanism the microphone has today:
  // - The Mac captures only while an authenticated, unpaused phone is connected. So: listening -> listen();
  //   pause / hold released / toggle -> pause() (or close, when the link is not up); disconnect, exit,
  //   dispose, provider failure, switching away -> close(). Nothing else starts the link.
  // - Page hidden (phone locked, in a pocket): listening continues, exactly as with the glasses microphone.
  //   If the WebView is suspended its pings stop and the Mac ends the session by itself after 10 s; on
  //   return the client sees the dead socket and reconnects. A real page close closes the socket.
  // - Overload guard / token bucket: not applied. They measure the Even host's event queue, which tap
  //   audio never passes through. A backlog is still impossible: the Mac holds at most 1 s for a slow
  //   link, the client drops frames older than 1.5 s on arrival, and at most AUDIO_MAX_PENDING batches
  //   (3 s) may wait here for the transcription uplink.
  // - Even microphone events that still arrive while the tap is selected are ignored, and tap frames
  //   that arrive while it is not are too.
  /** Test seams, applied to the next connection. Production uses the global WebSocket and the SDK's timing. */
  public set tapSocketFactory(factory: AudioTapSocketFactory | undefined) { this.tap.socketFactory = factory; }
  public set tapClientOptions(options: Pick<AudioTapClientOptions, "connectTimeoutMs" | "handshakeTimeoutMs" | "pingIntervalMs" | "livenessTimeoutMs" | "reconnectBaseMs" | "reconnectMaxMs" | "maxAudioAgeMs">) { this.tap.clientOptions = options; }
  private readonly tap = new MacTapLink({
    onFrame: frame => this.receiveTapFrame(frame),
    onChange: () => { this.watchTap(); this.emitTap(); },
    onEndpoint: url => { for (const listener of this.tapEndpointListeners) { try { listener(url); } catch { /* storage is best effort */ } } },
  });
  private readonly tapListeners = new Set<(view: TapView & { selected: boolean; listening: boolean }) => void>();
  private readonly tapEndpointListeners = new Set<(url: string) => void>();
  private tapRoles = new SpeakerRoleTally();
  private tapDropped = 0;
  private tapLastState = "";
  /** Since when the tap is selected, listening and not streaming. */
  private tapDownAt = 0;
  private tapStreamed = false;
  private tapNoticeAt = 0;
  private tapNoticeTimer?: ReturnType<typeof setTimeout>;
  private tapNoticeText = "";
  private tapCaptureWarned = "";

  /** Pairing code (kept in memory here, never logged), connection mode and the endpoint that worked last. */
  public setTapSettings(settings: TapSettings): void {
    if (this.disposed) return;
    this.tap.configure(settings);
    // Listening on the tap without a usable link (the code was missing or wrong and has just been fixed): connect now.
    if (this.micOn && this.micSource === MAC_TAP_SOURCE && !this.tap.listening && this.tap.codeOk) { try { this.tap.listen(); } catch { /* reported through the view */ } }
    this.watchTap(); this.emitTap();
  }
  /** Setup → Reconnect: a fresh connection now (after a refused code, a takeover by another phone, or impatience). */
  public retryTap(): void {
    if (this.disposed || !this.micOn || this.micSource !== MAC_TAP_SOURCE) return;
    try { this.tap.retry(); } catch { /* no valid code: reported through the view */ }
    this.watchTap(); this.emitTap();
  }
  public tapSnapshot(): TapView & { selected: boolean; listening: boolean } {
    const selected = this.micSource === MAC_TAP_SOURCE;
    return { ...this.tap.view(), selected, listening: selected && this.micOn };
  }
  public subscribeTap(listener: (view: TapView & { selected: boolean; listening: boolean }) => void): () => void {
    this.tapListeners.add(listener); listener(this.tapSnapshot());
    return () => this.tapListeners.delete(listener);
  }
  /** Called when a Mac authenticated at a new address (persist it; pass it back through setTapSettings). */
  public subscribeTapEndpoint(listener: (url: string) => void): () => void {
    this.tapEndpointListeners.add(listener);
    return () => this.tapEndpointListeners.delete(listener);
  }
  /**
   * The page is being frozen or unloaded (Page Lifecycle `freeze`, `pagehide`). A frozen page cannot
   * process audio, and its pings stop, so the Mac would only notice after its 10 s liveness timeout:
   * tell it to stop capturing now. Listening stays "on"; resumeFromBackground() resumes the link.
   * Not called for a merely hidden page: with the phone locked Helix keeps listening, as with the glasses microphone.
   */
  public suspendTapForPage(reason: string): void {
    if (this.disposed || !this.tap.listening) return;
    recordDiagnostic("mac-tap", `paused for ${reason}`);
    this.tapPageSuspended = true; // before pause(): its state change must not read as an outage
    this.tap.pause();
    this.watchTap(); this.emitTap();
  }
  private tapPageSuspended = false;
  private resumeTapForPage(): void {
    if (!this.tapPageSuspended) return;
    this.tapPageSuspended = false;
    if (this.micOn && this.micSource === MAC_TAP_SOURCE && this.client?.state === "active") { try { this.tap.listen(); } catch { /* no valid code: reported through the view */ } }
    this.watchTap(); this.emitTap();
  }
  private emitTap(): void {
    if (!this.tapListeners.size) return;
    const view = this.tapSnapshot();
    for (const listener of this.tapListeners) { try { listener(view); } catch { /* a listener must not break the link */ } }
  }
  private closeTap(): void {
    this.tap.close();
    this.watchTap(); this.emitTap();
  }

  /**
   * One tap frame (20 ms, 16 kHz mono, already samples). It joins the same ~100 ms batches as microphone
   * audio. The Mac tags every 20 ms frame by which source is louder, so the tag can flip many times a
   * second in cross-talk; flushing a batch on every flip (what microphone frames do) would hand the
   * session one tiny piece per frame. Instead a tap batch always fills normally and carries the role
   * that dominates its loud samples (SpeakerRoleTally: ties prefer other > unknown > self). The transport
   * tallies those batch roles per turn again, so an utterance gets one speaker.
   */
  private receiveTapFrame(frame: AudioTapFrame): void {
    if (this.micSource !== MAC_TAP_SOURCE || !this.micOn || this.disposed || this.exiting || this.client?.state !== "active") return;
    const samples = frame.pcm;
    if (!samples.length) return;
    countDiagnostic("audio");
    if (this.audioRealtimeGuard && this.audioPending >= AUDIO_MAX_PENDING) { this.tapDropped += samples.length; return; } // the uplink is 3 s behind: live audio only
    if (this.tapDropped) {
      const seconds = this.tapDropped / 16000; this.tapDropped = 0;
      if (seconds >= 1) recordDiagnostic("audio-backlog", `dropped ${seconds.toFixed(0)} s of Mac audio tap audio while the transcription uplink was behind`);
    }
    if (this.audioBatchMeta && this.audioBatchMeta.source !== MAC_TAP_SOURCE) this.flushAudioBatch(); // microphone audio from before a switch
    this.audioBatchMeta ??= { source: MAC_TAP_SOURCE, direction: undefined, speakerRole: frame.speakerRole };
    this.tapRoles.add(frame.speakerRole, samples.length, normalizedRms(samples) >= TAP_LOUD_RMS);
    this.audioBatch.push(samples); this.audioBatchSamples += samples.length;
    if (this.audioBatchSamples >= AUDIO_BATCH_SAMPLES) this.flushAudioBatch();
    else this.audioBatchTimer ??= setTimeout(() => this.flushAudioBatch(), 120);
  }

  /**
   * Tells the wearer, on the glasses, when the tap is selected and Helix is listening but no audio can
   * arrive. Rate-limited: nothing for the first TAP_NOTICE_GRACE_MS of an outage (a brief reconnect is
   * silent), then one line, then a reminder every TAP_NOTICE_REPEAT_MS. One line when it is back. The
   * phone gets one card (same id, updated in place) that is removed on recovery.
   */
  private watchTap(): void {
    const view = this.tap.view(), active = this.micOn && this.micSource === MAC_TAP_SOURCE && !this.disposed && !this.exiting && !this.tapPageSuspended;
    const state = `${view.state}${view.paused ? ":paused" : ""}${view.reason ? `:${view.reason}` : ""}`;
    if (state !== this.tapLastState) { this.tapLastState = state; recordDiagnostic("mac-tap", `${state}${view.url ? ` · ${view.url}` : ""}`); }
    if (!active) {
      clearTimeout(this.tapNoticeTimer); this.tapNoticeTimer = undefined;
      if (this.tapNoticeAt || this.tapCaptureWarned) { this.presentation.clearNotice(TAP_NOTICE_ID); this.presentation.clearNotice(TAP_CAPTURE_NOTICE_ID); }
      this.tapDownAt = 0; this.tapNoticeAt = 0; this.tapStreamed = false; this.tapCaptureWarned = "";
      return;
    }
    if (this.tap.streaming) {
      clearTimeout(this.tapNoticeTimer); this.tapNoticeTimer = undefined;
      if (this.tapNoticeAt) {
        this.presentation.clearNotice(TAP_NOTICE_ID);
        this.presentation.setInteraction("MAC AUDIO TAP CONNECTED");
      }
      this.tapDownAt = 0; this.tapNoticeAt = 0; this.tapStreamed = true;
      // The Mac cannot capture one side at all (a missing macOS permission): once per change, glasses and phone.
      const broken = tapCaptureBroken(view.capture) ? `${view.capture!.systemAudio}/${view.capture!.microphone}` : "";
      if (broken !== this.tapCaptureWarned) {
        this.tapCaptureWarned = broken;
        if (broken) {
          this.presentation.setInteraction(view.capture!.systemAudio === "unavailable" ? "MAC TAP: NO SYSTEM AUDIO" : "MAC TAP: NO MICROPHONE");
          this.presentation.notice(TAP_CAPTURE_NOTICE_ID, "Mac audio tap", tapCaptureText(view.capture) ?? "The Mac cannot capture one of its audio sources.");
        } else this.presentation.clearNotice(TAP_CAPTURE_NOTICE_ID);
      }
      return;
    }
    const now = Date.now();
    this.tapDownAt ||= now;
    // A refusal that will not fix itself (wrong code, another phone took over, no code) is said at once.
    const immediate = view.state === "failed" || view.state === "off";
    const dueAt = this.tapNoticeAt ? this.tapNoticeAt + TAP_NOTICE_REPEAT_MS : immediate ? now : this.tapDownAt + TAP_NOTICE_GRACE_MS;
    clearTimeout(this.tapNoticeTimer);
    const problem = this.tapProblem(view);
    if (now < dueAt) {
      this.tapNoticeTimer = setTimeout(() => { this.tapNoticeTimer = undefined; this.watchTap(); }, dueAt - now);
      // Between two glasses lines the phone card still follows the reason (one update per change of text).
      if (this.tapNoticeAt && problem !== this.tapNoticeText) { this.tapNoticeText = problem; this.presentation.notice(TAP_NOTICE_ID, "Mac audio tap", problem); }
      return;
    }
    const minutes = Math.floor((now - this.tapDownAt) / 60_000);
    this.tapNoticeAt = now; this.tapNoticeText = problem;
    // Each line must fit the glasses status line (252 px): the reminder is a shorter text, and a different one, so it shows again.
    this.presentation.setInteraction(minutes ? `MAC TAP STILL OFF · ${minutes} MIN` : `MAC AUDIO TAP ${this.tapStreamed ? "DISCONNECTED" : "NOT CONNECTED"}`);
    this.presentation.notice(TAP_NOTICE_ID, "Mac audio tap", problem);
    this.tapNoticeTimer = setTimeout(() => { this.tapNoticeTimer = undefined; this.watchTap(); }, TAP_NOTICE_REPEAT_MS);
  }
  private tapProblem(view: TapView): string {
    const why = view.state === "off" ? (view.codeMessage ?? (view.codeOk ? "Not connected." : "No pairing code is set.")) : tapReasonText(view.reason ?? "unreachable", view.mode);
    return `Helix is listening through the Mac audio tap, but no audio is arriving. ${why} Setup → Audio source shows the live state.`;
  }
  // ---- end Mac audio tap ----

  /**
   * Every microphone event enters here. While the overload guard has the microphone closed, events that
   * still arrive are the host's backlog: they return at once (two field writes, no conversion, no
   * allocation, no diagnostics) so the queue drains as fast as the page can take it.
   */
  private receiveAudio(audio: AudioEvent): void {
    if (this.practiceExit || this.practiceMic.busy) { this.practiceMic.receive(audio); return; }
    // Mac audio tap selected: the Even microphone is closed; anything it still delivers (a moment after a switch) is not the session's audio.
    // A steady stream means an Even microphone is open that should not be (a close that was lost before the switch): it is closed again.
    if (this.micSource === MAC_TAP_SOURCE) { noteMicDropped("source"); if (!this.micOpening && !this.disposed) this.noteStrayAudio(Date.now(), audio.source ?? AudioInputSource.Glasses); return; }
    if (this.audioFlushing || this.audioSuspended) { this.audioFlushSeen++; this.audioFlushLastAt = Date.now(); return; }
    if (this.micOn) this.micHeardAt = Date.now();
    else if (!this.holding && !this.micOpening && !this.disposed) this.noteStrayAudio(Date.now());
    const began = micHandlerBegin(audio.audioPcm?.byteLength ?? 0);
    countDiagnostic("audio");
    this.enqueueAudio(audio);
    micHandlerEnd(began);
  }

  private enqueueAudio(audio: AudioEvent): void {
    if (!this.micOn || this.disposed || this.exiting || this.client?.state !== "active") return;
    const sampleCount = ((audio.audioPcm as ArrayLike<number> | undefined)?.length ?? 0) >> 1;
    if (sampleCount === 0) return;
    // Only the selected microphone: after a switch the other one may still deliver for a moment. The SDK
    // tags an untagged frame as "glasses", so a host that does not tag phone audio shows up here, not as wrong audio.
    if ((audio.source ?? AudioInputSource.Glasses) !== this.micSource) {
      noteMicDropped("source");
      if (++this.micWrongSource === 150 && !this.micRightSource) {
        recordDiagnostic("mic-source-mismatch", `selected ${this.micSource}, but 150 audio events tagged ${String(audio.source)} and none tagged ${this.micSource}`);
        this.presentation.notice("mic-source", "Microphone", `No audio from the ${this.micSource} microphone has arrived; the Even app is sending ${String(audio.source)} audio, which is ignored. Check Setup → Audio source → Microphone.`);
      }
      return;
    }
    this.micRightSource++;
    if (this.audioRealtimeGuard) {
      this.trackAudioLoad(sampleCount);
      if (this.audioFlushing || this.audioSuspended) return; // this event tripped the guard: it is part of the backlog
      // Token bucket at the microphone's own rate (16 kHz, 25 % tolerance, 2 s burst for BLE jitter).
      const now = Date.now();
      this.audioBudget = Math.min(AUDIO_BURST_SAMPLES, this.audioBudget + Math.max(0, now - this.audioBudgetAt) * 20);
      this.audioBudgetAt = now;
      // Checked before the PCM is even converted: dropping a queued frame costs almost nothing.
      if (sampleCount > this.audioBudget || this.audioPending >= AUDIO_MAX_PENDING) { this.audioDropped += sampleCount; noteMicDropped("rate"); return; }
      this.audioBudget -= sampleCount;
      if (this.audioDropped) {
        const seconds = this.audioDropped / 16000; this.audioDropped = 0;
        if (seconds >= 1) recordDiagnostic("audio-backlog", `dropped ${seconds.toFixed(0)} s of queued microphone audio after a pause`);
      }
    }
    const samples = pcmS16LeBytesToSamples(audio.audioPcm);
    if (samples.length === 0) return;
    const speakerRole = normalizeSpeakerRole(audio.speakerRole); // the phone microphone has no direction tag: "unknown"
    this.lastFrameSpeaker = speakerForRole(speakerRole);
    const meta = this.audioBatchMeta;
    if (meta && (meta.speakerRole !== speakerRole || meta.source !== audio.source || meta.direction !== audio.direction)) this.flushAudioBatch();
    this.audioBatchMeta ??= { source: audio.source, direction: audio.direction, speakerRole };
    this.audioBatch.push(samples); this.audioBatchSamples += samples.length;
    // One hand-off per ~100 ms instead of one promise chain per 20 ms frame.
    if (this.audioBatchSamples >= AUDIO_BATCH_SAMPLES) this.flushAudioBatch();
    else this.audioBatchTimer ??= setTimeout(() => this.flushAudioBatch(), 120);
  }

  // ---- v0.12.3 overload while locked ----
  // Measured on an iPhone over USB (system log, 2026-11-21): 17 s after the screen locked, every microphone
  // event took ~42 ms to run in the backgrounded WebView (0.6 ms in the foreground), back to back at 100 %,
  // while events kept arriving faster than that. The queue grew without bound, captions stopped, and after
  // unlock the page stayed frozen and blank for 35 s because the "app is in the foreground" message sat behind
  // the queue. When audio arrives clearly slower than it is recorded while the page is hidden, stop the
  // microphone so the queue can drain, and try again later or when the page is visible.
  //
  // ---- v0.13.2 overload on screen ----
  // Same device, screen ON: ~42 events a second at 0.5-1 ms each for the first ~20 s, then one call of
  // 0.27-0.47 s, then 36-47 ms for every call (15 -> 20 -> 36 ms in steps): 25 served a second against 42
  // arriving. The host queue never drains and our own bridge replies wait behind it (6 -> 11 -> 18 -> 31 ->
  // 53 s), so captions stop, the page stops answering taps and is eventually killed. Why a call stays at
  // 40 ms is not known (mic-probe.ts measures it), so this does not depend on the cause: when delivery is
  // slow AND continuous, close the microphone, wait until audio events have really stopped (the queue is
  // empty and replies get through), then open it again. A weak glasses link also delivers slowly, but its
  // bridge replies are prompt, so a storage read is used as a ping to tell the two apart.
  private audioWindowAt = 0;
  private audioWindowSamples = 0;
  private audioWindowGap = 0;
  private audioLastAt = 0;
  private audioBaseline = 1;
  private audioBaselineSeeds: number[] = [];
  private audioSlowWindows = 0;
  private audioSteadySlow = 0;
  private audioStreamWindows = 0;
  private audioSuspended = false;
  private audioSuspendedHidden = false;
  private audioRetryTimer?: ReturnType<typeof setTimeout>;
  private audioRetryMs = AUDIO_RETRY_MS;
  private audioFlushing = false;
  private audioFlushTimer?: ReturnType<typeof setTimeout>;
  private audioFlushGeneration = 0;
  private audioFlushAt = 0;
  private audioFlushLastAt = 0;
  private audioFlushSeen = 0;
  private audioFlushResent = false;
  private audioFlushTimes: number[] = [];
  private audioUnconfirmedAt = 0;
  private audioResumedAt = 0;
  private audioReopenFails = 0;
  private audioPingAt = 0;
  private audioPingMs = 0;
  private audioPingDoneAt = 0;
  /** Second signal for the on-screen guard (test seam): oldest pending Even bridge call, recent timer lateness. */
  public audioPressure: (now: number) => { bridgePendingMs: number; timerLateMs: number } = mainThreadPressure;
  /** True while the microphone is stopped for a long pause because the phone could not keep up. */
  public get audioPausedForLoad(): boolean { return this.audioSuspended; }
  /** True during a short flush: microphone closed until the host's queued audio events have stopped arriving. */
  public get audioFlushingForLoad(): boolean { return this.audioFlushing; }
  private get audioGuardClosed(): boolean { return this.audioFlushing || this.audioSuspended; }

  private trackAudioLoad(sampleCount: number): void {
    const now = Date.now(), gap = now - this.audioLastAt;
    if (gap > 5000) { this.audioWindowAt = now; this.audioWindowSamples = 0; this.audioWindowGap = 0; this.audioSlowWindows = 0; this.audioSteadySlow = 0; this.audioStreamWindows = 0; } // new stream or a gap
    else if (gap > this.audioWindowGap) this.audioWindowGap = gap;
    this.audioLastAt = now;
    this.audioWindowSamples += sampleCount;
    const elapsed = now - this.audioWindowAt;
    if (elapsed < AUDIO_LOAD_WINDOW_MS) return;
    const ratio = this.audioWindowSamples / 16 / elapsed; // seconds of audio received per second of wall time
    const steady = this.audioWindowGap < AUDIO_STEADY_GAP_MS;
    this.audioWindowAt = now; this.audioWindowSamples = 0; this.audioWindowGap = 0;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    // Second signal first: the baseline below must not learn from a window that has it.
    const pressure = hidden ? NO_PRESSURE : this.audioPressure(now);
    if (this.audioPingAt && now - this.audioPingAt >= AUDIO_PING_TIMEOUT_MS) { // reply lost: one failed sample, then ask again
      this.audioPingMs = now - this.audioPingAt; this.audioPingDoneAt = now; this.audioPingAt = 0;
    }
    const pingMs = this.audioPingAt ? now - this.audioPingAt : now - this.audioPingDoneAt <= 2 * AUDIO_LOAD_WINDOW_MS ? this.audioPingMs : 0;
    const confirmed = pingMs >= AUDIO_PING_SLOW_MS || pressure.bridgePendingMs >= AUDIO_BRIDGE_PENDING_MS || pressure.timerLateMs >= AUDIO_TIMER_LATE_MS;
    const repeat = this.audioFlushTimes.some(at => now - at < AUDIO_FLUSH_ESCALATE_MS);
    // The first window of a stream is never judged or learned from: a microphone that was just opened starts
    // unevenly, and the host may hand over frames it buffered (a burst above real time).
    const judged = this.audioStreamWindows++ > 0;
    const wasBelow = ratio > 0.1 && ratio < this.audioBaseline * AUDIO_SLOW_SHARE;
    // This device's normal delivery rate (42 events a second was measured, not 50), on screen or off.
    // - A steady stream cannot run faster than real time, so a window above 1.1 is a burst and teaches nothing.
    // - It starts as the median of the first three plausible windows, so one odd window cannot set it.
    // - Up: followed. Down: followed too (a stream that is simply slower is the new normal), but only at a
    //   crawl from a window that already counts as slow, and not at all while a second signal says backlog
    //   or a confirmed flush is less than a minute old - an overload must not become the baseline.
    if (judged && ratio > 0.3 && ratio <= 1.1) {
      if (this.audioBaselineSeeds.length < 3) {
        if (ratio > 0.7) { this.audioBaselineSeeds.push(ratio); this.audioBaseline = [...this.audioBaselineSeeds].sort((a, b) => a - b)[this.audioBaselineSeeds.length >> 1]!; }
      } else if (ratio >= this.audioBaseline) this.audioBaseline = this.audioBaseline * 0.8 + ratio * 0.2;
      else if (!confirmed && !repeat) { const rate = wasBelow ? 0.03 : 0.2; this.audioBaseline = this.audioBaseline * (1 - rate) + ratio * rate; }
    }
    const below = ratio > 0.1 && ratio < this.audioBaseline * AUDIO_SLOW_SHARE, slow = judged && below;
    this.audioSlowWindows = slow ? this.audioSlowWindows + 1 : 0;
    this.audioSteadySlow = slow && steady ? this.audioSteadySlow + 1 : 0;
    if (this.audioSuspended || this.audioFlushing) return;
    if (hidden) {
      if (this.audioSlowWindows >= AUDIO_SLOW_WINDOWS) this.suspendAudioForLoad(true, `audio arriving at ${(ratio / this.audioBaseline * 100).toFixed(0)} % of real time while hidden`);
      return;
    }
    if (below && steady) this.pingBridge(now); // asked already in a stream's first window, so the answer is in by the next
    if (!this.audioSteadySlow) return;
    // A hold-to-talk turn is the wearer's; the guard waits for the release. No flush right after a re-open either.
    if (this.holding || now - this.audioResumedAt < AUDIO_FLUSH_SPACING_MS) return;
    // After a confirmed flush in the last minute one slow window is enough: waiting for two lets the queue grow
    // back to 4 s (seen in qa/mic-guard.html: 170 events, 8.8 s to drain).
    if (confirmed ? this.audioSteadySlow < (repeat ? 1 : AUDIO_FLUSH_WINDOWS)
      : this.audioSteadySlow < AUDIO_FLUSH_UNCONFIRMED_WINDOWS || now - this.audioUnconfirmedAt < AUDIO_FLUSH_UNCONFIRMED_EVERY_MS) return;
    const numbers = `audio at ${(ratio / this.audioBaseline * 100).toFixed(0)} % of this phone's normal rate (${ratio.toFixed(2)} of ${this.audioBaseline.toFixed(2)}) for ${this.audioSteadySlow} windows · ping ${Math.round(pingMs)} ms · bridge pending ${Math.round(pressure.bridgePendingMs)} ms · timer late ${Math.round(pressure.timerLateMs)} ms`;
    this.beginAudioFlush(now, confirmed, numbers);
  }

  /** A storage read that never touches the glasses: answered in milliseconds unless replies are queued behind audio events. */
  private pingBridge(now: number): void {
    if (this.audioPingAt || now - this.audioPingDoneAt < AUDIO_PING_EVERY_MS) return;
    this.audioPingAt = now;
    const done = (): void => { if (this.audioPingAt !== now) return; const at = Date.now(); this.audioPingAt = 0; this.audioPingMs = at - now; this.audioPingDoneAt = at; };
    try { void this.bridge.getLocalStorage(AUDIO_PING_KEY).then(done, done); } catch { done(); }
  }

  /**
   * Hands over what was captured before the gap and ends the turn: the transport commits a turn that has
   * speech and drops one that has none, so no half turn waits for audio that is not coming.
   */
  private settleAudioTurn(): void {
    this.flushAudioBatch();
    this.audioSendChain = this.audioSendChain
      .then(async () => { if (!this.disposed && !this.holding && this.client?.state === "active") await this.commitIfAudioAvailable(); })
      .catch((error: unknown) => this.handleError(error));
  }

  private beginAudioFlush(now: number, confirmed: boolean, numbers: string): void {
    this.audioSteadySlow = 0; this.audioSlowWindows = 0;
    this.audioPingAt = 0; this.audioPingMs = 0; this.audioPingDoneAt = 0; // evidence is used up: the next decision needs a new answer
    if (confirmed) { this.audioFlushTimes = this.audioFlushTimes.filter(at => now - at < AUDIO_FLUSH_ESCALATE_MS); this.audioFlushTimes.push(now); }
    else this.audioUnconfirmedAt = now;
    if (confirmed && this.audioFlushTimes.length >= AUDIO_FLUSH_ESCALATE) {
      // Flushing did not help: stop for longer and tell the wearer, instead of opening and closing in a loop.
      this.audioFlushTimes = [];
      this.suspendAudioForLoad(false, `${numbers} · on screen · flush ${AUDIO_FLUSH_ESCALATE} within ${AUDIO_FLUSH_ESCALATE_MS / 1000} s`);
      return;
    }
    recordDiagnostic("audio-overload", `${numbers} · on screen · ${confirmed ? "backlog confirmed" : "no second signal"} · flushing`);
    this.settleAudioTurn();
    this.audioFlushing = true; this.audioFlushAt = now; this.audioFlushLastAt = now; this.audioFlushSeen = 0; this.audioFlushResent = false;
    const generation = ++this.audioFlushGeneration;
    // The reply to this call waits behind the queue; progress is judged by audio events stopping, not by the reply.
    this.sendMic(false);
    clearTimeout(this.audioFlushTimer);
    this.audioFlushTimer = setTimeout(() => this.pollAudioFlush(generation), AUDIO_FLUSH_POLL_MS);
  }

  private pollAudioFlush(generation: number): void {
    if (generation !== this.audioFlushGeneration || !this.audioFlushing) return;
    this.audioFlushTimer = undefined;
    if (this.disposed || this.exiting) { this.audioFlushing = false; return; }
    const now = Date.now(), closed = now - this.audioFlushAt, quiet = now - this.audioFlushLastAt;
    if (closed >= AUDIO_FLUSH_MIN_MS && quiet >= AUDIO_FLUSH_QUIET_MS) {
      const seen = this.audioFlushSeen;
      this.audioFlushSeen = 0; this.audioFlushing = false;
      if (seen) noteMicDropped("flush", seen);
      recordDiagnostic("audio-flush", `microphone closed ${(closed / 1000).toFixed(1)} s · ${seen} queued audio events discarded · quiet for ${Math.round(quiet)} ms`);
      void this.reopenAfterGuard("flush", generation);
      return;
    }
    if (closed >= AUDIO_FLUSH_HARD_MS) {
      // Audio events never stopped: the close did not take, or the queue is longer than this. Re-opening would change nothing.
      recordDiagnostic("audio-flush", `not quiet after ${(closed / 1000).toFixed(0)} s · ${this.audioFlushSeen} audio events still arrived, the last ${Math.round(quiet)} ms ago`);
      this.audioFlushing = false;
      this.suspendAudioForLoad(false, "audio events kept arriving after the microphone was closed · on screen");
      return;
    }
    if (closed >= AUDIO_FLUSH_SOFT_MS && !this.audioFlushResent) { this.audioFlushResent = true; this.sendMic(false); }
    this.audioFlushTimer = setTimeout(() => this.pollAudioFlush(generation), AUDIO_FLUSH_POLL_MS);
  }

  /** Long pause: hidden page (as in 0.12.3), repeated flushes on screen, or a queue that would not drain. */
  private suspendAudioForLoad(hidden: boolean, detail: string): void {
    this.audioSuspended = true; this.audioSuspendedHidden = hidden; this.audioSlowWindows = 0; this.audioSteadySlow = 0;
    const retry = this.audioRetryMs, seconds = Math.round(retry / 1000);
    recordDiagnostic("audio-overload", `${detail} · microphone paused · retry in ${seconds} s`);
    this.settleAudioTurn();
    if (hidden) this.presentation.setInteraction("MIC PAUSED · PHONE BUSY · UNLOCK TO RESUME");
    else {
      this.presentation.setInteraction(`PHONE CAN'T KEEP UP · MIC PAUSED ${seconds} S`);
      this.presentation.notice("audio-overload", "Microphone paused", `This phone is not keeping up with the microphone audio, so listening is paused for ${seconds} s and then tried again. Pause and resume to try now. If it keeps happening, switch the microphone under Setup → Audio source, and send the diagnostics log.`);
    }
    this.sendMic(false);
    clearTimeout(this.audioRetryTimer);
    this.audioRetryTimer = setTimeout(() => { this.audioRetryMs = Math.min(retry * 2, AUDIO_RETRY_MAX_MS); void this.resumeAudioAfterLoad("retry"); }, retry);
  }

  /** Stops everything the guard has running (explicit pause / stop / failure / dispose). Flush history survives a pause. */
  private clearAudioPause(): void {
    clearTimeout(this.micWatchTimer); this.micWatchTimer = undefined;
    clearTimeout(this.audioRetryTimer); this.audioRetryTimer = undefined;
    clearTimeout(this.audioFlushTimer); this.audioFlushTimer = undefined;
    this.audioFlushGeneration++;
    if (this.audioFlushSeen) { noteMicDropped("flush", this.audioFlushSeen); this.audioFlushSeen = 0; }
    this.audioFlushing = false; this.audioSuspended = false; this.audioSuspendedHidden = false;
    this.audioSlowWindows = 0; this.audioSteadySlow = 0; this.audioRetryMs = AUDIO_RETRY_MS; this.audioReopenFails = 0; this.audioLastAt = 0;
  }
  /** New session, other microphone or failure: forget the learned delivery rate and the flush history. */
  private resetAudioLoad(): void {
    this.audioBaseline = 1; this.audioBaselineSeeds = []; this.audioFlushTimes = []; this.audioUnconfirmedAt = 0; this.audioResumedAt = 0;
    this.audioPingAt = 0; this.audioPingMs = 0; this.audioPingDoneAt = 0; this.micWrongSource = 0; this.micRightSource = 0;
  }

  /** Re-opens the microphone after an overload pause (page visible again, or the retry timer). */
  private async resumeAudioAfterLoad(reason: "visible" | "retry"): Promise<void> {
    if (!this.audioSuspended) return;
    clearTimeout(this.audioRetryTimer); this.audioRetryTimer = undefined;
    const seen = this.audioFlushSeen; this.audioFlushSeen = 0;
    if (seen) noteMicDropped("flush", seen);
    this.audioSuspended = false; this.audioSlowWindows = 0; this.audioSteadySlow = 0;
    if (reason === "visible") this.audioRetryMs = AUDIO_RETRY_MS;
    if (!this.micOn || this.disposed || this.exiting) return;
    if (this.client?.state === "active") this.presentation.setInteraction("LISTENING");
    await this.reopenAfterGuard(seen ? `${reason} · ${seen} late audio events discarded` : reason, ++this.audioFlushGeneration);
  }

  /** The wearer started listening or began a hold while the guard had the microphone closed: open it now. */
  private async reopenAudioNow(reason: "hold" | "start"): Promise<void> {
    clearTimeout(this.audioRetryTimer); this.audioRetryTimer = undefined;
    clearTimeout(this.audioFlushTimer); this.audioFlushTimer = undefined;
    if (this.audioFlushSeen) { noteMicDropped("flush", this.audioFlushSeen); this.audioFlushSeen = 0; }
    this.audioFlushing = false; this.audioSuspended = false; this.audioSuspendedHidden = false; this.audioRetryMs = AUDIO_RETRY_MS;
    await this.reopenAfterGuard(reason, ++this.audioFlushGeneration);
  }

  private async reopenAfterGuard(reason: string, generation: number): Promise<void> {
    // A fresh window and a small budget: anything that still trickles in from before the gap is not accepted as live.
    const now = Date.now();
    this.audioLastAt = 0; this.audioBudget = AUDIO_BATCH_SAMPLES * 2; this.audioBudgetAt = now; this.audioResumedAt = now;
    if (!this.micOn || this.disposed || this.exiting || !this.client) return;
    // Session not active right now (reconnecting): the microphone must not stay closed with listening on,
    // so this is retried like a refusal, and at once when the session becomes active (handleClientState).
    const active = this.client.state === "active";
    let opened: boolean | "timeout" = false;
    const attempt = ++this.micOpenSeq;
    if (active) { try { opened = await this.micControl(true, this.micSource, MIC_OPEN_DEADLINE_MS, ok => this.lateOpenReply(attempt, ok, { reason, generation })); } catch { /* retried below */ } }
    if (generation !== this.audioFlushGeneration || !this.micOn || this.disposed) return; // paused, stopped or held meanwhile
    if (opened === "timeout") {
      // No reply in 5 s is not a refusal: the call is queued in the host and opens the microphone when its
      // turn comes. Audio is accepted from now on; a refusal that arrives later is handled in lateOpenReply.
      this.audioReopenFails = 0; this.noteUnconfirmedOpen(attempt);
      recordDiagnostic("audio-resume", `${reason} · no reply in ${MIC_OPEN_DEADLINE_MS / 1000} s · treated as open`);
      return;
    }
    if (opened) { this.audioReopenFails = 0; if (this.micHeardAt) this.micHeardAt = Date.now(); recordDiagnostic("audio-resume", `${reason} · microphone re-opened`); return; }
    this.reopenRefused(reason, active);
  }

  private reopenRefused(reason: string, active: boolean): void {
    // Stay closed and try again (5 s once, then the long-pause back-off), never in a tight loop.
    const retry = this.audioReopenFails++ ? this.audioRetryMs : AUDIO_REOPEN_RETRY_MS;
    recordDiagnostic("audio-resume", `${reason} · ${active ? "re-open refused" : "session not active"} · retry in ${Math.round(retry / 1000)} s`);
    this.audioSuspended = true;
    clearTimeout(this.audioRetryTimer);
    this.audioRetryTimer = setTimeout(() => { if (this.audioReopenFails > 1) this.audioRetryMs = Math.min(this.audioRetryMs * 2, AUDIO_RETRY_MAX_MS); void this.resumeAudioAfterLoad("retry"); }, retry);
  }

  // ---- v0.15 microphone on-time: stray audio, idle auto-pause, silent microphone, glasses link ----
  /** Idle auto-pause after this long without detected speech (0: off). */
  public micIdlePauseMs = MIC_IDLE_PAUSE_MS;
  private micOpening = 0;
  private micWatchTimer?: ReturnType<typeof setTimeout>;
  /** The transport's idle gate has the uplink closed: nothing but silence since micQuietSince. */
  private uplinkIdle = false;
  private micQuietSince = 0;
  private micIdlePaused = false;
  private micHeardAt = 0;
  private micSilentTried = false;
  private micOpenSeq = 0;
  /** The open (micOpenSeq) whose reply did not come in time and has not been confirmed since; 0: none. */
  private micUnconfirmed = 0;
  private micUnconfirmedAt = 0;
  private micWatchDueAt = 0;
  private micWasHidden = false;
  private uplinkOpenAt = 0;
  private strayWindowAt = 0;
  private strayCount = 0;
  private strayLastAt = 0;
  private strayClosedAt = 0;
  private strayNoted = false;
  private glassesLinked?: boolean;
  private micRelinkAt = 0;

  /**
   * Audio events while the microphone is off (and no open is in flight): a close that was refused, lost or
   * never answered, or a microphone a previous page left open. A short tail after a close is normal; a
   * steady stream gets the close again, at most once per 5 s. Only the selected source is closed: the
   * other one is not Helix's to stop.
   */
  private noteStrayAudio(now: number, tagged?: AudioInputSource): void {
    if (now - this.strayLastAt > MIC_STRAY_WINDOW_MS) this.strayNoted = false; // it had stopped: a new episode
    this.strayLastAt = now;
    if (now - this.strayWindowAt > MIC_STRAY_WINDOW_MS) { this.strayWindowAt = now; this.strayCount = 0; }
    if (++this.strayCount <= MIC_STRAY_EVENTS || now - this.strayClosedAt < MIC_STRAY_RESEND_MS) return;
    this.strayClosedAt = now; this.strayWindowAt = now; this.strayCount = 0;
    if (!this.strayNoted) { this.strayNoted = true; recordDiagnostic("mic-stray", `more than ${MIC_STRAY_EVENTS} audio events in ${MIC_STRAY_WINDOW_MS / 1000} s with the microphone off · close sent again`); }
    // v0.17, Mac audio tap selected: the Even microphone that is delivering is the one to close (no source is "selected" on the Even side).
    if (tagged !== undefined) { try { void this.bridge.audioControl(false, tagged).catch(() => undefined); } catch { /* best effort */ } }
    else this.sendMic(false);
  }

  /**
   * The gate opens on any frame a little above the noise floor (a door, a keyboard) and closes 3 s later, so
   * a short opening is not speech and does not restart the idle clock. Sound that kept it open for
   * MIC_IDLE_SOUND_MS does; speech restarts it through the transcript events it produces.
   */
  private noteUplink(state: "paused" | "resumed"): void {
    const now = Date.now();
    this.uplinkIdle = state === "paused";
    if (state === "resumed") { this.uplinkOpenAt = now; return; }
    if (this.uplinkOpenAt && now - this.uplinkOpenAt >= MIC_IDLE_SOUND_MS) this.micQuietSince = now;
    this.uplinkOpenAt = 0;
  }

  /** An open with no reply in time is treated as open; this arms the silent-microphone check for it although nothing was heard yet. */
  private noteUnconfirmedOpen(attempt: number): void {
    this.micUnconfirmed = attempt; this.micUnconfirmedAt = this.micHeardAt = Date.now(); this.micSilentTried = false;
  }

  /** The host answered an open after its deadline had passed. */
  private lateOpenReply(attempt: number, ok: boolean, guard?: { readonly reason: string; readonly generation: number }): void {
    if (this.micUnconfirmed !== attempt) return; // closed, opened again or warned about meanwhile
    this.micUnconfirmed = 0;
    const heard = this.micHeardAt !== this.micUnconfirmedAt;
    // Confirmed: as after any confirmed open, a microphone that was never heard is left alone (after the
    // guard it was heard before, so the silent-microphone check counts from the confirmation).
    if (ok) { if (!heard) this.micHeardAt = guard ? Date.now() : 0; return; }
    // Refused, but audio is arriving: the microphone is open, whatever the reply says.
    if (heard || !this.micOn || this.disposed || this.exiting) return;
    if (guard) {
      if (guard.generation === this.audioFlushGeneration && !this.audioGuardClosed) this.reopenRefused(guard.reason, true);
      return;
    }
    const name = this.micSource === AudioInputSource.Phone ? "phone" : "glasses";
    this.micOn = false; this.clearAudioPause(); this.holding = false; this.holdOpenedMic = false;
    recordDiagnostic("mic-open-refused", `the ${name} microphone open was refused after the ${MIC_OPEN_DEADLINE_MS / 1000} s deadline · listening ended`);
    this.presentation.setStatus("paused");
    this.presentation.setInteraction("MIC DID NOT START / RESUME ON PHONE");
    this.presentation.notice("mic-open", "Microphone", `The ${name} microphone did not start: the Even app refused it. Tap Resume to try again, and check that the glasses are connected.`);
    this.persistLifecycle();
  }

  // ---- v0.16.1 speech recognition: settings, spelling hints, diagnostics ----
  private keywordSessionId?: string;
  /** Names from the People tab (saved sessions), most mentioned first; read once per session. */
  private keywordPeople: string[] = [];
  /** Terms the copilot explained in this session, by lower-cased term, oldest first. */
  private readonly keywordTerms = new Map<string, string>();
  private sttLoggedAt = 0;
  private sttLoggedSetup = "";
  /** A stats line is written this often while listening (and at pause, stop and exit). */
  public transcriptionLogMs = 5 * 60_000;

  /** What speech recognition is asked for right now (the transport reads it when it connects and at quiet moments). */
  private transcriptionSettings(sessionId: string): TranscriptionSettings {
    const config = this.config;
    return {
      languages: spokenLanguages(config),
      ...(config.speechAccuracy ? { accuracy: config.speechAccuracy } : {}),
      noiseReduction: this.noiseReduction(),
      ...(config.speechKeywords === false ? {} : { keywords: this.transcriptionKeywords(sessionId) }),
    };
  }
  /**
   * Spelling hints: people named in this conversation, people from the People tab, then terms explained
   * in this conversation (newest first). Names and terms only, already on the phone; never keys, never
   * sentences. The SDK bounds the list (40 terms of at most 40 characters) and drops anything key-like.
   */
  /**
   * v0.17: the Mac audio tap is not a far microphone. Its audio is the call's own (digital) signal and a
   * microphone at the wearer's desk, so the far-field filter the glasses microphone needs is replaced by
   * the near-field one. "Off" stays off. The setting itself is not changed: it applies again on a microphone.
   */
  private noiseReduction(): NonNullable<PluginConfig["speechNoiseReduction"]> {
    const chosen = this.config.speechNoiseReduction ?? "far_field";
    return this.micSource === MAC_TAP_SOURCE && chosen === "far_field" ? "near_field" : chosen;
  }
  private transcriptionKeywords(sessionId: string): string[] {
    if (sessionId !== this.keywordSessionId) return [];
    const live = [...this.knowledgeDraft(sessionId).people.values()].sort((a, b) => (b.mentions ?? 0) - (a.mentions ?? 0)).map(person => person.name);
    return buildTranscriptionKeywords(live, this.keywordPeople.slice(0, 25), [...this.keywordTerms.values()].reverse().slice(0, 15));
  }
  private startTranscriptionLog(sessionId: string): void {
    this.keywordSessionId = sessionId; this.keywordTerms.clear();
    this.sttLoggedAt = Date.now(); this.sttLoggedSetup = "";
    // One pass over the cached session list (not history.listPeople(), which copies the whole archive).
    const people = new Map<string, { name: string; mentions: number }>();
    try {
      for (const saved of this.savedSessions()) for (const person of saved.people ?? []) {
        const key = personKey(person.name);
        if (!key) continue;
        const item = people.get(key) ?? { name: person.name, mentions: 0 };
        item.mentions += person.mentions ?? 1; people.set(key, item);
      }
    } catch { /* hints are optional */ }
    this.keywordPeople = [...people.values()].sort((a, b) => b.mentions - a.mentions).map(person => person.name);
    const config = this.config, languages = spokenLanguages(config);
    recordDiagnostic("stt-start", `${config.transcriptionProvider} · languages ${languages.length ? languages.join("+") : "none (no hint)"} · accuracy ${config.speechAccuracy ?? "fast"} · noise reduction ${this.noiseReduction()} · spelling hints ${config.speechKeywords === false ? "off" : this.transcriptionKeywords(sessionId).length} · silence gate ${config.speechSilenceGate === false ? "off" : "on"} · mic ${this.micSource}`);
  }
  /** A rejected or changed transcription session: logged at once, with what is in effect afterwards. */
  private noteTranscription(kind: string, detail: string): void {
    recordDiagnostic(`stt-${kind}`, detail);
    if (kind === "session-rejected") this.logTranscription("after rejection", true);
  }
  private transcriptionStats(): TranscriptionStats | undefined {
    const transport = this.transport as (ConversationTransport & { transcriptionStats?: () => TranscriptionStats | undefined }) | undefined;
    try { return transport?.transcriptionStats?.(); } catch { return undefined; }
  }
  /**
   * Writes what speech recognition did to Setup → Diagnostics: no words, only seconds, counts, latencies and
   * levels. `stt` (what was asked for) is written when it changed; `stt-stats` and `stt-gate` every time.
   */
  private logTranscription(reason: string, setupOnly = false): void {
    const stats = this.transcriptionStats();
    if (!stats) return;
    const lines = describeTranscriptionStats(stats);
    this.sttLoggedAt = Date.now();
    if (lines.setup !== this.sttLoggedSetup) { this.sttLoggedSetup = lines.setup; recordDiagnostic("stt", lines.setup); }
    if (setupOnly || !stats.receivedSeconds) return;
    recordDiagnostic("stt-stats", `${reason} · ${lines.counts}`);
    if (lines.gate) recordDiagnostic("stt-gate", lines.gate);
  }
  // ---- end v0.16.1 speech recognition ----

  /** One slow check while the microphone is on (every 10 s): idle auto-pause and a microphone that went silent. */
  private startMicWatch(): void {
    clearTimeout(this.micWatchTimer);
    this.micWatchDueAt = Date.now() + MIC_WATCH_MS;
    this.micWatchTimer = setTimeout(() => this.micWatch(), MIC_WATCH_MS);
  }

  private micWatch(): void {
    this.micWatchTimer = undefined;
    if (!this.micOn || this.disposed || this.exiting) return;
    const overdue = Date.now() - this.micWatchDueAt > MIC_WATCH_LATE_MS; // the page was suspended, or the main thread is blocked
    this.startMicWatch();
    const now = Date.now(), active = this.client?.state === "active";
    if (active && this.transcriptionLogMs > 0 && now - this.sttLoggedAt >= this.transcriptionLogMs) this.logTranscription("listening");
    // Idle: nothing was transcribed, asked or answered, the uplink gate is closed now, and it was not kept
    // open by sound in that time (noteUplink). Transcription profiles without the gate never report idle,
    // so they are never paused here.
    if (this.micIdlePauseMs > 0 && this.uplinkIdle && active && !this.holding && now - this.micQuietSince >= this.micIdlePauseMs) {
      void this.pauseForIdle().catch((error: unknown) => this.handleError(error));
      return;
    }
    // Silent: audio was arriving and stopped (glasses link dropped and came back, host stopped capture). One
    // re-open per silence. Not while hidden (resumeFromBackground owns that) or while the guard has it closed.
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    // The first check after the page was hidden or suspended only notes it: on the way back the re-open is
    // resumeFromBackground's (it restarts this clock), and this timer can fire before that handler has run.
    if (hidden || overdue || this.micWasHidden) { this.micWasHidden = hidden; return; }
    if (!active || this.audioGuardClosed || this.micOpening || !this.micHeardAt) return;
    if (now - this.micHeardAt <= MIC_SILENT_MS) { this.micSilentTried = false; return; }
    if (this.micSilentTried) {
      // An open that was never confirmed, opened once more, and still not one audio event: say so, once.
      if (!this.micUnconfirmed || this.micHeardAt !== this.micUnconfirmedAt) return;
      this.micUnconfirmed = 0;
      recordDiagnostic("mic-silent", `no audio event ${Math.round((now - this.micHeardAt) / 1000)} s after an unconfirmed open and one more try · user told`);
      this.presentation.notice("mic-silent", "Microphone", "No audio has arrived since the microphone was started, so it may not be on. Pause and resume to try again, and check that the glasses are connected.");
      return;
    }
    this.micSilentTried = true;
    recordDiagnostic("mic-silent", `no audio event for ${Math.round((now - this.micHeardAt) / 1000)} s while listening · microphone opened again`);
    this.sendMic(true);
  }

  private pauseForIdle(): Promise<void> {
    return this.control(async () => {
      const limit = this.micIdlePauseMs;
      if (!this.micOn || this.holding || !this.uplinkIdle || limit <= 0 || this.client?.state !== "active" || Date.now() - this.micQuietSince < limit) return;
      await this.closeMic();
      await this.audioDrained();
      await this.commitIfAudioAvailable();
      this.logTranscription("idle pause");
      const minutes = Math.round(limit / 60_000);
      this.micIdlePaused = true;
      recordDiagnostic("mic-idle", `no speech for ${minutes} min · microphone paused`);
      this.presentation.setStatus("paused");
      this.presentation.setInteraction(MIC_IDLE_INTERACTION);
      this.presentation.notice("mic-idle", "Microphone paused", `No speech for ${minutes} minutes, so the microphone was paused to save battery. Tap the glasses or Resume to listen again.`);
    });
  }

  /**
   * Glasses link report from the Even app. Away, in the case or not worn are not acted on (their
   * reliability on hardware is unknown, and a wrong one would stop a live conversation). Only this: when
   * the link comes back while listening on the glasses microphone, ask for the microphone again, because
   * nothing else would after a dropped link.
   */
  public setGlassesLink(status: { readonly connectType?: string; readonly isWearing?: boolean; readonly isInCase?: boolean }): void {
    if (typeof status.connectType !== "string") return;
    const connected = status.connectType === "connected", was = this.glassesLinked;
    this.glassesLinked = connected;
    if (!connected || was !== false) return;
    const now = Date.now();
    if (this.micSource !== AudioInputSource.Glasses || !this.micOn || this.audioGuardClosed || this.disposed || this.exiting
      || this.client?.state !== "active" || now - this.micRelinkAt < MIC_RELINK_DEBOUNCE_MS) return;
    this.micRelinkAt = now;
    if (this.micHeardAt) this.micHeardAt = now; // the silent-microphone check starts over
    recordDiagnostic("mic-relink", "glasses link is back while listening · microphone opened again");
    this.sendMic(true);
  }
  // ---- end v0.15 microphone on-time ----

  private flushAudioBatch(): void {
    clearTimeout(this.audioBatchTimer); this.audioBatchTimer = undefined;
    let meta = this.audioBatchMeta;
    const parts = this.audioBatch, total = this.audioBatchSamples;
    this.audioBatch = []; this.audioBatchSamples = 0; this.audioBatchMeta = undefined;
    if (meta?.source === MAC_TAP_SOURCE) {
      // One role per tap batch: the one that dominates its loud samples (see receiveTapFrame).
      meta = { ...meta, speakerRole: this.tapRoles.dominant() ?? "unknown" };
      this.tapRoles.reset();
      this.lastFrameSpeaker = speakerForRole(meta.speakerRole);
    }
    const client = this.client;
    if (!meta || !total || !client || this.disposed || client.state !== "active") return;
    let samples: Int16Array;
    if (parts.length === 1) samples = parts[0]!;
    else { samples = new Int16Array(total); let offset = 0; for (const part of parts) { samples.set(part, offset); offset += part.length; } }
    this.audioPending++;
    this.audioSendChain = this.audioSendChain
      .then(async () => {
        if (this.disposed || client !== this.client || client.state !== "active") return;
        const began = performance.now();
        await client.sendAudio(samples, { source: meta.source, ...(meta.direction === undefined ? {} : { direction: meta.direction }), speakerRole: meta.speakerRole, capturedAt: new Date().toISOString() });
        noteMicSend(performance.now() - began);
      })
      .catch((error: unknown) => this.handleError(error))
      .finally(() => { this.audioPending--; });
  }
  /** Everything received so far has been handed to the session. */
  private async audioDrained(): Promise<void> { this.flushAudioBatch(); await this.audioSendChain; }

  private async commitIfAudioAvailable(): Promise<boolean> {
    const client = this.client;
    if (!client || client.state !== "active") return false;
    try {
      // A speech submission is not an explicit answer request. Keep active
      // checks, pending speech, cooldown and context in the transport scheduler.
      await client.commitAudio("manual", this.lastFrameSpeaker);
      return true;
    } catch (error) {
      if (!errorMessage(error).includes("No uncommitted audio")) throw error;
      return false;
    }
  }

  private async releaseClient(reason: "user" | "shutdown" = "user"): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.transport = undefined;
    this.unsubscribeClientEvent?.();
    this.unsubscribeClientEvent = undefined;
    this.unsubscribeClientState?.();
    this.unsubscribeClientState = undefined;
    if (!client) return;

    let stopError: unknown;
    try {
      await client.stop(reason);
    } catch (error) {
      stopError = error;
    }

    try {
      await client.dispose();
    } catch (error) {
      if (stopError === undefined) throw error;
    }

    if (stopError !== undefined) throw stopError;
  }

  /**
   * Issues archive writes in order without awaiting their save, so the store can coalesce a live
   * session's writes; it commits each only after it is saved. flushHistory()/disconnect()/dispose() wait.
   */
  private enqueueArchive(save: () => Promise<unknown>): void {
    this.archiveQueue = this.archiveQueue.then(() => {
      this.syncHistoryWriteDelay();
      // v0.15: a coalesced live write is announced when it is saved, not once more per line.
      if (!this.history.writeDelayMs) this.setHistoryStatus("Saving local history…");
      let saved: Promise<unknown>;
      try { saved = save(); } catch (error) { saved = Promise.reject(error); }
      void saved.then(() => this.setHistoryStatus("Saved on this phone."), error => this.setHistoryStatus(errorMessage(error)));
    });
  }
  /**
   * v0.15: resolves with `work`, or after historyTeardownWaitMs when storage has not answered by then.
   * The work is not cancelled: the store's queue finishes it in the background.
   */
  private async withinTeardown(work: Promise<unknown>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">(resolve => { timer = setTimeout(() => resolve("late"), this.historyTeardownWaitMs); });
    try {
      if (await Promise.race([work.then(() => undefined, () => undefined), late]) === "late") countDiagnostic("history-teardown-late", this.historyTeardownWaitMs);
    } finally { clearTimeout(timer); }
  }
  /** Session end: issued archive writes and the store's pending (coalesced) write are saved, within the teardown wait. */
  private settleHistory(): Promise<void> {
    return this.withinTeardown(this.historySettled = (async () => {
      await this.archiveQueue;
      this.syncHistoryWriteDelay(); await this.history.flush().catch(() => undefined);
    })());
  }
  /** The latest session-end save (never rejects); finalizeSession() runs behind it. */
  private historySettled: Promise<void> = Promise.resolve();
  /** Live sessions coalesce history writes; imports, deletions and idle time write through. */
  private syncHistoryWriteDelay(): void {
    this.history.writeDelayMs = this.archiveSessionId && !this.bulkHistoryWrites && !this.disposed ? this.liveHistoryWriteDelayMs : 0;
  }
  private archiveEvent(event: GatewayEvent): void {
    const session = this.session;
    if (!session || event.sessionId !== session.id) return;
    if (event.type !== "transcript.final" && event.type !== "question.detected" && event.type !== "answer.completed") return;
    if (event.type === "transcript.final") this.transcriptRevisions.set(event.transcriptId, this.manualRevision);
    // A manual request waits for queued transcription. Advance again when that
    // barrier resolves so pre-request speech finishing late remains older.
    if (event.type === "question.detected" && event.context.trigger === "manual") this.manualRevision++;
    // Deletion suspends persistence, not live transcript/answer priority tracking.
    if (this.archiveSessionId !== session.id || this.historyDeletions.has(session.id)) return;
    if (!event.text.trim()) return;
    if (event.type==='answer.completed' && (event.context.endpoint?.id==='meeting-prep' || event.context.prompt?.id==='live-material')) return;
    const kind = event.type === "transcript.final" ? "transcript" : event.type === "question.detected" ? "question" : "answer";
    const id = event.type === "transcript.final" ? event.transcriptId : event.type === "question.detected" ? event.questionId : event.answerId;
    const memory = event.type === "answer.completed" ? this.memoryByQuestion.get(event.questionId ?? "") : undefined;
    const entry: HistoryEntry = { id: `${session.id}:${id}`, sessionId: session.id, kind, text: event.text, occurredAt: this.uniqueEntryTime(event.occurredAt),
      speaker: kind === "answer" ? "Helix" : event.context.speaker.label,
      metadata: { model: event.context.endpoint.model, provider: event.context.endpoint.provider, endpoint: event.context.endpoint.url,
        promptVersion: event.context.prompt.version, latencyMs: String(event.context.latencyMs.totalMs),
        // v0.14: an answer the provider cut short is saved as what it is.
        ...(event.type === "answer.completed" && event.partial ? { partial: "true" } : {}),
        ...(memory?.length ? { memoryEntryIds: JSON.stringify(memory.map(item => item.entry.id)) } : {}) } };
    // v0.13: the title stays the placeholder while live (History shows a derived one); the real title is
    // written from the summary when the session ends, never from the first thing that was said.
    const updated = { ...session, updatedAt: event.occurredAt };
    this.session = updated; this.recordedSessionId = session.id;
    this.enqueueArchive(() => Promise.all([this.history.upsertSession(updated), this.history.upsertEntries([entry])]));
  }
  /**
   * Saves a delivered live cue as a history entry of the live session (kind "cue": type, title, body, trigger,
   * sources, grounding, model, prompt version, spoken time and latency). Same rules as every other entry:
   * nothing while the session is being deleted, and the store's size limit applies to the save.
   */
  private archiveCue(cue: CopilotCue): void {
    const session = this.session;
    if (this.disposed || this.exiting || !session || this.archiveSessionId !== session.id || this.historyDeletions.has(session.id)) return;
    if (!cue.id || !cue.title?.trim()) return;
    const at = Number.isFinite(Date.parse(cue.createdAt)) ? cue.createdAt : new Date().toISOString();
    const entry = cueHistoryEntry(session.id, cue, this.uniqueEntryTime(at));
    const updated = { ...session, updatedAt: at };
    this.session = updated; this.recordedSessionId = session.id;
    this.enqueueArchive(() => Promise.all([this.history.upsertSession(updated), this.history.upsertEntries([entry])]));
  }
  private handleFactCheck(result: FactCheckResult): void {
    const session = this.session;
    if (!this.webCheckEnabled || this.disposed || this.exiting || !session || result.sessionId !== session.id) return;
    const claimRevision = this.transcriptRevisions.get(result.transcriptId);
    this.presentation.applyFactCheck(result, !this.holding && claimRevision !== undefined && claimRevision >= this.manualRevision);
    if (this.archiveSessionId !== session.id || this.historyDeletions.has(session.id)) return;
    const updated = { ...session, updatedAt: result.checkedAt };
    this.session = updated; this.recordedSessionId = session.id;
    this.enqueueArchive(() => Promise.all([this.history.upsertSession(updated),
      this.history.upsertEntries([{ id: `${session.id}:${result.id}`, sessionId: session.id, kind: "fact-check",
        text: `${result.claim}\n${result.summary}`, occurredAt: this.uniqueEntryTime(result.checkedAt), sources: result.sources,
        metadata: { status: result.status, checkedAt: result.checkedAt } }])]));
  }

  /**
   * History orders entries by time, then by (random) id. Two lines saved in the same millisecond would
   * swap at random, so a later arrival with an already used timestamp moves forward by 1 ms.
   */
  private readonly entryTimes = new Set<number>();
  private uniqueEntryTime(occurredAt: string): string {
    let at = Date.parse(occurredAt);
    if (!Number.isFinite(at)) return occurredAt;
    const original = at;
    while (this.entryTimes.has(at)) at += 1;
    this.entryTimes.add(at);
    if (this.entryTimes.size > 4000) this.entryTimes.delete(this.entryTimes.values().next().value!);
    return at === original ? occurredAt : new Date(at).toISOString();
  }

  private handleInsight(insight: ContextInsight): void {
    if (!this.autoExplainEnabled || this.disposed || this.exiting || !this.session || insight.sessionId !== this.session.id) return;
    const revision = this.transcriptRevisions.get(insight.transcriptId);
    this.presentation.applyInsight(insight, !this.holding && revision !== undefined && revision >= this.manualRevision);
  }

  private requireActiveClient(): HelixConversationClient {
    if (!this.client || this.client.state !== "active") {
      // v0.11.1: after a reload the page is alive but not connected, and every action only failed.
      // Offer the one-tap connect (phone banner + glasses) instead of leaving a dead-looking screen.
      if (!this.client && !this.resumeFlag && this.resumeHandler && !this.disposed && !this.exiting) {
        this.resumeFlag = { connected: true, listening: false, at: Date.now() };
        this.presentation.setResumePrompt(CONNECT_PROMPT);
      }
      throw new Error("Connect Helix with your provider API key first");
    }
    return this.client;
  }

  private requireInitialized(): void {
    if (!this.initialized || this.disposed) throw new Error("The G2 plugin is not ready");
  }

  private handleError(error: unknown): void {
    if (this.disposed) return;
    this.presentation.setStatus("failed", errorMessage(error));
  }
}

function normalizeSpeakerRole(role: AudioSpeakerRole): Speaker["role"] {
  if (role === AudioSpeakerRole.Self) return "self";
  if (role === AudioSpeakerRole.Other) return "other";
  return "unknown";
}

function speakerForRole(role: Speaker["role"]): Speaker {
  if (role === "self") return { label: "You", role };
  if (role === "other") return { label: "Other speaker", role };
  return { label: "Speaker", role };
}

/** Normalized person key (matches the SDK's LocalHistoryStore people merge). */
function personKey(name: string): string { return name.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ""); }

function createId(prefix: string): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  return `${prefix}_${uuid ?? `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`}`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Audio intake: frames are handed on in ~100 ms batches; at most 2 s may arrive at once; at most 3 s may wait. */
const AUDIO_BATCH_SAMPLES = 1600, AUDIO_BURST_SAMPLES = 32_000, AUDIO_MAX_PENDING = 30;
/** Mac audio tap: a frame counts as speech for the batch role above this level (the transport's own floor for a loud frame). */
const TAP_LOUD_RMS = 0.006;
/** Mac audio tap feedback on the glasses: quiet for the first 3 s of an outage, then one line, then one a minute. */
export const TAP_NOTICE_GRACE_MS = 3000, TAP_NOTICE_REPEAT_MS = 60_000;
export const TAP_NOTICE_ID = "mac-tap", TAP_CAPTURE_NOTICE_ID = "mac-tap-capture";
/** Overload check: 2 s windows; 3 slow windows in a row while hidden pause the microphone; retry after 30 s, doubling to 4 min. */
const AUDIO_LOAD_WINDOW_MS = 2000, AUDIO_SLOW_WINDOWS = 3, AUDIO_RETRY_MS = 30_000, AUDIO_RETRY_MAX_MS = 240_000;
// v0.13.2 on-screen overload (measurements: "overload on screen" in the audio intake section).
/** A window is slow below this share of the device's own delivery rate (measured failure: ~60 %). */
const AUDIO_SLOW_SHARE = 0.72;
/** Slow and still continuous: no gap this long inside the window. A weak link or a pause shows longer gaps; the measured stall calls were 0.27-0.47 s. */
const AUDIO_STEADY_GAP_MS = 600;
/** Slow windows needed with evidence of a backlog (4 s; 2 s when it already happened in the last minute), and without any (16 s, at most once a minute). */
const AUDIO_FLUSH_WINDOWS = 2, AUDIO_FLUSH_UNCONFIRMED_WINDOWS = 8, AUDIO_FLUSH_UNCONFIRMED_EVERY_MS = 60_000;
/** Evidence: our bridge ping unanswered this long, any bridge call pending this long, or a 1 s timer this late. */
const AUDIO_PING_SLOW_MS = 1500, AUDIO_BRIDGE_PENDING_MS = 3000, AUDIO_TIMER_LATE_MS = 400, AUDIO_PING_EVERY_MS = 2000;
/** A ping with no reply after this long is a lost reply: counted once as a slow sample, then a new ping is sent. */
const AUDIO_PING_TIMEOUT_MS = 10_000;
const NO_PRESSURE = { bridgePendingMs: 0, timerLateMs: 0 };
export const AUDIO_PING_KEY = "helix.mic.ping";
// v0.15: longest a control waits for the host's reply to a microphone call (replies queue behind audio events).
const MIC_OPEN_DEADLINE_MS = 5000, MIC_CLOSE_DEADLINE_MS = 3000, MIC_TEARDOWN_DEADLINE_MS = 2000, RESUME_REPUSH_DEADLINE_MS = 3000;
// Audio with the microphone off: more than this many events in the window (42 a second is normal) re-sends the close.
const MIC_STRAY_EVENTS = 60, MIC_STRAY_WINDOW_MS = 2000, MIC_STRAY_RESEND_MS = 5000;
// The slow microphone check, how long without an audio event counts as silent, and the least gap between two link re-opens.
const MIC_WATCH_MS = 10_000, MIC_SILENT_MS = 10_000, MIC_RELINK_DEBOUNCE_MS = 2000;
// A check this late was not running (suspended page); an uplink open for less than this is a noise, not a reason to keep listening.
const MIC_WATCH_LATE_MS = 3000, MIC_IDLE_SOUND_MS = 10_000;
/** Flush: microphone closed at least 1 s, re-opened after 0.5 s without an audio event; close repeated at 3 s; given up at 10 s. */
const AUDIO_FLUSH_MIN_MS = 1000, AUDIO_FLUSH_QUIET_MS = 500, AUDIO_FLUSH_SOFT_MS = 3000, AUDIO_FLUSH_HARD_MS = 10_000, AUDIO_FLUSH_POLL_MS = 100;
/** No new flush this soon after re-opening; the third confirmed flush within a minute becomes a long pause. */
const AUDIO_FLUSH_SPACING_MS = 4000, AUDIO_FLUSH_ESCALATE = 3, AUDIO_FLUSH_ESCALATE_MS = 60_000, AUDIO_REOPEN_RETRY_MS = 5000;
/** Live-session history write coalescing window for the phone app (set on G2ConversationController.liveHistoryWriteDelayMs). */
export const LIVE_HISTORY_WRITE_DELAY_MS = 10_000;

/** Session note for retrieval: the Obsidian export without the YAML front matter and the Mermaid map (search noise). */
export function knowledgeText(markdown: string, session: HistorySession): string {
  const body = markdown.replace(/^---\n[\s\S]*?\n---\n+/u, "").replace(/^## Diagram\n+```mermaid\n[\s\S]*?\n```\n*/mu, "");
  const date = session.startedAt.slice(0, 10);
  return body.replace(/^# .*$/mu, heading => `${heading}\n\nSession date: ${date} · source: ${session.source}`).trim();
}
