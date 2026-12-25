import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { RuntimeRootPaths } from '../backend/reliableKernel/contracts';
import {
  holdExclusiveMaintenanceWork, readExclusiveMaintenanceRefusal, requestExclusiveRuntimeMaintenance, runExclusiveRuntimeMaintenance,
  runtimeExclusiveMaintenanceDirectory,
  startExclusiveMaintenanceParticipant as startProtocolParticipant, type ExclusiveMaintenanceRefusal,
  type ExclusiveMaintenanceBusy, type ExclusiveMaintenanceOperation, type ExclusiveMaintenanceParticipant, type ExclusiveMaintenanceProgress,
  type ExclusiveMaintenanceConfirmContext, type RuntimeExclusiveMaintenanceInput, type RuntimeExclusiveMaintenanceOutcome,
  type RuntimeExclusiveMaintenanceRunInput, type RuntimeExclusiveMaintenanceRequest
} from '../backend/reliableKernel/runtimeExclusiveMaintenance';

export interface ExclusiveMaintenanceParticipantHost {
  exclusiveMaintenanceTarget(): { paths: RuntimeRootPaths; hostBootId: string };
  /**
   * True while this window has work that a reload would interrupt (see the Facade), a write command
   * still running included (the write gate's, frozen or not: e.g. 清理备份 deleting).
   */
  hasOwnedExecution(): Promise<boolean>;
}

export interface ExclusiveMaintenanceParticipantOptions {
  countdownSeconds?: number;
  pollMs?: number;
  isCurrent?(): boolean;
  /** Tests that run several windows in one process give each its own identity. */
  processId?: number;
  /**
   * This window's state that survives its reload (VS Code workspaceState). It carries the token of
   * the user's operation (so the user can retry it right after a failure reloaded the window) and
   * the reason why the user's operation gave way to the request this window then yielded to.
   */
  windowState?: ExclusiveMaintenanceWindowState;
  /**
   * Asks this window's Webviews to write unsent input into their state at once (their own saves
   * are debounced); returns how many were asked. Called when a countdown or notice starts and right
   * before this window reloads, which then waits DRAFT_SAVE_SETTLE_MS for those writes to land.
   */
  saveDrafts?(): number;
  /**
   * Invoked only after the formal participant registration succeeds, so callers can safely hand
   * off any temporary `{ opening: true }` registration without losing fallback cleanup on failure.
   */
  onRegistered?(): void;
}

/** After asking the Webviews to save, the reload waits this long for their writes to land. */
const DRAFT_SAVE_SETTLE_MS = 250;

