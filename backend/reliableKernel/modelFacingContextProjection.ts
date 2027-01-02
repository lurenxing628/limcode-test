import { completeModelProjection, type ModelProjectionWork } from './modelProjectionWork';
import {
  normalizeAttachmentCatalogState,
  renderAttachmentCatalogState,
  type AttachmentCatalogState
} from './attachmentCatalog';
import { isAudioInputMime, responsesAudioBlock } from '../../shared/audioInput';
import { createHash } from 'node:crypto';
import type { OpenAIResponsesToolOutput } from '../../shared/openAIResponsesNative';
import {
  DEFAULT_LLM_COMPRESSION_OUTPUT_RESERVE_TOKENS,
  DEFAULT_LLM_COMPRESSION_SUMMARY_TARGET_TOKENS,
  DEFAULT_LLM_COMPRESSION_BODY_TARGET_TOKENS,
  MAX_LLM_COMPRESSION_BODY_TARGET_ROOM_SHARE,
  READ_TOOL_NAME,
  SKILLS_TOOL_NAME,
  type ContentPart,
  type InlineDataPart,
  type ModelOutputItemReference,
  type MessageContent
} from '../../shared/protocol';
import { renderLoadedSkill } from '../world/modules/skill/skillLookup';
import {
  estimateJsonTokens,
  measureJsonTokens,
  estimateMessageContentsMediaTokens,
  estimateMessageContentsTokens,
  estimateMessageContentTokens,
  estimateMessageContentsTokenWork,
  estimateMessageContentsMediaTokenWork,
  estimateTextTokens
} from './modelTokenEstimator';
import {
  buildModelHandleCatalog,
  createModelHandleCatalogBuilder,
  modelHandleRef,
  prepareModelHandleCatalog,
  projectToolResultForModel,
  type ReadonlyModelHandleCatalog
} from './modelHandleCatalog';
import {
  decodeRuntimeDeliveryModelEnvelope,
  renderRuntimeDeliveryModelEnvelope
} from './runtimeDeliveryProjection';
import {
  SKILL_TOOL_RESULT_MAX_TOKENS,
  loadedSkillFromToolResult,
  renderSkillWithinTokens,
  skillLoadFailureText
} from './skillToolResultProjection';
import { agentReportTool } from './collaborationOutputBudget';

/** Decimal compression-planning budgets. Only the body target below is Conversation-configurable. */
export const TURN_REMINDER_MAX_TOKENS = 2_000;
export const TOOL_RESULT_MAX_TOKENS = 4_000;
export const TOOL_RESULT_BATCH_MAX_TOKENS = 16_000;
export { SKILL_TOOL_RESULT_MAX_TOKENS };
export const DEFAULT_OUTPUT_RESERVE_TOKENS = DEFAULT_LLM_COMPRESSION_OUTPUT_RESERVE_TOKENS;
export const SUMMARY_TARGET_TOKENS = DEFAULT_LLM_COMPRESSION_SUMMARY_TARGET_TOKENS;
export const MODEL_BODY_TARGET_TOKENS = DEFAULT_LLM_COMPRESSION_BODY_TARGET_TOKENS;
export const TEXT_PREVIEW_HEAD_RATIO = 0.6;

export function isModelToolResponseMultimodalMimeType(value: string): boolean {
  return value === 'image/png'
    || value === 'image/jpeg'
    || value === 'image/webp'
    || isAudioInputMime(value)
    || value === 'application/pdf'
    || value === 'text/plain';
}

/**
 * A tool result the model reads as plain text instead of JSON: `{ output }` for a result, `{ error }`
 * for a failure, and no other field. Provider requests send the string itself where the wire takes
 * text (Claude tool_result content, Chat Completions tool message, Responses function_call_output);
 * Gemini's FunctionResponse.response must be an object and documents exactly these two keys. No other
 * model-visible tool result has this shape: committed results always project as `{ status, detail }`.
 * (A `text/plain` functionResponse part is media: providers send it as a document or file block.)
 */
export type ModelTextToolResponse = { output: string } | { error: string };

export function modelTextToolResponse(text: string, error = false): ModelTextToolResponse {
  return error ? { error: text } : { output: text };
}

export function readModelTextToolResponse(value: unknown): { text: string; error: boolean } | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const keys = Object.keys(record);
  if (keys.length !== 1) return undefined;
  if (keys[0] === 'output' && typeof record.output === 'string') return { text: record.output, error: false };
  if (keys[0] === 'error' && typeof record.error === 'string') return { text: record.error, error: true };
  return undefined;
}

export function calculateEffectiveSummaryMaxTokens(
  configuredTargetTokens: number | undefined,
  effectiveBodyTargetTokensInput: number
): number {
  const effectiveBodyTargetTokens = nonNegativeTokenCount(
    effectiveBodyTargetTokensInput,
    'effectiveBodyTargetTokens'
  );
  const configured = configuredTargetTokens === undefined
    ? SUMMARY_TARGET_TOKENS
    : positiveTokenCount(configuredTargetTokens, 'configuredTargetTokens');
  return Math.min(configured, SUMMARY_TARGET_TOKENS, effectiveBodyTargetTokens);
}

export type ContextPlanningFailureCode =
  | 'fixed_overhead_infeasible'
  | 'compression_request_too_large'
  | 'compressed_context_too_large'
  | 'finite_tail_too_large'
  | 'current_input_too_large'
  | 'atomic_group_too_large'
  | 'media_size_unknown';

export interface ContextPlanningFailure {
  status: 'error';
  code: ContextPlanningFailureCode;
  message: string;
  estimatedTokens: number;
  limitTokens: number;
  component?: keyof ProjectedRequestTokenBreakdown | 'compressionInput' | 'atomicGroup';
}

export interface ProjectedModelInput {
  /** Exact system instruction after provider-independent assembly. */
  systemInstruction?: string | MessageContent;
  /** Prefix applied by the selected model profile. */
  systemPromptPrefix?: string;
  /** Only schemas actually available under the frozen tool policy. */
  tools?: readonly unknown[];
  /** Durable model-visible history. Current input/addenda must not also be present below. */
  contextContents?: readonly MessageContent[];
  /** Already projected historical snapshots, attributed to their last surviving producer. */
  historySegmentByContent?: ReadonlyMap<MessageContent, string>;
  /** Exact current Turn request when it must be re-injected after compression. */
  currentInputContents?: readonly MessageContent[];
  /** Runtime deliveries that arrived after a native/text compression candidate was frozen. */
  runtimeDeliveryContents?: readonly MessageContent[];
  /** Rebuilt current task/process/child reminder. */
  turnReminderContents?: readonly MessageContent[];
  /** Provider envelope allowance measured by the adapter. */
  providerFramingTokens?: number;
}

export interface ProjectedRequestTokenBreakdown {
  /** Process-local costs collected during the ordinary token pass; never persisted. */
  historyTokensBySegment?: ReadonlyMap<string, number>;
  systemTokens: number;
  toolSchemaTokens: number;
  providerFramingTokens: number;
  contextTokens: number;
  currentInputTokens: number;
  runtimeDeliveryTokens: number;
  turnReminderTokens: number;
  /** Informational subtotal already included in the relevant content components. */
  mediaTokens: number;
  fixedTokens: number;
  bodyTokens: number;
  fullTokens: number;
}

export interface FullRequestPlanningInput {
  contextWindowTokens: number;
  /** A provider's independent pure-input cap, when one exists. */
  providerInputLimitTokens?: number;
  maxOutputTokens?: number;
  compressionThresholdTokens: number;
  breakdown: ProjectedRequestTokenBreakdown;
}

/**
 * Heuristic request accounting used to plan compression. It is deliberately not an ordinary
 * Provider-send admission contract: model-independent token estimates cannot authoritatively reject
 * a request that the Provider may accept.
 */
export interface FullRequestPlanningBudget {
  historyTokensBySegment?: ReadonlyMap<string, number>;
  contextWindowTokens: number;
  compressionThresholdTokens: number;
  providerInputLimitTokens?: number;
  outputReserveTokens: number;
  planningInputCapacityTokens: number;
  fixedTokens: number;
  bodyTokens: number;
  estimatedFullInputTokens: number;
  planningBodyRoomTokens: number;
  policyBodyRoomTokens: number;
  effectiveBodyTargetTokens: number;
  fixedOverPolicy: boolean;
  breakdown: ProjectedRequestTokenBreakdown;
}

export type CompressionRequestPreflightResult =
  | { status: 'ready'; budget: FullRequestPlanningBudget }
  | ContextPlanningFailure;

export function estimateProjectedModelInput(input: ProjectedModelInput): ProjectedRequestTokenBreakdown {
  return completeModelProjection(estimateProjectedModelInputWork(input));
}

export function* estimateProjectedModelInputWork(input: ProjectedModelInput): ModelProjectionWork<ProjectedRequestTokenBreakdown> {
  const context = input.contextContents ?? [];
  const currentInput = input.currentInputContents ?? [];
  const runtimeDeliveries = input.runtimeDeliveryContents ?? [];
  const reminder = input.turnReminderContents ?? [];
  const systemTokens = typeof input.systemInstruction === 'string'
    ? estimateTextTokens(input.systemInstruction)
    : input.systemInstruction
      ? (yield* estimateMessageContentsTokenWork([input.systemInstruction]))
      : 0;
  const prefixTokens = estimateTextTokens(input.systemPromptPrefix?.trim() ?? '');
  const toolEstimates: number[] = [];
  for (const tool of input.tools ?? []) { yield; toolEstimates.push(10 + estimateJsonTokens(tool)); }
  const toolSchemaTokens = safeSum(toolEstimates);
  const providerFramingTokens = nonNegativeTokenCount(input.providerFramingTokens ?? 0, 'providerFramingTokens');
  const historyTokensBySegment = new Map<string, number>();
  let contextTotal = 0;
  for (const content of context) {
    yield;
    const tokens = estimateMessageContentTokens(content);
    contextTotal += tokens;
    const segmentId = input.historySegmentByContent?.get(content);
    if (segmentId) historyTokensBySegment.set(segmentId, (historyTokensBySegment.get(segmentId) ?? 0) + tokens);
  }
  const contextTokens = nonNegativeTokenCount(contextTotal, 'contextTokens');
  const currentInputTokens = yield* estimateMessageContentsTokenWork(currentInput);
  const runtimeDeliveryTokens = yield* estimateMessageContentsTokenWork(runtimeDeliveries);
  const turnReminderTokens = yield* estimateMessageContentsTokenWork(reminder);
  const mediaTokens = safeSum([
    (yield* estimateMessageContentsMediaTokenWork(context)),
    (yield* estimateMessageContentsMediaTokenWork(currentInput)),
    (yield* estimateMessageContentsMediaTokenWork(runtimeDeliveries)),
    (yield* estimateMessageContentsMediaTokenWork(reminder)),
    input.systemInstruction && typeof input.systemInstruction !== 'string'
      ? (yield* estimateMessageContentsMediaTokenWork([input.systemInstruction]))
      : 0
  ]);
  const fixedTokens = safeSum([systemTokens, prefixTokens, toolSchemaTokens, providerFramingTokens]);
  const bodyTokens = safeSum([contextTokens, currentInputTokens, runtimeDeliveryTokens, turnReminderTokens]);
  return {
    ...(historyTokensBySegment.size ? { historyTokensBySegment } : {}),
    systemTokens: safeSum([systemTokens, prefixTokens]),
    toolSchemaTokens,
    providerFramingTokens,
    contextTokens,
    currentInputTokens,
    runtimeDeliveryTokens,
    turnReminderTokens,
    mediaTokens,
    fixedTokens,
    bodyTokens,
    fullTokens: safeSum([fixedTokens, bodyTokens])
  };
}

export function calculateFullRequestPlanningBudget(
  input: FullRequestPlanningInput
): FullRequestPlanningBudget {
  const contextWindowTokens = positiveTokenCount(input.contextWindowTokens, 'contextWindowTokens');
  const compressionThresholdTokens = positiveTokenCount(
    input.compressionThresholdTokens,
    'compressionThresholdTokens'
  );
  const providerInputLimitTokens = input.providerInputLimitTokens === undefined
    ? undefined
    : positiveTokenCount(input.providerInputLimitTokens, 'providerInputLimitTokens');
  const maxOutputTokens = input.maxOutputTokens === undefined
    ? DEFAULT_OUTPUT_RESERVE_TOKENS
    : positiveTokenCount(input.maxOutputTokens, 'maxOutputTokens');
  const outputReserveTokens = Math.max(DEFAULT_OUTPUT_RESERVE_TOKENS, maxOutputTokens);
  const planningInputCapacityTokens = providerInputLimitTokens
    ?? Math.max(0, contextWindowTokens - outputReserveTokens);
  const fixedTokens = nonNegativeTokenCount(input.breakdown.fixedTokens, 'breakdown.fixedTokens');
  const bodyTokens = nonNegativeTokenCount(input.breakdown.bodyTokens, 'breakdown.bodyTokens');
  const estimatedFullInputTokens = safeSum([fixedTokens, bodyTokens]);
  const planningBodyRoomTokens = Math.max(0, planningInputCapacityTokens - fixedTokens);
  const policyBodyRoomTokens = Math.max(0, compressionThresholdTokens - fixedTokens - 1);
  const fixedOverPolicy = fixedTokens >= compressionThresholdTokens;
  const { historyTokensBySegment, ...breakdown } = input.breakdown;
  return {
    ...(historyTokensBySegment ? { historyTokensBySegment } : {}),
    contextWindowTokens,
    compressionThresholdTokens,
    ...(providerInputLimitTokens === undefined ? {} : { providerInputLimitTokens }),
    outputReserveTokens,
    planningInputCapacityTokens,
    fixedTokens,
    bodyTokens,
    estimatedFullInputTokens,
    planningBodyRoomTokens,
    policyBodyRoomTokens,
    effectiveBodyTargetTokens: Math.min(
      MODEL_BODY_TARGET_TOKENS,
      planningBodyRoomTokens,
      fixedOverPolicy ? planningBodyRoomTokens : policyBodyRoomTokens
    ),
    fixedOverPolicy,
    breakdown: { ...breakdown, fullTokens: estimatedFullInputTokens }
  };
}

