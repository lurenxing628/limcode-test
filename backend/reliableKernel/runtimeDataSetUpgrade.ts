import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { RUNTIME_KERNEL_EPOCH, freezeRootBinding, type RootBinding } from './contracts';
import { physicalCutoverRecoveryRequired, readPhysicalCutoverRequest } from './physicalCutover';
import { RootAuthorityError } from './rootAuthority';
import {
  migratePreviousRuntimeEpochIfRequired, previousRuntimeEpochMigrationRequired, type RuntimeEpochMigrationOptions
} from './runtimeEpochMigration';
import {
  assertRuntimeHostsOffline, runtimeHostLivenessDirectory, withRuntimeDataRootAdmission, withRuntimeMaintenance,
  withRuntimeMaintenanceActivity
} from './runtimeHostControl';
import {
  assertNoSymbolicPath, createRuntimeDataSetDatabaseSnapshot, requireCompleteRuntimeDataSet
} from './runtimeStorageInspection';
import { runtimeDataSetFileState } from './runtimeDataSetFacts';
import { auditRuntimeSnapshot } from './runtimeSnapshotAudit';
import {
  readRuntimeDataSetMergeLedgerRecord, rememberMergedSourceFormatUpgrade,
  runtimeDataSetMergeSourceUnchanged, sameRuntimeDataSetFingerprint, sameRuntimeDataSetIdentity
} from './runtimeDataSetMergeLedger';
import {
  createVscodeRootAuthority, inspectVscodeRuntimeDataSets, resolveVscodeRuntimeDataSet,
  type VscodeRuntimeDataSetCandidate, type VscodeRuntimeDataSetInspection
} from './vscodeRootAuthority';

export interface RuntimeDataSetUpgradeInput {
  candidateId: string;
  expectedDataSetId: string;
  expectedRootInstanceId: string;
}

export interface RuntimeDataSetUpgradeResult {
  candidateId: string;
  binding: RootBinding;
  migrated: boolean;
  previousEpoch?: 3 | 4 | 5 | 6;
  backupPath?: string;
}

export interface RuntimeDataSetUpgradeFailure {
  candidateId?: string;
  stage: 'discovery' | 'upgrade';
  code: string;
  /** Includes the bounded error cause chain so a wrapped migration failure stays actionable. */
  message: string;
}

export interface RuntimeDataSetUpgradeOptions extends RuntimeEpochMigrationOptions {
  signal?: AbortSignal;
}

export interface RuntimeDataSetUpgradeBatchOptions {
  /** Startup already prepares the selected Runtime before registering its Host. Defaults to true. */
  excludeSelected?: boolean;
  excludeCandidateIds?: readonly string[];
  /** Stop before the next root when activation ends or its configuration root changes. */
  shouldContinue?(): boolean;
  signal?: AbortSignal;
}

export interface RuntimeDataSetUpgradeBatchResult {
  results: RuntimeDataSetUpgradeResult[];
  failures: RuntimeDataSetUpgradeFailure[];
  stopped: boolean;
}

/**
 * Automatically handles recognized predecessors one at a time. Inventory is read-only; each
 * target checks identity under a short configuration admission, runs the backup/upgrade/audit
 * under its own maintenance claim alone, and updates the ledger afterwards so normal Host
 * registration and configuration maintenance are not blocked for the entire batch.
 */