/** The part of VS Code's Memento this layer uses. */
export interface ExclusiveMaintenanceWindowState {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

const NOTICE_KEY = 'limcode.exclusiveMaintenance.noticeAfterReload';
const REQUESTER_KEY = 'limcode.exclusiveMaintenance.requester';
/**
 * A kept notice is dropped unread when the window opened again more than this after it was kept
 * (not a reload for that maintenance). Waiting for the maintenance to end does not count.
 */
const NOTICE_TTL_MS = 10 * 60_000;
/** Set when this window's participant starts. */
let windowState: ExclusiveMaintenanceWindowState | undefined;
/** The user's last operation in this window that gave way to an earlier request (its requestId). */
let gaveWay: { text: string; requestId: string } | undefined;

/**
 * This window's side of cooperative exclusive maintenance on its selected root. It never yields
 * while it runs work (busy: work) or while the user is in it (busy: focus); only when every window
 * is ready does it show the countdown (a notice, or a countdown without cancel, when the user
 * already confirmed the operation elsewhere) and then reload. Unsent composer input survives the
 * reload (Webview state). While this window's own request runs it never yields (the primitive
 * answers busy for it); when the user's operation gave way to an earlier request and this window
 * then yields to exactly that request, the reason is kept across the reload (windowState).
 */
export function startExclusiveMaintenanceParticipant(
  host: ExclusiveMaintenanceParticipantHost,
  options: ExclusiveMaintenanceParticipantOptions = {}
): ExclusiveMaintenanceParticipant {
  const { paths, hostBootId } = host.exclusiveMaintenanceTarget();
  const seconds = options.countdownSeconds ?? 5;
  if (options.windowState) windowState = options.windowState;
  const saveDrafts = (): number => {
    try { return options.saveDrafts?.() ?? 0; }
    catch (error) {
      console.warn('[LimCode] 无法通知面板保存未发送的输入。', error);
      return 0;
    }
  };
  // A promise to reload is followed only while this participant answers (see promiseReload).
  let stopped = false;
  let initialError = false;
  const answering = (): boolean => !stopped && options.isCurrent?.() !== false;
  const participant = startProtocolParticipant(paths, hostBootId, {
    busyReason: async () => {
      if (await host.hasOwnedExecution()) return { kind: 'work', reason: '有任务正在进行' };
      if (vscode.window.state?.focused) return { kind: 'focus', reason: '窗口正在使用' };
      return undefined;
    },
    confirm: (request, context) => {
      saveDrafts();
      if (request.confirmation !== 'notice') return countdown(request, seconds, context);
      // The user confirmed elsewhere: told once per request (a later round does not repeat it), and
      // corrected once when the request ends without this window reloading, as a countdown is.
      promiseReload(request, context, 'notice', `${request.message}，本窗口将重载；未发送的输入会保留。`, answering);
      return Promise.resolve(true);
    },
    release: async (request) => {
      // Reloading for it now: the promise is kept, no correction follows.
      reloadPromises.get(request.requestId)?.settle();
      const kept = gaveWay;
      if (kept && kept.requestId === request.requestId && windowState) {
        try { await windowState.update(NOTICE_KEY, { text: kept.text, at: Date.now() }); }
        catch (error) { console.warn('[LimCode] 无法保留重载前的维护结果。', error); }
      }
      // What was typed within the composer's save delay is written before the Webviews go.
      if (saveDrafts() > 0) await new Promise((resolve) => setTimeout(resolve, DRAFT_SAVE_SETTLE_MS));
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
    },
    notifyWaiting: (request, busy, context) => {
      promiseReload(request, context, 'waiting', busy.kind === 'focus'
        ? `${request.message}：你正在使用本窗口，切换到其它窗口后本窗口会自动重载，未发送的输入会保留。`
        : `${request.message}：本窗口的任务结束后会自动重载，未发送的输入会保留。`, answering);
    }
  }, {
    ...(options.pollMs !== undefined ? { pollMs: options.pollMs } : {}),
    ...(options.isCurrent ? { isCurrent: options.isCurrent } : {}),
    ...(options.processId !== undefined ? { processId: options.processId } : {}),
    onError: (error) => {
      initialError = true;
      console.warn('[LimCode] 多窗口维护协作检查失败。', error);
    }
  });
  if (options.onRegistered) {
    void participant.checkNow().then(async () => {
      if (stopped || options.isCurrent?.() === false) return;
      if (!initialError || await isFormalParticipantRegistered(paths, hostBootId)) {
        options.onRegistered?.();
      }
    }, () => undefined);
  }
  return {
    checkNow: () => participant.checkNow(),
    dispose: () => { stopped = true; return participant.dispose(); },
    unregister: () => { stopped = true; return participant.unregister(); }
  };
}

async function isFormalParticipantRegistered(paths: RuntimeRootPaths, hostBootId: string): Promise<boolean> {
  const file = path.join(
    runtimeExclusiveMaintenanceDirectory(paths),
    'hosts',
    `${hostBootId.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`
  );
  try {
    const record = JSON.parse(await fs.readFile(file, 'utf8')) as { hostBootId?: unknown; openingAt?: unknown };
    return record?.hostBootId === hostBootId && record.openingAt === undefined;
  } catch {
    return false;
  }
}

/**
 * Holds this window's own operation from the moment the user agreed to it (its preparation may take
 * minutes, before it asks the other windows): until the returned release, this window answers busy
 * to other windows' maintenance and never yields to it (see holdExclusiveMaintenanceWork). A window
 * whose Runtime is not open holds nothing.
 */
export function holdOwnExclusiveMaintenanceWork(
  host: Pick<ExclusiveMaintenanceParticipantHost, 'exclusiveMaintenanceTarget'>,
  work: { operation: string; operationKey?: string; activity: string }
): () => void {
  let hostBootId: string;
  try { hostBootId = host.exclusiveMaintenanceTarget().hostBootId; }
  catch { return () => undefined; }
  return holdExclusiveMaintenanceWork(hostBootId, {
    operation: work.operation, operationKey: work.operationKey ?? `${work.operation}:preparing`, activity: work.activity
  });
}

/**
 * The requester's own window as `requesterBusy`: only its work counts (the user is naturally in the
 * window where the operation was started, so focus does not).
 */
export function requesterWorkBusy(host: Pick<ExclusiveMaintenanceParticipantHost, 'hasOwnedExecution'>): () => Promise<ExclusiveMaintenanceBusy | undefined> {
  return async () => (await host.hasOwnedExecution()) ? { kind: 'work', reason: '本窗口有任务正在进行' } : undefined;
}

export type ExclusiveMaintenanceRequestOptions = Omit<
  RuntimeExclusiveMaintenanceInput, 'isCancelled' | 'onWaitStart' | 'onProgress' | 'onWaitEnd'
> & {
  /** Title of the progress shown while other windows are involved. */
  waitingTitle: string;
  /**
   * Whether the user can cancel while other windows are involved (default true). An operation the
   * user already confirmed that cannot be taken back once it coordinates (the data-directory
   * commands) passes false: its progress has no cancel button. After go nothing cancels any more.
   */
  cancellable?: boolean;
  isCurrent(): boolean;
  /**
   * This window's workspaceState, where an explicit call keeps its operation's requester token
   * across a reload; defaults to the one the participant of this window was started with.
   */
  windowState?: ExclusiveMaintenanceWindowState;
  /**
   * Given: called outside the locks; waiting for busy windows happens without locks and withLocks
   * takes admission and maintenance only for the short locked round. Omitted: the caller already
   * holds the locks, and a busy window abandons at once.
   */
  withLocks?: RuntimeExclusiveMaintenanceRunInput['withLocks'];
};

/**
 * Once after the window opened again: why the user's operation did not run before another window's
 * maintenance reloaded this one. Read and cleared. `openedAt` is when this window started opening
 * again (the extension's activation): the reopened window may wait long for that maintenance to end.
 */
export function takeNoticeKeptAcrossReload(
  state: ExclusiveMaintenanceWindowState,
  openedAt: number = Date.now()
): string | undefined {
  const kept = state.get<{ text?: unknown; at?: unknown }>(NOTICE_KEY);
  if (!kept) return undefined;
  void Promise.resolve(state.update(NOTICE_KEY, undefined)).catch(() => undefined);
  return typeof kept.text === 'string' && typeof kept.at === 'number' && openedAt - kept.at <= NOTICE_TTL_MS
    ? kept.text
    : undefined;
}

/**
 * Requester side. Shows a progress notification (cancellable unless `cancellable: false`) only
 * while other windows (or this window's own work) are actually involved. For the user's explicit call it passes the requester
 * token of the operation (by its name, whatever the key), kept in windowState until the operation
 * completed: the user can retry right after a failure reloaded this window, past the cooldown that
 * failure started, while other windows and automatic calls cannot. When the user's operation gives
 * way to an earlier request, the reason is kept for a reload for that request.
 */
export async function runWithExclusiveMaintenance<T>(
  paths: RuntimeRootPaths,
  options: ExclusiveMaintenanceRequestOptions,
  operation: ExclusiveMaintenanceOperation<T>
): Promise<RuntimeExclusiveMaintenanceOutcome<T>> {
  const { waitingTitle, isCurrent, withLocks, windowState: givenState, cancellable = true, ...input } = options;
  const state = givenState ?? windowState;
  let cancelled = false;
  let finishWait: (() => void) | undefined;
  let reporter: vscode.Progress<{ message?: string }> | undefined;
  const coordinated: RuntimeExclusiveMaintenanceInput = {
    ...input,
    isCancelled: () => cancelled || !isCurrent(),
    onWaitStart: () => {
      const done = new Promise<void>((resolve) => { finishWait = resolve; });
      void vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification, title: waitingTitle, cancellable
      }, (progress, token) => {
        reporter = progress;
        if (cancellable) token?.onCancellationRequested?.(() => { cancelled = true; });
        return done;
      });
    },
    onProgress: (progress) => reporter?.report({ message: describeProgress(progress) }),
    onWaitEnd: () => finishWait?.()
  };
  const activity = input.activity ?? input.message.replace(/^为/, '');
  const requesterToken = input.ignoreBackoff && state ? await userOperationToken(state, input.operation) : undefined;
  const request = { ...coordinated, ...(requesterToken !== undefined ? { requesterToken } : {}) };
  const outcome = await (withLocks
    ? runExclusiveRuntimeMaintenance(paths, { ...request, withLocks }, operation)
    : requestExclusiveRuntimeMaintenance(paths, request, operation));
  if (outcome.state === 'completed' && requesterToken !== undefined && state) {
    const { [input.operation]: _done, ...others } = requesterTokens(state);
    await Promise.resolve(state.update(REQUESTER_KEY, Object.keys(others).length > 0 ? others : undefined)).catch(() => undefined);
  }
  if (input.ignoreBackoff && outcome.state !== 'completed' && outcome.gaveWayTo !== undefined) {
    gaveWay = { text: `${activity}没有进行：${outcome.reason}`, requestId: outcome.gaveWayTo };
  }
  return outcome;
}