/**
 * Upper bound on how far Provider tokenization may exceed the local estimator before planning stops
 * trusting the anchor. A stale or unusual anchor must not be able to collapse the retained tail.
 */
export const MAX_PROVIDER_TOKEN_CALIBRATION_RATIO = 4;

/**
 * Ratio between Provider-observed tokens and the local estimator on the same frozen request.
 *
 * Compression budgets mix two units. The context window, the configured threshold and the body
 * target are Provider token facts, while every content measurement here comes from the
 * model-independent local estimator. That estimator is tuned for English prose and runs far below
 * real tokenization on CJK and code, so planning a retained tail directly against a Provider-unit
 * target keeps roughly this ratio's worth of extra real Context and re-crosses the threshold within
 * minutes. The same Provider-observed anchor that already level-triggers compression removes the
 * mismatch, so calibration costs no extra Provider call.
 */
export interface ProviderTokenCalibration {
  /** Provider-observed full-input tokens for the frozen request. */
  observedTokens: number;
  /** Local estimator total for that same request. */
  estimatedTokens: number;
  /** observedTokens / estimatedTokens, bounded to [1, MAX_PROVIDER_TOKEN_CALIBRATION_RATIO]. */
  ratio: number;
}

/** Identity calibration used whenever no Provider anchor covers the frozen request. */
export const UNCALIBRATED_PROVIDER_TOKENS: ProviderTokenCalibration = {
  observedTokens: 0,
  estimatedTokens: 0,
  ratio: 1
};

/**
 * Calibration only ever tightens planning. An estimator that over-counts already produces a
 * conservative plan, and widening it from a single observation could push the real request past the
 * Provider window, so the ratio is clamped at 1 from below.
 */
export function providerTokenCalibration(
  observedTokens: number,
  estimatedTokens: number
): ProviderTokenCalibration {
  const observed = nonNegativeTokenCount(observedTokens, 'observedTokens');
  const estimated = nonNegativeTokenCount(estimatedTokens, 'estimatedTokens');
  if (observed === 0 || estimated === 0) return UNCALIBRATED_PROVIDER_TOKENS;
  const ratio = Math.min(
    MAX_PROVIDER_TOKEN_CALIBRATION_RATIO,
    Math.max(1, observed / estimated)
  );
  return { observedTokens: observed, estimatedTokens: estimated, ratio };
}

/** Converts a local estimator measurement into the Provider unit the budgets are written in. */
export function calibrateEstimatorToProvider(
  tokens: number,
  calibration: ProviderTokenCalibration
): number {
  return Math.ceil(nonNegativeTokenCount(tokens, 'estimator tokens') * calibrationRatio(calibration));
}

/** Converts a Provider-unit budget into the local estimator unit that Context selection measures. */
export function calibrateProviderToEstimator(
  tokens: number,
  calibration: ProviderTokenCalibration
): number {
  return Math.floor(nonNegativeTokenCount(tokens, 'provider tokens') / calibrationRatio(calibration));
}

export interface CalibratedCompressionRoomsInput {
  budget: FullRequestPlanningBudget;
  calibration: ProviderTokenCalibration;
  /** Current input, runtime deliveries and the Turn reminder, in local estimator tokens. */
  irreducibleAddendaTokens: number;
  /** Configured Provider-unit body target; the frozen default applies when a Conversation has none. */
  bodyTargetTokens?: number;
}

/**
 * Compression planning rooms with one declared unit per field.
 *
 * Every `calibrated*` field is in Provider tokens, matching the context window, the configured
 * threshold and the body target. `hardContextRoomTokens` is converted back into estimator tokens
 * because it is compared against locally measured Context groups.
 */
export interface CalibratedCompressionRooms {
  calibration: ProviderTokenCalibration;
  /** Fixed overhead re-expressed in Provider tokens. */
  calibratedFixedTokens: number;
  /** Irreducible request addenda re-expressed in Provider tokens. */
  calibratedAddendaTokens: number;
  /** Provider-unit body room left by the Provider input capacity. */
  calibratedPlanningBodyRoomTokens: number;
  /** Provider-unit body target the retained Context must land under, after the room-share cap. */
  calibratedBodyTargetTokens: number;
  /** Room for the newest indivisible Context group, in local estimator tokens. */
  hardContextRoomTokens: number;
}

export function calculateCalibratedCompressionRooms(
  input: CalibratedCompressionRoomsInput
): CalibratedCompressionRooms {
  const { budget, calibration } = input;
  const configuredBodyTargetTokens = input.bodyTargetTokens === undefined
    ? MODEL_BODY_TARGET_TOKENS
    : positiveTokenCount(input.bodyTargetTokens, 'bodyTargetTokens');
  const calibratedFixedTokens = calibrateEstimatorToProvider(budget.fixedTokens, calibration);
  const calibratedAddendaTokens = calibrateEstimatorToProvider(
    nonNegativeTokenCount(input.irreducibleAddendaTokens, 'irreducibleAddendaTokens'),
    calibration
  );
  const calibratedPlanningBodyRoomTokens = Math.max(
    0,
    budget.planningInputCapacityTokens - calibratedFixedTokens
  );
  const calibratedPolicyBodyRoomTokens = Math.max(
    0,
    budget.compressionThresholdTokens - calibratedFixedTokens - 1
  );
  return {
    calibration,
    calibratedFixedTokens,
    calibratedAddendaTokens,
    calibratedPlanningBodyRoomTokens,
    calibratedBodyTargetTokens: Math.min(
      configuredBodyTargetTokens,
      calibratedPlanningBodyRoomTokens,
      budget.fixedOverPolicy
        ? calibratedPlanningBodyRoomTokens
        : Math.floor(calibratedPolicyBodyRoomTokens * MAX_LLM_COMPRESSION_BODY_TARGET_ROOM_SHARE)
    ),
    hardContextRoomTokens: calibrateProviderToEstimator(
      Math.max(0, calibratedPlanningBodyRoomTokens - calibratedAddendaTokens),
      calibration
    )
  };
}

/**
 * The text-summary limit handed to the summary writer. The retained tail reserves `summaryMaxTokens`
 * of the body target in Provider units, but the summary is written, shortened and cut with the local
 * estimator; handing it the same number let a summary take `ratio` times the room reserved for it.
 */
export function summaryTargetEstimatorTokens(
  summaryMaxTokens: number,
  calibration: ProviderTokenCalibration
): number {
  const reserved = nonNegativeTokenCount(summaryMaxTokens, 'summaryMaxTokens');
  return reserved === 0 ? 0 : Math.max(1, calibrateProviderToEstimator(reserved, calibration));
}

/** Retained-tail allowance in local estimator tokens, after reserving the Provider summary budget. */
export function calibratedTailBudgetTokens(
  rooms: CalibratedCompressionRooms,
  summaryMaxTokens: number
): number {
  return calibrateProviderToEstimator(
    Math.max(
      0,
      rooms.calibratedBodyTargetTokens
        - rooms.calibratedAddendaTokens
        - nonNegativeTokenCount(summaryMaxTokens, 'summaryMaxTokens')
    ),
    rooms.calibration
  );
}

function calibrationRatio(calibration: ProviderTokenCalibration): number {
  const ratio = calibration?.ratio;
  if (!Number.isFinite(ratio) || (ratio as number) < 1 || (ratio as number) > MAX_PROVIDER_TOKEN_CALIBRATION_RATIO) {
    throw new RangeError(`Provider token calibration ratio must be within [1, ${MAX_PROVIDER_TOKEN_CALIBRATION_RATIO}].`);
  }
  return ratio as number;
}

/** Compression-only admission. Ordinary requests are always sent unless a Provider rejects them. */
export function preflightCompressionRequest(
  input: FullRequestPlanningInput
): CompressionRequestPreflightResult {
  const budget = calculateFullRequestPlanningBudget(input);
  if (budget.fixedTokens > budget.planningInputCapacityTokens) {
    return planningFailure(
      'fixed_overhead_infeasible',
      budget.fixedTokens,
      budget.planningInputCapacityTokens,
      'fixedTokens',
      'System instructions, tool schemas and provider framing exceed the compression input capacity.'
    );
  }
  if (budget.estimatedFullInputTokens > budget.planningInputCapacityTokens) {
    return planningFailure(
      'compression_request_too_large',
      budget.estimatedFullInputTokens,
      budget.planningInputCapacityTokens,
      'compressionInput',
      'The complete compression request exceeds the compression provider input capacity.'
    );
  }
  return { status: 'ready', budget };
}

export interface AtomicContextGroup<T = MessageContent> {
  kind: 'message' | 'tool_exchange' | 'tool_results';
  items: T[];
  startIndex: number;
  endIndexExclusive: number;
  estimatedTokens: number;
  functionCallCount: number;
  functionResponseCount: number;
  complete: boolean;
}

/** Groups one assistant tool-call batch with every immediately following result message. */
export function groupAtomicMessageContents(contents: readonly MessageContent[]): AtomicContextGroup[] {
  return groupAtomicMessageContentRanges(contents).map((group) => {
    const items = contents.slice(group.startIndex, group.endIndexExclusive).map(cloneMessageContent);
    return {
      kind: group.kind,
      items,
      startIndex: group.startIndex,
      endIndexExclusive: group.endIndexExclusive,
      estimatedTokens: estimateMessageContentsTokens(items),
      functionCallCount: group.functionCallCount,
      functionResponseCount: group.functionResponseCount,
      complete: group.complete
    };
  });
}

type AtomicContextGroupRange = Omit<AtomicContextGroup, 'items' | 'estimatedTokens'>;

/** Shared grouping boundaries, without cloning or estimating content that a caller may not need. */
function groupAtomicMessageContentRanges(contents: readonly MessageContent[]): AtomicContextGroupRange[] {
  const groups: AtomicContextGroupRange[] = [];
  for (let index = 0; index < contents.length;) {
    const current = contents[index];
    const callCount = countFunctionCalls(current);
    if (callCount > 0) {
      let end = index + 1;
      let responseCount = 0;
      while (end < contents.length && isToolResultOnly(contents[end])) {
        responseCount += countFunctionResponses(contents[end]);
        end += 1;
      }
      groups.push({
        kind: 'tool_exchange',
        startIndex: index,
        endIndexExclusive: end,
        functionCallCount: callCount,
        functionResponseCount: responseCount,
        complete: responseCount >= callCount
      });
      index = end;
      continue;
    }
    if (isToolResultOnly(current)) {
      let end = index + 1;
      let responseCount = countFunctionResponses(current);
      while (end < contents.length && isToolResultOnly(contents[end])) {
        responseCount += countFunctionResponses(contents[end]);
        end += 1;
      }
      groups.push({
        kind: 'tool_results',
        startIndex: index,
        endIndexExclusive: end,
        functionCallCount: 0,
        functionResponseCount: responseCount,
        complete: false
      });
      index = end;
      continue;
    }
    groups.push({
      kind: 'message',
      startIndex: index,
      endIndexExclusive: index + 1,
      functionCallCount: 0,
      functionResponseCount: 0,
      complete: true
    });
    index += 1;
  }
  return groups;
}

export interface ContinuousTailPlan<T = MessageContent> {
  status: 'selected' | 'at_target';
  prefixGroups: AtomicContextGroup<T>[];
  tailGroups: AtomicContextGroup<T>[];
  prefixItems: T[];
  tailItems: T[];
  prefixTokens: number;
  tailTokens: number;
  protectedTailOverTarget: boolean;
}

/** Selects one continuous suffix. It never skips a large middle group to retain older small groups. */
export function selectContinuousAtomicTail<T>(
  groups: readonly AtomicContextGroup<T>[],
  tailBudgetTokensInput: number
): ContinuousTailPlan<T> {
  const tailBudgetTokens = nonNegativeTokenCount(tailBudgetTokensInput, 'tailBudgetTokens');
  if (groups.length === 0) {
    return {
      status: 'at_target', prefixGroups: [], tailGroups: [], prefixItems: [], tailItems: [],
      prefixTokens: 0, tailTokens: 0, protectedTailOverTarget: false
    };
  }
  let firstTailIndex = groups.length;
  let tailTokens = 0;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const next = safeSum([tailTokens, groups[index].estimatedTokens]);
    if (next > tailBudgetTokens) break;
    firstTailIndex = index;
    tailTokens = next;
  }
  let protectedTailOverTarget = false;
  if (firstTailIndex === groups.length) {
    firstTailIndex = groups.length - 1;
    tailTokens = groups[firstTailIndex].estimatedTokens;
    protectedTailOverTarget = tailTokens > tailBudgetTokens;
  }
  const prefixGroups = groups.slice(0, firstTailIndex).map(cloneAtomicGroup);
  const tailGroups = groups.slice(firstTailIndex).map(cloneAtomicGroup);
  return {
    status: prefixGroups.length === 0 ? 'at_target' : 'selected',
    prefixGroups,
    tailGroups,
    prefixItems: prefixGroups.flatMap((group) => group.items),
    tailItems: tailGroups.flatMap((group) => group.items),
    prefixTokens: safeSum(prefixGroups.map((group) => group.estimatedTokens)),
    tailTokens,
    protectedTailOverTarget
  };
}

