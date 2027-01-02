import type { PlainJsonValue } from './plainJson';

/**
 * 每轮提醒（任务卡、未完成任务检查、运行状态卡）的唯一生成入口。
 *
 * 本请求的提醒和历史提醒都只从各自 ModelRequest 冻结的 recipe 经过这里生成：recipe 是不可变的
 * 内容寻址对象，同一个 recipe 永远得到逐字节相同的文本。Responses 历史快照和 Claude 轮内系统消息都原位原样重发；Claude 要求
 * （https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages
 * “Re-send cleared messages verbatim”），所以这里的取值与拼接格式是持久契约：改动它会改变所有历史提醒的
 * 重发文本（一次性缓存失效、保留思考失效），必须同时更新固定格式的测试。
 */
export interface TurnReminderProjection {
  /** 整条提醒：任务卡、未完成任务检查、运行状态卡依次以空行相连。尾巴模式与整条按 user 消息发出时就是这段原文。 */
  content: string;
  /** 有运行状态卡时才有，见 {@link TurnReminderIdentitySplit}。 */
  identitySplit?: TurnReminderIdentitySplit;
  taskCardSha256?: string;
  unfinishedTaskCount: number;
  activeChildCount: number;
  runningProcessCount: number;
}

/**
 * Claude 轮内系统消息模式下一条提醒的身份拆分。运行状态卡带着模型撰写的第三方文本（子 Agent 的 label、task、
 * 当前与排队的任务等），不能提升为系统消息，始终作为 user 消息发出（之后原位原样重发）；只有任务卡与内核固定的
 * 未完成任务检查可以作为轮内系统消息，紧跟在运行状态卡之后。
 * - user：运行状态卡原文；
 * - system：其余部分以空行相连；没有时整条提醒就是运行状态卡，整条按 user 消息发出。
 */
export interface TurnReminderIdentitySplit {
  user: string;
  system?: string;
}

export interface RuntimeStatusCardReminderState {
  activeChildCount: number;
  runningProcessCount: number;
  awaitingHandlingCount: number;
  queuedInputCount: number;
  hasPendingQuestion: boolean;
  hasInheritedChildRefs: boolean;
}

/**
 * Only materialize runtimeStatusCard into handleSources / the frozen recipe when there is
 * active/pending runtime state or inherited fork child refs. Settled historical children (all
 * idle/closed, handled, no queued input, no pending question, no running processes) remain
 * discoverable via run_agent list/read (and any already-established A# handles stay in
 * ConversationContextHandleState) without repeatedly injecting a user-role status card or minting
 * phantom A# handles on every future idle turn.
 */
export function shouldInjectRuntimeStatusCard(state: RuntimeStatusCardReminderState): boolean {
  return state.activeChildCount > 0
    || state.runningProcessCount > 0
    || state.awaitingHandlingCount > 0
    || state.queuedInputCount > 0
    || state.hasPendingQuestion
    || state.hasInheritedChildRefs;
}

export function projectTurnReminder(recipe: PlainJsonValue | undefined): TurnReminderProjection | undefined {
  if (!isRecord(recipe) || recipe.kind !== 'reliable-agent-turn') return undefined;
  const task = recipe.turnTaskCardReminderEnabled === false
    ? undefined
    : isRecord(recipe.turnTaskCard) ? recipe.turnTaskCard : undefined;
  const runtime = isRecord(recipe.runtimeStatusCard) ? recipe.runtimeStatusCard : undefined;
  const completionCheck = isRecord(recipe.openTaskCompletionCheck)
    ? recipe.openTaskCompletionCheck
    : undefined;
  const systemParts = [
    typeof task?.card === 'string' && task.card.trim() ? task.card.trim() : '',
    typeof completionCheck?.card === 'string' && completionCheck.card.trim()
      ? completionCheck.card.trim()
      : ''
  ].filter(Boolean);
  const statusCard = typeof runtime?.card === 'string' && runtime.card.trim() ? runtime.card.trim() : '';
  const reminderParts = statusCard ? [...systemParts, statusCard] : systemParts;
  if (reminderParts.length === 0) return undefined;
  return {
    content: (recipe.turnReminderDelivery === USER_HISTORY_REMINDER_DELIVERY
      ? [USER_HISTORY_REMINDER_SNAPSHOT_NOTICE, ...reminderParts]
      : reminderParts).join('\n\n'),
    ...(statusCard
      ? { identitySplit: { user: statusCard, ...(systemParts.length ? { system: systemParts.join('\n\n') } : {}) } }
      : {}),
    ...(typeof task?.cardSha256 === 'string' && task.cardSha256.trim()
      ? { taskCardSha256: task.cardSha256.trim() }
      : {}),
    unfinishedTaskCount: nonNegativeRecipeInteger(task?.counts, 'unfinished'),
    activeChildCount: nonNegativeRecipeInteger(runtime, 'activeChildCount'),
    runningProcessCount: nonNegativeRecipeInteger(runtime, 'runningProcessCount')
  };
}