/**
 * Read-only, before asking the user anything (a countdown, a confirmation): whether this operation
 * called now as runWithExclusiveMaintenance calls it would be refused before any window is asked —
 * the cooldown, the key's backoff, a blocked key (the reason says when it can be tried again) or a
 * window outside the protocol, e.g. an older version ('legacy-host': close or reload it). An explicit
 * call's requester token kept in windowState is read, never created.
 * Records nothing; the call itself checks again.
 */
export async function exclusiveMaintenanceRefusal(
  paths: RuntimeRootPaths,
  input: Pick<RuntimeExclusiveMaintenanceInput, 'operation' | 'operationKey' | 'ignoreBackoff' | 'requesterHostBootId'>
    & { windowState?: ExclusiveMaintenanceWindowState }
): Promise<ExclusiveMaintenanceRefusal | undefined> {
  const { windowState: givenState, ...query } = input;
  const state = givenState ?? windowState;
  const requesterToken = query.ignoreBackoff && state ? requesterTokens(state)[query.operation] : undefined;
  return readExclusiveMaintenanceRefusal(paths, { ...query, ...(requesterToken !== undefined ? { requesterToken } : {}) });
}

/**
 * The token of the user's operation in this window, by operation name: the one kept (across
 * reloads) until that operation completed, else a new one, kept before anything is published.
 */