export function planTextCompressionTail(input: {
  contents: readonly MessageContent[];
  effectiveBodyTargetTokens: number;
  summaryMaxTokens?: number;
  turnReminderTokens?: number;
  currentInputAddendumTokens?: number;
  hardBodyRoomTokens?: number;
}): ContinuousTailPlan | ContextPlanningFailure {
  const effectiveTarget = nonNegativeTokenCount(input.effectiveBodyTargetTokens, 'effectiveBodyTargetTokens');
  const summaryMax = Math.min(
    nonNegativeTokenCount(input.summaryMaxTokens ?? SUMMARY_TARGET_TOKENS, 'summaryMaxTokens'),
    SUMMARY_TARGET_TOKENS,
    effectiveTarget
  );
  const reserved = safeSum([
    summaryMax,
    nonNegativeTokenCount(input.turnReminderTokens ?? 0, 'turnReminderTokens'),
    nonNegativeTokenCount(input.currentInputAddendumTokens ?? 0, 'currentInputAddendumTokens')
  ]);
  const tailBudget = Math.max(0, effectiveTarget - reserved);
  const groups = groupAtomicMessageContents(input.contents);
  const selected = selectContinuousAtomicTail(groups, tailBudget);
  const latest = selected.tailGroups[selected.tailGroups.length - 1];
  if (latest && input.hardBodyRoomTokens !== undefined) {
    const hardLimit = nonNegativeTokenCount(input.hardBodyRoomTokens, 'hardBodyRoomTokens');
    if (latest.estimatedTokens > hardLimit) {
      return planningFailure(
        latest.kind === 'tool_exchange' ? 'atomic_group_too_large' : 'finite_tail_too_large',
        latest.estimatedTokens,
        hardLimit,
        latest.kind === 'tool_exchange' ? 'atomicGroup' : 'contextTokens',
        'The newest indivisible context group cannot fit in the provider input room.'
      );
    }
  }
  return selected;
}

export type ToolResultPriority = 'ordinary' | 'evidence' | 'error_or_receipt';

export type ToolResultRereadTarget =
  | { kind: 'process_output'; processRef?: string; cursor?: string }
  | { kind: 'file'; path: string; startLine?: number }
  | { kind: 'child_answer'; childRef: string };

export interface ToolResultProjectionInput {
  toolName: string;
  callId?: string;
  resultId?: string;
  status?: string;
  response: unknown;
  priority?: ToolResultPriority;
  reread?: ToolResultRereadTarget;
}

export interface ToolResultProjectionItem {
  toolName: string;
  callId?: string;
  resultId?: string;
  response: unknown;
  originalTokens: number;
  projectedTokens: number;
  allocatedTokens: number;
  truncated: boolean;
  /** Where the model continues reading a result cut at a line boundary; also stated in the response. */
  reread?: ToolResultRereadTarget;
}

export interface ToolResultBatchProjection {
  status: 'projected';
  items: ToolResultProjectionItem[];
  originalTokens: number;
  projectedTokens: number;
  mandatoryTokens: number;
  batchTargetTokens: number;
  mandatoryBatchOverTarget: boolean;
}

/**
 * Produces bounded model copies without mutating the source responses. Mandatory skeletons are
 * reserved first; the remaining batch budget is distributed by deterministic water filling.
 *
 * Results the model reads as text (a loaded skill, or a skills load refusal) are projected beside
 * the batch with their own allowance: a loaded skill is instructions the model must follow whole, so
 * the other results of the same call batch never cut it. The shared batch figures below
 * (mandatoryTokens, batchTargetTokens) describe the other results only.
 */
export function projectToolResultBatch(
  inputs: readonly ToolResultProjectionInput[],
  options: { perResultTokens?: number; batchTokens?: number; skillResultTokens?: number } = {}
): ToolResultBatchProjection {
  return completeModelProjection(projectToolResultBatchWork(inputs, options));
}

function* projectToolResultBatchWork(
  inputs: readonly ToolResultProjectionInput[],
  options: { perResultTokens?: number; batchTokens?: number; skillResultTokens?: number } = {},
  ownedResponseIndexes?: ReadonlySet<number>
): ModelProjectionWork<ToolResultBatchProjection> {
  const perResultTokens = positiveTokenCount(options.perResultTokens ?? TOOL_RESULT_MAX_TOKENS, 'perResultTokens');
  const batchTokens = positiveTokenCount(options.batchTokens ?? TOOL_RESULT_BATCH_MAX_TOKENS, 'batchTokens');
  const skillResultTokens = positiveTokenCount(
    options.skillResultTokens ?? SKILL_TOOL_RESULT_MAX_TOKENS,
    'skillResultTokens'
  );
  // Loaded skills of one batch share one allowance: each keeps its whole text when that fits,
  // otherwise the allowance is split evenly (water filling) so several large skills loaded together
  // stay bounded like one. Prepare each text once before assigning its final allowance.
  const measured: Array<ReturnType<typeof prepareTextToolResult>> = [];
  for (let index = 0; index < inputs.length; index++) { yield; measured.push(prepareTextToolResult(inputs[index], index)); }
  const skillIndexes = measured.flatMap((item, index) => (item?.toolName === SKILLS_TOOL_NAME ? [index] : []));
  const skillShares = new Map(waterFillTokens(
    skillIndexes.map((index) => measured[index]!.originalTokens),
    skillResultTokens
  ).map((share, position): [number, number] => [skillIndexes[position], share]));
  const dedicated: Array<ToolResultProjectionItem | undefined> = [];
  for (let index = 0; index < measured.length; index++) {
    yield; const item = measured[index];
    dedicated.push(item === undefined ? undefined : projectTextToolResult(item,
      item.toolName === SKILLS_TOOL_NAME ? skillShares.get(index)! : perResultTokens));
  }
  const shared = inputs.flatMap((input, index) => dedicated[index] ? [] : [{ input, index }]);
  const prepared: PreparedToolResult[] = [];
  for (const { input, index } of shared) {
    yield;
    prepared.push(prepareToolResult(input, index, perResultTokens, undefined, ownedResponseIndexes?.has(index) === true));
  }
  const mandatoryTokens = safeSum(prepared.map((item) => item.baseTokens));
  const remaining = Math.max(0, batchTokens - mandatoryTokens);
  const allocations = allocateToolResultPreviewTokens(prepared, remaining);
  const sharedItems = new Map<number, ToolResultProjectionItem>();
  for (let position = 0; position < prepared.length; position++) {
    yield; const item = prepared[position];
    const target = safeSum([item.baseTokens, allocations[position]]);
    sharedItems.set(shared[position].index, projectPreparedToolResult(item, target));
  }
  const items = inputs.map((_, index) => dedicated[index] ?? sharedItems.get(index)!);
  return {
    status: 'projected',
    items,
    originalTokens: safeSum(items.map((item) => item.originalTokens)),
    projectedTokens: safeSum(items.map((item) => item.projectedTokens)),
    mandatoryTokens,
    batchTargetTokens: batchTokens,
    mandatoryBatchOverTarget: mandatoryTokens > batchTokens
  };
}

/** The same bounded result and separate media blocks used by full-request tool responses.
 * The caller freezes this copy before native delivery; the original ToolModelResult stays intact.
 */
export function projectNativeToolResultOutput(
  toolName: string,
  raw: unknown,
  catalog: ReadonlyModelHandleCatalog
): NonNullable<OpenAIResponsesToolOutput['output']> {
  const split = splitStoredToolResponseAttachments(raw);
  const projected = projectToolResultBatch([{
    toolName,
    response: projectToolResultForModel(toolName, split.value, catalog)
  }]).items[0].response;
  const text = readModelTextToolResponse(projected)?.text ?? stableJson(projected);
  if (split.parts.length === 0) return text;
  return [
    { type: 'input_text', text },
    ...split.parts.map(({ inlineData }): Record<string, unknown> => {
      const type = isAudioInputMime(inlineData.mimeType) ? 'input_audio'
        : inlineData.mimeType.startsWith('image/') ? 'input_image' : 'input_file';
      if (typeof inlineData.data === 'string') {
        if (type === 'input_audio') return responsesAudioBlock(inlineData.mimeType, inlineData.data);
        const dataUrl = `data:${inlineData.mimeType};base64,${inlineData.data}`;
        return type === 'input_image'
          ? { type, image_url: dataUrl }
          : { type, file_data: dataUrl, ...(inlineData.name ? { filename: inlineData.name } : {}) };
      }
      return {
        type, mimeType: inlineData.mimeType,
        ...(inlineData.attachmentId ? { attachmentId: inlineData.attachmentId } : {}),
        ...(inlineData.sourcePath ? { sourcePath: inlineData.sourcePath } : {}),
        ...(inlineData.sha256 ? { sha256: inlineData.sha256 } : {}),
        ...(inlineData.name ? { name: inlineData.name } : {})
      };
    })
  ];
}

/** Only result text belongs to the shared result allowance; media keeps its separate accounting. */
export function nativeToolOutputTextTokens(output: OpenAIResponsesToolOutput['output']): number {
  if (output === undefined) return 0;
  return typeof output === 'string' ? estimateTextTokens(output)
    : safeSum(output.map(block => block.type === 'input_text' && typeof block.text === 'string'
      ? estimateTextTokens(block.text) : 0));
}

/** Splits `total` over `demands`: small demands are met whole, the rest share what remains evenly. */
function waterFillTokens(demands: readonly number[], total: number): number[] {
  const shares = demands.map(() => 0);
  let remaining = total;
  const order = demands.map((demand, index) => ({ demand, index })).sort((left, right) => left.demand - right.demand || left.index - right.index);
  order.forEach(({ demand, index }, position) => {
    const share = Math.min(demand, Math.floor(remaining / (order.length - position)));
    shares[index] = share;
    remaining -= share;
  });
  return shares;
}

/**
 * The text-form projection of a `skills` result (see ModelTextToolResponse), or of a result already
 * in text form. A loaded skill keeps its own SKILL_TOOL_RESULT_MAX_TOKENS allowance; when it still does
 * not fit, the head of its body is kept up to a line boundary and the text says where it was cut and
 * how to read the rest, with the same place as a structured rereadHint. Undefined for other results.
 */
interface PreparedTextToolResult {
  input: ToolResultProjectionInput;
  toolName: string;
  skill: ReturnType<typeof loadedSkillFromToolResult>;
  error: boolean;
  fullText: string;
  originalTokens: number;
}

function prepareTextToolResult(
  rawInput: ToolResultProjectionInput,
  index: number,
  retainedOriginalTokens?: number
): PreparedTextToolResult | undefined {
  const toolName = requireText(rawInput.toolName, `toolResults[${index}].toolName`);
  const skill = toolName === SKILLS_TOOL_NAME ? loadedSkillFromToolResult(rawInput.response) : undefined;
  const failure = toolName === SKILLS_TOOL_NAME && !skill ? skillLoadFailureText(rawInput.response) : undefined;
  const existing = !skill && failure === undefined ? readModelTextToolResponse(rawInput.response) : undefined;
  if (!skill && failure === undefined && !existing) return undefined;
  const error = failure !== undefined || existing?.error === true;
  const fullText = skill ? renderLoadedSkill(skill, skill.body) : failure ?? existing!.text;
  return {
    input: rawInput, toolName, skill, error, fullText,
    originalTokens: retainedOriginalTokens ?? estimateJsonTokens(modelTextToolResponse(fullText, error))
  };
}

function projectTextToolResult(prepared: PreparedTextToolResult, allocatedTokens: number): ToolResultProjectionItem {
  const { input, toolName, skill, error, fullText, originalTokens } = prepared;
  if (agentReportTool(toolName)) allocatedTokens *= 3;
  const measure = (text: string): number => estimateJsonTokens(modelTextToolResponse(text, error));
  let text = fullText;
  let reread: ToolResultRereadTarget | undefined;
  if (originalTokens > allocatedTokens) {
    const rendered = skill ? renderSkillWithinTokens(skill, allocatedTokens, 'tool_result', measure) : undefined;
    if (rendered) {
      text = rendered.text;
      if (rendered.rereadStartLine !== undefined) {
        reread = { kind: 'file', path: skill!.entryPath, startLine: rendered.rereadStartLine };
      }
    } else {
      text = textHeadWithinTokens(fullText, allocatedTokens, measure);
    }
  }
  const response = modelTextToolResponse(text, error);
  return {
    toolName,
    ...(input.callId ? { callId: input.callId } : {}),
    ...(input.resultId ? { resultId: input.resultId } : {}),
    response,
    originalTokens,
    projectedTokens: text === fullText ? originalTokens : estimateJsonTokens(response),
    allocatedTokens,
    truncated: text !== fullText,
    ...(reread ? { reread } : {})
  };
}

/**
 * The head of a text result up to a line boundary, followed by a statement of what was left out.
 * Only a single line longer than the whole allowance is cut inside the line.
 */
function textHeadWithinTokens(text: string, maxTokens: number, measure: (text: string) => number): string {
  const lines = text.split('\n');
  const render = (shown: number): string => [
    ...lines.slice(0, shown),
    `[Truncated: lines ${shown + 1}-${lines.length} of this result did not fit in the model context.]`
  ].join('\n');
  let low = 1;
  let high = lines.length - 1;
  let best: string | undefined;
  while (low <= high) {
    const shown = Math.floor((low + high) / 2);
    const candidate = render(shown);
    if (measure(candidate) <= maxTokens) {
      best = candidate;
      low = shown + 1;
    } else {
      high = shown - 1;
    }
  }
  if (best !== undefined) return best;
  // Not even the first line fits: keep the beginning of it rather than nothing.
  const notice = `\n[Truncated: only the beginning of this result fits in the model context; it has ${text.length} `
    + `characters on ${lines.length} line(s).]`;
  let chars = 0;
  for (let size = Math.floor(text.length / 2); size >= 1; size = Math.floor(size / 2)) {
    while (chars + size <= text.length && measure(`${text.slice(0, chars + size)}…${notice}`) <= maxTokens) chars += size;
  }
  return `${text.slice(0, chars)}…${notice}`;
}

export interface ModelWindowProjection {
  contents: MessageContent[];
  tokenCount: number;
  mediaTokens: number;
  toolResultBatches: ToolResultBatchProjection[];
  mandatoryBatchOverTarget: boolean;
  uniqueManagedMediaBodyCount: number;
  suppressedManagedMediaBodyCount: number;
}

export interface ManagedMediaBodyProjectionState {
  seenAttachmentMetadata: Map<string, string>;
  uniqueBodyCount: number;
  suppressedBodyCount: number;
}

