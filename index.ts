/**
 * pi-vigilant — a diligence layer for pi: auto-continue after interruptions and track/verify hard specifications.
 *
 * 1. Output-length stops (stopReason === "length"): the model hit max output
 *    tokens mid-response. Queue a follow-up to finish the work.
 *
 * 2. Threshold auto-compaction: the context window was getting full and pi
 *    compacted mid-task. Queue a follow-up so the agent resumes working.
 *
 * 3. Premature stops (stopReason === "stop" but response is incomplete):
 *    the model stopped generating mid-sentence or mid-thought for no clear
 *    reason (provider flakiness). Detected via heuristics on the trailing text.
 *
 * 4. Feedback-memory integration: registers capture_feedback, resolve_feedback,
 *    and get_feedback_checkpoints tools so the agent can document user criticism
 *    and retrieve it as targeted checkpoints. The final verification prompt
 *    includes these checkpoints instead of a generic "did you do everything?".
 *
 * 5. Complexity detection: verification and continuation only fire when the
 *    task was non-trivial (had tool calls). Simple Q&A passes through silently.
 *
 * 6. Feedback compilation: when displaying checkpoints, items are grouped by
 *    category and only the most recent item per category is shown. Contradictory
 *    feedback (same category) auto-resolves the older item on capture.
 *
 * 7. Spec-memory integration: registers capture_spec, get_task_specs, and
 *    update_spec_status tools so the agent can document hard specifications
 *    (requirements, constraints, acceptance criteria) hierarchically per task.
 *    Specs are injected into the post-compaction recap and the final
 *    verification checklist (verify each spec with evidence before declaring
 *    the task complete). Tasks rotate (archive + fresh) when verification ran
 *    and no MUST spec remains open.
 *
 * No summarization, no sub-agents, no temporary files. Pure event-driven
 * continuation with guards against duplicates and edge cases.
 */

import type {
  ExtensionAPI,
  ExtensionContext,
  ExtensionCommandContext,
  AgentEndEvent,
  SessionCompactEvent,
  SessionBeforeCompactEvent,
  AgentToolUpdateCallback,
} from "@earendil-works/pi-coding-agent";
import {
  buildContextEntries,
  estimateTokens,
  generateSummaryWithUsage,
  getAgentDir,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent";
import {
  isContextOverflow,
  isRetryableAssistantError,
} from "@earendil-works/pi-ai/compat";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import { LoopGuardian, type LoopGuardianConfig } from "./lib/loop-guardian.js";
import { auditCompleteness, currentRevision, type CompletenessAudit } from "./lib/completeness.js";
import { projectKey, projectStoreDir } from "./lib/project.js";
import {
  loadObligations,
  applicableObligations,
  obligationFingerprint,
  type Obligation,
  type ObligationLoadResult,
  type TriggerContext,
} from "./lib/obligations.js";

/**
 * `session_compact_failed` payload. Declared locally because the host's root
 * entry point does not re-export this type.
 */
interface SessionCompactFailedEvent {
  type: "session_compact_failed";
  reason: "manual" | "threshold" | "overflow";
  errorMessage?: string;
  aborted: boolean;
  willRetry: boolean;
  fromExtension: boolean;
}

/**
 * Provider usage counters, structurally compatible with the host's `Usage`.
 * Declared locally because the host's root entry point does not re-export it.
 */
interface SummarizationUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
  };
}

// Resolve the directory this extension module lives in — works under jiti
// (pi's TS loader) and native ESM, so the package is relocatable.
const EXTENSION_DIR = (() => {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    // Fallback for environments where import.meta.url isn't available
    return path.join(getAgentDir(), "extensions", "pi-vigilant");
  }
})();

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

interface ExtensionConfig {
  prematureStopDetection: boolean;
  lengthStopContinuation: boolean;
  compactionContinuation: boolean;
  finalVerification: boolean;
  /**
   * Completeness guard: at final verification, scan the files this session
   * changed for stub / fabricated-data / unverified-fact markers and put the
   * findings in front of the agent, so "done" cannot mean "stubbed".
   */
  completenessGuard: boolean;
  /** Cap on findings injected per verification — bounded, so a completion check can never itself become the thing that hangs. */
  completenessMaxFindings: number;
  feedbackMemoryIntegration: boolean;
  specMemoryIntegration: boolean;
  /** Drop continuations from a past epoch out of the LLM context (see epoch below). */
  staleContinuationFiltering: boolean;
  /** Hard cap on continuations queued during one unbroken failure streak. */
  maxConsecutiveFailureContinuations: number;
  /**
   * Number of consecutive retryable failures to leave to Pi's own retry layer
   * before stepping in. Should mirror the host's `retry.maxRetries` (default 3).
   */
  hostRetryBudget: number;
  /** Consecutive length continuations allowed before pausing, per unbroken streak. */
  lengthContinuationMaxConsecutive: number;
  /** Output at or below this marks a length stop as context-starved. */
  lengthContinuationTinyOutputTokens: number;
  /** Fraction of the context window considered "nearly full". */
  contextPressureRatio: number;
  /** Compact (instead of continuing) when a length stop is starved and the window is nearly full. */
  contextPressureCompaction: boolean;
  /** Hard cap on context-pressure compactions per unbroken streak. */
  maxContextPressureCompactions: number;
  /**
   * Supply the compaction summary ourselves when Pi's compaction keeps failing.
   * Pi summarizes the whole span in one request, which cannot succeed once the
   * span (plus the previous summary) no longer fits the window — retrying it
   * leaves the session permanently stuck. The fallback splits the span into
   * size-bounded slices instead. Dormant until compaction actually fails, so it
   * never competes with Pi's own path or with another compaction extension.
   */
  compactionFallback: boolean;
  /** Consecutive non-aborted compaction failures before the fallback engages. */
  compactionFallbackAfterFailures: number;
  /** Hard cap on fallback compactions per session, after which we stop and say so. */
  maxCompactionFallbackAttempts: number;
  /** Largest slice of the span summarized in one request. */
  compactionFallbackChunkTokens: number;
  /** Hard cap on summarization requests for one compaction. */
  maxCompactionFallbackChunks: number;
  /** Optional `provider/modelId` (or bare model id) to summarize with. */
  compactionFallbackModel?: string;
  /**
   * Last resort when no slice can be summarized at all: drop the oldest part of
   * the span without a summary so the session can still continue. This is the
   * only recovery path that needs no model call.
   */
  compactionFallbackDropOnly: boolean;
  /**
   * Loop Guardian: detect an agent stuck in an endless loop (identical repeated
   * tool calls, cyclic tool-call sequences, or an analysis stall) and steer it
   * out with a user-role message — the same mechanism as the user typing
   * "YOU ARE LOOPING ENDLESSLY! STOP THAT AND START IMPLEMENTING IMMEDIATELY".
   */
  loopGuardian: boolean;
  /** D1: identical (tool, args, result) repeats before firing. */
  loopRepeatThreshold: number;
  /** D2: full passes of the cycle required. */
  loopCycleRepeats: number;
  /** D2: maximum cycle period p. */
  loopMaxCycleLength: number;
  /** Number of recent calls to remember. */
  loopWindowSize: number;
  /** D3: no-mutation budget (clamped to loopWindowSize). */
  loopStallCalls: number;
  /** D3: minimum fraction of repeated results in the stall window. */
  loopStallRepeatRatio: number;
  /** Steers before the operator is notified (then silence). */
  loopSteerMax: number;
  /** Minimum gap between interventions, in ms. */
  loopCooldownMs: number;
  /**
   * A tool call must never be allowed to hang forever. Shell tools (bash,
   * powershell) accept an optional `timeout` (seconds); when the agent omits
   * it, we inject the ceiling so the host's own timeout/process-tree-kill
   * mechanism enforces it. When the agent supplies a timeout above the
   * ceiling, it is clamped down — unless the one-shot TTL tool raised the
   * ceiling for this specific call.
   */
  toolTimeoutEnforcement: boolean;
  /** Implicit maximum for any tool call that doesn't set its own timeout, in seconds. */
  toolTimeoutCeilingSeconds: number;
}

function loadConfig(): ExtensionConfig {
  const configPath = path.join(EXTENSION_DIR, "pi-vigilant.json");
  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, "utf-8");
      const parsed = JSON.parse(raw);
      return {
        prematureStopDetection:
          parsed.prematureStopDetection !== false,
        lengthStopContinuation:
          parsed.lengthStopContinuation !== false,
        compactionContinuation:
          parsed.compactionContinuation !== false,
        finalVerification:
          parsed.finalVerification !== false,
        completenessGuard: parsed.completenessGuard !== false,
        completenessMaxFindings: normalizeCount(
          parsed.completenessMaxFindings,
          DEFAULT_COMPLETENESS_MAX_FINDINGS,
        ),
        feedbackMemoryIntegration:
          parsed.feedbackMemoryIntegration !== false,
        specMemoryIntegration:
          parsed.specMemoryIntegration !== false,
        staleContinuationFiltering:
          parsed.staleContinuationFiltering !== false,
        maxConsecutiveFailureContinuations: normalizeCount(
          parsed.maxConsecutiveFailureContinuations,
          DEFAULT_MAX_CONSECUTIVE_FAILURE_CONTINUATIONS,
        ),
        hostRetryBudget: normalizeCount(
          parsed.hostRetryBudget,
          DEFAULT_HOST_RETRY_BUDGET,
        ),
        lengthContinuationMaxConsecutive: normalizeCount(
          parsed.lengthContinuationMaxConsecutive,
          DEFAULT_LENGTH_CONTINUATION_MAX_CONSECUTIVE,
        ),
        lengthContinuationTinyOutputTokens: normalizeCount(
          parsed.lengthContinuationTinyOutputTokens,
          DEFAULT_LENGTH_CONTINUATION_TINY_OUTPUT_TOKENS,
        ),
        contextPressureRatio: normalizeRatio(
          parsed.contextPressureRatio,
          DEFAULT_CONTEXT_PRESSURE_RATIO,
        ),
        contextPressureCompaction:
          parsed.contextPressureCompaction !== false,
        maxContextPressureCompactions: normalizeCount(
          parsed.maxContextPressureCompactions,
          DEFAULT_MAX_CONTEXT_PRESSURE_COMPACTIONS,
        ),
        compactionFallback: parsed.compactionFallback !== false,
        compactionFallbackAfterFailures: normalizeCount(
          parsed.compactionFallbackAfterFailures,
          DEFAULT_COMPACTION_FALLBACK_AFTER_FAILURES,
        ),
        maxCompactionFallbackAttempts: normalizeCount(
          parsed.maxCompactionFallbackAttempts,
          DEFAULT_MAX_COMPACTION_FALLBACK_ATTEMPTS,
        ),
        compactionFallbackChunkTokens: normalizeCount(
          parsed.compactionFallbackChunkTokens,
          DEFAULT_COMPACTION_FALLBACK_CHUNK_TOKENS,
        ),
        maxCompactionFallbackChunks: normalizeCount(
          parsed.maxCompactionFallbackChunks,
          DEFAULT_MAX_COMPACTION_FALLBACK_CHUNKS,
        ),
        compactionFallbackModel: normalizeModelRef(parsed.compactionFallbackModel),
        compactionFallbackDropOnly: parsed.compactionFallbackDropOnly !== false,
        loopGuardian: parsed.loopGuardian !== false,
        loopRepeatThreshold: normalizeCount(
          parsed.loopRepeatThreshold,
          DEFAULT_LOOP_REPEAT_THRESHOLD,
        ),
        loopCycleRepeats: normalizeCount(
          parsed.loopCycleRepeats,
          DEFAULT_LOOP_CYCLE_REPEATS,
        ),
        loopMaxCycleLength: normalizeCount(
          parsed.loopMaxCycleLength,
          DEFAULT_LOOP_MAX_CYCLE_LENGTH,
        ),
        loopWindowSize: normalizeCount(
          parsed.loopWindowSize,
          DEFAULT_LOOP_WINDOW_SIZE,
        ),
        loopStallCalls: normalizeCount(
          parsed.loopStallCalls,
          DEFAULT_LOOP_STALL_CALLS,
        ),
        loopStallRepeatRatio: normalizeRatio(
          parsed.loopStallRepeatRatio,
          DEFAULT_LOOP_STALL_REPEAT_RATIO,
        ),
        loopSteerMax: normalizeCount(
          parsed.loopSteerMax,
          DEFAULT_LOOP_STEER_MAX,
        ),
        loopCooldownMs: normalizeCount(
          parsed.loopCooldownMs,
          DEFAULT_LOOP_COOLDOWN_MS,
        ),
        toolTimeoutEnforcement: parsed.toolTimeoutEnforcement !== false,
        toolTimeoutCeilingSeconds: normalizeCount(
          parsed.toolTimeoutCeilingSeconds,
          DEFAULT_TOOL_TIMEOUT_CEILING_SECONDS,
        ),
      };
    }
  } catch {
    // Config read failed; use defaults
  }
  return {
    prematureStopDetection: true,
    lengthStopContinuation: true,
    compactionContinuation: true,
    finalVerification: true,
    completenessGuard: true,
    completenessMaxFindings: DEFAULT_COMPLETENESS_MAX_FINDINGS,
    feedbackMemoryIntegration: true,
    specMemoryIntegration: true,
    staleContinuationFiltering: true,
    maxConsecutiveFailureContinuations:
      DEFAULT_MAX_CONSECUTIVE_FAILURE_CONTINUATIONS,
    hostRetryBudget: DEFAULT_HOST_RETRY_BUDGET,
    lengthContinuationMaxConsecutive:
      DEFAULT_LENGTH_CONTINUATION_MAX_CONSECUTIVE,
    lengthContinuationTinyOutputTokens:
      DEFAULT_LENGTH_CONTINUATION_TINY_OUTPUT_TOKENS,
    contextPressureRatio: DEFAULT_CONTEXT_PRESSURE_RATIO,
    contextPressureCompaction: true,
    maxContextPressureCompactions: DEFAULT_MAX_CONTEXT_PRESSURE_COMPACTIONS,
    compactionFallback: true,
    compactionFallbackAfterFailures: DEFAULT_COMPACTION_FALLBACK_AFTER_FAILURES,
    maxCompactionFallbackAttempts: DEFAULT_MAX_COMPACTION_FALLBACK_ATTEMPTS,
    compactionFallbackChunkTokens: DEFAULT_COMPACTION_FALLBACK_CHUNK_TOKENS,
    maxCompactionFallbackChunks: DEFAULT_MAX_COMPACTION_FALLBACK_CHUNKS,
    compactionFallbackModel: undefined,
    compactionFallbackDropOnly: true,
    loopGuardian: true,
    loopRepeatThreshold: DEFAULT_LOOP_REPEAT_THRESHOLD,
    loopCycleRepeats: DEFAULT_LOOP_CYCLE_REPEATS,
    loopMaxCycleLength: DEFAULT_LOOP_MAX_CYCLE_LENGTH,
    loopWindowSize: DEFAULT_LOOP_WINDOW_SIZE,
    loopStallCalls: DEFAULT_LOOP_STALL_CALLS,
    loopStallRepeatRatio: DEFAULT_LOOP_STALL_REPEAT_RATIO,
    loopSteerMax: DEFAULT_LOOP_STEER_MAX,
    loopCooldownMs: DEFAULT_LOOP_COOLDOWN_MS,
    toolTimeoutEnforcement: true,
    toolTimeoutCeilingSeconds: DEFAULT_TOOL_TIMEOUT_CEILING_SECONDS,
  };
}

// ---------------------------------------------------------------------------
// Stale-continuation control
//
// When connectivity drops, every failed turn produces an `agent_end`. The
// continuation this extension queues is drained by the agent loop, pushed into
// `agent.state.messages`, persisted, and converted to a `user` role message for
// the LLM. It therefore never expires on its own: once connectivity returns and
// the work completes, N messages saying "you were interrupted, resume" are still
// sitting in the context, instructing the model to continue finished work.
//
// Three cooperating mechanisms bound and expire them:
//
//   1. Host-retry deferral — Pi already retries retryable errors with backoff.
//      Queuing our own continuation on top duplicates that. We stay out of the
//      way for the first `hostRetryBudget` consecutive retryable failures.
//      Note this must DEFER rather than SUPPRESS: `isRetryableAssistantError`
//      answers "is this class of error retryable", not "will the host retry it
//      again", so suppressing outright would mean never resuming once the host
//      exhausts its budget.
//
//   2. Circuit breaker — at most `maxConsecutiveFailureContinuations`
//      continuations per unbroken failure streak, so a long outage costs a
//      constant number of messages instead of one per failed turn.
//
//   3. Epoch stamping — every continuation carries the epoch it was queued in.
//      The first successful turn after a failure streak increments the epoch,
//      which is precisely the moment those continuations stopped being true.
//      A `context` handler then drops past-epoch continuations from the LLM
//      context before each call.
// ---------------------------------------------------------------------------

/** Default cap on continuations queued during a single failure streak. */
const DEFAULT_MAX_CONSECUTIVE_FAILURE_CONTINUATIONS = 3;

/** Default assumed host retry budget (Pi's `retry.maxRetries` default is 3). */
const DEFAULT_HOST_RETRY_BUDGET = 3;
/** Findings injected into one verification prompt — enough to act on, small enough to ignore nothing. */
const DEFAULT_COMPLETENESS_MAX_FINDINGS = 25;

/** §5.1 — output-length continuation loop bounds (see Case 1 in agent_end). */
const DEFAULT_LENGTH_CONTINUATION_MAX_CONSECUTIVE = 3;
const DEFAULT_LENGTH_CONTINUATION_TINY_OUTPUT_TOKENS = 64;
const DEFAULT_CONTEXT_PRESSURE_RATIO = 0.9;
const DEFAULT_MAX_CONTEXT_PRESSURE_COMPACTIONS = 2;
const CONTEXT_PRESSURE_COMPACTION_COOLDOWN_MS = 60_000;

/**
 * Compaction-fallback bounds.
 *
 * Pi's own compaction sends the entire span it is replacing to the model in a
 * single request, together with the previous summary. Past a certain span that
 * request cannot succeed, and retrying it changes nothing — the session gets
 * permanently stuck. The fallback below summarizes the same span in bounded
 * slices instead, so the request size stops being a function of how much
 * context there is.
 */
const DEFAULT_COMPACTION_FALLBACK_AFTER_FAILURES = 2;
const DEFAULT_MAX_COMPACTION_FALLBACK_ATTEMPTS = 3;
const DEFAULT_COMPACTION_FALLBACK_CHUNK_TOKENS = 8192;
const DEFAULT_MAX_COMPACTION_FALLBACK_CHUNKS = 6;
/** A summary request needs some room to be worth making at all. */
const MIN_COMPACTION_FALLBACK_CHUNK_TOKENS = 1024;
/** Room kept in a summarization request for the prompt scaffolding around the slice. */
const COMPACTION_FALLBACK_PROMPT_SLACK_TOKENS = 2048;

/**
 * Headroom kept between the post-compaction context and the model's prompt
 * limit, so the next turn's messages do not immediately overflow again.
 */
const COMPACTION_FALLBACK_FIT_SAFETY_TOKENS = 2048;

/**
 * Pi estimates tokens as chars/4. For code/JSON-heavy sessions the provider's
 * real count is 1.5-2.2× that estimate, so every fit decision that trusts the
 * estimate alone is wrong in the dangerous direction: the fallback thinks the
 * context fits, the retry is rejected again, and the session dead-ends. The
 * measured ratio is clamped to this range; the floor guarantees the check stays
 * conservative even when the session's own anchor undercounts.
 */
const COMPACTION_FALLBACK_FIT_RATIO_FLOOR = 1.75;
const COMPACTION_FALLBACK_FIT_RATIO_CEILING = 3;
/** Assumed reserve when the host did not report compaction settings. */
const FALLBACK_ASSUMED_RESERVE_TOKENS = 16_384;
/**
 * How often a slice may be halved when the provider rejects it as too large
 * (output token cap, or input-too-long). Depth 3 turns one slice into at most
 * 15 bounded requests in the worst case; the floor is the minimum chunk size.
 */