/** 那次请求把当前 Turn 输入作为易失尾巴重新注入过的那条输入（冻结在 recipe 里的引用）。 */
export interface ReinjectedCurrentTurnInputReference {
  messageRevisionId: string;
  contentObjectId: string;
}

/** New requests freeze an ordered set. Published single-input recipes retain their original bytes and semantics. */
export function recipeCurrentTurnInputs(recipe: PlainJsonValue | undefined): Array<{ [key: string]: PlainJsonValue }> {
  if (!isRecord(recipe)) return [];
  if (recipe.currentTurnInputs === undefined) {
    return isRecord(recipe.currentTurnInput) ? [recipe.currentTurnInput] : [];
  }
  if (recipe.currentTurnInput !== undefined || !Array.isArray(recipe.currentTurnInputs)) {
    throw new Error('ModelRequest recipe has conflicting current Turn input representations.');
  }
  const messages = new Set<string>();
  const revisions = new Set<string>();
  return recipe.currentTurnInputs.map(input => {
    if (!isRecord(input) || input.kind !== 'current_turn_input'
      || typeof input.messageId !== 'string' || !input.messageId
      || typeof input.messageRevisionId !== 'string' || !input.messageRevisionId
      || typeof input.contentObjectId !== 'string' || !input.contentObjectId
      || typeof input.reinject !== 'boolean'
      || messages.has(input.messageId) || revisions.has(input.messageRevisionId)) {
      throw new Error('ModelRequest recipe.currentTurnInputs has invalid or duplicate input identities.');
    }
    messages.add(input.messageId); revisions.add(input.messageRevisionId);
    return input;
  });
}

/** Replay each reinjected input before that request's reminder, in its frozen order. */
export function recipeReinjectedCurrentTurnInputs(
  recipe: PlainJsonValue | undefined
): ReinjectedCurrentTurnInputReference[] {
  return recipeCurrentTurnInputs(recipe).filter(current => current.reinject === true).map(current => {
    if (typeof current.messageRevisionId !== 'string' || !current.messageRevisionId
      || typeof current.contentObjectId !== 'string' || !current.contentObjectId) {
      throw new Error('ModelRequest recipe is missing its frozen input reference.');
    }
    return { messageRevisionId: current.messageRevisionId, contentObjectId: current.contentObjectId };
  });
}

/**
 * 普通请求 recipe 记下的发送方式：Responses 的 user 历史快照，或 Claude 轮内系统消息。
 * 之后的请求按这个事实重建提醒与重新注入的输入；没有字段的请求当时以易失尾巴发出，保留它原来的发送语义。
 */
export const CLAUDE_TURN_SCOPED_REMINDER_DELIVERY = 'claude_turn_scoped' as const;
export const USER_HISTORY_REMINDER_DELIVERY = 'user_history' as const;
export type TurnReminderDeliveryMode = typeof CLAUDE_TURN_SCOPED_REMINDER_DELIVERY | typeof USER_HISTORY_REMINDER_DELIVERY;

export const OPEN_TASK_COMPLETION_CHECK_KIND = 'open_task_completion_check' as const;
export const OPEN_TASK_COMPLETION_DELIVERABLE_REMINDER_KIND = 'open_task_completion_deliverable_reminder' as const;

const USER_HISTORY_REMINDER_SNAPSHOT_NOTICE = '[Runtime snapshot before the next assistant response]\n'
  + 'These facts describe the state before the assistant response immediately following this message. '
  + 'In later responses this is historical evidence; use newer runtime observations and tool results for current state.';

/** 请求首次冻结的发送事实；没有标记的旧请求保留原来的易失尾巴语义。 */
export function recipeTurnReminderDelivery(recipe: PlainJsonValue | undefined): TurnReminderDeliveryMode | undefined {
  if (!isRecord(recipe)) return undefined;
  return recipe.turnReminderDelivery === USER_HISTORY_REMINDER_DELIVERY
    || recipe.turnReminderDelivery === CLAUDE_TURN_SCOPED_REMINDER_DELIVERY
    ? recipe.turnReminderDelivery
    : undefined;
}