export function createManagedMediaBodyProjectionState(): ManagedMediaBodyProjectionState {
  return {
    seenAttachmentMetadata: new Map<string, string>(),
    uniqueBodyCount: 0,
    suppressedBodyCount: 0
  };
}

export interface StoredModelFacingContextItem {
  segmentId?: string;
  segmentKind: string;
  messageRole: string | null;
  contentType: string;
  content: string;
}

/**
 * Native reasoning `configuration_update` items are transport-only: they select the reasoning
 * effort for subsequent responses but carry no semantic content. They must never reach the
 * standalone /responses/compact endpoint or a text-summary input; after a compaction the rebase
 * re-applies the effective effort as one fresh update before the next user message.
 */
export const NATIVE_CONFIGURATION_UPDATE_ITEM_TYPE = 'configuration_update';

export interface NativeConfigurationUpdateFact {
  /** Reasoning effort selected by the update, when declared. */
  effort?: string;
}

export function isNativeConfigurationUpdatePart(part: ContentPart): boolean {
  if (!('providerContext' in part)) return false;
  if (part.providerContext.itemType === NATIVE_CONFIGURATION_UPDATE_ITEM_TYPE) return true;
  return asRecord(part.providerContext.rawItem)?.type === NATIVE_CONFIGURATION_UPDATE_ITEM_TYPE;
}

export function nativeConfigurationUpdateEffort(part: ContentPart): string | undefined {
  if (!('providerContext' in part)) return undefined;
  if (part.providerContext.itemType !== NATIVE_CONFIGURATION_UPDATE_ITEM_TYPE
    && asRecord(part.providerContext.rawItem)?.type !== NATIVE_CONFIGURATION_UPDATE_ITEM_TYPE) {
    return undefined;
  }
  const raw = asRecord(part.providerContext.rawItem);
  const reasoning = asRecord(raw?.reasoning);
  return optionalText(reasoning?.effort);
}

/** Collects every configuration_update in model-facing chronological order. */
export function collectNativeConfigurationUpdates(
  contents: readonly MessageContent[]
): NativeConfigurationUpdateFact[] {
  const updates: NativeConfigurationUpdateFact[] = [];
  for (const content of contents) {
    for (const part of content.parts) {
      if (!isNativeConfigurationUpdatePart(part)) continue;
      const effort = nativeConfigurationUpdateEffort(part);
      updates.push(effort === undefined ? {} : { effort });
    }
  }
  return updates;
}

/**
 * Outbound-projection-only filter for compression-bound windows: drops configuration_update items
 * while preserving every semantic item in its original chronological position. The durable stored
 * Context is never mutated; callers send the returned contents and keep the update facts for the
 * post-compression rebase.
 */
export function stripNativeConfigurationUpdates(contents: readonly MessageContent[]): {
  contents: MessageContent[];
  removedCount: number;
  updates: NativeConfigurationUpdateFact[];
} {
  const updates: NativeConfigurationUpdateFact[] = [];
  const stripped: MessageContent[] = [];
  for (const content of contents) {
    if (!content.parts.some(isNativeConfigurationUpdatePart)) {
      stripped.push(cloneMessageContent(content));
      continue;
    }
    const retained: ContentPart[] = [];
    for (const part of content.parts) {
      if (isNativeConfigurationUpdatePart(part)) {
        const effort = nativeConfigurationUpdateEffort(part);
        updates.push(effort === undefined ? {} : { effort });
      } else {
        retained.push(cloneJsonValue(part) as ContentPart);
      }
    }
    // An update-only carrier has no semantic content left; the rebase re-applies the effort.
    if (retained.length > 0) stripped.push({ role: content.role, parts: retained });
  }
  return { contents: stripped, removedCount: updates.length, updates };
}

/**
 * Scans durable stored Context items for configuration_update facts without altering them.
 * A configuration_update is a provider item, so it can only sit inside stored MessageContent:
 * message and compression segments. Tool pairs and Runtime Deliveries are rendered from kernel
 * facts into function and text parts that never hold one; they are not projected here, since that
 * would need the complete model handle catalog of the window.
 */
export function collectStoredNativeConfigurationUpdates(
  items: readonly StoredModelFacingContextItem[]
): NativeConfigurationUpdateFact[] {
  return collectNativeConfigurationUpdates(items.flatMap((item) => storedMessageContents(item) ?? []));
}

/**
 * Decodes the Reliable Context envelopes before applying the ordinary/native shared projection.
 * This is intentionally pure: callers keep the stored CAS bytes unchanged.
 */
export function projectStoredModelFacingWindow(
  items: readonly StoredModelFacingContextItem[],
  attachmentCatalogState: AttachmentCatalogState | unknown = { catalog: [], placements: [] },
  seededModelHandleCatalog: ReadonlyModelHandleCatalog | unknown = { entries: [] }
): ModelWindowProjection {
  const state = normalizeAttachmentCatalogState(attachmentCatalogState);
  const seededHandles = prepareModelHandleCatalog(seededModelHandleCatalog);
  const discoveredCatalog = buildModelHandleCatalog(
    [...items.map((item) => item.content), state.catalog],
    seededHandles
  );
  // Current requests already froze registry-owned attachment addresses. Raw context fields must
  // not invent another F address for an invisible/foreign Attachment. Unmarked frozen requests
  // retain their original projection scope for replay.
  const modelHandleCatalog = prepareModelHandleCatalog(seededHandles.identityContractRevision !== undefined
    ? { ...discoveredCatalog, entries: discoveredCatalog.entries.filter(entry => entry.kind !== 'attachment'
      || modelHandleRef(seededHandles, 'attachment', entry.target) === entry.ref) }
    : discoveredCatalog);
  const segmentIds = items.map((item, index) => item.segmentId?.trim() || `stored-context-item-${index}`);
  const renderedState = renderAttachmentCatalogState(
    state,
    segmentIds,
    (entry) => {
      const ref = modelHandleRef(modelHandleCatalog, 'attachment', entry.attachmentId);
      if (!ref) throw new Error(`Attachment ${entry.attachmentId} has no model handle.`);
      return ref;
    }
  );
  const contents: MessageContent[] = [];
  const placements = createAttachmentPlacementQueue((content) => contents.push(content));
  items.forEach((item, index) => {
    const itemContents = storedContextItemContents(item, modelHandleCatalog);
    const toolResults = item.segmentKind === 'tool_pair' && isToolResultContents(itemContents);
    placements.enter(toolResults);
    contents.push(...itemContents);
    placements.leave(toolResults, renderedState.afterSegment.get(segmentIds[index]));
  });
  placements.release();
  return projectOrdinaryModelWindow(contents, modelHandleCatalog);
}

/** An immutable, repeatable source. Each read owns just one stored Context body. */
export interface StoredModelFacingContextSource {
  length: number;
  read(index: number): Promise<StoredModelFacingContextItem>;
}

type StoredToolResultDemand =
  | { kind: 'text'; originalTokens: number; skill: boolean }
  | ({ kind: 'shared'; baseTokens: number; measurement: ToolResultTokenMeasurement } & ToolResultPreviewDemand);

interface StoredToolGroupRange {
  startItem: number;
  startContent: number;
  endItem: number;
  endContentExclusive: number;
  demands: StoredToolResultDemand[];
}

/**
 * Exact projectStoredModelFacingWindow(items).tokenCount for its default empty catalogs.
 * Discover handles before rendering (later results can name earlier bodies), then reduce closed
 * atomic groups with the same batch allocation and one window-wide media state. Only scalar demand
 * facts survive between items, even for a group containing arbitrarily many large tool results.
 * Earlier items in a cross-item group are reread at closure; the current decoded item is reused so
 * compression bodies containing many groups are never reread once for each internal group.
 * Memory is bounded by two stored items plus handle/media facts and the open group's scalar demands;
 * an individual stored body remains indivisible. There is no retained history body cache.
 */