const MAX_FALLBACK_SLICE_SPLIT_DEPTH = 3;
/** Separator Pi uses to join a history summary with a split-turn prefix summary. */
const TURN_PREFIX_MERGE_SEPARATOR = "\n\n---\n\n**Turn Context (split turn):**\n\n";
/** Extra instruction for the split-turn prefix — mirrors Pi's own framing. */
const TURN_PREFIX_INSTRUCTIONS =
  "This is the PREFIX of a turn that was too large to keep. The SUFFIX (recent work) is retained. " +
  "Summarize the prefix so the retained suffix stays understandable: the original request, " +
  "early progress, and the context needed to read the kept suffix.";

// ---------------------------------------------------------------------------
// Loop Guardian defaults
// ---------------------------------------------------------------------------

const DEFAULT_LOOP_REPEAT_THRESHOLD = 3;
const DEFAULT_LOOP_CYCLE_REPEATS = 2;
const DEFAULT_LOOP_MAX_CYCLE_LENGTH = 32;
// Must hold at least 2 full passes of the longest cycle (maxCycleLength * cycleRepeats).
const DEFAULT_LOOP_WINDOW_SIZE = 64;
const DEFAULT_LOOP_STALL_CALLS = 24;
const DEFAULT_LOOP_STALL_REPEAT_RATIO = 0.5;
const DEFAULT_LOOP_STEER_MAX = 2;
const DEFAULT_LOOP_COOLDOWN_MS = 90_000;

// ---------------------------------------------------------------------------
// Tool-call timeout enforcement defaults
// ---------------------------------------------------------------------------

/** Implicit maximum for any tool call that doesn't declare its own timeout. */
const DEFAULT_TOOL_TIMEOUT_CEILING_SECONDS = 1800;
/** Shell tools whose native `timeout` field (seconds) we can inject/clamp. */
const TIMEOUT_CAPABLE_TOOLS = new Set(["bash", "powershell"]);
/**
 * Hard cap for the one-shot TTL override. Prevents a typo (e.g. 36000 instead
 * of 3600) from turning a 30-minute ceiling into a multi-day hang. 24h is far
 * beyond any legitimate single tool call in an agent session.
 */
const TOOL_TIMEOUT_TTL_MAX_SECONDS = 86_400;

/**
 * customTypes this extension queues. The context filter only ever considers
 * these, so custom messages from other extensions are never touched.
 */
const CONTINUATION_CUSTOM_TYPES = new Set([
  "auto-continue-abort",
  "auto-continue-length",
  "auto-continue-premature",
  "auto-continue-error",
  "auto-continue-compaction",
]);

/**
 * Identifies the process that queued a continuation.
 *
 * The epoch counter lives in memory but continuations are persisted, so after
 * `--continue`/`--session` the counter restarts at 0 while inherited
 * continuations still carry the previous process's epochs — comparing the two
 * is meaningless. The run id makes "queued by an earlier process" decidable:
 * any continuation with a different run id was delivered and acted on before
 * this process started, so whatever it interrupted is necessarily over.
 */
const RUN_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

/** Coerce a config value to a non-negative integer, falling back to a default. */
function normalizeCount(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return fallback;
  }
  return Math.floor(value);
}

/**
 * Coerce a config value to a fraction in (0, 1], falling back to a default.
 *
 * Deliberately NOT `normalizeCount`: that floors, which would turn the default
 * `contextPressureRatio` of 0.9 into 0 — making every window look "nearly full"
 * and compacting constantly.
 */
function normalizeRatio(value: unknown, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  if (value <= 0 || value > 1) return fallback;
  return value;
}

/**
 * Coerce a configured model reference (`provider/modelId` or bare `modelId`).
 *
 * Empty strings and non-strings mean "not configured" — the session's own model
 * is then used, which is the default and needs no configuration at all.
 */
function normalizeModelRef(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// ---------------------------------------------------------------------------
// Spec-Memory — types and helpers
// ---------------------------------------------------------------------------

interface Trace {
  /** Operator-facing observable outcome this spec delivers (e.g. "ingested report has an agent_title on the card"). */
  outcome: string;
  /** Concrete code path that delivers it (e.g. "ingest → analyze() → persist → render"). */
  codePath: string;
  /** Test file that asserts the outcome (optional — required for feature/behavior specs). */
  testFile?: string;
  /** Assertion string that must appear in testFile. */
  assertion?: string;
}

interface SpecItem {
  id: string;
  requirement: string;
  area: string;
  priority: "must" | "should" | "nice-to-have";
  status: "open" | "in-progress" | "met" | "partial" | "not-met" | "obsolete";
  parentId?: string;
  sourceQuote?: string;
  supersedes?: string[];
  evidence?: string;
  /** Why the spec left the gate. Required to mark a spec "obsolete". */
  reason?: string;
  verifiedAt?: string;
  /** Spec-to-code traceability (M1): how this spec's outcome is delivered and tested. */
  trace?: Trace;
  /**
   * Present when this spec came from a**declaration** rather than from
   * the user. Declared specs are never persisted: they are re-derived from the
   * declaration files on every read, so a stale copy can never outlive an edit
   * to the declaration. `class` is the honest enforcement label — `S`
   * renders as an expectation and must never block.
   */
  declared?: {
    source: string;
    class?: "H" | "M" | "S";
    recurring: boolean;
    fingerprint: string;
  };
}

interface SpecTask {
  taskId: string;
  title: string;
  startedAt: string;
  verificationSentAt?: string;
  areas: Record<string, SpecItem[]>;
}

const SPEC_AREAS = [
  "functionality",
  "ui-ux",
  "performance",
  "security",
  "error-handling",
  "testing",
  "documentation",
  "compatibility",
  "constraints",
  "format",
  "data",
  "deployment",
  "other",
] as const;

function getSpecDir(): string {
  return path.join(getAgentDir(), "skills", "spec-memory");
}

// Keyed by the git work-tree root (absolute cwd outside git), not the cwd
// basename — see lib/project.ts. Other extensions reading the spec store use the same key.
function getCurrentTaskFile(): string {
  return path.join(projectStoreDir(getSpecDir()), "current-task.json");
}

function getArchivedTaskFile(taskId: string): string {
  return path.join(
    projectStoreDir(getSpecDir()),
    "archived",
    `${taskId}.json`,
  );
}

function loadSpecTask(filePath: string): SpecTask | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const raw = fs.readFileSync(filePath, "utf-8");
    const task = JSON.parse(raw) as SpecTask;
    // Declared standing obligations are injected on read and stripped on
    // write, so they are always current with the declaration files and are
    // never stored in the task. With no declarations present this returns the
    // task untouched — the behaviour that predates this module, byte for byte.
    return withDeclaredObligations(task);
  } catch {
    return null;
  }
}

function saveSpecTask(filePath: string, task: SpecTask): void {
  ensureSpecDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(stripDeclaredObligations(task), null, 2), "utf-8");
}

// ─── Declared standing obligations ────────────────────────────────────
//
// Vigilant remains a general guard: it never interprets a `source`, never
// branches on who declared an obligation, and behaves exactly as before when no
// declarations exist. See lib/obligations.ts for the container and the rule
// that keeps it general.

/** Session facts the trigger vocabulary can see. Updated by the tool_call hook. */
const sessionTrigger = { tools: new Set<string>(), paths: new Set<string>() };

let obligationCache: { key: string; result: ObligationLoadResult } | null = null;

function obligationLoadResult(): ObligationLoadResult {
  const projectDir = process.cwd();
  const key = `${EXTENSION_DIR}\u0000${projectDir}`;
  if (obligationCache && obligationCache.key === key) return obligationCache.result;
  let result: ObligationLoadResult = { obligations: [], errors: [], filesRead: [] };
  try {
    result = loadObligations({ extensionDir: EXTENSION_DIR, projectDir, agentDir: getAgentDir() });
  } catch (e) {
    // A broken loader must never take the guard down; it reports itself instead.
    result = { obligations: [], errors: [`obligation load failed: ${(e as Error).message}`], filesRead: [] };
  }
  obligationCache = { key, result };
  return result;
}

function declaredKey(source: string, id: string): string {
  return `${source}/${id}`;
}

/** Archived evidence for a non-recurring obligation, if the same words were already satisfied. */
function inheritedVerdict(key: string, fingerprint: string): SpecItem | null {
  try {
    const archivedDir = path.join(path.dirname(getCurrentTaskFile()), "archived");
    if (!fs.existsSync(archivedDir)) return null;
    const names = fs.readdirSync(archivedDir).filter((n) => n.endsWith(".json"));
    for (const name of names) {
      let task: SpecTask | null = null;
      try {
        task = JSON.parse(fs.readFileSync(path.join(archivedDir, name), "utf-8")) as SpecTask;
      } catch {
        continue;
      }
      if (!task || !task.areas) continue;
      for (const specs of Object.values(task.areas)) {
        for (const s of specs || []) {
          if (
            s?.declared &&
            declaredKey(s.declared.source, s.id.replace(/^declared:/, "")) === key &&
            s.declared.fingerprint === fingerprint &&
            s.status === "met" &&
            s.evidence
          ) {
            return s;
          }
        }
      }
    }
  } catch {
    // Archive inspection is best-effort; absence of an inherited verdict is not an error.
  }
  return null;
}

function withDeclaredObligations(task: SpecTask): SpecTask {
  const loaded = obligationLoadResult();
  if (loaded.obligations.length === 0) return task;

  const areas = Object.keys(task.areas || {});
  const specText = Object.values(task.areas || {}).flatMap((specs) => (specs || []).map((s) => s.requirement));
  const ctx: TriggerContext = {
    areas,
    paths: [...sessionTrigger.paths],
    tools: [...sessionTrigger.tools],
    specText,
  };

  const existingIds = new Set(
    Object.values(task.areas || {}).flatMap((specs) => (specs || []).map((s) => s.id)),
  );

  for (const ob of applicableObligations(loaded.obligations, ctx)) {
    const key = declaredKey(ob.source, ob.id);
    const fingerprint = obligationFingerprint(ob);
    const id = `declared:${key}`;
    if (existingIds.has(id)) continue;
    const recurring = ob.recurring !== false;
    const inherited = recurring ? null : inheritedVerdict(key, fingerprint);
    const spec: SpecItem = {
      id,
      requirement: ob.requirement,
      area: ob.area,
      priority: ob.priority,
      status: inherited ? "met" : "open",
      ...(inherited ? { evidence: inherited.evidence, verifiedAt: inherited.verifiedAt } : {}),
      ...(ob.trace ? { trace: { ...ob.trace } } : {}),
      declared: { source: ob.source, class: ob.class, recurring, fingerprint },
    };
    if (!task.areas) task.areas = {};
    if (!task.areas[ob.area]) task.areas[ob.area] = [];
    task.areas[ob.area].push(spec);
    existingIds.add(id);
  }
  return task;
}

function stripDeclaredObligations(task: SpecTask): SpecTask {
  if (!task || !task.areas) return task;
  const hasDeclared = Object.values(task.areas).some((specs) => (specs || []).some((s) => s?.declared));
  if (!hasDeclared) return task;
  const areas: Record<string, SpecItem[]> = {};
  for (const [area, specs] of Object.entries(task.areas)) {
    const kept = (specs || []).filter((s) => !s?.declared);
    if (kept.length) areas[area] = kept;
  }
  return { ...task, areas };
}

/** Reported, never swallowed: a declaration that failed to load is visible. */
function obligationLoadNotes(): string[] {
  const loaded = obligationLoadResult();
  return loaded.errors.map((e) => `  ! obligation declaration: ${e}`);
}

function ensureSpecDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function generateSpecId(): string {
  return `spc-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function generateTaskId(): string {
  return `tsk-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

function normalizeSpecText(text: string): string {
  return text.trim().toLowerCase().replace(/[.,\/#!$%^&*;:{}+=\-_()\[\]"'<>]/g, "");
}

function specsOverlap(requirement1: string, requirement2: string): boolean {
  const norm1 = normalizeSpecText(requirement1);
  const norm2 = normalizeSpecText(requirement2);
  const tokens1 = norm1.split(" ").filter((t) => t.length > 0);
  const tokens2 = norm2.split(" ").filter((t) => t.length > 0);
  if (tokens1.length === 0 || tokens2.length === 0) return false;
  const intersection = tokens1.filter((t) => tokens2.includes(t));
  return intersection.length >= 0.8 * tokens1.length;
}

/** Keep the checklist readable: evidence and reasons are one-liners there. */
function clip(text: string, max = 120): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > max ? `${oneLine.slice(0, max - 1)}…` : oneLine;
}

/**
 * The host's `generateSummaryWithUsage` takes plain `Record<string, string>`,
 * while auth headers arrive as `ProviderHeaders` (`Record<string, string | null>`)
 * where a null means "do not send this header". Dropping the nulls is the
 * meaning-preserving conversion; asserting the two types are the same is not.
 */
function headerRecord(
  headers: Record<string, string | null> | undefined,
): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== null && value !== undefined) out[name] = value;
  }
  return out;
}