export async function upgradeDiscoveredRuntimeDataSets(
  paths: { globalStoragePath: string },
  options: RuntimeDataSetUpgradeBatchOptions = {}
): Promise<RuntimeDataSetUpgradeBatchResult> {
  const storagePaths = { globalStoragePath: path.resolve(paths.globalStoragePath) };
  const excluded = new Set(options.excludeCandidateIds ?? []);
  const report: RuntimeDataSetUpgradeBatchResult = { results: [], failures: [], stopped: false };
  const keepGoing = (): boolean => {
    if (!options.signal?.aborted && options.shouldContinue?.() !== false) return true;
    report.stopped = true;
    return false;
  };
  if (!keepGoing()) return report;
  let inspection: VscodeRuntimeDataSetInspection;
  try { inspection = await inspectVscodeRuntimeDataSets(storagePaths); }
  catch (error) {
    report.failures.push(upgradeFailure('discovery', error));
    return report;
  }
  for (const problem of inspection.problems) {
    if (!excluded.has(problem.id)) {
      report.failures.push(upgradeFailure('discovery', new Error(problem.message), problem.id));
    }
  }
  for (const candidate of inspection.candidates) {
    if (excluded.has(candidate.id) || (options.excludeSelected !== false && candidate.selected)) continue;
    if (!keepGoing()) break;
    if (!candidate.dataSetId) continue; // An uninitialized reservation has no predecessor to upgrade.
    try {
      const authority = createVscodeRootAuthority(candidate);
      if (candidate.runtimeKernelEpoch === RUNTIME_KERNEL_EPOCH) {
        // The current pointer may already have been published before its exact migration
        // journal was finalized. Do not scan ordinary current databases just to discover this.
        if (!await previousRuntimeEpochMigrationRequired(authority)) {
          try {
            await fs.lstat(authority.expectedPaths().rootPendingPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
            throw error;
          }
          throw new RootAuthorityError(
            'runtime-data-set-upgrade-pending-unsupported',
            '此历史库有未认证的 pending 状态，不能自动推断为旧格式升级；原数据保持不变。'
          );
        }
      } else if (candidate.runtimeKernelEpoch !== 3 && candidate.runtimeKernelEpoch !== 4 && candidate.runtimeKernelEpoch !== 5 && candidate.runtimeKernelEpoch !== 6) {
        throw new RootAuthorityError(
          'runtime-epoch-migration-unsupported',
          `第 ${candidate.runtimeKernelEpoch} 代运行数据没有已验证的无损升级路径；原数据保持不变。`
        );
      }
      if (!keepGoing()) break;
      report.results.push(await upgradeRuntimeDataSet(storagePaths, {
        candidateId: candidate.id,
        expectedDataSetId: candidate.dataSetId,
        expectedRootInstanceId: candidate.rootInstanceId ?? ''
      }, options.signal ? { signal: options.signal } : {}));
    } catch (error) {
      if (options.signal?.aborted) {
        report.stopped = true;
        break;
      }
      report.failures.push(upgradeFailure('upgrade', error, candidate.id));
    }
  }
  return report;
}

/**
 * Backs up and upgrades one exact published non-selected Runtime in place. Selection and shared
 * configuration remain untouched; only this target must be offline. Runs in three lock-ordered
 * stages so heavy backup, migration and snapshot audit I/O never hold global admission:
 *   1. Short configuration admission to verify identity, non-selected status and cached merge state.
 *   2. Target maintenance claim alone for offline check, migration and snapshot audit.
 *   3. Short configuration admission (after releasing maintenance) to record format upgrade if needed.
 * This command never creates a Runtime, runs physical cutover, registers a Host, or resumes historical work.
 */
export async function upgradeRuntimeDataSet(
  paths: { globalStoragePath: string },
  input: RuntimeDataSetUpgradeInput,
  options: RuntimeDataSetUpgradeOptions = {}
): Promise<RuntimeDataSetUpgradeResult> {
  const storagePaths = { globalStoragePath: path.resolve(paths.globalStoragePath) };
  const request = Object.freeze({ ...input });
  const signal = options.signal;
  const wait = signal ? { signal } : undefined;
  signal?.throwIfAborted();

  // Stage 1: short admission to validate selection, identity and cached merge record.
  const stage1 = await withRuntimeDataRootAdmission(storagePaths.globalStoragePath, async () => {
    signal?.throwIfAborted();
    const candidate = await resolveVscodeRuntimeDataSet(storagePaths, request.candidateId);
    assertExpectedIdentity(candidate, request);
    assertNotSelected(candidate);
    const authority = createVscodeRootAuthority(candidate);
    const record = await readRuntimeDataSetMergeLedgerRecord(storagePaths, request.candidateId);
    // Consult only already cached evidence before migration; do not hash the historical database again.
    const mergedBeforeUpgrade = record?.state === 'merged'
      && await runtimeDataSetMergeSourceUnchanged(candidate, record).catch(() => false);
    return { authority, record, mergedBeforeUpgrade };
  }, wait);

  signal?.throwIfAborted();

  // Stage 2: hold only this root's maintenance claim for backup, epoch migration and snapshot audit.
  const stage2 = await withRuntimeMaintenance(stage1.authority.expectedPaths(), () => withRuntimeMaintenanceActivity({
    operation: 'data-set-upgrade', description: '备份并升级旧版本的聊天记录'
  }, async () => {
    signal?.throwIfAborted();
    const current = await resolveVscodeRuntimeDataSet(storagePaths, request.candidateId);
    assertExpectedIdentity(current, request);
    assertNotSelected(current);
    try {
      await assertNoSymbolicPath(current.configurationRootPath, runtimeHostLivenessDirectory(stage1.authority.expectedPaths()));
    } catch (error) {
      // A never-opened or fully cleaned offline Runtime may have no liveness directory.
      // Existing links (including dangling ones) are rejected by lstat before this branch.
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await assertRuntimeHostsOffline(stage1.authority.expectedPaths());
    if (current.requiresRecovery
      || await physicalCutoverRecoveryRequired(current.runtimeScopeRootPath)
      || await readPhysicalCutoverRequest(current.runtimeScopeRootPath)) {
      throw new RootAuthorityError(
        'runtime-data-set-upgrade-cutover-required',
        '此历史库存在独立的归档或重置恢复流程，不能通过格式升级执行；原数据保持不变。'
      );
    }

    // Do not require a complete root before migration: the exact predecessor journal owns
    // recovery of valid 3→4, 3/4→5 and 3/4/5→6 pending boundaries, including a committed SQLite file.
    const mergedBeforeUpgrade = stage1.mergedBeforeUpgrade && stage1.record !== undefined
      && await runtimeDataSetMergeSourceUnchanged(current, stage1.record).catch(() => false);
    signal?.throwIfAborted();
    const migration = await migratePreviousRuntimeEpochIfRequired(stage1.authority, options);
    const upgraded = await resolveVscodeRuntimeDataSet(storagePaths, request.candidateId);
    assertExpectedIdentity(upgraded, request);
    const historical = await requireCompleteRuntimeDataSet(upgraded);
    if (historical.runtimeKernelEpoch !== RUNTIME_KERNEL_EPOCH) {
      throw new RootAuthorityError(
        'runtime-epoch-migration-unsupported',
        `第 ${historical.runtimeKernelEpoch} 代运行数据没有已验证的无损升级路径；原数据保持不变。`
      );
    }
    const binding = freezeRootBinding(historical as RootBinding);
    // Validate idempotent current-epoch calls as strictly as a newly upgraded target, opening
    // only an offline copy so a validation-only command cannot create source WAL/SHM files. The
    // full-file checks run in a worker on that copy (runtimeSnapshotAudit).
    const snapshot = await createRuntimeDataSetDatabaseSnapshot(upgraded, historical, {
      beforeOpen: async (snapshotPath) => {
        await auditRuntimeSnapshot(snapshotPath, { binding }, signal ? { signal } : {});
      }
    });
    await snapshot.close();
    // Capture the exact post-upgrade file state before releasing this root's maintenance claim;
    // Stage 3 must never re-read disk files without maintenance protection.
    const formatUpgrade = {
      rootGeneration: historical.rootGeneration,
      pointerRevision: historical.pointerRevision,
      files: await runtimeDataSetFileState(historical.paths.databasePath)
    };
    return { binding, migration, mergedBeforeUpgrade, formatUpgrade };
  }), wait);

  // Stage 3: after releasing maintenance, briefly reacquire admission only to persist the ledger record.
  if (stage2.migration?.migrated && stage2.mergedBeforeUpgrade && stage1.record?.state === 'merged') {
    const previousRecord = stage1.record;
    signal?.throwIfAborted();
    await withRuntimeDataRootAdmission(storagePaths.globalStoragePath, async () => {
      const latestRecord = await readRuntimeDataSetMergeLedgerRecord(storagePaths, request.candidateId);
      if (latestRecord?.state === 'merged' && latestRecord.mergedAt === previousRecord.mergedAt
        && sameRuntimeDataSetIdentity(latestRecord.target, previousRecord.target)
        && sameRuntimeDataSetFingerprint(latestRecord.source, previousRecord.source)) {
        const latestCandidate = await resolveVscodeRuntimeDataSet(storagePaths, request.candidateId);
        assertExpectedIdentity(latestCandidate, request);
        assertNotSelected(latestCandidate);
        await rememberMergedSourceFormatUpgrade(latestCandidate, latestRecord, stage2.formatUpgrade);
      }
    }, wait);
  }

  return {
    candidateId: request.candidateId,
    binding: stage2.binding,
    migrated: stage2.migration?.migrated ?? false,
    ...(stage2.migration?.previousEpoch !== undefined ? { previousEpoch: stage2.migration.previousEpoch } : {}),
    ...(stage2.migration?.backupPath !== undefined ? { backupPath: stage2.migration.backupPath } : {})
  };
}

function assertNotSelected(candidate: VscodeRuntimeDataSetCandidate): void {
  if (candidate.selected) {
    throw new RootAuthorityError(
      'runtime-data-set-upgrade-selected',
      '当前选中的历史库由启动流程负责升级，不能通过非当前库离线升级路径处理；原数据保持不变。'
    );
  }
}

function assertExpectedIdentity(candidate: VscodeRuntimeDataSetCandidate, input: RuntimeDataSetUpgradeInput): void {
  if (!input.expectedDataSetId || !input.expectedRootInstanceId
    || candidate.dataSetId !== input.expectedDataSetId
    || candidate.rootInstanceId !== input.expectedRootInstanceId) {
    throw new RootAuthorityError(
      'runtime-data-set-upgrade-identity-mismatch',
      '待升级历史库的身份与本次检查结果不一致；请重新检查后重试。'
    );
  }
}

function upgradeFailure(
  stage: RuntimeDataSetUpgradeFailure['stage'], error: unknown, candidateId?: string
): RuntimeDataSetUpgradeFailure {
  const seen = new Set<unknown>();
  const messages: string[] = [];
  let current: unknown = error;
  let code: string | undefined;
  for (let depth = 0; current !== undefined && !seen.has(current) && depth < 8; depth += 1) {
    seen.add(current);
    const record = current && typeof current === 'object' ? current as Record<string, unknown> : undefined;
    if (!code && typeof record?.code === 'string') code = record.code;
    const message = typeof record?.message === 'string' ? record.message : String(current);
    if (messages[messages.length - 1] !== message) messages.push(message);
    current = record?.cause;
  }
  return {
    ...(candidateId !== undefined ? { candidateId } : {}), stage,
    code: code ?? `runtime-data-set-${stage}-failed`,
    message: messages.join(' → ') || '历史库升级失败，未获得具体错误信息。'
  };
}