export async function estimateStoredModelFacingWindowTokens(source: StoredModelFacingContextSource): Promise<number> {
  const builder = createModelHandleCatalogBuilder();
  let readCount = 0;
  let readCharacters = 0;
  const read = async (index: number): Promise<StoredModelFacingContextItem> => {
    const item = await source.read(index);
    readCount += 1;
    readCharacters += item.content.length;
    if (readCount >= 32 || readCharacters >= 512 * 1024) {
      readCount = 0;
      readCharacters = 0;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    return item;
  };
  for (let index = 0; index < source.length; index += 1) builder.add((await read(index)).content);
  const handles = prepareModelHandleCatalog(builder.finish());
  const mediaState = createManagedMediaBodyProjectionState();
  let tokenCount = 0;
  let contentCount = 0;
  let currentItem = -1;
  let currentContents: MessageContent[] = [];
  let pending: StoredToolGroupRange | undefined;
  const countContent = async (content: MessageContent): Promise<void> => {
    const projected = suppressRepeatedManagedMediaBodies([content], handles, mediaState);
    tokenCount = safeSum([tokenCount, estimateMessageContentsTokens(projected)]);
    contentCount += 1;
    if (contentCount % 64 === 0) await new Promise<void>(resolve => setImmediate(resolve));
  };
  const closeGroup = async (): Promise<void> => {
    if (!pending) return;
    const group = pending;
    pending = undefined;
    const allocations = allocateStoredToolResultTokens(group.demands);
    let responseIndex = 0;
    for (let itemIndex = group.startItem; itemIndex <= group.endItem; itemIndex += 1) {
      const contents = itemIndex === currentItem ? currentContents
        : storedContextItemContents(await read(itemIndex), handles);
      const start = itemIndex === group.startItem ? group.startContent : 0;
      const end = itemIndex === group.endItem ? group.endContentExclusive : contents.length;
      for (let contentIndex = start; contentIndex < end; contentIndex += 1) {
        const content = contents[contentIndex];
        const parts = content.parts.map((part): ContentPart => {
          if (!('functionResponse' in part)) return part;
          const index = responseIndex++;
          const input = storedToolResultInput(part);
          const demand = group.demands[index];
          const text = prepareTextToolResult(input, index, demand.kind === 'text' ? demand.originalTokens : undefined);
          const response = text ? projectTextToolResult(text, allocations[index]).response
            : projectPreparedToolResult(prepareToolResult(input, index, TOOL_RESULT_MAX_TOKENS,
              demand.kind === 'shared' ? demand.measurement : undefined), allocations[index]).response;
          return { ...part, functionResponse: { ...part.functionResponse, response } };
        });
        await countContent({ ...content, parts });
      }
    }
  };
  for (let itemIndex = 0; itemIndex < source.length; itemIndex += 1) {
    currentItem = itemIndex;
    currentContents = storedContextItemContents(await read(itemIndex), handles);
    for (let contentIndex = 0; contentIndex < currentContents.length; contentIndex += 1) {
      const content = currentContents[contentIndex];
      const callCount = countFunctionCalls(content);
      const toolResult = isToolResultOnly(content);
      // A call starts a new group; every consecutive result belongs to the preceding group,
      // including interleaved/unmatched results. Never infer a boundary from matching call ids.
      if (callCount > 0 || !toolResult) await closeGroup();
      if (callCount === 0 && !toolResult) {
        await countContent(content);
        continue;
      }
      pending ??= { startItem: itemIndex, startContent: contentIndex,
        endItem: itemIndex, endContentExclusive: contentIndex + 1, demands: [] };
      pending.endItem = itemIndex;
      pending.endContentExclusive = contentIndex + 1;
      for (const part of content.parts) {
        if (!('functionResponse' in part)) continue;
        const input = storedToolResultInput(part);
        const index = pending.demands.length;
        const text = prepareTextToolResult(input, index);
        if (text) {
          pending.demands.push({ kind: 'text', originalTokens: text.originalTokens,
            skill: text.toolName === SKILLS_TOOL_NAME });
        } else {
          const prepared = prepareToolResult(input, index, TOOL_RESULT_MAX_TOKENS);
          pending.demands.push({ kind: 'shared', baseTokens: prepared.baseTokens, measurement: prepared.measurement,
            demandTokens: prepared.demandTokens, shortExactEligible: prepared.shortExactEligible,
            input: { priority: input.priority } });
        }
      }
    }
  }
  await closeGroup();
  return tokenCount;
}

function storedToolResultInput(part: Extract<ContentPart, { functionResponse: unknown }>): ToolResultProjectionInput {
  return { toolName: part.functionResponse.name, ...(part.id ? { callId: part.id } : {}),
    response: part.functionResponse.response, priority: toolResultPriority(part.functionResponse.response) };
}

function allocateStoredToolResultTokens(demands: readonly StoredToolResultDemand[]): number[] {
  const skillIndexes: number[] = [];
  const shared: Array<Extract<StoredToolResultDemand, { kind: 'shared' }>> = [];
  const sharedIndexes: number[] = [];
  const allocations = demands.map((demand, index) => {
    if (demand.kind === 'text') {
      if (demand.skill) skillIndexes.push(index);
      return TOOL_RESULT_MAX_TOKENS;
    }
    shared.push(demand);
    sharedIndexes.push(index);
    return demand.baseTokens;
  });
  const skillShares = waterFillTokens(skillIndexes.map(index =>
    (demands[index] as Extract<StoredToolResultDemand, { kind: 'text' }>).originalTokens), SKILL_TOOL_RESULT_MAX_TOKENS);
  skillIndexes.forEach((index, position) => { allocations[index] = skillShares[position]; });
  const mandatoryTokens = safeSum(shared.map(item => item.baseTokens));
  const shares = allocateToolResultPreviewTokens(shared, Math.max(0, TOOL_RESULT_BATCH_MAX_TOKENS - mandatoryTokens));
  sharedIndexes.forEach((index, position) => { allocations[index] = safeSum([allocations[index], shares[position]]); });
  return allocations;
}

/**
 * Whether one Context item rendered as tool results only: a completed tool_pair renders one user
 * content holding its function response. A native call occurrence renders a model content instead.
 */
export function isToolResultContents(contents: readonly MessageContent[]): boolean {
  return contents.length > 0 && contents.every((content) =>
    content.role === 'user'
    && content.parts.length > 0
    && content.parts.every((part) => 'functionResponse' in part));
}

/** See {@link createAttachmentPlacementQueue}. */
export interface AttachmentPlacementQueue {
  /** Before an item's contents: any item but a completed tool_pair ends the run of tool results. */
  enter(toolResults: boolean): void;
  /** After an item's contents: its frozen placement, held back while the item is part of a run of tool results. */
  leave(toolResults: boolean, placement: MessageContent | undefined): void;
  /** Emits every held placement; also called once after the last Context item. */
  release(): void;
}

/**
 * Emits the attachment catalog placement frozen after each Context item. A placement anchored on a
 * completed tool_pair waits for the end of that run of consecutive tool results, so it never splits
 * the results of one parallel call batch: Chat Completions rejects an assistant `tool_calls` message
 * that is not followed by a `tool` message for each call, Gemini rejects a model turn whose function
 * calls are not answered by as many function response parts (both live 400s for a catalog between
 * two results), and Claude needs the tool_result blocks first in the next user message
 * (https://platform.claude.com/docs/en/agents-and-tools/tool-use/handle-tool-calls). Held placements
 * keep their order and their rendered bytes; a placement after a lone tool result, or after any
 * other item, lands exactly where it did before.
 */
export function createAttachmentPlacementQueue(emit: (content: MessageContent) => void): AttachmentPlacementQueue {
  const held: MessageContent[] = [];
  const release = (): void => {
    for (const placement of held.splice(0)) emit(placement);
  };
  return {
    enter(toolResults) {
      if (!toolResults) release();
    },
    leave(toolResults, placement) {
      if (!placement) return;
      if (toolResults) held.push(placement);
      else emit(placement);
    },
    release
  };
}

/** Common ordinary/native model-visible representation: same items, same result previews. */
export function projectOrdinaryModelWindow(
  contents: readonly MessageContent[],
  modelHandleCatalogInput: ReadonlyModelHandleCatalog | unknown = { entries: [] },
  mediaState: ManagedMediaBodyProjectionState = createManagedMediaBodyProjectionState()
): ModelWindowProjection {
  const projection = projectOrdinaryModelWindowContents(contents, modelHandleCatalogInput, mediaState);
  return {
    contents: projection.contents,
    tokenCount: estimateMessageContentsTokens(projection.contents),
    mediaTokens: estimateMessageContentsMediaTokens(projection.contents),
    toolResultBatches: projection.toolResultBatches,
    mandatoryBatchOverTarget: projection.mandatoryBatchOverTarget,
    uniqueManagedMediaBodyCount: projection.uniqueManagedMediaBodyCount,
    suppressedManagedMediaBodyCount: projection.suppressedManagedMediaBodyCount
  };
}

/** Same exact model-visible projection, without aggregate estimates discarded by transport callers.
 * Tool-result budgeting and truncation still run in the shared core before contents are returned. */
export function projectOrdinaryModelContents(
  contents: readonly MessageContent[],
  modelHandleCatalogInput: ReadonlyModelHandleCatalog | unknown = { entries: [] },
  mediaState: ManagedMediaBodyProjectionState = createManagedMediaBodyProjectionState()
): MessageContent[] {
  return completeModelProjection(projectOrdinaryModelContentsWork(contents, modelHandleCatalogInput, mediaState));
}

export function* projectOrdinaryModelContentsWork(
  contents: readonly MessageContent[],
  modelHandleCatalogInput: ReadonlyModelHandleCatalog | unknown = { entries: [] },
  mediaState: ManagedMediaBodyProjectionState = createManagedMediaBodyProjectionState()
): ModelProjectionWork<MessageContent[]> {
  return (yield* projectOrdinaryModelWindowWork(contents, modelHandleCatalogInput, mediaState)).contents;
}

function projectOrdinaryModelWindowContents(
  contents: readonly MessageContent[],
  modelHandleCatalogInput: ReadonlyModelHandleCatalog | unknown,
  mediaState: ManagedMediaBodyProjectionState
): Omit<ModelWindowProjection, 'tokenCount' | 'mediaTokens'> {
  return completeModelProjection(projectOrdinaryModelWindowWork(contents, modelHandleCatalogInput, mediaState));
}

function* projectOrdinaryModelWindowWork(
  contents: readonly MessageContent[],
  modelHandleCatalogInput: ReadonlyModelHandleCatalog | unknown,
  mediaState: ManagedMediaBodyProjectionState
): ModelProjectionWork<Omit<ModelWindowProjection, 'tokenCount' | 'mediaTokens'>> {
  const projected: MessageContent[] = [];
  const ownedResponseContents = new Set<number>();
  for (const content of contents) {
    yield;
    const ownership = { plainData: true };
    projected.push(cloneJsonValue(content, new WeakMap<object, unknown>(), ownership) as MessageContent);
    if (ownership.plainData) ownedResponseContents.add(projected.length - 1);
  }
  const batches: ToolResultBatchProjection[] = [];
  for (const group of groupAtomicMessageContentRanges(projected)) {
    yield;
    if (group.kind !== 'tool_exchange' && group.kind !== 'tool_results') continue;
    const refs: Array<{ contentIndex: number; partIndex: number; part: Extract<ContentPart, { functionResponse: unknown }> }> = [];
    for (let contentIndex = group.startIndex; contentIndex < group.endIndexExclusive; contentIndex += 1) {
      projected[contentIndex].parts.forEach((part, partIndex) => {
        if ('functionResponse' in part) refs.push({ contentIndex, partIndex, part });
      });
    }
    if (refs.length === 0) continue;
    const batch = yield* projectToolResultBatchWork(refs.map(({ part }) => ({
      toolName: part.functionResponse.name,
      ...(part.id ? { callId: part.id } : {}),
      response: part.functionResponse.response,
      priority: toolResultPriority(part.functionResponse.response)
    })), {}, new Set(refs.flatMap((ref, index) => ownedResponseContents.has(ref.contentIndex) ? [index] : [])));
    batches.push(batch);
    refs.forEach((ref, index) => {
      const original = ref.part;
      projected[ref.contentIndex].parts[ref.partIndex] = {
        ...original,
        functionResponse: {
          ...original.functionResponse,
          response: batch.items[index].response
        }
      };
    });
  }
  const uniqueBefore = mediaState.uniqueBodyCount;
  const suppressedBefore = mediaState.suppressedBodyCount;
  const mediaProjected = yield* suppressRepeatedManagedMediaBodiesWork(
    projected,
    modelHandleCatalogInput,
    mediaState
  );
  return {
    contents: mediaProjected,
    toolResultBatches: batches,
    mandatoryBatchOverTarget: batches.some((batch) => batch.mandatoryBatchOverTarget),
    uniqueManagedMediaBodyCount: mediaState.uniqueBodyCount - uniqueBefore,
    suppressedManagedMediaBodyCount: mediaState.suppressedBodyCount - suppressedBefore
  };
}

/** Preserve provider-canonical items while seeding managed-media tracking for later ordinary input. */
export function preserveCanonicalModelContents(
  contents: readonly MessageContent[],
  state: ManagedMediaBodyProjectionState
): MessageContent[] {
  return completeModelProjection(preserveCanonicalModelContentsWork(contents, state));
}

export function* preserveCanonicalModelContentsWork(
  contents: readonly MessageContent[], state: ManagedMediaBodyProjectionState
): ModelProjectionWork<MessageContent[]> {
  // Native compact output is already the canonical next window, including raw provider items and
  // retained messages. Observe managed media for the ordinary tail without changing this window or
  // claiming its repeated bodies were suppressed.
  for (const content of contents) {
    yield;
    for (const part of content.parts) {
      if ('inlineData' in part) rememberManagedMediaBody(part, state);
      if ('functionResponse' in part) {
        for (const media of part.functionResponse.parts ?? []) {
          if (isModelToolResponseMultimodalMimeType(media.inlineData.mimeType)) {
            rememberManagedMediaBody(media, state);
          }
        }
      }
    }
  }
  const projected: MessageContent[] = [];
  for (const content of contents) { yield; projected.push(cloneMessageContent(content)); }
  return projected;
}

/**
 * Keeps the first model-visible body for each managed Attachment and replaces later bodies with an
 * explicit short-reference observation. Function-response pairing remains intact: nested repeats are
 * removed from parts and described inside the same response object.
 */
export function suppressRepeatedManagedMediaBodies(
  contents: readonly MessageContent[],
  modelHandleCatalogInput: ReadonlyModelHandleCatalog | unknown = { entries: [] },
  state: ManagedMediaBodyProjectionState = createManagedMediaBodyProjectionState()
): MessageContent[] {
  return completeModelProjection(suppressRepeatedManagedMediaBodiesWork(contents, modelHandleCatalogInput, state));
}

function* suppressRepeatedManagedMediaBodiesWork(
  contents: readonly MessageContent[],
  modelHandleCatalogInput: ReadonlyModelHandleCatalog | unknown,
  state: ManagedMediaBodyProjectionState
): ModelProjectionWork<MessageContent[]> {
  const modelHandleCatalog = prepareModelHandleCatalog(modelHandleCatalogInput);
  const projected: MessageContent[] = [];
  for (const content of contents) {
    yield;
    projected.push({
    role: content.role,
    parts: content.parts.map((part): ContentPart => {
      if ('inlineData' in part) {
        const omission = repeatedManagedMediaOmission(part, modelHandleCatalog, state);
        if (!omission) return cloneJsonValue(part) as InlineDataPart;
        const { inlineData: _inlineData, ...metadata } = part;
        return { ...metadata, text: stableJson(omission) };
      }
      if ('functionResponse' in part && part.functionResponse.parts?.length) {
        const retained: InlineDataPart[] = [];
        const omissions: Record<string, unknown>[] = [];
        for (const inlinePart of part.functionResponse.parts) {
          if (!isModelToolResponseMultimodalMimeType(inlinePart.inlineData.mimeType)) {
            retained.push(cloneJsonValue(inlinePart) as InlineDataPart);
            continue;
          }
          const omission = repeatedManagedMediaOmission(inlinePart, modelHandleCatalog, state);
          if (omission) omissions.push(omission);
          else retained.push(cloneJsonValue(inlinePart) as InlineDataPart);
        }
        const { parts: _parts, ...responseWithoutParts } = part.functionResponse;
        return {
          ...cloneJsonValue(part) as Extract<ContentPart, { functionResponse: unknown }>,
          functionResponse: {
            ...responseWithoutParts,
            response: omissions.length > 0
              ? withRepeatedManagedMediaOmissions(responseWithoutParts.response, omissions)
              : cloneJsonValue(responseWithoutParts.response),
            ...(retained.length > 0 ? { parts: retained } : {})
          }
        };
      }
      return cloneJsonValue(part) as ContentPart;
    })
    });
  }
  return projected;
}

function repeatedManagedMediaOmission(
  part: InlineDataPart,
  modelHandleCatalog: ReadonlyModelHandleCatalog,
  state: ManagedMediaBodyProjectionState
): Record<string, unknown> | undefined {
  if (!rememberManagedMediaBody(part, state)) return undefined;
  const attachmentId = optionalText(part.inlineData.attachmentId)!;
  state.suppressedBodyCount += 1;
  const attachmentRef = modelHandleRef(modelHandleCatalog, 'attachment', attachmentId);
  return {
    kind: 'repeated_managed_media_body_omitted',
    ...(attachmentRef ? { attachmentRef } : {}),
    ...(optionalText(part.inlineData.name) ? { name: optionalText(part.inlineData.name) } : {}),
    mimeType: part.inlineData.mimeType,
    ...(optionalNonNegativeInteger(part.inlineData.sizeBytes) === undefined
      ? {}
      : { sizeBytes: optionalNonNegativeInteger(part.inlineData.sizeBytes) }),
    note: attachmentRef
      ? `正文已在更早上下文提供；后续需要时使用 ${attachmentRef}。`
      : '正文已在更早上下文提供。'
  };
}

/** Returns true only for an already observed managed body with identical metadata. */
function rememberManagedMediaBody(part: InlineDataPart, state: ManagedMediaBodyProjectionState): boolean {
  const attachmentId = optionalText(part.inlineData.attachmentId);
  if (!attachmentId) return false;
  const metadata = stableJson({
    mimeType: part.inlineData.mimeType,
    name: optionalText(part.inlineData.name) ?? null,
    sizeBytes: optionalNonNegativeInteger(part.inlineData.sizeBytes) ?? null,
    sha256: optionalText(part.inlineData.sha256) ?? null
  });
  const existing = state.seenAttachmentMetadata.get(attachmentId);
  if (!existing) {
    state.seenAttachmentMetadata.set(attachmentId, metadata);
    state.uniqueBodyCount += 1;
    return false;
  }
  if (existing !== metadata) {
    throw new Error(`Managed Attachment ${attachmentId} metadata changed across one model window.`);
  }
  return true;
}

function withRepeatedManagedMediaOmissions(
  response: unknown,
  omissions: readonly Record<string, unknown>[]
): unknown {
  const record = asRecord(response);
  if (record) {
    const previous = Array.isArray(record.repeatedManagedMedia)
      ? record.repeatedManagedMedia.map((entry) => cloneJsonValue(entry))
      : [];
    return {
      ...cloneJsonValue(record) as Record<string, unknown>,
      repeatedManagedMedia: [...previous, ...omissions]
    };
  }
  return {
    result: cloneJsonValue(response),
    repeatedManagedMedia: omissions
  };
}

function storedContextItemContents(
  item: StoredModelFacingContextItem,
  modelHandleCatalog: ReadonlyModelHandleCatalog
): MessageContent[] {
  if (item.segmentKind === 'runtime_context') {
    const envelope = decodeRuntimeDeliveryModelEnvelope(item.content, item.contentType);
    return [{
      role: 'user',
      parts: [{ text: renderRuntimeDeliveryModelEnvelope(envelope, undefined, modelHandleCatalog) }]
    }];
  }
  if (item.segmentKind === 'tool_pair') {
    const pair = parseRecord(item.content);
    const call = asRecord(pair?.toolCall);
    const result = asRecord(pair?.toolModelResult);
    if (call && result && typeof call.toolName === 'string') {
      const decoded = parseNestedJson(result.result);
      const response = splitStoredToolResponseAttachments(decoded);
      return [{
        role: 'user',
        parts: [{
          ...(typeof call.providerCallId === 'string' && call.providerCallId.trim()
            ? { id: call.providerCallId }
            : {}),
          functionResponse: {
            name: call.toolName,
            response: projectToolResultForModel(call.toolName, response.value, modelHandleCatalog),
            ...(response.parts.length > 0 ? { parts: response.parts } : {})
          }
        }]
      }];
    }
    if (call && !result && typeof call.toolName === 'string') {
      // A durably admitted native call whose delayed result has not arrived yet. The provider must
      // see its own call item at exactly this chronological position; the self-contained result
      // segment appended later completes the exchange on the wire. Only facts actually stored by
      // the admission are projected: the real async flag, provider call id, thought signature and
      // a structurally complete output-item reference. native:true alone never implies async.
      const storedOutputItem = asRecord(call.outputItem);
      const outputItem: ModelOutputItemReference | undefined = storedOutputItem
        && typeof storedOutputItem.id === 'string' && storedOutputItem.id.length > 0
        && typeof storedOutputItem.ordinal === 'number'
        && Number.isSafeInteger(storedOutputItem.ordinal) && storedOutputItem.ordinal >= 0
        ? {
            id: storedOutputItem.id,
            ordinal: storedOutputItem.ordinal,
            ...(storedOutputItem.phase === 'commentary' || storedOutputItem.phase === 'final_answer'
              ? { phase: storedOutputItem.phase }
              : {}),
            ...(typeof storedOutputItem.providerResponseId === 'string' && storedOutputItem.providerResponseId
              ? { providerResponseId: storedOutputItem.providerResponseId }
              : {}),
            ...(typeof storedOutputItem.previousResponseId === 'string' && storedOutputItem.previousResponseId
              ? { previousResponseId: storedOutputItem.previousResponseId }
              : {}),
            ...(typeof storedOutputItem.steeringSuccessorResponseId === 'string' && storedOutputItem.steeringSuccessorResponseId
              ? { steeringSuccessorResponseId: storedOutputItem.steeringSuccessorResponseId }
              : {})
          }
        : undefined;
      return [{
        role: 'model',
        parts: [{
          ...(typeof call.providerCallId === 'string' && call.providerCallId.trim()
            ? { id: call.providerCallId }
            : {}),
          functionCall: {
            name: call.toolName,
            args: parseNestedJson(call.arguments) ?? {}
          },
          ...(typeof call.async === 'boolean' ? { async: call.async } : {}),
          ...(typeof call.thoughtSignature === 'string' && call.thoughtSignature.trim()
            ? { thoughtSignature: call.thoughtSignature }
            : {}),
          ...(outputItem ? { outputItem } : {})
        }]
      }];
    }
  }
  const stored = storedMessageContents(item);
  if (stored) return stored;
  return [{
    role: item.messageRole === 'model' ? 'model' : 'user',
    parts: [{ text: contextText(item.content, item.contentType) }]
  }];
}

/** MessageContent stored verbatim by message and compression segments; undefined for any other item. */
function storedMessageContents(item: StoredModelFacingContextItem): MessageContent[] | undefined {
  if (item.contentType === 'application/vnd.limcode.compression-contents+json') {
    const envelope = parseRecord(item.content);
    if (envelope?.kind === 'compression_contents' && Array.isArray(envelope.contents)) {
      return envelope.contents.filter(isMessageContentValue).map(cloneMessageContent);
    }
  }
  if (item.contentType === 'application/vnd.limcode.message+json') {
    const parsed = parseJson(item.content);
    if (isMessageContentValue(parsed)) return [cloneMessageContent(parsed)];
  }
  return undefined;
}

function splitStoredToolResponseAttachments(value: unknown): { value: unknown; parts: InlineDataPart[] } {
  const envelope = asRecord(value);
  const detail = asRecord(envelope?.detail);
  if (!envelope || !detail || !Array.isArray(detail.parts)) return { value, parts: [] };
  const parts = detail.parts.filter(isInlineDataPartValue);
  if (parts.length === 0) return { value, parts: [] };
  const { parts: _parts, ...detailWithoutParts } = detail;
  return { value: { ...envelope, detail: detailWithoutParts }, parts };
}

function isInlineDataPartValue(value: unknown): value is InlineDataPart {
  const inlineData = asRecord(asRecord(value)?.inlineData);
  return !!inlineData && typeof inlineData.mimeType === 'string';
}

function isMessageContentValue(value: unknown): value is MessageContent {
  const record = asRecord(value);
  return !!record && (record.role === 'user' || record.role === 'model') && Array.isArray(record.parts);
}

function contextText(content: string, contentType: string): string {
  if (contentType === 'application/json' || contentType.endsWith('+json')) {
    const parsed = parseJson(content);
    if (typeof parsed === 'string') return parsed;
    const record = asRecord(parsed);
    if (typeof record?.text === 'string') return record.text;
    if (typeof record?.summary === 'string') return record.summary;
  }
  return content;
}

function parseNestedJson(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function parseRecord(value: string): Record<string, unknown> | undefined {
  return asRecord(parseJson(value));
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

export interface NativeCompactWindowPlan extends ModelWindowProjection {
  status: 'ready';
  /** Always zero: native compact receives the complete canonical model-visible window. */
  retainedLocalTailCount: 0;
}

export function planNativeCompactWindow(input: {
  contents: readonly MessageContent[];
  inputCapacityTokens: number;
  fixedTokens?: number;
}): NativeCompactWindowPlan | ContextPlanningFailure {
  const unresolvedMedia = firstUnresolvedMedia(input.contents);
  if (unresolvedMedia) {
    return planningFailure(
      'media_size_unknown', 0, 0, 'compressionInput',
      `Native compact media ${unresolvedMedia} has neither resolved bytes nor a frozen size.`
    );
  }
  const projected = projectOrdinaryModelWindow(input.contents);
  const fixedTokens = nonNegativeTokenCount(input.fixedTokens ?? 0, 'fixedTokens');
  const estimated = safeSum([fixedTokens, projected.tokenCount]);
  const limit = nonNegativeTokenCount(input.inputCapacityTokens, 'inputCapacityTokens');
  if (estimated > limit) {
    return planningFailure(
      'compression_request_too_large', estimated, limit, 'compressionInput',
      'The complete native compact model-visible window exceeds the compression provider input capacity.'
    );
  }
  return { status: 'ready', ...projected, retainedLocalTailCount: 0 };
}

/** Returns a stable location for the first attachment that still cannot be estimated. */
export function firstUnresolvedMedia(contents: readonly MessageContent[]): string | undefined {
  for (let contentIndex = 0; contentIndex < contents.length; contentIndex += 1) {
    for (let partIndex = 0; partIndex < contents[contentIndex].parts.length; partIndex += 1) {
      const part = contents[contentIndex].parts[partIndex];
      if ('inlineData' in part && !inlineMediaResolved(part)) return `${contentIndex}:${partIndex}`;
      if ('functionResponse' in part) {
        const nested = part.functionResponse.parts ?? [];
        const missing = nested.findIndex((entry) => !inlineMediaResolved(entry));
        if (missing >= 0) return `${contentIndex}:${partIndex}:${missing}`;
      }
    }
  }
  return undefined;
}

type SummaryDispatchPart = ContentPart & { summaryDispatchRef?: string };

/** Only text-summary inputs carry these opaque identities; provider wire ids stay unchanged. */
export function withSummaryDispatchRefs(
  contents: readonly MessageContent[],
  source: { kind: 'tool_call' | 'context_segment'; id: string }
): MessageContent[] {
  return contents.map((content, contentIndex) => ({
    ...content,
    parts: content.parts.map((part, partIndex): ContentPart => {
      if (!('functionCall' in part) && !('functionResponse' in part)) return part;
      const identity = ['limcode.summary-dispatch', source.kind, source.id,
        ...(source.kind === 'context_segment' ? [contentIndex, partIndex] : [])];
      return {
        ...part,
        summaryDispatchRef: `D${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`
      } as SummaryDispatchPart;
    })
  }));
}

const RECENT_SUMMARY_TOOL_BATCHES = 3;
const OLDER_SUMMARY_TOOL_MAX_TOKENS = 512;
const HIGH_SIGNAL_SUMMARY_TOOLS = new Set([
  'skills',
  'run_agent',
  'query_agent',
  'ask_user',
  'submit_plan',
  'update_task_list'
]);

/** Summary input keeps the first unique managed media body so the compression capability can
 * produce a reusable semantic observation before replacing bytes with text. Historical tool calls
 * remain readable descriptors and nested tool-response media is lifted beside that descriptor. */
export function projectSummaryModelWindow(
  contents: readonly MessageContent[],
  modelHandleCatalogInput: ReadonlyModelHandleCatalog | unknown = { entries: [] },
  mediaState: ManagedMediaBodyProjectionState = createManagedMediaBodyProjectionState()
): ModelWindowProjection {
  return projectSummaryModelSegments([contents], modelHandleCatalogInput, mediaState).window;
}

export function projectSummaryModelSegments(
  segments: readonly (readonly MessageContent[])[],
  modelHandleCatalogInput: ReadonlyModelHandleCatalog | unknown = { entries: [] },
  mediaState: ManagedMediaBodyProjectionState = createManagedMediaBodyProjectionState()
): { window: ModelWindowProjection; segments: MessageContent[][] } {
  const flatContents: MessageContent[] = [];
  const segmentLengths: number[] = [];
  for (const segment of segments) {
    segmentLengths.push(segment.length);
    for (const content of segment) flatContents.push(content);
  }
  const ordinary = projectOrdinaryModelWindow(flatContents, modelHandleCatalogInput, mediaState);
  const recentToolContentIndices = selectRecentSummaryToolContentIndices(ordinary.contents);
  const projectedByContent = ordinary.contents.map((content, index): MessageContent => {
    const toolBudget = recentToolContentIndices.has(index) ? TOOL_RESULT_MAX_TOKENS : OLDER_SUMMARY_TOOL_MAX_TOKENS;
    return {
      role: content.role,
      parts: content.parts.flatMap((part) => summaryParts(part, toolBudget))
    };
  });
  const projectedSegments: MessageContent[][] = [];
  const projectedFlat: MessageContent[] = [];
  let cursor = 0;
  for (const length of segmentLengths) {
    const slice = projectedByContent
      .slice(cursor, cursor + length)
      // A carrier left empty by a dropped transport-only update contributes nothing to the summary.
      .filter((content) => content.parts.length > 0);
    cursor += length;
    projectedSegments.push(slice);
    for (const content of slice) projectedFlat.push(content);
  }
  return {
    window: {
      contents: projectedFlat,
      tokenCount: estimateMessageContentsTokens(projectedFlat),
      mediaTokens: estimateMessageContentsMediaTokens(projectedFlat),
      toolResultBatches: ordinary.toolResultBatches,
      mandatoryBatchOverTarget: ordinary.mandatoryBatchOverTarget,
      uniqueManagedMediaBodyCount: ordinary.uniqueManagedMediaBodyCount,
      suppressedManagedMediaBodyCount: ordinary.suppressedManagedMediaBodyCount
    },
    segments: projectedSegments
  };
}

function selectRecentSummaryToolContentIndices(contents: readonly MessageContent[]): Set<number> {
  const toolGroups = groupAtomicMessageContentRanges(contents).filter(
    (group) => group.kind === 'tool_exchange' || group.kind === 'tool_results'
  );
  const recent = new Set<number>();
  const startGroup = Math.max(0, toolGroups.length - RECENT_SUMMARY_TOOL_BATCHES);
  for (let groupIndex = startGroup; groupIndex < toolGroups.length; groupIndex += 1) {
    const group = toolGroups[groupIndex];
    for (let index = group.startIndex; index < group.endIndexExclusive; index += 1) {
      recent.add(index);
    }
  }
  return recent;
}

function effectiveSummaryToolMaxTokens(toolName: string, defaultBudget: number): number {
  return HIGH_SIGNAL_SUMMARY_TOOLS.has(toolName) ? TOOL_RESULT_MAX_TOKENS : defaultBudget;
}

function summaryParts(part: ContentPart, defaultToolMaxTokens = TOOL_RESULT_MAX_TOKENS): ContentPart[] {
  const dispatchRef = (part as SummaryDispatchPart).summaryDispatchRef;
  if ('functionCall' in part) {
    const maxTokens = effectiveSummaryToolMaxTokens(part.functionCall.name, defaultToolMaxTokens);
    return [{ text: stableJson({
      kind: 'historical_tool_call',
      ...(part.id ? { callId: part.id } : {}),
      ...(dispatchRef ? { dispatchRef } : {}),
      toolName: part.functionCall.name,
      arguments: boundedValueDescriptor(part.functionCall.args, maxTokens)
    }) }];
  }
  if ('functionResponse' in part) {
    const maxTokens = effectiveSummaryToolMaxTokens(part.functionResponse.name, defaultToolMaxTokens);
    // A text result (a loaded skill) keeps its head up to a line boundary: the summary writer needs
    // the skill's opening and step list, and the skill itself is re-attached after the compression.
    const text = readModelTextToolResponse(part.functionResponse.response);
    const measure = (candidate: string): number => estimateJsonTokens(modelTextToolResponse(candidate, text?.error));
    return [
      { text: stableJson({
        kind: 'historical_tool_result',
        ...(part.id ? { callId: part.id } : {}),
        ...(dispatchRef ? { dispatchRef } : {}),
        toolName: part.functionResponse.name,
        result: text
          ? modelTextToolResponse(
              measure(text.text) <= maxTokens
                ? text.text
                : textHeadWithinTokens(text.text, maxTokens, measure),
              text.error
            )
          : boundedValueDescriptor(part.functionResponse.response, maxTokens)
      }) },
      ...(part.functionResponse.parts ?? []).map((media) => cloneJsonValue(media) as InlineDataPart)
    ];
  }
  if ('inlineData' in part) return [cloneJsonValue(part) as InlineDataPart];
  if ('fileData' in part) {
    return [{ text: stableJson({
      kind: 'historical_media',
      mimeType: part.fileData.mimeType ?? 'application/octet-stream',
      uri: part.fileData.uri
    }) }];
  }
  if ('providerContext' in part) {
    // Transport-only reasoning selection: it carries no semantic content for the summarizer and
    // provider-native compact rejects it. The post-compression rebase re-applies the effort.
    if (isNativeConfigurationUpdatePart(part)) return [];
    const raw = asRecord(part.providerContext.rawItem);
    return [{ text: stableJson({
      kind: 'historical_provider_item',
      provider: part.providerContext.provider,
      format: part.providerContext.format,
      itemType: part.providerContext.itemType ?? raw?.type ?? 'unknown'
    }) }];
  }
  return [cloneJsonValue(part) as ContentPart];
}

function inlineMediaResolved(part: InlineDataPart): boolean {
  const value = part.inlineData;
  if (typeof value.data === 'string' && value.data.length > 0) return true;
  return typeof value.attachmentId === 'string'
    && value.attachmentId.trim().length > 0
    && Number.isSafeInteger(value.sizeBytes)
    && (value.sizeBytes ?? -1) >= 0
    && typeof value.sha256 === 'string'
    && /^[a-f\d]{64}$/i.test(value.sha256);
}

/** Scalar-only evidence from an immutable stored response, safe to retain across its reread. */
interface ToolResultTokenMeasurement {
  tokens: number;
  json?: { characters: number; plainJson: boolean };
}

interface PreparedToolResult {
  input: ToolResultProjectionInput;
  /** Private ordinary projection owns this detached plain-data response until emission. */
  ownsResponse: boolean;
  measurement: ToolResultTokenMeasurement;
  /** Only non-plain inputs need their canonical text before the final allocation. */
  serialized?: string;
  originalTokens: number;
  skeleton: Record<string, unknown>;
  skeletonTokens: number;
  baseTokens: number;
  demandTokens: number;
  shortExactEligible: boolean;
  /** A text read: previews keep whole lines and report the lines actually shown. */
  readView?: ReadResultView;
}

function prepareToolResult(
  rawInput: ToolResultProjectionInput,
  index: number,
  perResultTokens: number,
  retainedMeasurement?: ToolResultTokenMeasurement,
  ownsResponse = false
): PreparedToolResult {
  const input: ToolResultProjectionInput = {
    ...rawInput,
    toolName: requireText(rawInput.toolName, `toolResults[${index}].toolName`)
  };
  if (agentReportTool(input.toolName)) perResultTokens *= 3;
  const readView = input.toolName === READ_TOOL_NAME ? readResultView(input.response) : undefined;
  const measurement = readView ? undefined : retainedMeasurement?.json
    ? { tokens: retainedMeasurement.tokens, ...retainedMeasurement.json }
    : measureJsonTokens(input.response);
  const originalTokens = retainedMeasurement?.tokens ?? measurement?.tokens ?? estimateJsonTokens(input.response);
  // Canonical ordering changes JSON key order, not its length. Reuse the required token measure
  // for normal results; only non-plain values need the old canonical-length fallback.
  const serialized = measurement && !measurement.plainJson ? stableJson(input.response) : undefined;
  const skeleton = readView
    ? readPreviewResponse(readView, 0).response
    : toolResultSkeleton(input, measurement!.plainJson ? measurement!.characters : serialized!.length, originalTokens);
  const skeletonTokens = estimateJsonTokens(skeleton);
  const baseTokens = Math.min(originalTokens, skeletonTokens);
  const targetTokens = Math.min(originalTokens, Math.max(perResultTokens, baseTokens));
  return {
    input,
    ownsResponse,
    measurement: { tokens: originalTokens, ...(measurement ? {
      json: { characters: measurement.characters, plainJson: measurement.plainJson }
    } : {}) },
    serialized,
    originalTokens,
    skeleton,
    skeletonTokens,
    baseTokens,
    demandTokens: Math.max(0, targetTokens - baseTokens),
    shortExactEligible: originalTokens <= perResultTokens,
    ...(readView ? { readView } : {})
  };
}

/** Shared renderer for whole-window projection and bounded stored-prefix reduction. */
function projectPreparedToolResult(item: PreparedToolResult, target: number): ToolResultProjectionItem {
  const exact = item.originalTokens <= target;
  const preview = exact ? undefined : item.readView
    ? boundedReadPreview(item.readView, target)
    : { response: boundedPreviewEnvelope(item, target) };
  // For an exact owned result, transfer the same value that was measured. The final media
  // projection clones emitted contents, preserving separation from returned batch metadata.
  const response = preview ? preview.response : item.ownsResponse
    ? item.input.response : cloneJsonValue(item.input.response);
  return {
    toolName: item.input.toolName,
    ...(item.input.callId ? { callId: item.input.callId } : {}),
    ...(item.input.resultId ? { resultId: item.input.resultId } : {}),
    response,
    originalTokens: item.originalTokens,
    projectedTokens: exact && item.ownsResponse ? item.originalTokens : estimateJsonTokens(response),
    allocatedTokens: target,
    truncated: !exact,
    ...(preview?.reread ? { reread: preview.reread } : {})
  };
}

type ToolResultPreviewDemand = Pick<PreparedToolResult, 'demandTokens' | 'shortExactEligible'> & {
  input: Pick<ToolResultProjectionInput, 'priority'>;
};

function allocateToolResultPreviewTokens(
  prepared: readonly ToolResultPreviewDemand[],
  budgetInput: number
): number[] {
  let budget = nonNegativeTokenCount(budgetInput, 'tool result preview budget');
  const allocations = prepared.map(() => 0);
  const short = prepared
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.shortExactEligible && item.demandTokens > 0)
    .sort((left, right) =>
      left.item.demandTokens - right.item.demandTokens
      || toolResultPriorityWeight(right.item.input.priority ?? 'ordinary')
        - toolResultPriorityWeight(left.item.input.priority ?? 'ordinary')
      || left.index - right.index
    );
  // Results that naturally fit the per-result cap become exact before long previews consume space.
  for (const entry of short) {
    if (budget <= 0) break;
    const grant = Math.min(entry.item.demandTokens, budget);
    allocations[entry.index] = grant;
    budget -= grant;
    if (grant < entry.item.demandTokens) return allocations;
  }
  const longIndexes = prepared
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => !item.shortExactEligible && item.demandTokens > 0);
  const longAllocations = waterFill(
    longIndexes.map(({ item }) => item.demandTokens),
    longIndexes.map(({ item }) => item.input.priority ?? 'ordinary'),
    budget
  );
  longIndexes.forEach((entry, index) => {
    allocations[entry.index] = longAllocations[index];
  });
  return allocations;
}

function toolResultSkeleton(
  input: ToolResultProjectionInput,
  originalChars: number,
  originalTokens: number
): Record<string, unknown> {
  const facts = collectImportantFacts(input.response, input.toolName);
  return {
    kind: 'tool_result_preview',
    toolName: input.toolName,
    ...(input.status ? { status: input.status } : {}),
    ...facts,
    originalChars,
    originalTokens,
    truncated: true,
    ...(input.reread ? { rereadHint: rereadHint(input.reread) } : {}),
    preview: ''
  };
}

function collectImportantFacts(value: unknown, toolName = ''): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  const wanted = new Set([
    'status', 'error', 'exitCode', 'path', 'filePath', 'sourcePath',
    'attachmentRef', 'processRef', 'cursor', 'nextCursor', 'childRef', 'childRefs', 'workEnvironmentRef',
    'assignmentKey', 'disposition',
    'conversationRef', 'sourceConversationRef', 'targetConversationRef', 'messageRef', 'afterMessageRef',
    'nextAfterMessageRef', 'beforeMessageRef', 'olderMessageRef', 'view', 'replyToMessageRef', 'channelRef', 'threadRef', 'postRef',
    'count', 'total', 'changedFiles',
    'operation', 'scope', 'rereadCursor', 'inputCursor', 'inputPage', 'offsetChars', 'nextOffsetChars'
  ]);
  const visit = (candidate: unknown, depth: number): void => {
    if (depth > 3 || !candidate || typeof candidate !== 'object') return;
    if (Array.isArray(candidate)) {
      for (const entry of candidate.slice(0, 12)) visit(entry, depth + 1);
      return;
    }
    for (const [key, nested] of Object.entries(candidate as Record<string, unknown>)) {
      if (wanted.has(key) && result[key] === undefined) {
        // A page preview may lose body text under a shared Tool batch budget. Its restart cursor
        // must survive byte-for-byte; nextCursor alone would skip the omitted part of this page.
        if ((toolName === 'run_agent' || toolName === 'agent_board' || toolName === 'list_agents' || toolName === 'read_agent_messages' || toolName === 'wait_agent_messages' || toolName === 'read_conversation' || toolName === 'list_conversations') && (key === 'rereadCursor' || key === 'nextCursor' || key === 'inputCursor')
          && typeof nested === 'string') {
          if (nested.length > 4_096) throw new Error('Child task page cursor exceeds its model projection limit.');
          result[key] = nested;
        } else if (toolName === 'run_agent' && key === 'childRefs' && Array.isArray(nested)) {
          if (nested.length > 32 || nested.some(ref => typeof ref !== 'string' || !/^A[1-9]\d*$/.test(ref))) {
            throw new Error('Child wait result contains invalid model references.');
          }
          result[key] = [...nested];
        } else result[key] = boundedScalar(nested);
      }
      if (result[key] === undefined && depth < 3) visit(nested, depth + 1);
    }
  };
  visit(value, 0);
  return result;
}