export function recipeHasOpenTaskCompletionCheck(recipe: PlainJsonValue | undefined): boolean {
  if (!isRecord(recipe)) return false;
  const check = isRecord(recipe.openTaskCompletionCheck) ? recipe.openTaskCompletionCheck : undefined;
  return check?.kind === OPEN_TASK_COMPLETION_CHECK_KIND
    || check?.kind === OPEN_TASK_COMPLETION_DELIVERABLE_REMINDER_KIND;
}

export function recipeHasUserHistoryCompletionReminder(recipe: PlainJsonValue | undefined): boolean {
  if (!isRecord(recipe) || recipe.kind !== 'reliable-agent-turn') return false;
  if (!recipeHasOpenTaskCompletionCheck(recipe)) return false;
  if (recipeTurnReminderDelivery(recipe) !== USER_HISTORY_REMINDER_DELIVERY) return false;
  const check = isRecord(recipe.openTaskCompletionCheck) ? recipe.openTaskCompletionCheck : undefined;
  return typeof check?.card === 'string' && check.card.trim().length > 0;
}

/** Responses 始终保留已发送的 user 快照；Claude 的发送方式沿用它冻结的轮内系统消息开关。 */
export function requestTurnReminderDelivery(authority: PlainJsonValue | undefined): TurnReminderDeliveryMode | undefined {
  const model = isRecord(authority) && isRecord(authority.model) ? authority.model : undefined;
  if (model?.provider === 'openai-responses') return USER_HISTORY_REMINDER_DELIVERY;
  return claudeTurnScopedRemindersEnabled(authority) ? CLAUDE_TURN_SCOPED_REMINDER_DELIVERY : undefined;
}

/** 普通请求及原生压缩都投影已保留的 user 快照；文本摘要只读取语义 Context。 */
export function reminderHistoryForRequest(recipe: PlainJsonValue | undefined): boolean {
  if (!isRecord(recipe)) return false;
  return recipe.kind === 'reliable-agent-turn'
    || (recipe.kind === 'reliable-context-compression'
      && recipe.compressionMethodKind === 'provider_native'
      && recipe.sourceReplay === undefined);
}

/**
 * 本轮冻结的设置要求把每轮提醒作为 Claude 轮内系统消息发送。开关只在 Claude 渠道打开时写进
 * AuthoritySnapshot.model，其他 provider 与关闭时都没有这个字段。
 */
export function claudeTurnScopedRemindersEnabled(authority: PlainJsonValue | undefined): boolean {
  const model = isRecord(authority) && isRecord(authority.model) ? authority.model : undefined;
  return model?.provider === 'claude' && model.claudeTurnScopedReminders === true;
}

/**
 * Claude 原生压缩（on-demand compaction）也按轮内系统消息模式发送历史：官方要求 “Send the conversation as it stands”，
 * 与普通请求用同样的 system、tools 与消息；普通请求发过的历史提醒和重新注入的输入少了，前缀就与普通请求不同，
 * 缓存命中不了，那些消息之后的思考块也不再属于同一段对话。
 * 只在压缩目标就是本轮对话所用的同一 Claude 渠道与模型时成立（开关只对那个渠道冻结）；换渠道或换模型的压缩前缀本来就不同，
 * 保持原样。从原始记录重建（immutable_provenance）的压缩不是任何普通请求的前缀，也保持原样。
 */
export function claudeTurnScopedCompaction(
  authority: PlainJsonValue | undefined,
  recipe: PlainJsonValue | undefined
): boolean {
  if (!claudeTurnScopedRemindersEnabled(authority) || !isRecord(authority)) return false;
  if (!isRecord(recipe) || recipe.kind !== 'reliable-context-compression'
    || recipe.compressionMethodKind !== 'provider_native' || recipe.sourceReplay !== undefined) {
    return false;
  }
  const model = isRecord(authority.model) ? authority.model : undefined;
  const compression = isRecord(authority.compression) ? authority.compression : undefined;
  const provider = compression && isRecord(compression.provider) ? compression.provider : undefined;
  return provider?.provider === 'claude'
    && typeof provider.providerConfigId === 'string'
    && provider.providerConfigId === model?.providerConfigId
    && typeof provider.modelId === 'string'
    && provider.modelId === model?.modelId;
}

function nonNegativeRecipeInteger(container: PlainJsonValue | undefined, key: string): number {
  const record = isRecord(container) ? container : undefined;
  const value = record?.[key];
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
}

function isRecord(value: unknown): value is { [key: string]: PlainJsonValue } {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