function formatSpecTree(task: SpecTask): string {
  if (Object.keys(task.areas).length === 0) return "";

  const lines: string[] = ["", "=== TASK SPECIFICATIONS ==="];
  lines.push(`(${task.taskId} — ${task.title})`);

  let openCount = 0;
  for (const [area, specs] of Object.entries(task.areas)) {
    const areaOpen = specs.filter((s) => s.status === "open" || s.status === "in-progress").length;
    openCount += areaOpen;
    lines.push(`\n[${area}]`);
    for (const spec of specs) {
      const status = spec.status === "open" ? "open" : spec.status;
      // The honest enforcement label, rendered where the reviewer already
      // looks. `S` is an expectation and must never be read as a blocker; a
      // checklist that prints only the status cannot tell a verified spec from
      // one that was simply marked met.
      const cls = spec.declared?.class ? `[${spec.declared.class}]` : "";
      const from = spec.declared ? ` (declared by ${spec.declared.source})` : "";
      lines.push(`  [${spec.priority}][${status}]${cls}  ${spec.id}: ${spec.requirement}${from}`);
      // Show what a verdict rests on. A checklist that prints only the status
      // cannot tell a verified spec from one that was simply marked met, and a
      // MUST spec that left the gate as "obsolete" should say why in the
      // listing the agent is reading while it decides what is done.
      if (spec.status === "obsolete" && spec.reason) {
        lines.push(`    → retired because: ${clip(spec.reason)}`);
      } else if (spec.evidence) {
        lines.push(`    → evidence: ${clip(spec.evidence)}`);
      }
      if (spec.parentId) {
        lines.push(`    → Sub-spec: ${spec.requirement}`);
      }
      if (spec.trace) {
        lines.push(`    → trace: ${spec.trace.outcome}`);
        lines.push(`      code path: ${spec.trace.codePath}`);
        if (spec.trace.testFile) {
          lines.push(
            `      test: ${spec.trace.testFile}${spec.trace.assertion ? ` (asserts "${spec.trace.assertion}")` : ""}`,
          );
        }
      }
    }
  }

  lines.push(
    `\nTotal: ${Object.values(task.areas).flat().length} specs, ${openCount} open.`,
  );
  const notes = obligationLoadNotes();
  if (notes.length) {
    lines.push("", "Declared obligations that could not be loaded:", ...notes);
  }
  lines.push("Verify EACH specification against the actual deliverable.");
  lines.push("Use update_spec_status with concrete evidence for met/not-met.");
  lines.push("=== END SPECIFICATIONS ===");

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Continuation prompts
// ---------------------------------------------------------------------------

const LENGTH_CONTINUATION_PROMPT = `Your previous response was cut off because it reached the model's maximum output token limit. Continue exactly where you stopped and finish the current task. Do not repeat the completed portion. If a tool call was cut off or its result was truncated, re-issue the complete tool call instead of assuming it ran. Keep working through clear next steps; if the task is complete, provide the final result.`;

const COMPACTION_CONTINUATION_PROMPT = `Continue working on the user's current task from the compacted context. Inspect the summary and retained recent messages, do not repeat completed work, and take the next concrete action. Do not stop at a progress recap or plan when clear low-risk work remains. If the task is actually complete, perform a brief completion check and report the result instead of inventing more work.`;

const PREMATURE_STOP_PROMPT = `Your previous response appears to have stopped prematurely — it ends mid-sentence or mid-thought. Continue exactly where you left off and finish what you were about to do. Do not repeat the completed portion. If you were about to call a tool, call it now. If you were explaining something, finish the explanation. Keep working through clear next steps; if the task is actually complete, provide the final result.`;

/**
 * Sent when the host's own auto-retry budget is exhausted on a retryable
 * provider error (the TUI shows "Retry failed after N attempts: ..."). The
 * interrupted message never completed, so none of its tool calls were
 * executed. The model must resume from the actual state of the work instead of
 * re-reading the user's request as if starting over — the generic
 * "re-read and try again" instruction invites a full restart of the task.
 */
const HOST_RETRY_EXHAUSTED_PROMPT = `Your previous response was interrupted by a transient provider error and the host's automatic retries were exhausted. The interrupted response never completed, so none of its tool calls were executed. Re-read the user's most recent request, inspect the current state of the work (files written and tool results from earlier turns), and continue exactly from the point of interruption. Do not restart the task from the beginning and do not repeat completed work.`;

// ---------------------------------------------------------------------------
// Feedback Memory — types and helpers
// ---------------------------------------------------------------------------

interface FeedbackItem {
  id: string;
  timestamp: string;
  scope: "project" | "global";
  project?: string;
  category: string;
  specific_behavior: string;
  expected_behavior: string;
  user_quote: string;
  resolved: boolean;
  resolved_at: string | null;
}

function getFeedbackDir(): string {
  return path.join(getAgentDir(), "skills", "feedback-memory");
}

function getGlobalFile(): string {
  return path.join(getFeedbackDir(), "global-feedback.json");
}

function getProjectFile(): string {
  return path.join(projectStoreDir(getFeedbackDir()), "feedback.json");
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function loadItems(filePath: string): FeedbackItem[] {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf-8");
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

function saveItems(filePath: string, items: FeedbackItem[]): void {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(items, null, 2), "utf-8");
}

function loadUnresolvedItems(filePath: string): FeedbackItem[] {
  return loadItems(filePath).filter((item) => !item.resolved);
}

function generateId(): string {
  return `fb-${Date.now()}-${Math.floor(Math.random() * 100000)}`;
}

/**
 * Compile feedback items into a concise, non-contradictory summary.
 *
 * Rules:
 * - Group by category
 * - Within each category, only the MOST RECENT item is kept (newer supersedes older)
 * - Items are sorted by recency within each category
 * - Returns a formatted string with a summary header
 */
function compileFeedback(
  projectItems: FeedbackItem[],
  globalItems: FeedbackItem[],
  projectName: string,
): string {
  const allItems = [...projectItems, ...globalItems];
  if (allItems.length === 0) return "";

  // Group by scope+category, keeping only the most recent per group.
  // Scope is part of the key so a global item can never mask a
  // project-specific item in the same category (they address different
  // things and both must be checked).
  const byCategory = new Map<string, FeedbackItem>();
  for (const item of allItems) {
    const key = `${item.scope === "project" ? "project" : "global"}:${item.category}`;
    const existing = byCategory.get(key);
    if (!existing || item.timestamp > existing.timestamp) {
      byCategory.set(key, item);
    }
  }

  // Sort categories: project items first, then global; within each, by recency
  const projectCats = new Map<string, FeedbackItem>();
  const globalCats = new Map<string, FeedbackItem>();
  for (const [key, item] of byCategory) {
    const cat = key.slice(key.indexOf(":") + 1);
    if (item.scope === "project") projectCats.set(cat, item);
    else globalCats.set(cat, item);
  }

  const sortedProject = [...projectCats.entries()].sort(
    (a, b) => (b[1].timestamp > a[1].timestamp ? 1 : -1),
  );
  const sortedGlobal = [...globalCats.entries()].sort(
    (a, b) => (b[1].timestamp > a[1].timestamp ? 1 : -1),
  );

  const lines: string[] = [];
  lines.push("");
  lines.push("=== FEEDBACK CHECKPOINTS ===");

  const totalCategories = byCategory.size;
  const totalItems = allItems.length;
  const compiledCount = byCategory.size;
  if (totalItems > compiledCount) {
    lines.push(
      `${totalItems} feedback items compiled into ${compiledCount} categories ` +
        `(only the most recent per category is shown).`,
    );
  } else {
    lines.push(`${compiledCount} feedback item(s) to check.`);
  }
  lines.push("Address EACH checkpoint before declaring work complete.");
  lines.push("");

  if (sortedProject.length > 0) {
    lines.push(`PROJECT-LEVEL (${projectName}):`);
    lines.push("");
    for (const [, item] of sortedProject) {
      lines.push(`  [${item.category}] ${item.specific_behavior}`);
      lines.push(`      → ${item.expected_behavior}`);
      if (item.user_quote) {
        lines.push(`      → User: "${item.user_quote}"`);
      }
      lines.push("");
    }
  }

  if (sortedGlobal.length > 0) {
    lines.push("GLOBAL-LEVEL:");
    lines.push("");
    for (const [, item] of sortedGlobal) {
      lines.push(`  [${item.category}] ${item.specific_behavior}`);
      lines.push(`      → ${item.expected_behavior}`);
      if (item.user_quote) {
        lines.push(`      → User: "${item.user_quote}"`);
      }
      lines.push("");
    }
  }

  lines.push("=== END CHECKPOINTS ===");
  lines.push("");
  return lines.join("\n");
}

/**
 * Get compiled checkpoints for the current project + global.
 */
function getFeedbackCheckpoints(): string {
  const projectName = path.basename(process.cwd()); // display label only; storage uses projectKey()
  const globalItems = loadUnresolvedItems(getGlobalFile());
  const projectItems = loadUnresolvedItems(getProjectFile());
  return compileFeedback(projectItems, globalItems, projectName);
}

/**
 * When capturing new feedback, if an unresolved item in the same category
 * already exists, auto-resolve it (newer feedback supersedes older).
 * Returns the ID of the resolved item, or null if none was resolved.
 */
function autoResolveContradictory(
  filePath: string,
  category: string,
  newTimestamp: string,
): string | null {
  const items = loadItems(filePath);
  let resolvedId: string | null = null;
  for (const item of items) {
    if (
      !item.resolved &&
      item.category === category &&
      item.timestamp < newTimestamp
    ) {
      item.resolved = true;
      item.resolved_at = newTimestamp;
      resolvedId = item.id;
    }
  }
  if (resolvedId) {
    saveItems(filePath, items);
  }
  return resolvedId;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

/** Cooldown period for verification prompts (15 minutes). */
const VERIFICATION_COOLDOWN_MS = 15 * 60 * 1000;

/** Minimum tool calls in a turn to consider it a "complex task" vs simple Q&A. */
const MIN_TOOL_CALLS_FOR_COMPLEX_TASK = 1;

interface ContinuationState {
  lengthQueued: boolean;
  compactionQueued: boolean;
  prematureQueued: boolean;
  /** Whether the last agent_end had a conclusive (complete) response. */
  lastResponseConclusive: boolean;
  /** Timestamp (ms) of the last verification prompt, or 0 if never sent. */
  lastVerificationTime: number;
  /** Whether any continuation (length/premature/compaction) fired since the last verification. */
  continuationSinceLastVerification: boolean;
  /**
   * Monotonic continuation epoch. Continuations are stamped with the epoch they
   * were queued in; the first successful turn after a failure streak increments
   * it, marking every earlier continuation as describing an interruption that is
   * over. Never reset — it must keep rising for the whole session, otherwise a
   * later epoch could collide with stamps already sitting in the context.
   */
  epoch: number;
  /** Consecutive failed turns in the current streak (reset by any successful turn). */
  consecutiveFailures: number;
  /** Continuations queued during the current failure streak (bounded by config). */
  failureContinuationsQueued: number;
  /** Whether the host-retry-exhaustion notice has been shown in the current streak. */
  hostRetryExhaustionNotified: boolean;
  /** Consecutive output-length continuations since the last real progress. */
  lengthContinuationsQueued: number;
  /** Consecutive context-starved length stops. */
  starvedLengthStreak: number;
  /** Context-pressure compactions requested in the current streak. */
  contextPressureCompactionsQueued: number;
  /** Timestamp (ms) of the last context-pressure compaction request. */
  lastContextPressureCompactionTime: number;
  /** Consecutive non-aborted compaction failures (reset by a successful compaction). */
  consecutiveCompactionFailures: number;
  /** True once the fallback has engaged; cleared when a compaction finally succeeds. */
  compactionFallbackArmed: boolean;
  /** Fallback compactions attempted this session (bounded by config). */
  compactionFallbackAttempts: number;
  /** Re-entrancy guard: true while the fallback is producing a summary. */
  compactionFallbackActive: boolean;
  /** Whether the attempt-cap message has already been shown. */
  compactionFallbackExhausted: boolean;
  /** True while the agent_settled overflow retry's compact is in flight. */
  overflowRetryInFlight: boolean;
  /** Set when the cap/cooldown blocks recovery; cleared by a successful compact. */
  overflowRetryBlocked: boolean;
  /**
   * A turn ended on a context-overflow error and nothing has resumed it yet.
   *
   * The host's overflow recovery compacts and retries ONCE per session. When that
   * one attempt is spent — or when the compaction succeeds but the retry never
   * produces a turn — the session goes idle with the interrupted work still
   * unfinished, and the only thing that ever moved it again was a human typing
   * ".". Observed in this session: three consecutive overflow failures, each
   * followed by a compaction and then nothing until the user typed ".".
   *
   * Cleared by a successful turn (real progress) or by injecting the resume.
   */
  overflowResumePending: boolean;
  /** Resume nudges injected after an overflow. Bounded, so a stuck context cannot loop. */
  overflowResumesInjected: number;
  /** Number of tool calls in the last agent run (used to detect simple Q&A vs complex task). */
  lastRunToolCallCount: number;
  /** Tool calls since the last genuine user message (task boundary). */
  taskToolCallCount: number;
  /** Total tool calls across the entire session (for complexity heuristics). */
  sessionTotalToolCalls: number;
  /**
   * Commit HEAD was at when this session started. Diffing it against HEAD at
   * completion covers work the agent already committed (an agent may commit as
   * it goes, so the working tree is often clean exactly when it is time to verify).
   */
  completenessBaseline: string | null;
  /** Wall-clock session start, for the non-git mtime fallback. */
  sessionStartMs: number;
  /** Current active task ID for spec-memory. */
  currentTaskId?: string;
  /** Path to current task file. */
  currentTaskPath?: string;
  /** Title of current task (first spec's context). */
  currentTaskTitle?: string;
  /**
   * One-shot ceiling override (seconds) for the NEXT tool call only, set by
   * the set_next_tool_timeout tool. Consumed (reset to undefined) the moment
   * a tool_call event is handled, whether or not that tool is timeout-capable.
   */
  nextToolTimeoutCeilingSeconds?: number;
}

// ---------------------------------------------------------------------------
// Premature-stop detection heuristics
//
// These detect when the model returned stopReason "stop" but the text content
// ends in a way that strongly suggests the response was cut short — typically
// a provider-side issue where the model stopped generating for no clear reason.
// ---------------------------------------------------------------------------

/** Patterns that indicate the text ends in the middle of a sentence/thought. */
const INCOMPLETE_END_PATTERNS: RegExp[] = [
  // Ends with a hanging colon (about to list/explain/do something)
  /:\s*$/,
  // Ends with a comma (mid-list or mid-clause)
  /,\s*$/,
  // Ends with a dash or ellipsis (trailing off)
  /[-–—…]\s*$/,
  // Ends with a hanging conjunction or preposition
  /(and|but|or|because|so|then|if|when|while|although|since|unless|until|after|before|like|such as|for example|e\.g\.|i\.e\.|namely|specifically|including|particularly)\s*$/i,
  // Ends with an incomplete sentence: lowercase letter (sentence cut off)
  /[a-z]\s*$/,
  // Ends with an incomplete code block opener
  /```\s*$/,
  // Ends with an unclosed inline code backtick
  /`[^`]*$/,
  // Ends with an unclosed bracket
  /[\(\[\{]\s*$/,
  // Ends with a hanging quote
  /[""'']\s*$/,
  // Ends with a hanging HTML/XML tag opener
  /<[a-zA-Z][^>]*$/,
  // Ends with a hanging markdown link/image syntax
  /\[[^\]]*$/,
  /!\[[^\]]*$/,
];

/** Patterns that indicate a conclusive, complete ending. */
const CONCLUSIVE_END_PATTERNS: RegExp[] = [
  // Ends with sentence-ending punctuation followed by optional whitespace
  /[.!?]\s*$/,
  // Ends with a closing code block
  /```\s*$/,
  // Ends with a closing bracket (balanced)
  /[\)\]\}]\s*$/,
];

/** Maximum length of trailing text to check for incomplete patterns. */
const TRAILING_CHECK_LENGTH = 120;

function getLastTextBlock(
  content: AssistantMessage["content"],
): string | undefined {
  for (let i = content.length - 1; i >= 0; i--) {
    const block = content[i];
    if (block.type === "text" && block.text.trim().length > 0) {
      return block.text;
    }
  }
  return undefined;
}

function hasToolCalls(content: AssistantMessage["content"]): boolean {
  return content.some((b) => b.type === "toolCall");
}

/**
 * Count tool calls in an assistant message.
 */
function countToolCalls(content: AssistantMessage["content"]): number {
  return content.filter((b) => b.type === "toolCall").length;
}

/**
 * Detect whether the text ends in a way that suggests the response was
 * cut short prematurely.
 */
function isPrematureStop(
  assistant: AssistantMessage,
): boolean {
  // Only applies to stopReason "stop" — length/error/aborted are handled elsewhere.
  if (assistant.stopReason !== "stop") return false;

  // If there are tool calls, the model intentionally handed off to tools.
  // This is a normal stop, not premature.
  if (hasToolCalls(assistant.content)) return false;

  // If the response has no text content, nothing to check.
  const text = getLastTextBlock(assistant.content);
  if (!text) return false;

  const trimmed = text.trimEnd();

  // Check for conclusive endings first — if it ends with ".", "!", "?" or
  // a closing code block, it's likely complete.
  for (const pattern of CONCLUSIVE_END_PATTERNS) {
    if (pattern.test(trimmed)) return false;
  }

  // Check the trailing portion for incomplete patterns.
  const trailing = trimmed.slice(-TRAILING_CHECK_LENGTH);

  for (const pattern of INCOMPLETE_END_PATTERNS) {
    if (pattern.test(trailing)) return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type AssistantMessage = Extract<
  AgentEndEvent["messages"][number],
  { role: "assistant" }
>;

/** Any message as it appears in the LLM context list. */
type AgentMessage = AgentEndEvent["messages"][number];

/**
 * Is this one of our own continuations describing an interruption that is over?
 *
 * Two ways to be stale:
 *   1. queued by an earlier process (different run id) — it was already
 *      delivered and acted on before this session was resumed;
 *   2. queued by this process in a superseded epoch — a later turn succeeded,
 *      so the outage it describes has ended.
 *
 * Conservative by construction — anything not unambiguously a stale
 * pi-vigilant continuation is kept:
 *   - only `role: "custom"` messages are considered;
 *   - only our five `auto-continue-*` customTypes, so other extensions' custom
 *     messages are never touched;
 *   - only messages carrying a numeric `epoch`, so continuations written by
 *     versions before epoch stamping are never retroactively dropped.
 */
function isStaleContinuation(
  message: AgentMessage,
  currentEpoch: number,
): boolean {
  if (message.role !== "custom") return false;
  if (!CONTINUATION_CUSTOM_TYPES.has(message.customType)) return false;

  const details = message.details as
    | { epoch?: unknown; runId?: unknown }
    | undefined;

  const epoch = details?.epoch;
  if (typeof epoch !== "number" || !Number.isFinite(epoch)) return false;

  if (details?.runId !== RUN_ID) return true; // inherited from a previous run
  return epoch < currentEpoch;
}

function lastAssistantMessage(
  messages: AgentEndEvent["messages"],
): AssistantMessage | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "assistant") return m as AssistantMessage;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI): void {
  const config = loadConfig();
  const state: ContinuationState = {
    lengthQueued: false,
    compactionQueued: false,
    prematureQueued: false,
    lastResponseConclusive: true,
    lastVerificationTime: 0,
    continuationSinceLastVerification: false,
    epoch: 0,
    consecutiveFailures: 0,
    failureContinuationsQueued: 0,
    hostRetryExhaustionNotified: false,
    lengthContinuationsQueued: 0,
    starvedLengthStreak: 0,
    contextPressureCompactionsQueued: 0,
    lastContextPressureCompactionTime: 0,
    consecutiveCompactionFailures: 0,
    compactionFallbackArmed: false,
    compactionFallbackAttempts: 0,
    compactionFallbackActive: false,
    compactionFallbackExhausted: false,
    overflowRetryInFlight: false,
    overflowRetryBlocked: false,
    overflowResumePending: false,
    overflowResumesInjected: 0,
    lastRunToolCallCount: 0,
    taskToolCallCount: 0,
    sessionTotalToolCalls: 0,
    completenessBaseline: null,
    sessionStartMs: Date.now(),
    currentTaskId: undefined,
    currentTaskPath: undefined,
    currentTaskTitle: undefined,
  };

  // ======================================================================
  // LOOP GUARDIAN
  //
  // Detects an agent stuck in an endless loop — identical repeated tool calls,
  // cyclic tool-call sequences ("returns from its tail to its head"), or an
  // analysis stall — and steers it out with a real user-role message, the same
  // mechanism as the user typing "YOU ARE LOOPING ENDLESSLY! STOP THAT AND
  // START IMPLEMENTING IMMEDIATELY". Escalates: steer 1 → steer 2 → one
  // operator notification. Never blocks.
  // ======================================================================

  const loopGuardian = new LoopGuardian({
    config: {
      repeatThreshold: config.loopRepeatThreshold,
      cycleRepeats: config.loopCycleRepeats,
      maxCycleLength: config.loopMaxCycleLength,
      windowSize: config.loopWindowSize,
      stallCalls: config.loopStallCalls,
      stallRepeatRatio: config.loopStallRepeatRatio,
      steerMax: config.loopSteerMax,
      cooldownMs: config.loopCooldownMs,
    },
  });

  // toolCallId → args, for correlating tool_execution_end with its start.
  const loopToolArgs = new Map<string, unknown>();

  pi.on(
    "tool_execution_start",
    (event: { toolCallId: string; args: unknown }) => {
      loopToolArgs.set(event.toolCallId, event.args);
    },
  );

  pi.on(
    "tool_execution_end",
    (
      event: {
        toolCallId: string;
        toolName: string;
        result: unknown;
        isError: boolean;
      },
      ctx: ExtensionContext,
    ) => {
      if (!config.loopGuardian) return;
      const args = loopToolArgs.get(event.toolCallId) ?? {};
      loopToolArgs.delete(event.toolCallId);
      const action = loopGuardian.recordToolCall(
        event.toolName,
        args,
        event.result,
        event.isError,
      );
      if (!action) return;
      if (action.action === "steer") {
        try {
          pi.sendUserMessage(action.message, { deliverAs: "steer" });
        } catch {
          // Agent may be in a state that rejects messages
        }
      } else {
        ctx.ui.notify(action.message, "warning");
      }
    },
  );

  // A genuine user message starts a new episode; extension-sourced input
  // (auto-continue, our own steer) must not.
  pi.on("input", (event: { source: string }) => {
    if (event.source === "extension") return;
    loopGuardian.reset();
  });

  // A model change or a compaction changes the context: re-derivation is
  // recovery, not a loop.
  pi.on("model_select", () => loopGuardian.reset());
  pi.on("session_compact", () => {
    loopGuardian.reset();
    // A compaction succeeded: the context is fresh again, so the cap/cooldown
    // block on further overflow recovery no longer applies.
    state.overflowRetryBlocked = false;
  });

  // ======================================================================
  // TOOL-CALL TIMEOUT ENFORCEMENT
  //
  // A tool call must never be allowed to hang for hours. Shell tools (bash,
  // powershell) accept an optional `timeout` in seconds; when the agent omits
  // it we inject the ceiling so the host's own timeout/process-tree-kill
  // mechanism enforces it, and when the agent sets a timeout above the
  // ceiling we clamp it down. The one-shot TTL tool (set_next_tool_timeout)
  // lets the agent raise the ceiling for exactly one shell call that
  // legitimately needs longer.
  // ======================================================================

  pi.on(
    "tool_call",
    (
      event: {
        toolName: string;
        input: Record<string, unknown>;
      },
      ctx: ExtensionContext,
    ) => {
      if (!config.toolTimeoutEnforcement) return;
      if (!TIMEOUT_CAPABLE_TOOLS.has(event.toolName)) return;

      // One-shot: the TTL override applies to the next shell call only.
      const ceiling =
        state.nextToolTimeoutCeilingSeconds ??
        config.toolTimeoutCeilingSeconds;
      state.nextToolTimeoutCeilingSeconds = undefined;
      if (!(ceiling > 0)) return;

      const input = event.input as { command: string; timeout?: unknown };
      const current = input.timeout;
      if (
        typeof current !== "number" ||
        !Number.isFinite(current) ||
        current <= 0
      ) {
        // No usable timeout: apply the implicit maximum.
        input.timeout = ceiling;
      } else if (current > ceiling) {
        // Explicit timeout above the ceiling: clamp it down.
        input.timeout = ceiling;
        try {
          ctx.ui?.notify?.(
            `Tool call "${event.toolName}" requested a ${current}s timeout; ` +
              `clamped to the ${ceiling}s ceiling. Use set_next_tool_timeout ` +
              `to raise it for one call.`,
            "warning",
          );
        } catch {
          // Notification is best-effort (e.g. no UI in print mode).
        }
      }
    },
  );

  // ── set_next_tool_timeout ────────────────────────────────────────────
  pi.registerTool({
    name: "set_next_tool_timeout",
    label: "Set Next Tool Timeout",
    description:
      "Raise the timeout ceiling for the NEXT shell tool call (bash/powershell) only. " +
      "By default every tool call is capped at 1800s (30 min): a call without its own " +
      "timeout gets 1800s injected, and a call with a longer timeout is clamped down. " +
      "Call this immediately before a shell command that legitimately needs longer than " +
      "30 minutes; the raised ceiling applies to exactly the next shell call and then " +
      "reverts to the default. The override is one-shot and non-persistent (max 86400s).",
    promptSnippet: "Raise the next shell call's timeout ceiling above 30 min (one-shot)",
    promptGuidelines: [
      "Use set_next_tool_timeout only when a shell command genuinely needs more than 30 minutes (e.g. a long build, a big download). Call it immediately before the bash call it applies to.",
      "The override is one-shot: it applies to the very next bash/powershell call and then reverts to the 1800s default. Do not call it for ordinary commands.",
    ],
    parameters: Type.Object({
      seconds: Type.Number({
        description:
          "Timeout ceiling in seconds for the next shell call (e.g. 3600 for 1 hour). Must be positive and at most 86400 (24h).",
      }),
    }),
    async execute(
      _toolCallId: string,
      params: { seconds: number },
      _signal: AbortSignal,
      // The host's own callback type: `onUpdate` IS the callback
      // ((partialResult: AgentToolResult<T>) => void), not a function taking an
      // update object. None of these tools stream partial results, so it is
      // unused — but the signature has to match or the tool is not assignable.
      _onUpdate: AgentToolUpdateCallback | undefined,
      _ctx: ExtensionContext,
    ) {
      if (
        typeof params.seconds !== "number" ||
        !Number.isFinite(params.seconds) ||
        params.seconds <= 0
      ) {
        return {
          content: [
            {
              type: "text",
              text: `Invalid seconds: ${String(params.seconds)}. Must be a positive finite number.`,
            },
          ],
          details: {},
        };
      }
      const clamped = Math.min(
        Math.floor(params.seconds),
        TOOL_TIMEOUT_TTL_MAX_SECONDS,
      );
      state.nextToolTimeoutCeilingSeconds = clamped;
      return {
        content: [
          {
            type: "text",
            text:
              `The next shell tool call (bash/powershell) will use a ${clamped}s timeout ceiling ` +
              `(one-shot; reverts to the ${config.toolTimeoutCeilingSeconds}s default after it).`,
          },
        ],
        details: {},
      };
    },
  });

  // ======================================================================
  // FEEDBACK MEMORY TOOLS
  // ======================================================================

  // ── capture_feedback ─────────────────────────────────────────────────
  pi.registerTool({
    name: "capture_feedback",
    label: "Capture Feedback",
    description:
      "Document user criticism or feedback about your behavior as an agent. " +
      "Call this when the user corrects a mistake, points out an omission, " +
      "complains about a recurring pattern ('you always...', 'you keep...'), " +
      "or gives you a specific instruction about how to work more effectively. " +
      "Do NOT call this for casual conversation, task instructions, or praise. " +
      "Do NOT call this for meta-questions about the feedback system itself " +
      "(e.g. 'should this have been captured?'). " +
      "Do NOT call this for feedback about your behavior from a different project or session.",
    promptSnippet: "Document user criticism as a feedback item (project or global scope)",
    promptGuidelines: [
      "Use capture_feedback when the user criticizes your behavior, especially if they say 'you always' or 'you keep' — document it immediately before responding.",
      "Scope as 'project' if feedback is specific to this project's conventions or domain. Scope as 'global' ONLY if it applies to all your work universally across ALL projects.",
      "Default to 'project' scope. Only use 'global' for truly universal behavior patterns that apply regardless of project.",
      "Do NOT capture feedback about your behavior from other projects or sessions — only the current one.",
    ],
    parameters: Type.Object({
      scope: StringEnum(["project", "global"] as const, {
        description:
          "'project' if feedback is specific to this project, 'global' if it applies to all your work",
      }),
      category: StringEnum(
        [
          "diligence",
          "thoroughness",
          "testing",
          "communication",
          "code-quality",
          "verification",
          "completeness",
          "other",
        ] as const,
        { description: "Category of the feedback" },
      ),
      specific_behavior: Type.String({
        description:
          "Exactly what you did wrong — be specific, not vague. E.g. 'Stopped after first working solution without considering edge cases'",
      }),
      expected_behavior: Type.String({
        description:
          "What you should do instead. E.g. 'After implementing, enumerate edge cases, test with sample inputs, consider alternatives'",
      }),
      user_quote: Type.Optional(
        Type.String({
          description:
            "Quote or paraphrase what the user said (helps with context)",
        }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        scope: "project" | "global";
        category: string;
        specific_behavior: string;
        expected_behavior: string;
        user_quote?: string;
      },
      _signal: AbortSignal,
      // The host's own callback type: `onUpdate` IS the callback
      // ((partialResult: AgentToolResult<T>) => void), not a function taking an
      // update object. None of these tools stream partial results, so it is
      // unused — but the signature has to match or the tool is not assignable.
      _onUpdate: AgentToolUpdateCallback | undefined,
      _ctx: ExtensionContext,
    ) {
      const timestamp = new Date().toISOString();
      const targetFile =
        params.scope === "global" ? getGlobalFile() : getProjectFile();

      // Auto-resolve any existing unresolved item in the same category
      // (newer feedback supersedes older, contradictory feedback)
      const resolvedId = autoResolveContradictory(
        targetFile,
        params.category,
        timestamp,
      );

      const item: FeedbackItem = {
        id: generateId(),
        timestamp,
        scope: params.scope,
        project:
          params.scope === "project" ? projectKey() : undefined,
        category: params.category,
        specific_behavior: params.specific_behavior,
        expected_behavior: params.expected_behavior,
        user_quote: params.user_quote ?? "",
        resolved: false,
        resolved_at: null,
      };

      const existing = loadItems(targetFile);
      existing.push(item);
      saveItems(targetFile, existing);

      const resultLines: string[] = [
        `Feedback captured: ${item.id}`,
        `  Scope: ${params.scope}`,
        `  Category: ${params.category}`,
        `  Behavior: ${params.specific_behavior}`,
      ];
      if (params.user_quote) {
        resultLines.push(`  User: "${params.user_quote}"`);
      }
      if (resolvedId) {
        resultLines.push(
          `  Note: Superseded previous feedback item ${resolvedId} (same category, newer feedback wins)`,
        );
      }

      return {
        content: [
          {
            type: "text" as const,
            text: resultLines.join("\n"),
          },
        ],
        details: { item, superseded: resolvedId },
      };
    },
  });

  // ── resolve_feedback ─────────────────────────────────────────────────
  pi.registerTool({
    name: "resolve_feedback",
    label: "Resolve Feedback",
    description:
      "Mark a feedback item as resolved. Call this when you've consistently " +
      "demonstrated improved behavior and the user confirms the issue is addressed, " +
      "or when a feedback item is no longer relevant.",
    promptSnippet: "Mark a feedback item as resolved",
    parameters: Type.Object({
      id: Type.String({
        description: "The ID of the feedback item to resolve (e.g. 'fb-1234567890-12345')",
      }),
    }),
    async execute(
      _toolCallId: string,
      params: { id: string },
      _signal: AbortSignal,
      // The host's own callback type: `onUpdate` IS the callback
      // ((partialResult: AgentToolResult<T>) => void), not a function taking an
      // update object. None of these tools stream partial results, so it is
      // unused — but the signature has to match or the tool is not assignable.
      _onUpdate: AgentToolUpdateCallback | undefined,
      _ctx: ExtensionContext,
    ) {
      const timestamp = new Date().toISOString();
      const searchFiles = [getGlobalFile(), getProjectFile()];
      let found = false;

      for (const filePath of searchFiles) {
        const items = loadItems(filePath);
        const idx = items.findIndex((item) => item.id === params.id);
        if (idx !== -1) {
          items[idx].resolved = true;
          items[idx].resolved_at = timestamp;
          saveItems(filePath, items);
          found = true;
          break;
        }
      }

      if (!found) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Feedback item '${params.id}' not found.`,
            },
          ],
          isError: true,
          details: {},
        };
      }

      return {
        content: [
          {
            type: "text" as const,
            text: `Feedback ${params.id} resolved.`,
          },
        ],
        details: { resolved: true, id: params.id },
      };
    },
  });

  // ── get_feedback_checkpoints ─────────────────────────────────────────
  pi.registerTool({
    name: "get_feedback_checkpoints",
    label: "Get Feedback Checkpoints",
    description:
      "Retrieve all unresolved user criticism/feedback items (project-level and global) " +
      "formatted as a compiled checklist. Items are grouped by category and only the " +
      "most recent item per category is shown (newer feedback supersedes older). " +
      "Use this before finishing work to check if past user feedback applies. " +
      "Also called automatically by auto-continue during final verification.",
    promptSnippet: "Retrieve unresolved feedback checkpoints from past user criticism",
    promptGuidelines: [
      "Use get_feedback_checkpoints before declaring work complete to check if past user feedback applies.",
    ],
    parameters: Type.Object({}),
    async execute(
      _toolCallId: string,
      _params: Record<string, unknown>,
      _signal: AbortSignal,
      // The host's own callback type: `onUpdate` IS the callback
      // ((partialResult: AgentToolResult<T>) => void), not a function taking an
      // update object. None of these tools stream partial results, so it is
      // unused — but the signature has to match or the tool is not assignable.
      _onUpdate: AgentToolUpdateCallback | undefined,
      _ctx: ExtensionContext,
    ) {
      const checkpoints = getFeedbackCheckpoints();
      if (!checkpoints) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No unresolved feedback items found. ✓",
            },
          ],
          details: { items: [] },
        };
      }
      return {
        content: [{ type: "text" as const, text: checkpoints }],
        details: { items: "checklist" },
      };
    },
  });

  // ── /clear-feedback command (user-only) ──────────────────────────────
  pi.registerCommand("clear-feedback", {
    description: "Clear all feedback memory items (project-level and global). User-only command.",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const globalFile = getGlobalFile();
      const projectFile = getProjectFile();

      const confirmed = await ctx.ui.confirm(
        "Clear Feedback",
        "This will delete ALL feedback items (project-level and global). Are you sure?",
      );
      if (!confirmed) {
        ctx.ui.notify("Clear cancelled.", "info");
        return;
      }

      saveItems(globalFile, []);
      saveItems(projectFile, []);
      ctx.ui.notify("All feedback memory cleared.", "info");
    },
  });

  // ======================================================================
  // SPEC-MEMORY TOOLS
  // ======================================================================

  // ── capture_spec ─────────────────────────────────────────────────────
  pi.registerTool({
    name: "capture_spec",
    label: "Capture Specification",
    description:
      "Document a hard specification (requirement, constraint, acceptance criterion, format, deliverable) " +
      "that the user explicitly states. Use this for deliverable/constraint requirements — " +
      "behavior criticism stays in capture_feedback. " +
      "Do NOT capture: behavior criticism ('you keep...'), context/background, vague preferences, " +
      "casual conversation, praise, meta-questions, or task instructions themselves. " +
      "Litmus test: 'Will the user check the deliverable against this? Can I objectively verify it?' — if yes to both, CAPTURE.",
    promptSnippet: "Capture a hard specification (requirement/constraint) the user stated",
    promptGuidelines: [
      "Capture immediately when a hard requirement/constraint is stated — before responding.",
      "Use area to categorize: functionality, security, testing, constraints, format, documentation, etc.",
      "Default priority is 'must' — use 'should' only if user says it's important but not blocking.",
      "Use parentId to decompose broad specs into sub-specs.",
      "Use supersedes when the user changes a requirement (mark old spec as obsolete).",
      "Be specific and checkable: 'API must return 401' is good; 'make it secure' is bad.",
      "EXTERNAL PLANNING DOCS: when a task references or contains external planning documents (IMPROVEMENT-PLAN.md, PLAN.md, requirements docs, delivery logs, ticket lists), ingest every actionable item as its own spec with sourceQuote pointing at the doc + item id. The doc's own ✅/delivered markers are claims, not evidence — each item gets traced and verified like any other spec.",
    ],
    parameters: Type.Object({
      requirement: Type.String({
        description:
          "The hard specification — a checkable requirement, constraint, acceptance criterion, format, or deliverable.",
      }),
      area: StringEnum(SPEC_AREAS, {
        description:
          "Area category: functionality, ui-ux, performance, security, error-handling, testing, " +
          "documentation, compatibility, constraints, format, data, deployment, other.",
      }),
      priority: StringEnum(["must", "should", "nice-to-have"] as const, {
        description:
          "Priority: 'must' (user checks it/blocker), 'should' (important but not blocking), " +
          "'nice-to-have' (optional). Default is 'must'.",
      }),
      parentId: Type.Optional(
        Type.String({
          description:
            "Parent spec ID if this is a sub-spec (decomposes a broad requirement into concrete checks).",
        }),
      ),
      sourceQuote: Type.Optional(
        Type.String({
          description:
            "Quote or paraphrase what the user said (helps with context and verification).",
        }),
      ),
      supersedes: Type.Optional(
        Type.Array(
          Type.String({
            description:
              "Array of spec IDs this replaces (when the user changes a requirement).",
          }),
        ),
      ),
      trace: Type.Optional(
        Type.Object({
          outcome: Type.String({
            description:
              "Operator-facing observable outcome this spec delivers (e.g. \"ingested report has an agent_title on the card\").",
          }),
          codePath: Type.String({
            description:
              "Concrete code path that delivers it (e.g. \"ingest → analyze() → persist → render\").",
          }),
          testFile: Type.Optional(
            Type.String({
              description:
                "Test file that asserts the outcome (required for feature/behavior specs).",
            }),
          ),
          assertion: Type.Optional(
            Type.String({
              description: "Assertion string that must appear in testFile.",
            }),
          ),
        }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        requirement: string;
        area: string;
        priority: "must" | "should" | "nice-to-have";
        parentId?: string;
        sourceQuote?: string;
        supersedes?: string[];
        trace?: Trace;
      },
      _signal: AbortSignal,
      // The host's own callback type: `onUpdate` IS the callback
      // ((partialResult: AgentToolResult<T>) => void), not a function taking an
      // update object. None of these tools stream partial results, so it is
      // unused — but the signature has to match or the tool is not assignable.
      _onUpdate: AgentToolUpdateCallback | undefined,
      _ctx: ExtensionContext,
    ) {
      const timestamp = new Date().toISOString();
      const currentFile = getCurrentTaskFile();

      // Load or create current task
      let task = loadSpecTask(currentFile);
      if (!task) {
        task = {
          taskId: generateTaskId(),
          title: params.requirement,
          startedAt: timestamp,
          verificationSentAt: undefined,
          areas: {},
        };
      }

      // Dedup guard: check for near-identical specs in the same area
      const specId = generateSpecId();
      const areaSpecs = task.areas[params.area] || [];
      for (const existing of areaSpecs) {
        if (
          existing.status !== "obsolete" &&
          specsOverlap(existing.requirement, params.requirement)
        ) {
          return {
            content: [
              {
                type: "text" as const,
                text: `Spec already exists (near-duplicate in ${params.area}): ${existing.id}` +
                  `\n  Requirement: ${existing.requirement}\n  Status: ${existing.status}\n  Priority: ${existing.priority}\n  Evidence: ${existing.evidence || "none"}`,
              },
            ],
            details: { duplicate: true, existingSpecId: existing.id },
          };
        }
      }

      // Handle supersedes: mark old specs as obsolete
      let supersededIds: string[] = [];
      if (params.supersedes && params.supersedes.length > 0) {
        for (const oldId of params.supersedes) {
          const areaSpecs = task.areas[params.area] || [];
          const idx = areaSpecs.findIndex((s) => s.id === oldId);
          if (idx !== -1) {
            areaSpecs[idx] = {
              ...areaSpecs[idx],
              status: "obsolete",
              supersededBy: specId,
            } as SpecItem;
            supersededIds.push(oldId);
          }
        }
      }

      // Create new spec
      const spec: SpecItem = {
        id: specId,
        requirement: params.requirement,
        area: params.area,
        priority: params.priority,
        status: "open",
        parentId: params.parentId,
        sourceQuote: params.sourceQuote || "",
        supersedes: params.supersedes,
        evidence: undefined,
        verifiedAt: undefined,
        trace: params.trace,
      };

      // Add to area
      if (!task.areas[params.area]) {
        task.areas[params.area] = [];
      }
      task.areas[params.area].push(spec);

      // Save task
      saveSpecTask(currentFile, task);

      // Track in state so rotation and injection use the right task
      state.currentTaskId = task.taskId;
      state.currentTaskPath = currentFile;
      state.currentTaskTitle = task.title;

      const resultLines: string[] = [
        `Spec captured: ${specId}`,
        `  Task: ${task.taskId} (${task.title})`,
        `  Area: ${params.area}`,
        `  Priority: ${params.priority}`,
        `  Requirement: ${params.requirement}`,
      ];
      if (params.sourceQuote) {
        resultLines.push(`  Source: "${params.sourceQuote}"`);
      }
      if (supersededIds.length > 0) {
        resultLines.push(`  Note: Superseded ${supersededIds.join(", ")}`);
      }
      resultLines.push(`  Per-area counts: ${Object.keys(task.areas).map((a) => `${a}: ${task.areas[a].length}`).join(", ")}`);

      return {
        content: [
          {
            type: "text" as const,
            text: resultLines.join("\n"),
          },
        ],
        details: { spec, task, superseded: supersededIds },
      };
    },
  });

  // ── get_task_specs ───────────────────────────────────────────────────
  pi.registerTool({
    name: "get_task_specs",
    label: "Get Task Specifications",
    description:
      "Retrieve all specifications for the current task as a hierarchical tree. " +
      "Call this mid-task for awareness, after compaction for spec recap, and " +
      "before declaring work complete to verify each spec against the deliverable.",
    promptSnippet: "Retrieve all specs for the current task",
    promptGuidelines: [
      "Call get_task_specs before declaring work complete to verify each spec.",
      "After compaction, call get_task_specs to get the spec recap for continuation.",
    ],
    parameters: Type.Object({}),
    async execute(
      _toolCallId: string,
      _params: Record<string, unknown>,
      _signal: AbortSignal,
      // The host's own callback type: `onUpdate` IS the callback
      // ((partialResult: AgentToolResult<T>) => void), not a function taking an
      // update object. None of these tools stream partial results, so it is
      // unused — but the signature has to match or the tool is not assignable.
      _onUpdate: AgentToolUpdateCallback | undefined,
      _ctx: ExtensionContext,
    ) {
      const currentFile = getCurrentTaskFile();
      const task = loadSpecTask(currentFile);

      if (!task || Object.keys(task.areas).length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No active task or no specifications found yet. Call capture_spec to add requirements.",
            },
          ],
          details: { task: null },
        };
      }

      const tree = formatSpecTree(task);
      return {
        content: [{ type: "text" as const, text: tree }],
        details: { task },
      };
    },
  });

  // ── update_spec_status ───────────────────────────────────────────────
  pi.registerTool({
    name: "update_spec_status",
    label: "Update Specification Status",
    description:
      "Mark a specification as met/not-met with concrete evidence. " +
      "Terminal statuses (met/not-met) are rejected without evidence; 'obsolete' is rejected " +
      "without a reason naming what supersedes the spec. " +
      "If a spec cannot be objectively verified, use status 'partial' with a note explaining why " +
      "and ask the user — never self-certify unverifiable specs.",
    promptSnippet: "Mark a spec as met/not-met with evidence",
    parameters: Type.Object({
      id: Type.String({
        description: "The spec ID to update (e.g., 'spc-1752-48391')",
      }),
      status: StringEnum(["met", "not-met", "partial", "in-progress", "obsolete"] as const, {
        description:
          "Status: 'met' (verified and passes), 'not-met' (verified and fails), " +
          "'partial' (unverifiable — needs user confirmation), 'in-progress' (working on it), " +
          "'obsolete' (superseded by a new requirement; requires 'reason').",
      }),
      evidence: Type.Optional(
        Type.String({
          description:
            "Concrete evidence for terminal statuses (met/not-met): test output, build result, code inspection. " +
            "Required for met/not-met — the update is rejected if it is missing or blank. " +
            "Say what you actually checked, not that it is done. For partial, explain why it's unverifiable.",
        }),
      ),
      note: Type.Optional(
        Type.String({
          description:
            "Optional note (e.g., 'needs user confirmation for unverifiable spec')",
        }),
      ),
      reason: Type.Optional(
        Type.String({
          description:
            "Required for status 'obsolete': the requirement that supersedes this spec, or the user " +
            "decision that retires it. An obsolete with no reason is a silent scope reduction.",
        }),
      ),
      trace: Type.Optional(
        Type.Object({
          outcome: Type.String({
            description:
              "Operator-facing observable outcome this spec delivers (e.g. \"ingested report has an agent_title on the card\").",
          }),
          codePath: Type.String({
            description:
              "Concrete code path that delivers it (e.g. \"ingest → analyze() → persist → render\").",
          }),
          testFile: Type.Optional(
            Type.String({
              description:
                "Test file that asserts the outcome (required for feature/behavior specs).",
            }),
          ),
          assertion: Type.Optional(
            Type.String({
              description: "Assertion string that must appear in testFile.",
            }),
          ),
        }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: {
        id: string;
        status: "met" | "not-met" | "partial" | "in-progress" | "obsolete";
        evidence?: string;
        note?: string;
        reason?: string;
        trace?: Trace;
      },
      _signal: AbortSignal,
      // The host's own callback type: `onUpdate` IS the callback
      // ((partialResult: AgentToolResult<T>) => void), not a function taking an
      // update object. None of these tools stream partial results, so it is
      // unused — but the signature has to match or the tool is not assignable.
      _onUpdate: AgentToolUpdateCallback | undefined,
      _ctx: ExtensionContext,
    ) {
      const currentFile = getCurrentTaskFile();
      const task = loadSpecTask(currentFile);

      if (!task) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Spec '${params.id}' not found. No active task or invalid spec ID.`,
            },
          ],
          isError: true,
          details: {},
        };
      }

      // ── Status integrity ───────────────────────────────────────────────
      // The settle-time gate keys off these statuses, so leaving "open" has to
      // cost something. Without this, marking every spec "met" with no evidence
      // — or "obsolete" with no reason — clears the gate just as cleanly as
      // real verification does, and nothing downstream can tell them apart.
      const blank = (v?: string) => !v || v.trim().length === 0;
      if (
        (params.status === "met" || params.status === "not-met") &&
        blank(params.evidence)
      ) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Spec '${params.id}' not updated: status "${params.status}" requires evidence.\n` +
                "Name what you actually checked — the command you ran and what it printed, a test " +
                "or build result, or the file and behaviour you inspected. \"Done\" and \"verified\" " +
                "are statuses, not evidence.\n" +
                "If you cannot verify it objectively, use status 'partial' with a note and ask the " +
                "user; if a new requirement replaces this one, use 'obsolete' with a reason.",
            },
          ],
          isError: true,
          details: {},
        };
      }
      if (params.status === "obsolete" && blank(params.reason)) {
        return {
          content: [
            {
              type: "text" as const,
              text:
                `Spec '${params.id}' not updated: marking a spec "obsolete" requires a reason.\n` +
                "Name the requirement that supersedes it, or the user decision that retires it. " +
                "An unattributed obsolete moves a MUST spec out of the completion gate with no " +
                "trace of who decided that. If the requirement still stands, leave it open.",
            },
          ],
          isError: true,
          details: {},
        };
      }

      let found = false;
      let oldStatus = "unknown";
      let updatedSpec: SpecItem | undefined;
      for (const [, specs] of Object.entries(task.areas)) {
        const idx = specs.findIndex((s) => s.id === params.id);
        if (idx !== -1) {
          const spec = specs[idx];
          // Prevent changing an already-obsolete spec
          if (spec.status === "obsolete") {
            return {
              content: [
                {
                  type: "text" as const,
                  text: `Spec '${params.id}' is already obsolete and cannot be changed.`,
                },
              ],
              isError: true,
              details: {},
            };
          }

          oldStatus = spec.status;
          spec.status = params.status;
          if (params.evidence) {
            spec.evidence = params.evidence;
          }
          if (params.reason) {
            spec.reason = params.reason;
          }
          if (params.trace) {
            spec.trace = params.trace;
          }
          spec.verifiedAt = new Date().toISOString();
          found = true;
          updatedSpec = spec;
          break;
        }
      }

      if (!found) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Spec '${params.id}' not found.`,
            },
          ],
          isError: true,
          details: {},
        };
      }

      saveSpecTask(currentFile, task);

      const resultLines: string[] = [
        `Spec '${params.id}' updated:`,
        `  Old status: ${oldStatus}`,
        `  New status: ${params.status}`,
        `  Evidence: ${params.evidence || "none"}`,
      ];
      if (params.reason) {
        resultLines.push(`  Reason: ${params.reason}`);
      }
      if (params.note) {
        resultLines.push(`  Note: ${params.note}`);
      }

      // Count terminal statuses
      let metCount = 0, notMetCount = 0, partialCount = 0;
      for (const areaSpecs of Object.values(task.areas)) {
        for (const spec of areaSpecs) {
          if (spec.status === "met") metCount++;
          else if (spec.status === "not-met") notMetCount++;
          else if (spec.status === "partial") partialCount++;
        }
      }
      resultLines.push(
        `\nVerification summary: ${metCount} met, ${notMetCount} not-met, ${partialCount} partial, ${task.areas["constraints"]?.filter((s) => s.status === "open" || s.status === "in-progress").length || 0} constraints remaining.`,
      );

      // If any MUST spec is not-met or partial, warn
      for (const areaSpecs of Object.values(task.areas)) {
        for (const spec of areaSpecs) {
          if (spec.priority === "must" && (spec.status === "not-met" || spec.status === "partial")) {
            resultLines.push(
              `\n⚠️  CRITICAL: MUST spec '${spec.id}' is ${spec.status}. Continue working until it is met.`,
            );
            break;
          }
        }
      }

      return {
        content: [
          {
            type: "text" as const,
            text: resultLines.join("\n"),
          },
        ],
        details: { task, updatedSpec },
      };
    },
  });

  // ── /clear-specs command (user-only) ─────────────────────────────────
  pi.registerCommand("clear-specs", {
    description:
      "Clear all spec memory for the current task. User-only command. " +
      "Archives the current task to history and starts a fresh task.",
    handler: async (_args: string, ctx: ExtensionCommandContext) => {
      const currentFile = getCurrentTaskFile();

      const task = loadSpecTask(currentFile);
      if (!task) {
        ctx.ui.notify("No active task to clear.", "info");
        return;
      }

      const confirmed = await ctx.ui.confirm(
        "Clear Specs",
        `This will archive task '${task.taskId}' (${task.title}) and start a fresh task. Are you sure?`,
      );
      if (!confirmed) {
        ctx.ui.notify("Clear cancelled.", "info");
        return;
      }

      // Archive current task
      const archivedFile = getArchivedTaskFile(task.taskId);
      saveSpecTask(archivedFile, task);

      // Clear current task file
      const freshTaskId = generateTaskId();
      fs.writeFileSync(currentFile, JSON.stringify({
        taskId: freshTaskId,
        title: "",
        startedAt: new Date().toISOString(),
        verificationSentAt: undefined,
        areas: {},
      }, null, 2), "utf-8");

      // Sync state so rotation/injection use the fresh task
      state.currentTaskId = freshTaskId;
      state.currentTaskPath = currentFile;
      state.currentTaskTitle = "";

      ctx.ui.notify("Specs cleared. New task started.", "info");
    },
  });

  // ======================================================================
  // AUTO-CONTINUE EVENT HANDLERS
  // ======================================================================

  // ── Task boundary detection ──────────────────────────────────────────
  // A genuine user message starts a new task. Reset the task-level tool
  // call counter so the complexity gate reflects the CURRENT task, not
  // the whole session. Extension-injected messages (continuations) do NOT
  // reset the counter — they're part of the same task.
  pi.on("input", (event: { text: string; source: string }, _ctx: ExtensionContext) => {
    if (event.source === "extension") return;

    // §5.4 — a genuine user message is real progress: the length loop gets a
    // fresh budget, matching pi-safe-compact's precedent.
    noteLengthProgress();

    state.taskToolCallCount = 0;

    // A genuine user message starts a NEW task, so the previous task's
    // verification must not suppress this one. Without this reset the
    // 15-minute cooldown is session-wide and only the first task of a
    // session ever gets verified.
    state.lastVerificationTime = 0;
    state.continuationSinceLastVerification = false;

    // ── Spec-memory task rotation ─────────────────────────────────────
    // Rotate to a fresh task if: verification already ran (verificationSentAt set)
    // AND no MUST spec is open/in-progress. User refines after verification → new task.
    // User keeps clarifying mid-task → same task accumulates specs.
    // File-based (not state-based) so it works even on a fresh session where
    // agent_start hasn't populated state yet.
    if (config.specMemoryIntegration) {
      const currentFile = getCurrentTaskFile();
      const task = loadSpecTask(currentFile);
      if (task && task.verificationSentAt) {
        // Check if any MUST spec is still open/in-progress
        let hasOpenMust = false;
        for (const areaSpecs of Object.values(task.areas)) {
          for (const spec of areaSpecs) {
            if (spec.priority === "must" && (spec.status === "open" || spec.status === "in-progress")) {
              hasOpenMust = true;
              break;
            }
          }
        }
        if (!hasOpenMust) {
          // Archive current task and start fresh
          const archivedFile = getArchivedTaskFile(task.taskId);
          saveSpecTask(archivedFile, task);
          state.currentTaskId = generateTaskId();
          state.currentTaskPath = getCurrentTaskFile();
          state.currentTaskTitle = "New task";
          saveSpecTask(state.currentTaskPath, {
            taskId: state.currentTaskId,
            title: "New task",
            startedAt: new Date().toISOString(),
            verificationSentAt: undefined,
            areas: {},
          });
        }
      }
    }
  });

  // Reset guards at the start of each agent run so a later run can
  // enqueue its own continuation.
  pi.on("agent_start", () => {
    // §5.4 — `state.lengthQueued` is no longer cleared unconditionally here.
    // The per-stop guard is re-armed only while the length streak still has
    // budget; once `lengthContinuationsQueued` reaches its limit the guard
    // stays armed, so no further continuation can be queued even if some other
    // path would try. The streak counters themselves are NOT touched here —
    // they are the loop bound and must survive run boundaries.
    if (
      state.lengthContinuationsQueued <
      config.lengthContinuationMaxConsecutive
    ) {
      state.lengthQueued = false;
    }
    state.compactionQueued = false;
    state.prematureQueued = false;
    state.lastRunToolCallCount = 0;
    state.lastResponseConclusive = true;
    // Capture the completeness baseline once: the diff against this commit is
    // what the completion guard scans, so committed work is covered too.
    if (config.completenessGuard && state.completenessBaseline === null) {
      state.completenessBaseline = currentRevision(process.cwd());
    }
    // lastVerificationTime and continuationSinceLastVerification are NOT
    // reset here — they persist across runs within the same session.

    // ── Spec-memory state initialization ─────────────────────────────
    if (config.specMemoryIntegration) {
      const currentFile = getCurrentTaskFile();
      const task = loadSpecTask(currentFile);
      if (task) {
        state.currentTaskId = task.taskId;
        state.currentTaskPath = currentFile;
        state.currentTaskTitle = task.title;
      }
    }
  });

  /**
   * Decide whether pi-vigilant should queue an error continuation for the
   * current agent_end, and whether the host's own retry budget is already
   * exhausted.
   *
   * Returns `queue: false` when the continuation should be skipped, either
   * because Pi's own retry layer is still working on it or because this
   * failure streak has already produced its budget of continuations.
   *
   * `assistant` is undefined when the provider produced no message at all.
   *
   * The host retries retryable errors internally (one `agent_end` per attempt),
   * so `consecutiveFailures` counts attempts, not episodes: the first
   * `hostRetryBudget` failures are the host's, and the next one is the
   * exhaustion signal. `hostExhausted` is true exactly when pi-vigilant is
   * stepping in after the host gave up — the caller then uses the state-aware
   * instruction instead of the generic one.
   */
  function shouldQueueFailureContinuation(
    assistant: AssistantMessage | undefined,
  ): { queue: boolean; hostExhausted: boolean } {
    state.consecutiveFailures++;

    // Layer 1 — leave the first N retryable failures to Pi's retry machinery.
    // Extensions don't receive `willRetry` on agent_end, so the host's budget is
    // mirrored rather than observed: defer while within it, then step in.
    const retryable =
      assistant !== undefined && isRetryableAssistantError(assistant);
    const hostExhausted =
      retryable && state.consecutiveFailures > config.hostRetryBudget;
    const hostMayStillRetry =
      retryable && state.consecutiveFailures <= config.hostRetryBudget;
    if (hostMayStillRetry) return { queue: false, hostExhausted: false };

    // Layer 2 — circuit breaker. Bound the cost of a long outage to a constant.
    if (
      state.failureContinuationsQueued >=
      config.maxConsecutiveFailureContinuations
    ) {
      return { queue: false, hostExhausted };
    }

    state.failureContinuationsQueued++;
    return { queue: true, hostExhausted };
  }

  /**
   * Whether the session context is nearly full, based on the host's context
   * usage estimate.
   *
   * Error messages carry all-zero usage (the request failed before any tokens
   * were counted), so the context-pressure check for the error path must come
   * from the host's estimate rather than `assistant.usage`.
   */
  function contextUsageNearlyFull(ctx: ExtensionContext): boolean {
    const usage = ctx.getContextUsage?.();
    const tokens = usage?.tokens;
    const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow;
    return (
      typeof tokens === "number" &&
      Number.isFinite(tokens) &&
      typeof contextWindow === "number" &&
      Number.isFinite(contextWindow) &&
      contextWindow > 0 &&
      tokens >= contextWindow * config.contextPressureRatio
    );
  }

  /**
   * §5.4 — real progress on the output-length path.
   *
   * Clears the length-loop counters and re-arms `lengthQueued`. Called only for
   * turns that genuinely moved forward (a non-length stop, or a new user
   * message) — never for a length stop, which is exactly the case the loop is
   * made of.
   */
  function noteLengthProgress(): void {
    state.lengthContinuationsQueued = 0;
    state.starvedLengthStreak = 0;
    state.contextPressureCompactionsQueued = 0;
    state.lengthQueued = false;
  }

  /**
   * A failed turn (error stop).
   *
   * The length loop is over, but the context is still exhausted — the
   * context-pressure compaction budget must survive the failure so the error
   * path cannot bypass the cap. Real progress (a successful turn or a new
   * user message) resets it via noteLengthProgress / noteFreshWindow.
   */
  function noteErrorTurn(): void {
    state.lengthContinuationsQueued = 0;
    state.starvedLengthStreak = 0;
    state.lengthQueued = false;
  }

  /**
   * Resume an interrupted turn after a context-overflow compaction succeeded.
   *
   * Used by both the Case 3a compact (agent_end) and the fallback retry compact
   * (session_compact_failed). The continuation is the same auto-continue-error
   * message the old code queued, but only AFTER the context actually fits.
   */
  function queueErrorResumeContinuation(): void {
    try {
      pi.sendMessage(
        {
          customType: "auto-continue-error",
          content: `Your previous response stopped due to an error. Please re-read the user's last message and try again. Do not repeat completed work from earlier turns.`,
          display: false,
          details: {
            kind: "error_continuation",
            epoch: state.epoch,
            runId: RUN_ID,
          },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      // Agent may be in a state that rejects messages
    }
  }

  /**
   * A compaction produced a fresh window.
   *
   * The length budget restarts — the context is small again — but the
   * context-pressure compaction budget deliberately survives: that counter is
   * the one that stops a compact → starve → compact loop (§5.5 step 1a). If a
   * successful compaction reset it, every compaction would re-arm its own cap
   * and the loop would never end. The cooldown likewise survives: it spaces
   * out compaction attempts regardless of what the last one achieved.
   */
  function noteFreshWindow(): void {
    state.lengthContinuationsQueued = 0;
    state.starvedLengthStreak = 0;
    state.lengthQueued = false;
  }

  /**
   * A turn completed without failing. Close out any failure streak: bump the
   * epoch so continuations queued during the outage are recognised as stale,
   * and reset the streak counters.
   */
  function noteSuccessfulTurn(): void {
    if (state.consecutiveFailures > 0) {
      state.epoch++;
    }
    // A turn that produced output is real progress: whatever overflow interrupted
    // the previous one has been resumed, so the watchdog has nothing left to do.
    state.overflowResumePending = false;
    state.consecutiveFailures = 0;
    state.failureContinuationsQueued = 0;
    state.hostRetryExhaustionNotified = false;
  }

  // ── Compaction fallback ───────────────────────────────────────────────
  //
  // Pi's compaction summarizes the whole span it is about to replace in a
  // single request, together with the previous summary. Once that request no
  // longer fits the window it can never succeed, and repeating it changes
  // nothing — the session is stuck with no way forward. This subsystem answers
  // the same `session_before_compact` event with a summary assembled from
  // size-bounded slices, so the request size stops being a function of how much
  // context there is.
  //
  // It stays dormant until compaction has genuinely failed twice in a row,
  // which keeps it out of the way of Pi's own path and of other compaction
  // extensions (pi-safe-compact hooks the same event).

  /** The model used for fallback summarization — the session's unless overridden. */
  function resolveSummarizationModel(ctx: ExtensionContext) {
    const ref = config.compactionFallbackModel;
    if (!ref) return ctx.model;
    const candidates = ctx.modelRegistry?.getAll?.() ?? [];
    return (
      candidates.find((candidate) => `${candidate.provider}/${candidate.id}` === ref) ??
      candidates.find((candidate) => candidate.id === ref) ??
      ctx.model
    );
  }

  /**
   * How many tokens one summarization request may spend on the slice itself.
   *
   * A summary request carries the slice, the previous summary, the prompt
   * scaffolding and up to `0.8 × reserveTokens` of output — all inside the same
   * window. Subtracting those leaves the room the slice may occupy.
   */
  /**
   * The output budget the host asks the provider for when it summarizes:
   * min(80% of the reserve, the model's own cap). It bounds the request on the
   * input side (capacity) and on the output side (how large a slice may be
   * before its summary no longer fits).
   */
  function summarizationMaxOutputTokens(
    model: { maxTokens?: number } | undefined,
    reserveTokens: number,
  ): number {
    return Math.min(
      Math.floor(0.8 * reserveTokens),
      typeof model?.maxTokens === "number" && model.maxTokens > 0
        ? model.maxTokens
        : Number.POSITIVE_INFINITY,
    );
  }

  function summarizationCapacityTokens(
    model: { contextWindow?: number; maxTokens?: number } | undefined,
    reserveTokens: number,
    previousSummaryTokens: number,
  ): number {
    const window = typeof model?.contextWindow === "number" ? model.contextWindow : 0;
    const maxOutput = summarizationMaxOutputTokens(model, reserveTokens);
    if (window <= 0) {
      return Math.max(MIN_COMPACTION_FALLBACK_CHUNK_TOKENS, config.compactionFallbackChunkTokens);
    }
    return Math.max(
      MIN_COMPACTION_FALLBACK_CHUNK_TOKENS,
      window - maxOutput - previousSummaryTokens - COMPACTION_FALLBACK_PROMPT_SLACK_TOKENS,
    );
  }

  /**
   * Chunk size for a span: big enough to keep the call count down, small enough
   * that a slice plus its output still fits the window.
   *
   * The even share matters — with a fixed chunk size a large span would need
   * more slices than the budget allows and could never be covered at all.
   *
   * The output share matters just as much: the summary a slice produces has to
   * fit in `maxOutputTokens`, or the request comes back with stopReason
   * "length" and the summary is incomplete. Without that ceiling the even share
   * grows a slice to tens of thousands of tokens (a large span divided by the
   * chunk budget), which is exactly the request that hits the cap — the failure
   * this fallback exists to survive.
   */
  function planChunkTokens(
    spanTokens: number,
    capacityTokens: number,
    maxOutputTokens: number,
  ): number {
    const evenShare = Math.ceil(
      spanTokens / Math.max(1, config.maxCompactionFallbackChunks),
    );
    const outputShare =
      maxOutputTokens > 0
        ? Math.max(MIN_COMPACTION_FALLBACK_CHUNK_TOKENS, maxOutputTokens)
        : Number.POSITIVE_INFINITY;
    return Math.max(
      MIN_COMPACTION_FALLBACK_CHUNK_TOKENS,
      Math.min(
        capacityTokens,
        outputShare,
        Math.max(config.compactionFallbackChunkTokens, evenShare),
      ),
    );
  }

  /** Split a span into slices of at most `chunkTokens` estimated tokens. */
  function chunkSpan(
    messages: AgentMessage[],
    chunkTokens: number,
  ): Array<{ messages: AgentMessage[]; tokens: number }> {
    const slices: Array<{ messages: AgentMessage[]; tokens: number }> = [];
    let current: AgentMessage[] = [];
    let tokens = 0;
    for (const message of messages) {
      const size = Math.max(1, estimateTokens(message));
      if (current.length > 0 && tokens + size > chunkTokens) {
        slices.push({ messages: current, tokens });
        current = [];
        tokens = 0;
      }
      current.push(message);
      tokens += size;
    }
    if (current.length > 0) slices.push({ messages: current, tokens });
    return slices;
  }

  /** Estimated size of a message list, in tokens. */
  function estimateMessagesTokens(messages: AgentMessage[]): number {
    return messages.reduce(
      (sum, message) => sum + Math.max(1, estimateTokens(message)),
      0,
    );
  }

  /**
   * Whether a summarization failure is a size problem a smaller slice can fix:
   * the output token cap ("generation hit the token cap"), or a provider
   * rejection for an over-long input. Provider/network errors are not size
   * problems — a smaller slice cannot fix them, so they must not be retried.
   */
  function isSliceTooLargeError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return /token cap|maximum context length|prompt is too long|context window|too many tokens|exceeds the maximum|reduce the length of the input|input_tokens/i.test(
      message,
    );
  }

  /**
   * Split a slice in half at a message boundary, by estimated size. Returns
   * undefined when there is nothing to split (a single message).
   */
  function splitMessagesInHalf(
    messages: AgentMessage[],
  ): [AgentMessage[], AgentMessage[]] | undefined {
    if (messages.length < 2) return undefined;
    const sizes = messages.map((message) => Math.max(1, estimateTokens(message)));
    const total = sizes.reduce((sum, size) => sum + size, 0);
    let accumulated = 0;
    let index = 0;
    for (let i = 0; i < sizes.length - 1; i++) {
      accumulated += sizes[i];
      if (accumulated >= total / 2) {
        index = i + 1;
        break;
      }
    }
    if (index <= 0 || index >= messages.length) return undefined;
    return [messages.slice(0, index), messages.slice(index)];
  }

  /**
   * Whether the context may be cut at this message.
   *
   * Mirrors Pi's own rule: a cut point is a context-visible user-like or
   * assistant message — never a tool result, which must stay with the tool call
   * it answers.
   */
  function isCutPointMessage(message: { role?: string } | undefined): boolean {
    switch (message?.role) {
      case "user":
      case "assistant":
      case "bashExecution":
      case "custom":
      case "branchSummary":
      case "compactionSummary":
        return true;
      default:
        return false;
    }
  }

  /** One entry of the span a fallback compaction may summarize. */
  interface SpanItem {
    /** Index of the entry in `branchEntries`. */
    index: number;
    entryId: string;
    message?: AgentMessage;
    tokens: number;
  }

  /**
   * The newest compaction entry on the path, or -1 when there is none.
   *
   * Pi renders every compaction entry at or after `firstKeptEntryId` as a
   * summary message in the context, so a cut placed at or before this entry
   * keeps the previous summary AND appends the new one: the context grows by a
   * whole summary, the compaction barely shrinks it, the next turn overflows
   * again, and the session compacts forever without progress. The fallback's
   * cut must therefore land *after* this entry, so the new summary replaces the
   * old one instead of stacking next to it.
   */
  function newestCompactionIndex(
    branchEntries: SessionBeforeCompactEvent["branchEntries"],
  ): number {
    for (let i = branchEntries.length - 1; i >= 0; i--) {
      if (branchEntries[i].type === "compaction") return i;
    }
    return -1;
  }

  /**
   * Where the newest compaction on the path stopped keeping entries — the
   * boundary Pi itself summarizes from.
   *
   * Deliberately *not* "the newest compaction before the cut": a compaction
   * entry can sit after Pi's cut point (an earlier fallback cut early), and
   * using that one as the boundary keeps the span aligned with
   * `preparation.messagesToSummarize`, so a slice index maps back to exactly
   * one entry and the coverage accounting stays honest.
   */
  function spanStartIndex(
    branchEntries: SessionBeforeCompactEvent["branchEntries"],
  ): number {
    const last = newestCompactionIndex(branchEntries);
    if (last < 0) return 0;
    const kept = (branchEntries[last] as { firstKeptEntryId?: string })
      .firstKeptEntryId;
    const keptIndex = kept
      ? branchEntries.findIndex((entry) => entry.id === kept)
      : -1;
    return keptIndex >= 0 ? keptIndex : last + 1;
  }

  /**
   * The branch entries that make up the span being replaced.
   *
   * Pi builds `messagesToSummarize` from exactly these entries, through the same
   * helper, so walking them here keeps the cut point and the summarized content
   * in agreement: the summary must never cover less than what is discarded.
   */
  function spanEntries(
    branchEntries: SessionBeforeCompactEvent["branchEntries"],
    preparation: SessionBeforeCompactEvent["preparation"],
  ): SpanItem[] {
    const hostCutIndex = branchEntries.findIndex(
      (entry) => entry.id === preparation.firstKeptEntryId,
    );
    const end = hostCutIndex >= 0 ? hostCutIndex : branchEntries.length;
    const start = spanStartIndex(branchEntries);

    const span: SpanItem[] = [];
    for (let i = start; i < end; i++) {
      const entry = branchEntries[i];
      const messages = sessionEntryToContextMessages(entry);
      if (messages.length === 0) continue;
      span.push({
        index: i,
        entryId: entry.id,
        // Pi's compaction takes only the first context message of an entry.
        message: messages[0],
        tokens: messages.reduce((sum, message) => sum + estimateTokens(message), 0),
      });
    }
    return span;
  }

  /**
   * The entries a partial compaction may cut into.
   *
   * A split-turn prefix is excluded: it belongs to the turn whose suffix is
   * kept, and the fold never summarized it (a partial fold stops before it), so
   * cutting into it would discard content no summary ever saw. When there is no
   * cuttable history at all the full span is returned — keeping the turn
   * readable beats dead-ending the session.
   */
  function cuttableSpan(
    branchEntries: SessionBeforeCompactEvent["branchEntries"],
    preparation: SessionBeforeCompactEvent["preparation"],
  ): SpanItem[] {
    const span = spanEntries(branchEntries, preparation);
    if (!preparation.isSplitTurn) return span;
    const prefixCount = preparation.turnPrefixMessages?.length ?? 0;
    if (prefixCount <= 0) return span;
    const cuttable = span.slice(0, Math.max(0, span.length - prefixCount));
    return cuttable.length > 0 ? cuttable : span;
  }

  /** Estimated size (chars/4) of the context Pi would send for this path. */
  function contextEstimateTokens(
    branchEntries: SessionBeforeCompactEvent["branchEntries"],
  ): number {
    let tokens = 0;
    for (const entry of buildContextEntries(branchEntries)) {
      for (const message of sessionEntryToContextMessages(entry)) {
        tokens += Math.max(1, estimateTokens(message));
      }
    }
    return tokens;
  }

  /** Estimated size (chars/4) of the entries kept from `fromIndex` on. */
  function suffixTokens(
    branchEntries: SessionBeforeCompactEvent["branchEntries"],
    fromIndex: number,
  ): number {
    let tokens = 0;
    for (let i = Math.max(0, fromIndex); i < branchEntries.length; i++) {
      for (const message of sessionEntryToContextMessages(branchEntries[i])) {
        tokens += Math.max(1, estimateTokens(message));
      }
    }
    return tokens;
  }

  interface FitBudget {
    /** How much larger the provider's real count is than the chars/4 estimate. */
    ratio: number;
    /** The largest suffix estimate (chars/4 units) that still fits the window. */
    suffixBudget: number;
    /** Real prompt limit the post-compaction context has to stay under. */
    limitTokens: number;
  }

  /**
   * What the post-compaction context may still weigh.
   *
   * The retry Pi sends after a compaction requests the full output budget, so
   * the prompt may be at most `window − maxTokens`. Pi's own estimate is
   * chars/4, which undercounts code/JSON-heavy sessions by up to ~2.2×, so the
   * check scales the estimate by the ratio measured from the host's own
   * anchored estimate (`tokensBefore` is real usage plus estimated trailing
   * messages) and never goes below the conservative floor. An undercounted fit
   * check is exactly how a compaction leaves the context exhausted and breaks
   * the turn.
   */
  function fitBudget(
    ctx: ExtensionContext,
    branchEntries: SessionBeforeCompactEvent["branchEntries"],
    preparation: SessionBeforeCompactEvent["preparation"],
    summaryTokens: number,
  ): FitBudget | undefined {
    const window =
      typeof ctx.model?.contextWindow === "number" ? ctx.model.contextWindow : 0;
    if (window <= 0) return undefined;
    const maxOutput =
      typeof ctx.model?.maxTokens === "number" && ctx.model.maxTokens > 0
        ? ctx.model.maxTokens
        : 0;
    const limitTokens = Math.max(
      0,
      window - maxOutput - COMPACTION_FALLBACK_FIT_SAFETY_TOKENS,
    );
    const estimate = Math.max(1, contextEstimateTokens(branchEntries));
    const anchored =
      typeof preparation.tokensBefore === "number" ? preparation.tokensBefore : 0;
    const measured = anchored > 0 ? anchored / estimate : 1;
    const ratio = Math.min(
      COMPACTION_FALLBACK_FIT_RATIO_CEILING,
      Math.max(COMPACTION_FALLBACK_FIT_RATIO_FLOOR, measured),
    );
    // Both the kept suffix and the new summary are estimated in chars/4 units,
    // so the whole post-compaction context is scaled by the same ratio before
    // it is compared with the real limit.
    const suffixBudget = Math.max(
      0,
      Math.floor(limitTokens / ratio) - summaryTokens,
    );
    return { ratio, suffixBudget, limitTokens };
  }

  interface FallbackCut {
    /** Index in `branchEntries` where the kept tail starts. */
    index: number;
    entryId: string;
    /** True when the cut drops entries the fold never summarized. */
    uncovered: boolean;
  }

  /**
   * Choose where the fallback's summary ends.
   *
   * Rules, in priority order:
   *  1. The cut comes after the newest compaction entry, so the new summary
   *     replaces the previous one instead of being appended next to it.
   *  2. The cut is the deepest cut point the fold actually covered: everything
   *     summarized is dropped, so the context shrinks as much as the work done
   *     allows. Keeping summarized messages verbatim is what leaves the context
   *     at the limit and causes the next compaction.
   *  3. The kept suffix has to fit the model's real prompt limit. When the
   *     deepest covered cut point is still too heavy, the cut moves later until
   *     the suffix fits — dropping more, but continuing the session.
   */
  function resolveFallbackCut(
    branchEntries: SessionBeforeCompactEvent["branchEntries"],
    floorIndex: number,
    coverageLimit: number,
    suffixBudget: number,
  ): FallbackCut | undefined {
    const from = Math.max(0, floorIndex);
    const candidates: number[] = [];
    for (let i = from; i < branchEntries.length; i++) {
      const entry = branchEntries[i];
      if (!entry) continue;
      if (sessionEntryToContextMessages(entry).some(isCutPointMessage)) {
        candidates.push(i);
      }
    }
    if (candidates.length === 0) return undefined;

    // Rule 2: the deepest covered cut point (the list is in path order).
    let deepestCovered: number | undefined;
    for (const index of candidates) {
      if (index <= coverageLimit) deepestCovered = index;
      else break;
    }
    let chosen: number;
    if (deepestCovered === undefined) {
      // Nothing was covered up to the limit: start at the earliest legal cut
      // point (keep as much as possible) and let rule 3 push it later.
      chosen = candidates[0];
    } else {
      chosen = deepestCovered;
      if (suffixTokens(branchEntries, chosen) > suffixBudget) {
        // Rule 3: move later until the kept suffix fits.
        const fitting = candidates.find(
          (index) =>
            index >= chosen && suffixTokens(branchEntries, index) <= suffixBudget,
        );
        chosen = fitting ?? candidates[candidates.length - 1];
      }
    }
    const entryId = branchEntries[chosen]?.id;
    if (!entryId) return undefined;
    return { index: chosen, entryId, uncovered: chosen > coverageLimit };
  }

  /** Sum two provider usage reports, keeping the optional fields of the latest. */
  function combineUsage(
    first: SummarizationUsage | undefined,
    second: SummarizationUsage,
  ): SummarizationUsage {
    if (!first) return second;
    return {
      ...second,
      input: first.input + second.input,
      output: first.output + second.output,
      cacheRead: first.cacheRead + second.cacheRead,
      cacheWrite: first.cacheWrite + second.cacheWrite,
      totalTokens: first.totalTokens + second.totalTokens,
      cost: {
        input: first.cost.input + second.cost.input,
        output: first.cost.output + second.cost.output,
        cacheRead: first.cost.cacheRead + second.cost.cacheRead,
        cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
        total: first.cost.total + second.cost.total,
      },
    };
  }

  interface FallbackCompaction {
    summary: string;
    firstKeptEntryId: string;
    tokensBefore: number;
    usage?: SummarizationUsage;
    details: Record<string, unknown>;
    /** True when only a prefix of the span could be summarized (mechanism B). */
    partial: boolean;
    chunks: number;
  }

  /**
   * Build a compaction summary out of size-bounded slices.
   *
   * Returns undefined when there is nothing to do (the host's own path then
   * continues untouched) and throws when a real failure prevents the summary —
   * the caller reports that once and does not retry.
   */
  async function buildFallbackCompaction(
    event: SessionBeforeCompactEvent,
    ctx: ExtensionContext,
  ): Promise<FallbackCompaction | undefined> {
    const preparation = event.preparation;
    const history = preparation.messagesToSummarize ?? [];
    const turnPrefix = preparation.turnPrefixMessages ?? [];
    if (history.length === 0 && turnPrefix.length === 0) return undefined;

    const model = resolveSummarizationModel(ctx);
    if (!model) return undefined;

    const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
    if (!auth.ok) {
      // Explicit access: boolean-literal narrowing of the union is not reliable
      // when the host compiles extensions without strictNullChecks.
      const detail = (auth as { error?: string }).error ?? "no credentials";
      throw new Error(`no credentials for ${model.provider}/${model.id}: ${detail}`);
    }

    const reserveTokens =
      preparation.settings?.reserveTokens ?? FALLBACK_ASSUMED_RESERVE_TOKENS;
    const signal = event.signal;
    const customInstructions = event.customInstructions;

    // A split-turn prefix costs one extra request, so it reserves one slot.
    const hasTurnPrefix = Boolean(
      preparation.isSplitTurn && turnPrefix.length > 0,
    );
    const historyChunkBudget = Math.max(
      1,
      config.maxCompactionFallbackChunks - (hasTurnPrefix ? 1 : 0),
    );

    const historyTokens = history.reduce(
      (sum, message) => sum + estimateTokens(message),
      0,
    );
    const previousSummaryTokens = preparation.previousSummary
      ? Math.ceil(preparation.previousSummary.length / 4)
      : 0;
    const maxOutputTokens = summarizationMaxOutputTokens(model, reserveTokens);
    const capacityTokens = summarizationCapacityTokens(
      model,
      reserveTokens,
      previousSummaryTokens,
    );
    const slices = chunkSpan(
      history,
      planChunkTokens(historyTokens, capacityTokens, maxOutputTokens),
    );

    // Mechanism A — fold every slice forward, each request bounded, so the whole
    // span is covered and the host's own cut point can be kept.
    const complete = slices.length <= historyChunkBudget;
    // Mechanism B — the span needs more slices than the budget allows, so only a
    // prefix can be summarized and the cut point has to move. Fold the whole
    // budget: every covered message is one the cut may drop, and dropping
    // summarized messages is the only way the context actually shrinks. (Stopping
    // at half the span left the other half verbatim, the context stayed at the
    // limit, and the next turn compacted again — the loop this fallback exists
    // to break.)
    const used: typeof slices = [];
    for (const slice of slices) {
      if (used.length >= historyChunkBudget) break;
      used.push(slice);
    }
    const usedTokens = used.reduce((sum, slice) => sum + slice.tokens, 0);
    // How many of the span's messages the fold covers, in order — the cut may
    // never drop a message no slice ever saw.
    const usedMessages = used.reduce(
      (sum, slice) => sum + slice.messages.length,
      0,
    );

    /**
     * Summarize one slice, splitting it in half and retrying when the request
     * is too large for the provider — the output token cap ("generation hit the
     * token cap"), or an input-too-long rejection. A slice that cannot be
     * summarized in one request is summarized in parts and folded forward, so a
     * size limit never fails the whole compaction. Non-size errors (provider
     * down, network) propagate immediately: a smaller slice cannot fix them.
     */
    const summarizeSliceBounded = async (
      messages: AgentMessage[],
      tokens: number,
      depth: number,
      previous: string | undefined,
    ): Promise<{ text: string; usage: SummarizationUsage; requests: number }> => {
      try {
        const result = await generateSummaryWithUsage(
          messages,
          model,
          reserveTokens,
          auth.apiKey,
          headerRecord(auth.headers),
          signal,
          customInstructions,
          previous,
          ctx.thinkingLevel,
          undefined,
          auth.env,
        );
        return { text: result.text, usage: result.usage, requests: 1 };
      } catch (error) {
        const halves =
          depth < MAX_FALLBACK_SLICE_SPLIT_DEPTH &&
          tokens > MIN_COMPACTION_FALLBACK_CHUNK_TOKENS &&
          !signal.aborted &&
          isSliceTooLargeError(error)
            ? splitMessagesInHalf(messages)
            : undefined;
        if (!halves) throw error;
        const first = await summarizeSliceBounded(
          halves[0],
          estimateMessagesTokens(halves[0]),
          depth + 1,
          previous,
        );
        const second = await summarizeSliceBounded(
          halves[1],
          estimateMessagesTokens(halves[1]),
          depth + 1,
          first.text,
        );
        return {
          text: second.text,
          usage: combineUsage(first.usage, second.usage),
          requests: first.requests + second.requests + 1,
        };
      }
    };

    /**
     * Mechanism C — the last resort. When no slice could be summarized at all,
     * drop the oldest part of the span without a summary so the context shrinks
     * and the session can continue. No model call is involved, so this works
     * even while every provider request is being rejected. The placeholder
     * summary tells the model (and the operator) that earlier context is gone.
     */
    const buildDropOnly = (error: unknown): FallbackCompaction | undefined => {
      const span = cuttableSpan(event.branchEntries, preparation);
      const hostCutIndex = event.branchEntries.findIndex(
        (entry) => entry.id === preparation.firstKeptEntryId,
      );
      const floorIndex = newestCompactionIndex(event.branchEntries) + 1;
      // Drop about half the span when that is enough to fit, more when it is
      // not: the placeholder carries no detail, so keep the recent tail intact
      // unless the window forces more away.
      const spanTotal = span.reduce((sum, item) => sum + item.tokens, 0);
      let accumulated = 0;
      let halfIndex = span.length > 0 ? span[span.length - 1].index : -1;
      for (const item of span) {
        accumulated += item.tokens;
        if (accumulated >= Math.ceil(spanTotal / 2)) {
          halfIndex = item.index;
          break;
        }
      }
      const coverageLimit = halfIndex;
      const fit = fitBudget(ctx, event.branchEntries, preparation, 200);
      const suffixBudget = fit ? fit.suffixBudget : Number.POSITIVE_INFINITY;
      const cut = resolveFallbackCut(
        event.branchEntries,
        floorIndex,
        coverageLimit,
        suffixBudget,
      );
      if (!cut || cut.entryId === preparation.firstKeptEntryId) return undefined;
      let droppedTokens = 0;
      for (const item of span) {
        if (item.index >= cut.index) break;
        droppedTokens += item.tokens;
      }
      const reason = (error instanceof Error ? error.message : String(error))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 240);
      const summary = [
        "## Goal",
        "(The earlier conversation could not be summarized — it was dropped so the session could continue.)",
        "",
        "## Progress",
        `- pi-vigilant's compaction fallback could not summarize the older messages (${reason}).`,
        `- The oldest part of the conversation (about ${droppedTokens} tokens) was dropped without a summary. The messages that follow are the most recent part and are intact.`,
        "",
        "## Critical Context",
        "- Earlier details are gone. Ask the user to restate anything that is missing instead of assuming it.",
      ].join("\n");
      return {
        summary,
        firstKeptEntryId: cut.entryId,
        tokensBefore: preparation.tokensBefore,
        usage: undefined,
        details: {
          source: "pi-vigilant-compaction-fallback",
          mechanism: "drop-only",
          chunks: 0,
          coveredTokens: 0,
          partial: true,
          cutMoved: true,
          droppedTokens,
          suffixTokens: suffixTokens(event.branchEntries, cut.index),
        },
        partial: true,
        chunks: 0,
      };
    };

    let summary = preparation.previousSummary;
    let usage: SummarizationUsage | undefined;
    let chunks = 0;
    let coveredTokens = 0;
    let requests = 0;
    let foldComplete = complete;
    try {
      for (const slice of used) {
        const result = await summarizeSliceBounded(
          slice.messages,
          slice.tokens,
          0,
          summary,
        );
        summary = result.text;
        usage = combineUsage(usage, result.usage);
        requests += result.requests;
        chunks++;
        coveredTokens += slice.tokens;
      }
    } catch (error) {      // A slice failed — provider error, or the summary generation hit the
      // output token cap (stopReason "length": the summary is incomplete).
      // Fail fast: do not iterate the remaining slices. A user abort is not a
      // failure at all — let the host cancel the compaction.
      if (signal.aborted) throw error;
      // When at least one slice was already summarized, fall back to Mechanism
      // B (prefix cut) instead of failing the whole compaction — the summary
      // covers the successfully summarized prefix and the cut moves to the end
      // of it, so nothing is discarded that the summary never saw. This is the
      // "fails partway" branch of the Mechanism B spec: a partial compaction
      // must always be possible once any slice succeeded.
      if (chunks === 0) {
        // Not even the first slice could be summarized. The session must still
        // be able to continue, so the last resort drops the oldest part of the
        // span without a summary (Mechanism C). This is the only recovery path
        // that works when the provider rejects every summarization request — no
        // model call is involved. Disable with compactionFallbackDropOnly:false.
        if (!config.compactionFallbackDropOnly) throw error;
        const dropped = buildDropOnly(error);
        if (!dropped) throw error;
        return dropped;
      }
      foldComplete = false;
    }

    // The turn prefix is only replaced when the cut point moves past it, i.e.
    // when the fold covered the whole span. If its summary fails, the fold is
    // no longer complete: the cut then stays before the prefix (coverageLimit),
    // so the messages that could not be summarized are kept verbatim instead of
    // being dropped — a failed prefix summary must never dead-end the session.
    if (foldComplete && hasTurnPrefix) {
      try {
        const result = await generateSummaryWithUsage(
          turnPrefix,
          model,
          reserveTokens,
          auth.apiKey,
          headerRecord(auth.headers),
          signal,
          TURN_PREFIX_INSTRUCTIONS,
          undefined,
          ctx.thinkingLevel,
          undefined,
          auth.env,
        );
        summary = summary
          ? `${summary}${TURN_PREFIX_MERGE_SEPARATOR}${result.text}`
          : result.text;
        usage = combineUsage(usage, result.usage);
        requests++;
        chunks++;
      } catch (error) {
        if (signal.aborted) throw error;
        foldComplete = false;
      }
    }

    if (!summary) return undefined;

    // ── Where the kept tail starts ──────────────────────────────────────
    // The cut has to satisfy three constraints at once:
    //   1. after the newest compaction entry, so the new summary replaces the
    //      old one instead of stacking next to it;
    //   2. no later than what the fold covered, so nothing is dropped that no
    //      summary ever saw;
    //   3. small enough that the kept suffix plus the new summary fits the
    //      model's real prompt limit, so the retry cannot be rejected again.
    // When (3) forces the cut past (2), the extra messages are folded in below;
    // if that fails they are reported as dropped in the summary itself.
    const branchEntries = event.branchEntries;
    const span = cuttableSpan(branchEntries, preparation);
    const hostCutIndex = branchEntries.findIndex(
      (entry) => entry.id === preparation.firstKeptEntryId,
    );
    const floorIndex = newestCompactionIndex(branchEntries) + 1;
    const spanMessageItems = span.filter((item) => item.message);
    const coveredSpanIndex =
      usedMessages > 0
        ? (spanMessageItems[Math.min(usedMessages, spanMessageItems.length) - 1]
            ?.index ?? -1)
        : -1;
    // A complete fold covered everything before Pi's own cut, so that cut stays
    // legal; a partial fold may only cut where the summary actually covers.
    const coverageLimit = foldComplete
      ? hostCutIndex >= 0
        ? hostCutIndex
        : branchEntries.length - 1
      : coveredSpanIndex;
    const summaryTokens = Math.ceil(summary.length / 4);
    const fit = fitBudget(ctx, branchEntries, preparation, summaryTokens);
    const suffixBudget = fit ? fit.suffixBudget : Number.POSITIVE_INFINITY;
    const cut = resolveFallbackCut(
      branchEntries,
      floorIndex,
      coverageLimit,
      suffixBudget,
    );
    if (!cut) {
      throw new Error(
        "could not find a legal cut point for a partial compaction",
      );
    }

    // The fit moved the cut past what the fold summarized: summarize the extra
    // messages in one more bounded request so the drop is covered by the
    // summary. If that fails (provider down), say so in the summary instead of
    // pretending the region is intact.
    let uncoveredTokens = 0;
    if (cut.uncovered && coveredSpanIndex >= 0) {
      const extra: AgentMessage[] = [];
      for (let i = coveredSpanIndex + 1; i < cut.index; i++) {
        const [message] = sessionEntryToContextMessages(branchEntries[i]);
        if (message) extra.push(message);
      }
      if (extra.length > 0) {
        const extraTokens = estimateMessagesTokens(extra);
        try {
          const result = await summarizeSliceBounded(
            extra,
            extraTokens,
            0,
            summary,
          );
          summary = result.text;
          usage = combineUsage(usage, result.usage);
          requests += result.requests;
          chunks++;
          coveredTokens += extraTokens;
        } catch (error) {
          if (signal.aborted) throw error;
          uncoveredTokens = extraTokens;
          summary = `${summary}\n\n(Note: ${extra.length} message(s) after the summarized history — about ${uncoveredTokens} tokens — were dropped without being summarized so the context could fit.)`;
        }
      }
    }

    const cutMoved = cut.index !== hostCutIndex;
    const partial = !foldComplete || cutMoved;
    return {
      summary,
      firstKeptEntryId: cut.entryId,
      tokensBefore: preparation.tokensBefore,
      usage,
      details: {
        source: "pi-vigilant-compaction-fallback",
        mechanism: partial ? "prefix-cut" : "chunked-fold",
        chunks,
        coveredTokens,
        requests,
        partial,
        cutMoved,
        ...(fit
          ? {
              fitRatio: fit.ratio,
              suffixTokens: suffixTokens(branchEntries, cut.index),
              fitLimitTokens: fit.limitTokens,
            }
          : {}),
        ...(uncoveredTokens > 0 ? { uncoveredTokens } : {}),
      },
      partial,
      chunks,
    };
  }

  // ── Single agent_end handler covering length + premature stops ───────
  // ── Declared-obligation triggers ───────────────────────────────────
  //
  // `path-glob:` and `tool:` triggers need to know what this run has touched.
  // This handler only records; it never blocks and never throws — a `tool_call`
  // handler failure blocks the tool as a fail-safe, so an observer that could
  // throw would turn a reporting feature into an outage. Every path is wrapped.
  pi.on(
    "tool_call",
    (event: { toolName?: string; input?: Record<string, unknown> }) => {
      try {
        if (typeof event?.toolName === "string" && event.toolName) {
          sessionTrigger.tools.add(event.toolName);
        }
        const input = event?.input;
        if (input && typeof input === "object") {
          for (const key of ["path", "file", "filePath", "file_path", "command"]) {
            const v = (input as Record<string, unknown>)[key];
            if (typeof v === "string" && v) sessionTrigger.paths.add(v);
          }
        }
      } catch {
        // Observing must never break the thing it observes.
      }
      return undefined;
    },
  );

  pi.on("agent_end", async (event: AgentEndEvent, ctx: ExtensionContext) => {
    const assistant = lastAssistantMessage(event.messages);

    // ── Case 0: No assistant message at all (provider aborted mid-generation) ──
    // The model started generating but stopped without producing any output.
    // This is a provider-side failure — send a continuation to retry.
    if (!assistant) {
      if (ctx.hasPendingMessages()) return;
      state.lastResponseConclusive = false;
      if (!shouldQueueFailureContinuation(undefined).queue) return;
      state.continuationSinceLastVerification = true;
      try {
        pi.sendMessage(
          {
            customType: "auto-continue-abort",
            content: `Your previous response was interrupted before it could produce any output. This appears to be a transient provider issue. Please re-read the user's last message and respond again from scratch. Do not repeat completed work from earlier turns.`,
            display: false,
            details: {
              kind: "provider_abort_continuation",
              epoch: state.epoch,
              runId: RUN_ID,
            },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } catch {
        // Agent may be in a state that rejects messages
      }
      return;
    }

    // A turn that produced a message and did not error ends any failure streak
    // and retires the continuations queued during it. Length/premature stops are
    // incomplete responses, not failed calls, so they count as progress here.
    // §5.7 (decided): this stays true for starved length stops too. Failure and
    // length are separate concerns — the provider answered successfully, so the
    // turn is not a failure. In a pure length loop `consecutiveFailures` is 0,
    // so no epoch bump happens and no continuation is retired by this call.
    if (assistant.stopReason !== "error") {
      noteSuccessfulTurn();
    }

    // §5.4 — a turn that did not stop on the output limit is real progress on
    // the length path: reset the loop counters so the next length stop starts
    // from a fresh budget. A length stop is handled in Case 1 below.
    // An error turn is NOT progress — the request failed and the context is
    // still exhausted, so the context-pressure compaction budget must survive
    // it (otherwise the error path could bypass the cap).
    if (assistant.stopReason !== "length") {
      if (assistant.stopReason === "error") {
        noteErrorTurn();
      } else {
        noteLengthProgress();
      }
    }

    // If the user or another extension already queued work, don't duplicate.
    if (ctx.hasPendingMessages()) return;

    // Track tool call count for complexity detection
    state.lastRunToolCallCount = countToolCalls(assistant.content);
    state.taskToolCallCount += state.lastRunToolCallCount;
    state.sessionTotalToolCalls += state.lastRunToolCallCount;

    // ── Case 1: Output-length stop ──────────────────────────────────
    // The per-stop guard (`lengthQueued`) is applied at the queueing step
    // below, not here: the context-pressure and circuit-breaker checks must
    // still run for every length stop, otherwise the pause would be silent.
    if (
      config.lengthStopContinuation &&
      assistant.stopReason === "length"
    ) {
      // Pi core owns genuine context-overflow recovery (abort + compact + retry).
      if (isContextOverflow(assistant, ctx.model?.contextWindow)) return;

      const usage = assistant.usage;
      const inputTokens = usage.input + usage.cacheRead + usage.cacheWrite;
      const contextWindow = ctx.model?.contextWindow;
      const tinyOutput =
        usage.output <= config.lengthContinuationTinyOutputTokens;
      const contextNearlyFull =
        typeof contextWindow === "number" &&
        Number.isFinite(contextWindow) &&
        contextWindow > 0 &&
        inputTokens >= contextWindow * config.contextPressureRatio;

      // ── 1a: context-starved stop — a continuation cannot help ──────
      // Continuing appends to an already-full context, so input grows while
      // output stays tiny. This is strictly self-reinforcing: compact instead.
      if (
        config.contextPressureCompaction &&
        tinyOutput &&
        (contextNearlyFull ||
          state.starvedLengthStreak + 1 >=
            config.lengthContinuationMaxConsecutive)
      ) {
        state.starvedLengthStreak++;
        state.lastResponseConclusive = false;

        // Hard cap: never compact in a loop. The cap bounds pi-vigilant's OWN
        // recovery. When the compaction fallback is enabled it is the last
        // resort and carries its own attempt budget, so latching the block here
        // would dead-end the session — the one outcome the fallback exists to
        // prevent. Case 3a (context overflow) already honours this; this branch
        // used to latch unconditionally, so a starved-length stop (tiny output,
        // window nearly full) that reached the cap left agent_settled unable to
        // retry the compaction, and the session stayed stuck printing the same
        // two give-up messages every turn.
        if (
          state.contextPressureCompactionsQueued >=
          config.maxContextPressureCompactions
        ) {
          if (!config.compactionFallback) {
            state.overflowRetryBlocked = true;
            ctx.ui.notify(
              "Context remains exhausted after automatic compaction. Stopping automatic continuations; start a new session or select a larger-context model.",
              "warning",
            );
          }
          return;
        }

        const now = Date.now();
        if (
          now - state.lastContextPressureCompactionTime <
          CONTEXT_PRESSURE_COMPACTION_COOLDOWN_MS
        ) {
          return;
        }
        state.lastContextPressureCompactionTime = now;
        state.contextPressureCompactionsQueued++;
        state.lengthQueued = true;
        state.continuationSinceLastVerification = true;

        ctx.ui.notify(
          `Context is exhausted (${inputTokens.toLocaleString()} / ${
            contextWindow?.toLocaleString() ?? "?"
          } input tokens, only ${usage.output} output tokens possible) — compacting instead of continuing.`,
          "warning",
        );
        ctx.compact({
          customInstructions:
            "The previous turn stopped because the input had consumed nearly the entire " +
            "context window, leaving no output budget (the model could only emit a token " +
            "or two). Preserve the user's most recent request verbatim and the exact state " +
            "of the in-flight work so it can be resumed immediately after this summary.",
          onError: () => {
            // The ctx is stale here: the compact may have replaced the session
            // (or the turn ended) before this async callback fires, so
            // ctx.ui.notify would throw. The host emits session_compact_failed
            // on failure; pi-vigilant's handler (fresh ctx) notifies and arms
            // the compaction fallback.
          },
        });
        return;
      }

      // ── 1b: circuit breaker on productive continuations ────────────
      // `agent_start` no longer clears this, so it survives run boundaries
      // and actually bounds the streak.
      if (
        state.lengthContinuationsQueued >=
        config.lengthContinuationMaxConsecutive
      ) {
        ctx.ui.notify(
          `Paused after ${state.lengthContinuationsQueued} consecutive output-length continuations. Inspect the output limit and context before continuing.`,
          "warning",
        );
        return;
      }

      // Per-stop guard: never queue a second continuation for the same stop.
      // Cleared by noteLengthProgress() on real progress and re-armed at
      // `agent_start` while the streak still has budget.
      if (state.lengthQueued) return;

      state.lengthContinuationsQueued++;
      if (tinyOutput) state.starvedLengthStreak++;
      // A productive stop is progress against starvation even though it does not
      // reset the continuation budget: the model is no longer boxed in by the
      // context, so the starvation streak ends here (§5.5).
      else state.starvedLengthStreak = 0;

      state.lengthQueued = true;
      state.lastResponseConclusive = false;
      state.continuationSinceLastVerification = true;
      try {
        pi.sendMessage(
          {
            customType: "auto-continue-length",
            content: LENGTH_CONTINUATION_PROMPT,
            display: false,
            details: {
              kind: "output_length_continuation",
              epoch: state.epoch,
              runId: RUN_ID,
            },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } catch {
        // Agent may be in a state that rejects messages
      }
      return;
    }

    // ── Case 2: Premature stop (stopReason "stop" but incomplete) ───
    if (
      config.prematureStopDetection &&
      assistant.stopReason === "stop" &&
      !state.prematureQueued &&
      !state.lengthQueued &&
      isPrematureStop(assistant)
    ) {
      state.prematureQueued = true;
      state.lastResponseConclusive = false;
      state.continuationSinceLastVerification = true;
      try {
        pi.sendMessage(
          {
            customType: "auto-continue-premature",
            content: PREMATURE_STOP_PROMPT,
            display: false,
            details: {
              kind: "premature_stop_continuation",
              epoch: state.epoch,
              runId: RUN_ID,
            },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } catch {
        // Agent may be in a state that rejects messages
      }
      return;
    }

    // ── Case 3: Error stop ──────────────────────────────────────────
    // The model stopped due to an error. Retry.
    if (assistant.stopReason === "error" && !state.lengthQueued && !state.prematureQueued) {
      state.lastResponseConclusive = false;

      // ── 3a: context overflow — a continuation cannot help ──────────
      // Re-queueing the same overflowing request is strictly self-reinforcing:
      // the provider rejects it every time (input + requested output exceeds
      // the context window) and each retry grows the input a little more. The
      // host's own overflow recovery tries once per turn and gives up, and its
      // threshold compaction does not account for the output budget, so the
      // effective limit (window − output budget) can be crossed while the host
      // still thinks there is room. Compact instead; the compaction fallback
      // supplies a size-bounded summary when the host's whole-span summary is
      // itself rejected. On success, resume the interrupted turn automatically.
      if (
        config.contextPressureCompaction &&
        (isContextOverflow(assistant, ctx.model?.contextWindow) ||
          contextUsageNearlyFull(ctx))
      ) {
        // The turn is unfinished whatever the budget says. Remember it BEFORE the
        // cap and cooldown returns below: a blocked compaction still leaves an
        // interrupted turn, and a flag set only on the path that compacts means the
        // session stalls exactly when recovery is being throttled.
        state.overflowResumePending = true;
        // Hard cap: never compact in a loop. The cap only stops pi-vigilant's
        // own recovery. When the compaction fallback is enabled it is the last
        // resort and carries its own attempt budget, so blocking it here would
        // dead-end the session — the one outcome the fallback exists to prevent.
        if (
          state.contextPressureCompactionsQueued >=
          config.maxContextPressureCompactions
        ) {
          if (!config.compactionFallback) {
            state.overflowRetryBlocked = true;
            ctx.ui.notify(
              "Context remains exhausted after automatic compaction. Stopping automatic continuations; start a new session or select a larger-context model.",
              "warning",
            );
          }
          return;
        }
        const now = Date.now();
        if (
          now - state.lastContextPressureCompactionTime <
          CONTEXT_PRESSURE_COMPACTION_COOLDOWN_MS
        ) {
          if (!config.compactionFallback) {
            state.overflowRetryBlocked = true;
            ctx.ui.notify(
              "Context overflow detected, but a compaction ran moments ago. Waiting for the cooldown before compacting again.",
              "warning",
            );
          }
          return;
        }
        state.lastContextPressureCompactionTime = now;
        state.contextPressureCompactionsQueued++;
        state.continuationSinceLastVerification = true;

        ctx.ui.notify(
          "Context overflow: the request exceeded the model's context window (input + requested output). " +
            "The host's overflow recovery will attempt a compaction; if its whole-span summary is itself " +
            "rejected, pi-vigilant's bounded-slice fallback takes over automatically.",
          "warning",
        );
        // No continuation (re-queuing the same overflowing request is strictly
        // self-reinforcing) and no compact here: the agent_end emission is not
        // awaited by the agent loop, so a compact started here would race the
        // host's own overflow recovery (which runs right after agent_end) and
        // could outlive the session. Instead the host's recovery runs, fails
        // (its whole-span summary is itself rejected when the span is at the
        // limit), and the session_compact_failed handler below arms the
        // fallback and triggers the retry compact — awaited, so it cannot race.
        return;
      }

      const decision = shouldQueueFailureContinuation(assistant);
      if (!decision.queue) return;
      state.continuationSinceLastVerification = true;
      // When the host's own auto-retry budget is exhausted (the TUI shows
      // "Retry failed after N attempts: ..."), the interrupted message never
      // completed, so none of its tool calls were executed. The continuation
      // must say so and point the model at the real state of the work; the
      // generic "re-read and try again" instruction invites a restart.
      let content = `Your previous response stopped due to an error. Please re-read the user's last message and try again. Do not repeat completed work from earlier turns.`;
      if (decision.hostExhausted) {
        content = HOST_RETRY_EXHAUSTED_PROMPT;
        if (!state.hostRetryExhaustionNotified) {
          state.hostRetryExhaustionNotified = true;
          ctx.ui.notify(
            `The provider's automatic retries were exhausted (${config.hostRetryBudget} attempts) on a transient error. Resuming the interrupted turn automatically.`,
            "warning",
          );
        }
      }
      try {
        pi.sendMessage(
          {
            customType: "auto-continue-error",
            content,
            display: false,
            details: {
              kind: "error_continuation",
              epoch: state.epoch,
              runId: RUN_ID,
            },
          },
          { triggerTurn: true, deliverAs: "followUp" },
        );
      } catch {
        // Agent may be in a state that rejects messages
      }
      return;
    }

    // If we get here, the response was conclusive (normal stop with complete text).
    state.lastResponseConclusive = true;
    // A turn that completes normally proves the provider accepts the context
    // again, so the compaction fallback gets a fresh attempt budget for the
    // next episode. This is the health signal — not a successful compaction,
    // which the host can report even when the real context still overflows.
    state.compactionFallbackAttempts = 0;
    state.compactionFallbackExhausted = false;
  });

  // ── Stale-continuation filter ─────────────────────────────────────
  // Fires before every LLM call and may rewrite the message list. Continuations
  // queued during an outage are ordinary context messages (custom → user role)
  // that outlive the interruption they describe, so after recovery the model
  // reads several standing instructions to resume work that is already done.
  // Drop the ones stamped with a superseded epoch.
  //
  // This only filters the LLM's view. The session transcript keeps every entry,
  // so nothing is destroyed and the change is reversible by config.
  pi.on("context", (event: { messages: AgentMessage[] }) => {
    if (!config.staleContinuationFiltering) return;

    const kept = event.messages.filter(
      (message) => !isStaleContinuation(message, state.epoch),
    );
    if (kept.length === event.messages.length) return; // nothing to do
    return { messages: kept };
  });

  // ── Post-compaction continuation ──────────────────────────────────────
  pi.on(
    "session_compact",
    (event: SessionCompactEvent, ctx: ExtensionContext) => {
      // §5.4 — a fresh window deserves a fresh length budget. This resets the
      // length counters only; the context-pressure compaction budget survives
      // so the compaction cap can actually stop a compact → starve → compact
      // loop. Placed before the config gate so the reset always happens.
      noteFreshWindow();

      // A successful compaction means the compaction path works again, so the
      // failure streak and the arming reset. The attempt budget does NOT: the
      // host's own compaction can succeed and still leave the real context over
      // the limit (its whole-span summary barely shrinks a session whose real
      // token count is ~2× Pi's estimate), and resetting there would let the
      // recovery loop run forever. The budget resets when a turn actually
      // completes normally — that is the signal the context fits again.
      state.consecutiveCompactionFailures = 0;
      state.compactionFallbackArmed = false;

      if (!config.compactionContinuation) return;

      // Manual /compact is user-requested maintenance — stay idle.
      // Overflow recovery already has a precise host retry path (willRetry=true).
      if (
        event.reason === "manual" ||
        event.willRetry ||
        state.compactionQueued ||
        state.lengthQueued
      )
        return;

      // Auto-compaction can also happen before a newly submitted user prompt.
      // In that pre-prompt path the session is idle and the user's prompt will
      // start the next run itself — injecting another continuation would duplicate work.
      if (ctx.isIdle()) return;

      // If another extension or the user already queued work while compaction
      // was in flight, Pi will resume it itself.
      if (ctx.hasPendingMessages()) return;

      // Don't continue if the last response was conclusive (task appeared complete).
      // This prevents unnecessary continuation after summaries, final results, etc.
      // The final verification on agent_settled will catch any missed work.
      if (state.lastResponseConclusive) return;

      // Don't continue for simple Q&A (no tool calls in the current task)
      if (state.taskToolCallCount < MIN_TOOL_CALLS_FOR_COMPLEX_TASK) return;

      state.compactionQueued = true;
      state.continuationSinceLastVerification = true;

      // Include feedback checkpoints in the compaction continuation prompt
      let prompt = COMPACTION_CONTINUATION_PROMPT;
      if (config.feedbackMemoryIntegration) {
        const checkpoints = getFeedbackCheckpoints();
        if (checkpoints) {
          prompt +=
            "\n\n" +
            "Also, review these feedback checkpoints from past user criticism:\n" +
            checkpoints;
        }
      }

      // Include spec-memory recap in the compaction continuation prompt.
      // Compaction destroys context detail — the spec tree survives in storage
      // and gets re-injected here so requirements survive context loss.
      if (config.specMemoryIntegration) {
        const currentFile = getCurrentTaskFile();
        const task = loadSpecTask(currentFile);
        if (task && Object.keys(task.areas).length > 0) {
          const specs = formatSpecTree(task);
          if (specs) {
            prompt +=
              "\n\n" +
              "Also, re-check these task specifications as you resume:\n" +
              specs;
          }
        }
      }

      try {
        pi.sendMessage(
          {
            customType: "auto-continue-compaction",
            content: prompt,
            display: false,
            details: {
              kind: "post_compaction_continuation",
              reason: event.reason,
              epoch: state.epoch,
              runId: RUN_ID,
            },
          },
          { triggerTurn: true, deliverAs: "steer" },
        );
      } catch {
        // Agent may be in a state that rejects messages — silently skip
      }
    },
  );

  // ── Compaction fallback: count real failures ──────────────────────────
  //
  // Only non-aborted failures count. A user who pressed stop did not hit a
  // problem worth recovering from, and treating that as a failure would let the
  // fallback engage for a reason the user chose.
  pi.on(
    "session_compact_failed",
    async (event: SessionCompactFailedEvent, ctx: ExtensionContext) => {
      if (!config.compactionFallback) return;
      if (event.aborted) return;

      state.consecutiveCompactionFailures++;

      // The host's overflow recovery is a dead end: it summarizes the whole
      // span in one request, which is itself rejected when the span is at the
      // limit, and it gives up after one attempt per turn. So an overflow
      // failure arms the fallback immediately (bypassing the general
      // 2-failure threshold) and triggers the retry compact right here — the
      // only path that can recover the session.
      const overflowDeadEnd = event.reason === "overflow";

      if (
        !overflowDeadEnd &&
        state.consecutiveCompactionFailures <
          config.compactionFallbackAfterFailures
      ) {
        return;
      }

      if (
        state.compactionFallbackAttempts >=
        config.maxCompactionFallbackAttempts
      ) {
        if (!state.compactionFallbackExhausted) {
          state.compactionFallbackExhausted = true;
          state.compactionFallbackArmed = false;
          ctx.ui.notify(
            `Compaction keeps failing and pi-vigilant's fallback already ran ${state.compactionFallbackAttempts}× without success. ` +
              `Stopping automatic recovery — check the provider and the session size, then run /compact manually.`,
            "error",
          );
        }
        return;
      }

      if (!state.compactionFallbackArmed) {
        state.compactionFallbackArmed = true;
        const detail = event.errorMessage ? ` (${event.errorMessage})` : "";
        ctx.ui.notify(
          `Compaction failed ${state.consecutiveCompactionFailures}× in a row${detail}. ` +
            `pi-vigilant will summarize the context itself in bounded slices so the session can continue — ` +
            `the summary may be less detailed than usual.`,
          "warning",
        );
      }

      // No ctx.compact() here: it cannot run during the run loop — its abort()
      // waits for the session to become idle, which only happens after the run
      // loop exits, so it would deadlock (and the handler is awaited by the
      // loop). The retry happens in the agent_settled handler, where the
      // session is idle and not yet disposed.
    },
  );

  // ── Compaction fallback: supply the summary ───────────────────────────
  pi.on(
    "session_before_compact",
    async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
      if (!config.compactionFallback) return;
      // Dormant: while compaction is working, Pi's own path stays in charge.
      if (!state.compactionFallbackArmed) return;
      if (state.compactionFallbackActive) return;
      if (
        state.compactionFallbackAttempts >=
        config.maxCompactionFallbackAttempts
      ) {
        return;
      }

      state.compactionFallbackActive = true;
      state.compactionFallbackAttempts++;
      const attempt = state.compactionFallbackAttempts;

      try {
        const outcome = await buildFallbackCompaction(event, ctx);
        if (!outcome) return; // nothing to summarize — Pi's own path continues

        if (outcome.details?.mechanism === "drop-only") {
          ctx.ui.notify(
            `pi-vigilant could not summarize the context (attempt ${attempt}/${config.maxCompactionFallbackAttempts}) — ` +
              `it dropped the oldest part of the conversation so the session can continue. Recent messages are intact.`,
            "warning",
          );
        } else {
          ctx.ui.notify(
            `pi-vigilant supplied the compaction summary (attempt ${attempt}/${config.maxCompactionFallbackAttempts}, ` +
              `${outcome.chunks} slice${outcome.chunks === 1 ? "" : "s"}${outcome.partial ? ", prefix only" : ""}).`,
            "info",
          );
        }
        return {
          compaction: {
            summary: outcome.summary,
            firstKeptEntryId: outcome.firstKeptEntryId,
            tokensBefore: outcome.tokensBefore,
            usage: outcome.usage,
            details: outcome.details,
          },
        };
      } catch (error) {
        // Fail fast and say so once. Retrying a dead provider just burns tokens.
        try {
          ctx.ui.notify(
            `pi-vigilant's compaction fallback could not summarize the context: ` +
              `${error instanceof Error ? error.message : String(error)}. ` +
              `The session may not be able to continue — check the provider, then run /compact manually.`,
            "error",
          );
        } catch (e2) {
        }
        return;
      } finally {
        state.compactionFallbackActive = false;
      }
    },
  );

  // ── Final verification (once per session, only for complex tasks) ────
  // After the agent fully settles with no pending retries, compactions, or
  // continuations, send a targeted check based on past feedback.
  // Only fires when the last task was non-trivial (had tool calls).
  // Simple Q&A (0 tool calls) passes through silently.
  pi.on("agent_settled", async (_event: unknown, ctx: ExtensionContext) => {
    // ── Overflow recovery: retry the compaction now that the session is idle ──
    // The host's overflow recovery gave up (its whole-span summary is itself
    // rejected when the span is at the limit) and the fallback is armed. A
    // ctx.compact() cannot run during the run loop — its abort() waits for the
    // session to become idle, which only happens after the loop exits, so it
    // would deadlock. Here the session is idle and not yet disposed, so the
    // compact can run; this handler awaits its onComplete/onError callback,
    // so the run cannot end while the compact is in flight.
    //
    // On success the continuation is queued with triggerTurn: true. This
    // handler runs while the host holds its internal "emitting agent_settled"
    // flag, so that queue call is NOT started immediately — the host defers it
    // into its own post-settle action list and runs (and fully awaits) that
    // list right after every agent_settled handler, including this one,
    // returns. The host's own _emitAgentSettled() awaits that deferred action
    // to completion before it returns to ITS caller, so the whole resumed
    // turn is already kept alive up the call stack without this extension's
    // help.
    //
    // Do NOT add a second wait here for that resumed run to settle (an
    // earlier version did, via a resolver stashed in `state`). That resumed
    // run's own agent_settled can only fire after this handler returns — but
    // a wait here would block this handler from returning until exactly that
    // event. That is a real deadlock, observed in production: a successful
    // fallback compaction left the agent loop permanently hung instead of
    // resuming the interrupted turn, and no further agent_end events for
    // this turn were ever processed because the handler never released.
    let overflowRetryRan = false;
    if (
      config.compactionFallback &&
      state.compactionFallbackArmed &&
      !state.compactionFallbackActive &&
      !state.compactionFallbackExhausted &&
      !state.overflowRetryInFlight &&
      !state.overflowRetryBlocked &&
      state.compactionFallbackAttempts <
        config.maxCompactionFallbackAttempts
    ) {
      overflowRetryRan = true;
      state.overflowRetryInFlight = true;
      try {
        await new Promise<void>((resolve) => {
          ctx.compact({
            customInstructions:
              "Compaction keeps failing because the span to summarize is too large for one request. " +
              "Preserve the user's most recent request verbatim and the exact state of the in-flight work " +
              "so it can be resumed immediately after this summary.",
            onComplete: () => {
              // The fallback summary succeeded — resume the interrupted turn.
              // The host defers and fully awaits this before its own
              // agent_settled emission returns (see note above) — no extra
              // wait is needed or safe here.
              queueErrorResumeContinuation();
              resolve();
            },
            onError: () => {
              // The host emits session_compact_failed again; its handler
              // (fresh ctx) counts it and stops at the attempt cap. No
              // continuation was queued, so nothing will resume the run.
              resolve();
            },
          });
        });
      } finally {
        state.overflowRetryInFlight = false;
      }
    }

    // ── Overflow resume: the compaction succeeded but nothing resumed the turn ──
    // The host's overflow recovery compacts and retries ONCE per session. When that
    // attempt is spent — or when the compaction succeeds and the retry never produces
    // a turn — the session goes idle with the interrupted work unfinished, and the
    // only thing that ever moved it again was a human typing ".". Observed live:
    // three consecutive overflow failures, each followed by a compaction and then
    // nothing until the user typed ".".
    //
    // The nudge is exactly that character. The context has just been compacted, so a
    // long continuation prompt would spend the fresh window on instructions the agent
    // already has; "." says "continue" and costs one token.
    //
    // Bounded by the same budget as the compaction path: a context that cannot fit
    // must not be nudged forever, and each nudge that fails to produce output is
    // evidence the window is still too small.
    if (
      !overflowRetryRan &&
      state.overflowResumePending &&
      state.overflowResumesInjected < config.maxContextPressureCompactions
    ) {
      state.overflowResumePending = false;
      // No `ctx.isIdle()` here: `agent_settled` IS the idle signal (the host clears
      // its run-active flag before emitting it), and asking a second time made the
      // path untestable — the harness answers false for a run that has settled.
      if (!ctx.hasPendingMessages()) {
        state.overflowResumesInjected++;
        state.continuationSinceLastVerification = true;
        try {
          pi.sendMessage(
            {
              customType: "auto-continue-overflow-resume",
              content: ".",
              display: false,
              details: {
                kind: "overflow_resume",
                attempt: state.overflowResumesInjected,
                epoch: state.epoch,
                runId: RUN_ID,
              },
            },
            { triggerTurn: true, deliverAs: "followUp" },
          );
        } catch {
          // Agent may be in a state that rejects messages
        }
      }
    }

    if (!config.finalVerification) return;
    if (overflowRetryRan) return; // The resumed run will settle again and verify.
    if (!state.lastResponseConclusive) return; // Already handled by other paths

    // ── Complexity gate: skip verification for simple Q&A ────────────
    // If the current task had no tool calls, it was a simple Q&A exchange.
    // Verification would be annoying and unnecessary. Using task-level
    // count (not last-run) so a complex task ending in a text summary
    // still triggers verification.
    if (state.taskToolCallCount < MIN_TOOL_CALLS_FOR_COMPLEX_TASK) return;

    const now = Date.now();
    const timeSinceLastVerification = now - state.lastVerificationTime;
    const neverSent = state.lastVerificationTime === 0;
    const cooldownExpired =
      timeSinceLastVerification >= VERIFICATION_COOLDOWN_MS;
    const hadContinuation = state.continuationSinceLastVerification;

    // Specs left "open"/"in-progress" mean a previous verification checklist
    // was never acted on. That must never be silenced by the cooldown.
    let pendingSpecs = false;
    if (config.specMemoryIntegration) {
      const pendingTask = loadSpecTask(getCurrentTaskFile());
      if (pendingTask) {
        pendingSpecs = Object.values(pendingTask.areas)
          .flat()
          .some((s) => s.status === "open" || s.status === "in-progress");
      }
    }

    // Send if: never sent, OR a continuation fired since last check,
    // OR 15+ min elapsed, OR specs are still awaiting a verdict.
    if (!neverSent && !hadContinuation && !cooldownExpired && !pendingSpecs)
      return;

    state.lastVerificationTime = now;
    state.continuationSinceLastVerification = false;

    // Build the verification prompt. The base instruction is intentionally
    // specific: verify that captured specs and feedback were actually
    // implemented/addressed as requested — not a vague "are you done" check.
    // Concrete specifics (the real spec tree, the real feedback checkpoints)
    // are appended below whenever they exist, so the agent verifies against
    // actual requirements instead of its own memory of the conversation.
    let prompt =
      "Verify that everything you were asked to do has actually been implemented as requested — " +
      "not just attempted or assumed. Check the captured task specifications and past feedback " +
      "checkpoints below (if any) against the real deliverable. If everything is verified complete, " +
      "state this clearly with full responsibility, re-iterating what was verified. If anything is " +
      "missing, unmet, or unaddressed, continue working until it is.";

    // Spec-memory verification checklist
    if (config.specMemoryIntegration) {
      const currentFile = getCurrentTaskFile();
      const task = loadSpecTask(currentFile);
      if (task && Object.keys(task.areas).length > 0) {
        const specs = formatSpecTree(task);
        if (specs) {
          // Are there specs the agent still has to rule on? Specs left
          // "open"/"in-progress" mean the previous verification prompt was
          // never acted on, so this verification must not be suppressed.
          const allSpecs = Object.values(task.areas).flat();
          const unresolvedMust = allSpecs.filter(
            (s) =>
              s.priority === "must" &&
              (s.status === "open" || s.status === "in-progress"),
          ).length;

          prompt +=
            "\n\n" +
            specs +
            "\nVerify EACH specification above was actually implemented as requested, against the " +
            "real deliverable (not from memory): call update_spec_status for every spec with concrete " +
            "evidence (test output, build result, code inspection, or ask the user when you cannot " +
            "verify objectively). If any MUST spec is not met, continue working until it is. " +
            "SHOULD specs: note briefly. Only declare the task complete when every MUST spec is met " +
            "or explicitly obsolete.";

          if (unresolvedMust > 0) {
            prompt +=
              `\n\n⚠️ ${unresolvedMust} MUST spec(s) still have status "open"/"in-progress". ` +
              "Do NOT declare the task complete until you have called " +
              "update_spec_status on each of them with real evidence.";
          }

          // Record that verification ran for this task (drives rotation).
          // Set unconditionally: rotation separately requires that no MUST
          // spec is still open/in-progress, so unverified specs already block
          // archiving. Gating this on resolution instead would deadlock —
          // once specs are resolved the cooldown suppresses further
          // verifications, so the flag would never be written at all.
          task.verificationSentAt = new Date().toISOString();
          saveSpecTask(currentFile, task);
        }
      }
    }

    // ── Completeness guard: is the deliverable real? ─────────────────
    // "Done" must not mean "stubbed". The agent is ALWAYS confronted with this —
    // with the concrete evidence when the scan finds markers, and with the two
    // questions a scan cannot answer when it does not. Either the work is
    // finished, or the gap is stated to the user; never silently accepted.
    if (config.completenessGuard) {
      let audit: CompletenessAudit | undefined;
      try {
        audit = auditCompleteness(process.cwd(), {
          baselineRef: state.completenessBaseline ?? undefined,
          sinceMs: state.sessionStartMs,
          maxFindings: config.completenessMaxFindings,
        });
      } catch (e) {
        // A scan that blows up must not read as a clean deliverable.
        audit = {
          findings: [],
          scannedFiles: 0,
          source: "none",
          truncated: false,
          text: "",
          error: `scan failed: ${e instanceof Error ? e.message : String(e)}`,
        };
      }
      prompt += "\n\nCOMPLETENESS AUDIT — ";
      if (audit.findings.length > 0) {
        prompt +=
          `these lines are in the files this session changed (${audit.source}, ` +
          `${audit.scannedFiles} file(s) scanned):\n` +
          audit.text +
          "\nA deliverable that is a stub, is not wired end to end, or is populated with " +
          "fake/seed/test data or invented facts is NOT complete — however green the tests " +
          "are. For every finding above: finish the real implementation, or state the " +
          "discrepancy plainly to the user in your final message (what is missing, why, what " +
          "remains). A stub or placeholder is acceptable ONLY when the user asked for exactly " +
          "that, and then it must be said out loud, never left silent. Never rename a stub " +
          "into \"v1\", never let placeholder data reach a user-reachable path, and never " +
          "present an unverified fact as one you checked. Then answer what a scan cannot see: " +
          "was anything else asked for silently deferred, and is every part reachable from " +
          "where the user enters it (name the command, request or action that exercised it)? " +
          "Built-but-never-wired is the stub no marker reveals.";
      } else if (audit.error) {
        prompt +=
          "could not scan the deliverable (" +
          audit.error +
          "). Do not imply the deliverable was checked for stubs or fake data. State what " +
          "you did verify, and confirm no stub, placeholder or invented data is left on a " +
          "user-reachable path.";
      } else {
        prompt +=
          `no stub, placeholder or fabricated-data markers were found in the ` +
          `${audit.scannedFiles} changed file(s) scanned (${audit.source}). A clean scan is ` +
          "NOT proof of a complete deliverable — answer these before you call it done: " +
          "(1) is every part of what was asked for actually implemented, with nothing silently " +
          "deferred? (2) is each part reachable from where the user enters it — name the " +
          "command, request or action you used to exercise it. Built-but-never-wired is the " +
          "stub a scan cannot see. Anything unfinished or unreachable must be stated plainly " +
          "to the user, not presented as done.";
      }
    }

    const checkpoints = config.feedbackMemoryIntegration
      ? getFeedbackCheckpoints()
      : "";
    if (checkpoints) {
      prompt +=
        "\n\nVerify each of these past feedback issues has actually been addressed in this session's work " +
        "(not just noted) — check the specific behavior against what you actually did:\n" +
        checkpoints +
        "\nAddress each checkpoint explicitly, with concrete evidence, before declaring the task complete.";
    }

    try {
      pi.sendMessage(
        {
          customType: "auto-continue-verify",
          content: prompt,
          display: false,
          details: { kind: "final_verification" },
        },
        { triggerTurn: true, deliverAs: "followUp" },
      );
    } catch {
      // Agent may be in a state that rejects messages
    }
  });
}