function boundedScalar(value: unknown): unknown {
  if (typeof value === 'string') return value.length <= 1_000
    ? value
    : `${value.slice(0, 600)}\n…\n${value.slice(-400)}`;
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 20).map(boundedScalar);
  return undefined;
}

function rereadHint(target: ToolResultRereadTarget): Record<string, unknown> {
  switch (target.kind) {
  case 'process_output':
    return {
      kind: target.kind,
      ...(target.processRef ? { processRef: target.processRef } : {}),
      ...(target.cursor ? { cursor: target.cursor } : {})
    };
  case 'file':
    return { kind: target.kind, path: target.path, ...(target.startLine ? { startLine: target.startLine } : {}) };
  case 'child_answer':
    return { kind: target.kind, childRef: target.childRef };
  }
}

function boundedPreviewEnvelope(item: PreparedToolResult, targetTokens: number): unknown {
  if (item.skeletonTokens > targetTokens) return cloneJsonValue(item.skeleton);
  const serialized = item.serialized ?? stableJson(item.input.response);
  let low = 0;
  let high = serialized.length;
  let best: unknown = cloneJsonValue(item.skeleton);
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    const candidate = { ...item.skeleton, preview: headTailPreview(serialized, length) };
    if (estimateJsonTokens(candidate) <= targetTokens) {
      best = candidate;
      low = length + 1;
    } else {
      high = length - 1;
    }
  }
  return best;
}