async function userOperationToken(state: ExclusiveMaintenanceWindowState, operation: string): Promise<string | undefined> {
  const kept = requesterTokens(state);
  if (kept[operation]) return kept[operation];
  const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
  try { await state.update(REQUESTER_KEY, { ...kept, [operation]: token }); }
  catch (error) {
    console.warn('[LimCode] 无法记录本次维护操作的标识。', error);
    return undefined;
  }
  return token;
}

function requesterTokens(state: ExclusiveMaintenanceWindowState): Record<string, string> {
  const kept = state.get<Record<string, unknown>>(REQUESTER_KEY);
  if (!kept || typeof kept !== 'object' || Array.isArray(kept)) return {};
  return Object.fromEntries(Object.entries(kept).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

export function describeProgress(progress: ExclusiveMaintenanceProgress): string {
  const closing = progress.leaving?.length ?? 0;
  if (progress.stage === 'waiting-busy' || (progress.stage === 'prepare' && closing > 0)) {
    const parts: string[] = [];
    if (progress.requesterBusy) parts.push('本窗口的任务结束');
    const maintaining = progress.busy.filter((item) => item.maintenance).length;
    const working = progress.busy.filter((item) => item.kind === 'work' && !item.maintenance && !item.opening).length;
    const opening = progress.busy.filter((item) => item.opening).length;
    const focused = progress.busy.filter((item) => item.kind === 'focus').length;
    if (maintaining > 0) parts.push(`${maintaining} 个其它窗口的维护结束`);
    if (working > 0) parts.push(`${working} 个其它窗口的任务结束`);
    if (opening > 0) parts.push(`${opening} 个正在打开的窗口打开完`);
    if (focused > 0) parts.push(`${focused} 个正在使用的窗口被切走`);
    if (closing > 0) parts.push(`${closing} 个正在关闭或重载的窗口关完`);
    return `等待${parts.join('、')}`;
  }
  if (progress.stage === 'confirm') return `其它 ${progress.hosts.length} 个窗口即将重载`;
  if (progress.stage === 'release') return `等待其它 ${progress.hosts.length} 个窗口重载`;
  return `询问其它 ${progress.hosts.length} 个窗口`;
}

/** How often a promise to reload checks that its request is still live. */
const RELOAD_PROMISE_CHECK_MS = 500;

interface ReloadPromise {
  told: Set<string>;
  /** Kept (this window reloads for it) or already corrected (a withdrawn countdown said so). */
  settle(): void;
}

/**
 * Requests this window told it would reload for, without a countdown (a notice, or “本窗口的任务结束后
 * 会自动重载”): each text once per request, whatever round asks again. When the request is withdrawn
 * without this window reloading for it (the call ended: another window stayed busy, a timeout…) it
 * says so once — “其它窗口的……这次没有进行，本窗口不重载。” — as a countdown that is withdrawn does.
 */
const reloadPromises = new Map<string, ReloadPromise>();

function promiseReload(
  request: RuntimeExclusiveMaintenanceRequest,
  context: ExclusiveMaintenanceConfirmContext,
  kind: 'notice' | 'waiting',
  text: string,
  isCurrent?: () => boolean
): void {
  let promise = reloadPromises.get(request.requestId);
  if (!promise) {
    let kept = false;
    promise = { told: new Set(), settle: () => { kept = true; } };
    reloadPromises.set(request.requestId, promise);
    const expiresAt = Date.parse(request.expiresAt);
    void (async () => {
      try {
        for (;;) {
          // Never keeps the extension host (or a test) alive by itself.
          await new Promise((resolve) => { setTimeout(resolve, RELOAD_PROMISE_CHECK_MS).unref?.(); });
          if (kept || isCurrent?.() === false) return;
          const state = await context.requestState().catch(() => 'current' as const);
          if (kept) return;
          if (state === 'withdrawn') {
            void vscode.window.showInformationMessage(`其它窗口的${request.activity}这次没有进行，本窗口不重载。`);
            return;
          }
          // Only a live request is followed; an expired one is ignored by every window.
          if (!(Date.now() < expiresAt)) return;
        }
      } finally {
        reloadPromises.delete(request.requestId);
      }
    })();
  }
  if (promise.told.has(kind)) return;
  promise.told.add(kind);
  void vscode.window.showInformationMessage(text);
}

/** Ticks per second of the countdown: each checks the request is still waiting for this answer. */
const COUNTDOWN_TICKS_PER_SECOND = 4;

async function countdown(
  request: RuntimeExclusiveMaintenanceRequest,
  seconds: number,
  context: ExclusiveMaintenanceConfirmContext
): Promise<boolean> {
  // final-countdown: the user already confirmed the operation elsewhere; this window cannot veto it.
  const cancellable = request.confirmation === 'countdown';
  let withdrawn = false;
  const confirmed = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title: `${request.message}，本窗口即将重载`, cancellable
  }, async (progress, token) => {
    const cancelledNow = () => cancellable && token?.isCancellationRequested === true;
    for (let left = seconds; left > 0; left -= 1) {
      if (cancelledNow()) return false;
      progress?.report({
        message: cancellable
          ? `${left} 秒后重载，未发送的输入会保留；点“取消”保留本窗口`
          : `${left} 秒后重载（已在其它窗口确认），未发送的输入会保留`,
        increment: 100 / seconds
      });
      for (let tick = 0; tick < COUNTDOWN_TICKS_PER_SECOND; tick += 1) {
        await new Promise((resolve) => setTimeout(resolve, 1000 / COUNTDOWN_TICKS_PER_SECOND));
        // Withdrawn meanwhile (another window declined or stayed busy, a timeout): no reload follows.
        // Moved on (a new round asks again): this countdown is in vain, closed without a word.
        const state = await context.requestState().catch(() => 'current' as const);
        if (state !== 'current') {
          withdrawn = state === 'withdrawn';
          return false;
        }
      }
    }
    return !cancelledNow();
  });
  if (withdrawn) {
    // Said here once: a promise made earlier for this request (see promiseReload) is not repeated.
    reloadPromises.get(request.requestId)?.settle();
    void vscode.window.showInformationMessage(`其它窗口的${request.activity}这次没有进行，本窗口不重载。`);
  }
  return confirmed;
}