interface ReadFileView {
  record: Record<string, unknown>;
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  /** The numbered lines of `content` (`<line> <text>`), one per line from startLine to endLine. */
  lines: string[];
}

interface ReadResultView {
  envelope: Record<string, unknown>;
  /** A batch read holds its slices under detail.files; a single read's detail is the slice itself. */
  batch: boolean;
  files: ReadFileView[];
  lineCount: number;
}

/**
 * The line slices of a committed text read. Undefined for any other read result (attachments, pages,
 * failures) and for a slice whose content does not hold exactly its startLine..endLine lines.
 */
function readResultView(response: unknown): ReadResultView | undefined {
  const envelope = asRecord(response);
  const detail = asRecord(envelope?.detail);
  if (!envelope || !detail || typeof envelope.status !== 'string') return undefined;
  const batch = Array.isArray(detail.files);
  const files: ReadFileView[] = [];
  for (const value of batch ? detail.files as unknown[] : [detail]) {
    const record = asRecord(value);
    if (!record || typeof record.path !== 'string' || typeof record.content !== 'string'
      || !Number.isSafeInteger(record.startLine) || (record.startLine as number) < 1
      || !Number.isSafeInteger(record.endLine) || !Number.isSafeInteger(record.totalLines)) {
      return undefined;
    }
    const startLine = record.startLine as number;
    const endLine = record.endLine as number;
    const lines = record.content ? record.content.split('\n') : [];
    if (lines.length !== endLine - startLine + 1) return undefined;
    if (lines.length > 0 && (!lines[0].startsWith(`${startLine} `) || !lines[lines.length - 1].startsWith(`${endLine} `))) {
      return undefined;
    }
    files.push({ record, path: record.path, startLine, endLine, totalLines: record.totalLines as number, lines });
  }
  if (files.length === 0) return undefined;
  return { envelope, batch, files, lineCount: safeSum(files.map((file) => file.lines.length)) };
}

/**
 * A read result showing its first `shownLines` lines, filled in file order. A cut slice keeps read's
 * own contract truthful: endLine is the last line actually shown, so "continue from endLine + 1"
 * still holds, and the slice says so in words and as a rereadHint.
 */
function readPreviewResponse(
  view: ReadResultView,
  shownLines: number
): { response: Record<string, unknown>; reread?: ToolResultRereadTarget } {
  let remaining = shownLines;
  let reread: ToolResultRereadTarget | undefined;
  const files = view.files.map((file): unknown => {
    const shown = Math.min(remaining, file.lines.length);
    remaining -= shown;
    if (shown === file.lines.length) return cloneJsonValue(file.record);
    const endLine = file.startLine + shown - 1;
    const target: ToolResultRereadTarget = { kind: 'file', path: file.path, startLine: endLine + 1 };
    reread ??= target;
    const { path: _path, startLine: _startLine, endLine: _endLine, totalLines: _totalLines, content: _content, ...rest } = file.record;
    return {
      path: file.path,
      startLine: file.startLine,
      endLine,
      totalLines: file.totalLines,
      content: file.lines.slice(0, shown).join('\n'),
      ...cloneJsonValue(rest) as Record<string, unknown>,
      truncated: true,
      note: shown > 0
        ? `Only lines ${file.startLine}-${endLine} of this read fit in the model context; lines ${endLine + 1}-${file.endLine} `
          + `were read but are not shown${file.endLine < file.totalLines ? `, and the file continues to line ${file.totalLines}` : ''}. `
          + `Continue with read startLine ${endLine + 1}.`
        : `None of lines ${file.startLine}-${file.endLine} of this read fit in the model context. Read the file again from `
          + `startLine ${file.startLine} on its own or with a smaller endLine; a single line longer than a tool result can `
          + 'only be inspected with a shell command.',
      rereadHint: rereadHint(target)
    };
  });
  const { detail, ...envelope } = view.envelope;
  const { files: _files, ...batchDetail } = view.batch ? asRecord(detail) ?? {} : {};
  return {
    response: {
      ...cloneJsonValue(envelope) as Record<string, unknown>,
      detail: view.batch ? { ...cloneJsonValue(batchDetail) as Record<string, unknown>, files } : files[0]
    },
    ...(reread ? { reread } : {})
  };
}

function boundedReadPreview(
  view: ReadResultView,
  targetTokens: number
): { response: unknown; reread?: ToolResultRereadTarget } {
  let best = readPreviewResponse(view, 0);
  if (estimateJsonTokens(best.response) > targetTokens) return best;
  // Showing every line is the exact result, which did not fit.
  let low = 1;
  let high = view.lineCount - 1;
  let bestShown = 0;
  while (low <= high) {
    const shown = Math.floor((low + high) / 2);
    const candidate = readPreviewResponse(view, shown);
    if (estimateJsonTokens(candidate.response) <= targetTokens) {
      best = candidate;
      bestShown = shown;
      low = shown + 1;
    } else {
      high = shown - 1;
    }
  }
  if (bestShown > 0 || view.files[0].lines.length === 0) return best;
  // Not even the first line fits (minified code, one-line data): show its head rather than nothing,
  // and point past it, since read can never show that line whole.
  let lowChars = 1;
  let highChars = view.files[0].lines[0].length;
  while (lowChars <= highChars) {
    const chars = Math.floor((lowChars + highChars) / 2);
    const candidate = readPartialFirstLinePreview(view, chars);
    if (estimateJsonTokens(candidate.response) <= targetTokens) {
      best = candidate;
      lowChars = chars + 1;
    } else {
      highChars = chars - 1;
    }
  }
  return best;
}

/** A read result showing only the first `chars` characters of its first line (see boundedReadPreview). */
function readPartialFirstLinePreview(
  view: ReadResultView,
  chars: number
): { response: Record<string, unknown>; reread?: ToolResultRereadTarget } {
  const preview = readPreviewResponse(view, 0);
  const file = view.files[0];
  const line = file.startLine;
  const next = line + 1;
  const target: ToolResultRereadTarget | undefined = next <= file.totalLines ? { kind: 'file', path: file.path, startLine: next } : undefined;
  const detail = asRecord(preview.response.detail);
  const first = view.batch ? asRecord((detail?.files as unknown[] | undefined)?.[0]) : detail;
  if (first) {
    first.endLine = line;
    first.content = `${file.lines[0].slice(0, chars)}…`;
    first.note = `Line ${line} is longer than fits in a tool result: only its first ${chars} characters are shown, and read `
      + 'cannot show the rest of it; inspect that line with a shell command (for example cut -c or head -c).'
      + (target ? ` Continue with read startLine ${next} for the lines after it.` : '');
    if (target) first.rereadHint = rereadHint(target);
    else delete first.rereadHint;
  }
  return { response: preview.response, ...(target ? { reread: target } : {}) };
}

function boundedValueDescriptor(value: unknown, maxTokens: number): unknown {
  const originalTokens = estimateJsonTokens(value);
  if (originalTokens <= maxTokens) return cloneJsonValue(value);
  const record = asRecord(value);
  if (record && record.truncated === true && typeof record.preview === 'string') {
    return shrinkTruncatedPreviewRecord(record, record.preview, originalTokens, maxTokens);
  }
  const serialized = stableJson(value);
  const base = {
    truncated: true,
    originalChars: serialized.length,
    originalTokens,
    preview: ''
  };
  return fitPreviewInRecord(base, serialized, originalTokens, maxTokens);
}

function shrinkTruncatedPreviewRecord(
  record: Record<string, unknown>,
  preview: string,
  originalTokens: number,
  maxTokens: number
): unknown {
  const cloned = cloneJsonValue(record) as Record<string, unknown>;
  const withoutPreview = { ...cloned, preview: '' };
  if (estimateJsonTokens(withoutPreview) > maxTokens) {
    return {
      truncated: true,
      ...(typeof record.status === 'string' ? { status: record.status } : {}),
      ...(record.rereadHint !== undefined ? { rereadHint: cloneJsonValue(record.rereadHint) } : {}),
      preview: ''
    };
  }
  return fitPreviewInRecord(withoutPreview, preview, originalTokens, maxTokens);
}

function fitPreviewInRecord(
  base: Record<string, unknown>,
  sourceText: string,
  sourceTokens: number,
  maxTokens: number
): Record<string, unknown> {
  const baseTokens = estimateJsonTokens(base);
  if (baseTokens >= maxTokens || sourceText.length === 0) return base;
  const availableTokens = Math.max(1, maxTokens - baseTokens);
  // Narrow the search interval proportionally first instead of running 18 full JSON+tokenx probes.
  const initialGuess = Math.min(
    sourceText.length,
    Math.max(1, Math.floor((sourceText.length * availableTokens) / Math.max(1, sourceTokens)))
  );
  let low = 0;
  let high = sourceText.length;
  let best: Record<string, unknown> = base;
  const fits = (length: number): Record<string, unknown> | undefined => {
    const candidate = { ...base, preview: headTailPreview(sourceText, length) };
    return estimateJsonTokens(candidate) <= maxTokens ? candidate : undefined;
  };
  const guessCandidate = fits(initialGuess);
  if (guessCandidate) {
    best = guessCandidate;
    low = initialGuess + 1;
    let step = Math.max(64, Math.floor(initialGuess * 0.25));
    while (low <= high) {
      const probe = Math.min(high, low + step - 1);
      const probed = fits(probe);
      if (probed) {
        best = probed;
        low = probe + 1;
        step *= 2;
      } else {
        high = probe - 1;
        break;
      }
    }
  } else {
    high = initialGuess - 1;
    let step = Math.max(64, Math.floor(initialGuess * 0.25));
    while (low <= high) {
      const probe = Math.max(low, high - step + 1);
      const probed = fits(probe);
      if (probed) {
        best = probed;
        low = probe + 1;
        break;
      }
      high = probe - 1;
      step *= 2;
    }
  }
  while (low <= high) {
    const length = Math.floor((low + high) / 2);
    const candidate = fits(length);
    if (candidate) {
      best = candidate;
      low = length + 1;
    } else {
      high = length - 1;
    }
  }
  return best;
}

function headTailPreview(value: string, length: number): string {
  if (length <= 0) return '';
  if (value.length <= length) return value;
  const head = Math.ceil(length * TEXT_PREVIEW_HEAD_RATIO);
  const tail = Math.max(0, length - head);
  return `${value.slice(0, head)}\n…[truncated]…\n${tail > 0 ? value.slice(-tail) : ''}`;
}

function waterFill(
  demands: readonly number[],
  priorities: readonly ToolResultPriority[],
  budgetInput: number
): number[] {
  if (demands.length !== priorities.length) throw new Error('Water-fill demands and priorities must align.');
  let budget = nonNegativeTokenCount(budgetInput, 'waterFill budget');
  const allocations = demands.map(() => 0);
  let active = demands.map((demand, index) => ({
    demand,
    index,
    weight: toolResultPriorityWeight(priorities[index])
  })).filter((entry) => entry.demand > 0);
  while (active.length > 0 && budget > 0) {
    const totalWeight = active.reduce((total, entry) => total + entry.weight, 0);
    const share = Math.max(1, Math.floor(budget / totalWeight));
    let spent = 0;
    for (const entry of [...active].sort((left, right) =>
      right.weight - left.weight || left.index - right.index
    )) {
      const remaining = entry.demand - allocations[entry.index];
      const grant = Math.min(remaining, share * entry.weight, budget - spent);
      if (grant <= 0) continue;
      allocations[entry.index] += grant;
      spent += grant;
      if (spent >= budget) break;
    }
    if (spent <= 0) break;
    budget -= spent;
    active = active.filter((entry) => allocations[entry.index] < entry.demand);
  }
  return allocations;
}

function toolResultPriorityWeight(priority: ToolResultPriority): number {
  switch (priority) {
  case 'error_or_receipt': return 3;
  case 'evidence': return 2;
  case 'ordinary': return 1;
  }
}

function countFunctionCalls(content: MessageContent): number {
  return content.parts.reduce((count, part) => {
    if ('functionCall' in part) return count + 1;
    if ('providerContext' in part && asRecord(part.providerContext.rawItem)?.type === 'function_call') return count + 1;
    return count;
  }, 0);
}

function countFunctionResponses(content: MessageContent): number {
  return content.parts.reduce((count, part) => {
    if ('functionResponse' in part) return count + 1;
    const type = 'providerContext' in part ? asRecord(part.providerContext.rawItem)?.type : undefined;
    return type === 'function_call_output' ? count + 1 : count;
  }, 0);
}

function isToolResultOnly(content: MessageContent): boolean {
  return countFunctionResponses(content) > 0 && countFunctionCalls(content) === 0;
}

function toolResultPriority(value: unknown): ToolResultPriority {
  const facts = collectImportantFacts(value);
  if (
    facts.error !== undefined
    || facts.exitCode !== undefined
    || facts.changedFiles !== undefined
    || facts.status === 'failed'
    || facts.status === 'rejected'
  ) {
    return 'error_or_receipt';
  }
  return facts.processRef !== undefined
    || facts.cursor !== undefined
    || facts.nextCursor !== undefined
    || facts.childRef !== undefined
    || facts.conversationRef !== undefined || facts.messageRef !== undefined
    || facts.channelRef !== undefined || facts.postRef !== undefined
    || facts.attachmentRef !== undefined
    || facts.path !== undefined
    || facts.filePath !== undefined
    || facts.sourcePath !== undefined
      ? 'ordinary'
      : 'evidence';
}

function cloneAtomicGroup<T>(group: AtomicContextGroup<T>): AtomicContextGroup<T> {
  return { ...group, items: [...group.items] };
}

interface ClonedContentOwnership { plainData: boolean }

function cloneMessageContent(content: MessageContent): MessageContent {
  return cloneJsonValue(content) as MessageContent;
}

function cloneJsonValue(
  value: unknown, seen = new WeakMap<object, unknown>(), ownership?: ClonedContentOwnership
): unknown {
  if (value === null || typeof value !== 'object') {
    if (ownership && value !== null && typeof value !== 'string' && typeof value !== 'boolean'
      && !(typeof value === 'number' && Number.isFinite(value))) ownership.plainData = false;
    return value;
  }
  const existing = seen.get(value as object);
  if (existing !== undefined) {
    if (ownership) ownership.plainData = false;
    return existing;
  }
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    seen.set(value, result);
    for (const entry of value) result.push(cloneJsonValue(entry, seen, ownership));
    return result;
  }
  const result: Record<string, unknown> = {};
  seen.set(value as object, result);
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    // Record safety during the copy already required for caller isolation, without another walk.
    if (ownership && (key === '__proto__' || key === 'toJSON')) ownership.plainData = false;
    result[key] = cloneJsonValue(nested, seen, ownership);
  }
  return result;
}

function stableJson(value: unknown): string {
  const seen = new WeakSet<object>();
  const normalize = (candidate: unknown): unknown => {
    if (candidate === undefined) return null;
    if (candidate === null || typeof candidate !== 'object') {
      if (typeof candidate === 'bigint') return candidate.toString();
      return candidate;
    }
    if (seen.has(candidate as object)) return '[Circular]';
    seen.add(candidate as object);
    if (Array.isArray(candidate)) return candidate.map(normalize);
    return Object.fromEntries(Object.entries(candidate as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, nested]) => [key, normalize(nested)]));
  };
  return JSON.stringify(normalize(value));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function planningFailure(
  code: ContextPlanningFailureCode,
  estimatedTokens: number,
  limitTokens: number,
  component: ContextPlanningFailure['component'],
  message: string
): ContextPlanningFailure {
  return {
    status: 'error', code, message, estimatedTokens, limitTokens,
    ...(component ? { component } : {})
  };
}

function safeSum(values: readonly number[]): number {
  return values.reduce((total, value) => {
    const next = total + nonNegativeTokenCount(value, 'token subtotal');
    if (!Number.isSafeInteger(next)) throw new RangeError('Token total exceeds the safe integer range.');
    return next;
  }, 0);
}

function positiveTokenCount(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`${label} must be a positive safe integer.`);
  return value;
}

function nonNegativeTokenCount(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError(`${label} must be a non-negative safe integer.`);
  return value;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function optionalNonNegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new TypeError(`${label} must be non-empty text.`);
  return value.trim();
}

function decodedBase64Size(value: string): number {
  const normalized = value.replace(/\s/g, '');
  if (!normalized) return 0;
  const padding = normalized.endsWith('==') ? 2 : normalized.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor(normalized.length * 3 / 4) - padding);
}
