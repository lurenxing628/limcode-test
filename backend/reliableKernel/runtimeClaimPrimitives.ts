import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import {
  isRetryableWindowsLockGenerationRenameError,
  isRetryableWindowsLockPublicationRenameError
} from '../capabilities/vscodeStorage/lockRenameErrors';
import { checkWindowsStartIdentityByCreationTime, readProcessStartFingerprint, readProcessStartFingerprintAsync } from './processProtocol';

export type RecordedProcessState = 'alive' | 'dead' | 'unknown';

const WINDOWS_CLAIM_RENAME_ATTEMPTS = 100;
const WINDOWS_CLAIM_RENAME_DELAY_MS = 10;
const WINDOWS_CLAIM_READ_ATTEMPTS = 20;
const WINDOWS_CLAIM_READ_DELAY_MS = 10;
const DEAD_CLAIM_ISOLATION_SEQUENTIAL_LIMIT = 16;
const DEAD_CLAIM_ISOLATION_RANDOM_RETRIES = 4;
const CACHED_PROCESS_REVERIFY_MS = 10_000;
const RETRYABLE_WINDOWS_FS_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);

/**
 * Classifies a recorded peer process without any timeout-based judgement. Only ESRCH or a
 * verified process-start identity mismatch prove that the recorded identity is dead or reused;
 * EPERM proceeds to that identity comparison, and every result that cannot be verified leaves the
 * owner unknown so callers fail closed.
 */
export async function classifyRecordedProcess(
  processId: number,
  processStartIdentity: string | undefined
): Promise<RecordedProcessState> {
  return (await inspectRecordedProcess(processId, processStartIdentity)).state;
}

export type RecordedProcessClassifier = (
  processId: number,
  processStartIdentity: string | undefined
) => RecordedProcessState | Promise<RecordedProcessState>;

interface CachedProcessEntry {
  state: RecordedProcessState;
  verifiedAt: number;
  verifiedWithEperm: boolean;
}

/**
 * For bounded polling loops over the same peers: the platform start-identity probe (an asynchronous
 * PowerShell or ps query on Windows/macOS) runs at most once per (pid, identity) per reverify
 * window. Afterwards a proven-alive process stays alive via cheap `kill(pid, 0)`: ESRCH proves it
 * gone, a transition between accessible and EPERM re-verifies immediately to catch PID reuse, and
 * periodic re-verification every 10s catches Linux zombies ('Z') and rapid same-user PID reuse
 * while avoiding repeated PowerShell probes against elevated Windows siblings.
 */
export function createCachedProcessClassifier(
  classify: RecordedProcessClassifier = classifyRecordedProcess
): RecordedProcessClassifier {
  const cache = new Map<string, CachedProcessEntry>();
  return async (processId, processStartIdentity) => {
    const key = `${processId}\0${processStartIdentity ?? ''}`;
    const cached = cache.get(key);
    if (cached && (cached.state === 'dead' || cached.state === 'unknown')) return cached.state;
    if (cached && cached.state === 'alive') {
      const now = performance.now();
      const signal = probeProcessSignal(processId);
      if (signal === 'esrch') {
        cache.set(key, { state: 'dead', verifiedAt: now, verifiedWithEperm: false });
        return 'dead';
      }
      if (signal === 'ok') {
        if (!cached.verifiedWithEperm && now - cached.verifiedAt < CACHED_PROCESS_REVERIFY_MS) {
          return 'alive';
        }
      } else if (signal === 'eperm') {
        if (cached.verifiedWithEperm && now - cached.verifiedAt < CACHED_PROCESS_REVERIFY_MS) {
          return 'alive';
        }
      }
    }
    const state = await classify(processId, processStartIdentity);
    const verifiedAt = performance.now();
    const verifiedWithEperm = state === 'alive' && probeProcessSignal(processId) === 'eperm';
    cache.set(key, { state, verifiedAt, verifiedWithEperm });
    return state;
  };
}

export interface RecordedProcessInspection {
  state: RecordedProcessState;
  /** Why the owner could not be proven alive or dead; present only for 'unknown'. */
  reason?: string;
}

export async function inspectRecordedProcess(
  processId: number,
  processStartIdentity: string | undefined
): Promise<RecordedProcessInspection> {
  if (!Number.isSafeInteger(processId) || processId <= 0) {
    return { state: 'unknown', reason: `recorded process id ${String(processId)} is not a valid pid` };
  }
  try {
    process.kill(processId, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return { state: 'dead' };
    // EPERM means the pid exists but belongs to another user or a protected process — typical
    // after the pid was reused. Only a start identity comparison below can settle it.
    if (code !== 'EPERM') return { state: 'unknown', reason: `liveness signal failed with ${code ?? String(error)}` };
    if (processStartIdentity === undefined) {
      return { state: 'unknown', reason: 'liveness signal failed with EPERM and no start identity was recorded' };
    }
  }
  if (processStartIdentity === undefined) return { state: 'alive' };
  let currentIdentity: string;
  try {
    currentIdentity = await readProcessStartFingerprintAsync(processId);
  } catch (error) {
    // Eliminate exit-race TOCTOU across all platforms and Linux zombie/dead states
    // before falling back to unknown or Windows CIM checks.
    if (
      (error as { processNotRunning?: unknown })?.processNotRunning === true
      || (error as NodeJS.ErrnoException)?.code === 'ESRCH'
      || processVanished(processId)
    ) {
      return { state: 'dead' };
    }
    const primary = `process ${processId} exists but its start time could not be read: ${error instanceof Error ? error.message : String(error)}`;
    if (process.platform !== 'win32') return { state: 'unknown', reason: primary };
    const fallback = await checkWindowsStartIdentityByCreationTime(processId, processStartIdentity);
    if (fallback.verdict === 'matched') return { state: 'alive' };
    if (fallback.verdict === 'reused') return { state: 'dead' };
    if (fallback.verdict === 'missing' && processVanished(processId)) return { state: 'dead' };
    return { state: 'unknown', reason: `${primary}; ${fallback.detail}` };
  }
  return { state: currentIdentity === processStartIdentity ? 'alive' : 'dead' };
}

function probeProcessSignal(processId: number): 'ok' | 'eperm' | 'esrch' | 'other' {
  try {
    process.kill(processId, 0);
    return 'ok';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') return 'esrch';
    if (code === 'EPERM') return 'eperm';
    return 'other';
  }
}

function processVanished(processId: number): boolean {
  return probeProcessSignal(processId) === 'esrch';
}

let ownStartIdentity: string | undefined;
let ownStartIdentityFlight: Promise<string | undefined> | undefined;

/** This host's verified start identity; caches only a verified non-empty value so transient failures retry. */
export function ownProcessStartIdentity(): string | undefined {
  if (ownStartIdentity !== undefined) return ownStartIdentity;
  try {
    const identity = readProcessStartFingerprint(process.pid);
    if (identity.length > 0) ownStartIdentity = identity;
    return ownStartIdentity;
  } catch {
    return undefined;
  }
}

/** Single-flight non-blocking counterpart that populates the synchronous identity cache on success. */
export async function ownProcessStartIdentityAsync(): Promise<string | undefined> {
  if (ownStartIdentity !== undefined) return ownStartIdentity;
  if (ownStartIdentityFlight) return ownStartIdentityFlight;
  const flight = readProcessStartFingerprintAsync(process.pid)
    .then((identity) => {
      if (identity.length > 0) ownStartIdentity = identity;
      return ownStartIdentity;
    })
    .catch(() => undefined)
    .finally(() => {
      if (ownStartIdentityFlight === flight) ownStartIdentityFlight = undefined;
    });
  ownStartIdentityFlight = flight;
  return flight;
}

/** Deterministic generation sibling path used for dead-owner tombstones and release staging. */
export function claimGenerationPath(claimPath: string, generation: string): string {
  return `${claimPath}.generation-${generation.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
}

export interface ClaimPublishResult {
  readonly published: boolean;
  /** Underlying rename contention error when publication failed during rename rather than pre-check lstat. */
  readonly error?: unknown;
}

/**
 * Publishes one claim record atomically: a candidate directory receives the record and is then
 * renamed onto the canonical path. The canonical directory is always non-empty once published,
 * so a POSIX rename may only silently replace a pathological empty (invalid) directory, never a
 * valid claim. Returns false when a canonical claim already exists.
 */
export async function tryPublishClaimRecord(
  claimPath: string,
  recordFileName: string,
  serializedRecord: string
): Promise<boolean> {
  return (await tryPublishClaimRecordDetailed(claimPath, recordFileName, serializedRecord)).published;
}

/** Same atomic publication as {@link tryPublishClaimRecord}, preserving the last rename error for missing-owner livelock detection. */
export async function tryPublishClaimRecordDetailed(
  claimPath: string,
  recordFileName: string,
  serializedRecord: string
): Promise<ClaimPublishResult> {
  // A pre-existing canonical path — even an empty directory, which a POSIX rename would
  // silently replace — is contention. Returning false routes it through the caller's strict
  // read, which fails closed on any directory without a valid record.
  try {
    await retryWindowsTransientRead(() => fs.lstat(claimPath));
    return { published: false };
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
  const candidatePath = `${claimPath}.candidate-${randomUUID()}`;
  await fs.rm(candidatePath, { recursive: true, force: true });
  await fs.mkdir(candidatePath, { mode: 0o700 });
  let published = false;
  try {
    await fs.writeFile(
      `${candidatePath}/${recordFileName}`,
      serializedRecord,
      { encoding: 'utf8', mode: 0o600, flag: 'wx' }
    );
    await publishClaimCandidate(candidatePath, claimPath);
    published = true;
    return { published: true };
  } catch (error) {
    if (isClaimContention(error, claimPath)) return { published: false, error };
    throw error;
  } finally {
    if (!published) {
      // The candidate is uniquely named and never authoritative. Cleanup must not replace the
      // publication error or turn ordinary contention into a Runtime-open failure.
      await fs.rm(candidatePath, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

const CLAIM_HANDOFF_REREAD_LIMIT = 6;

type ClaimBigIntStats = Awaited<ReturnType<typeof lstatClaimBigInt>>;

function lstatClaimBigInt(target: string) {
  return fs.lstat(target, { bigint: true });
}

function sameClaimDirectoryIdentity(before: ClaimBigIntStats, after: ClaimBigIntStats): boolean {
  if (before.dev !== after.dev || before.ino !== after.ino) return false;
  if (before.ino === 0n && before.ctimeNs !== after.ctimeNs) return false;
  return true;
}

/**
 * Reads and strictly parses a claim record. Returns undefined only when the canonical directory
 * genuinely disappeared (a completed release/isolation race) or continuously changed generations
 * across bounded handoff retries. An existing directory with unchanged identity whose record
 * is missing, unreadable or malformed fails closed through the caller's invalid-error factory.
 */
export async function readClaimRecord<T>(
  claimPath: string,
  recordFileName: string,
  parse: (value: unknown) => T | undefined,
  invalid: (cause?: unknown) => Error,
  options?: { maxReadAttempts?: number }
): Promise<T | undefined> {
  const maxReadAttempts = options?.maxReadAttempts ?? WINDOWS_CLAIM_READ_ATTEMPTS;
  const recordPath = `${claimPath}/${recordFileName}`;
  const lstat = (target: string) => retryWindowsTransientRead(() => lstatClaimBigInt(target), maxReadAttempts);
  let before: ClaimBigIntStats;
  try {
    before = await lstat(claimPath);
  } catch (error) {
    if (isMissingError(error)) return undefined;
    throw error;
  }
  if (!before.isDirectory()) throw invalid();

  let raw: string;
  for (let handoff = 0; ; handoff += 1) {
    try {
      // Neither a linked claim directory nor a special/linked owner file is claim evidence.
      if (!(await lstat(recordPath)).isFile()) throw invalid();
      raw = await retryWindowsTransientRead(() => fs.readFile(recordPath, 'utf8'), maxReadAttempts);
      break;
    } catch (error) {
      if (!isMissingError(error)) throw error;
      // A release can remove the old directory while a new owner atomically publishes its own
      // complete directory before this lstat. Distinguish genuine disappearance, generational
      // directory handoff (changed dev/ino), and an identical directory missing its record file.
      let after: ClaimBigIntStats;
      try {
        after = await lstat(claimPath);
      } catch (statError) {
        if (isMissingError(statError)) return undefined;
        throw statError;
      }
      if (!after.isDirectory()) throw invalid(error);
      if (!sameClaimDirectoryIdentity(before, after)) {
        if (handoff >= CLAIM_HANDOFF_REREAD_LIMIT) return undefined;
        before = after;
        continue;
      }
      // Same directory identity observed; confirm recordPath is still ENOENT once more before
      // failing closed as invalid.
      try {
        if (!(await lstat(recordPath)).isFile()) throw invalid(error);
        raw = await retryWindowsTransientRead(() => fs.readFile(recordPath, 'utf8'), maxReadAttempts);
        break;
      } catch (confirmError) {
        if (!isMissingError(confirmError)) throw confirmError;
        let finalStat: ClaimBigIntStats;
        try {
          finalStat = await lstat(claimPath);
        } catch (finalStatError) {
          if (isMissingError(finalStatError)) return undefined;
          throw finalStatError;
        }
        if (!finalStat.isDirectory()) throw invalid(confirmError);
        if (!sameClaimDirectoryIdentity(before, finalStat)) {
          if (handoff >= CLAIM_HANDOFF_REREAD_LIMIT) return undefined;
          before = finalStat;
          continue;
        }
        throw invalid(confirmError);
      }
    }
  }
  let value: unknown;
  try {
    value = JSON.parse(raw) as unknown;
  } catch (error) {
    throw invalid(error);
  }
  const record = parse(value);
  if (record === undefined) throw invalid();
  return record;
}

/**
 * Moves a proven-dead claim to its deterministic non-empty tombstone. The record is re-read
 * immediately before every rename so a contender acting on a stale observation can never rename or
 * remove a newer valid owner; the tombstone is left in place (never deleted) so concurrent stale
 * contenders collide instead of moving a newer claim. On Windows, renaming onto an existing
 * directory raises EPERM/EACCES rather than EEXIST, so collision recovery checks destination
 * existence and advances through deterministic sequential suffixes (-2..-16) before falling back
 * to a short unique suffix.
 */
export async function isolateDeadClaimRecord<T extends { ownerToken: string }>(
  claimPath: string,
  recordFileName: string,
  ownerToken: string,
  parse: (value: unknown) => T | undefined,
  invalid: (cause?: unknown) => Error
): Promise<void> {
  let isolatedPath = claimGenerationPath(claimPath, `dead-${ownerToken}`);
  let collisionRetries = 0;
  let transientAttempts = 0;
  for (;;) {
    const current = await readClaimRecord(claimPath, recordFileName, parse, invalid);
    if (!current || current.ownerToken !== ownerToken) return;
    try {
      await fs.rename(claimPath, isolatedPath);
      break;
    } catch (error) {
      if (isMissingError(error)) return;
      if (await isTombstoneCollisionError(error, isolatedPath)) {
        const remaining = await readClaimRecord(claimPath, recordFileName, parse, invalid);
        if (!remaining || remaining.ownerToken !== ownerToken) return;
        collisionRetries += 1;
        if (collisionRetries <= DEAD_CLAIM_ISOLATION_SEQUENTIAL_LIMIT - 1) {
          isolatedPath = claimGenerationPath(claimPath, `dead-${ownerToken}-${collisionRetries + 1}`);
        } else if (collisionRetries <= (DEAD_CLAIM_ISOLATION_SEQUENTIAL_LIMIT - 1) + DEAD_CLAIM_ISOLATION_RANDOM_RETRIES) {
          isolatedPath = claimGenerationPath(claimPath, `dead-${ownerToken}-${randomUUID().slice(0, 8)}`);
        } else {
          throw error;
        }
        transientAttempts = 0;
        continue;
      }
      if (!shouldRetryClaimRename(error, claimPath, isolatedPath, ++transientAttempts)) throw error;
      await delay(WINDOWS_CLAIM_RENAME_DELAY_MS);
    }
  }
  const moved = await readClaimRecord(isolatedPath, recordFileName, parse, invalid).catch(() => undefined);
  if (!moved || moved.ownerToken !== ownerToken) {
    // The rename moved something other than the observed dead record. That state is impossible
    // while every writer follows this protocol, so it fails closed and loud rather than
    // guessing at a restore or silently continuing.
    throw invalid();
  }
}

/**
 * Exact-token release: the canonical record must still belong to ownerToken before it is moved
 * aside and removed. A missing canonical directory is treated as an already-completed release; a
 * record owned by a different token is never touched and fails closed through mismatch().
 */
export async function releaseClaimRecord<T extends { ownerToken: string }>(
  claimPath: string,
  recordFileName: string,
  ownerToken: string,
  parse: (value: unknown) => T | undefined,
  invalid: (cause?: unknown) => Error,
  mismatch: () => Error,
  options?: { maxRenameAttempts?: number }
): Promise<void> {
  const maxRenameAttempts = options?.maxRenameAttempts ?? WINDOWS_CLAIM_RENAME_ATTEMPTS;
  const readOptions = maxRenameAttempts <= 1 ? { maxReadAttempts: 1 } : undefined;
  const releasedPath = claimGenerationPath(claimPath, `released-${ownerToken}`);
  for (let attempt = 1; ; attempt += 1) {
    // Re-read the token before every Windows retry. A transient sharing violation must never let
    // a stale releaser move a replacement owner that appeared between attempts.
    const current = await readClaimRecord(claimPath, recordFileName, parse, invalid, readOptions);
    if (!current) return;
    if (current.ownerToken !== ownerToken) throw mismatch();
    try {
      await fs.rename(claimPath, releasedPath);
      break;
    } catch (error) {
      if (isMissingError(error)) return;
      if (attempt >= maxRenameAttempts || !shouldRetryClaimRename(error, claimPath, releasedPath, attempt)) throw error;
      await delay(WINDOWS_CLAIM_RENAME_DELAY_MS);
    }
  }
  // Once the owner-fenced rename succeeds, the canonical claim is free and the uniquely named
  // released generation has no authority. Antivirus/indexer interference with its deletion may
  // leave harmless debris, but must not fail the operation that already released the mutex.
  await fs.rm(releasedPath, {
    recursive: true,
    force: true,
    maxRetries: 3,
    retryDelay: WINDOWS_CLAIM_RENAME_DELAY_MS
  }).catch(() => undefined);
}

async function isTombstoneCollisionError(error: unknown, destinationPath: string): Promise<boolean> {
  if (isAlreadyExistsError(error)) return true;
  if (process.platform !== 'win32') return false;
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code !== 'EPERM' && code !== 'EACCES') return false;
  try {
    await fs.lstat(destinationPath);
    return true;
  } catch {
    return false;
  }
}

async function publishClaimCandidate(candidatePath: string, claimPath: string): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fs.rename(candidatePath, claimPath);
      return;
    } catch (error) {
      if (!shouldRetryClaimRename(error, candidatePath, claimPath, attempt)) throw error;
      await delay(WINDOWS_CLAIM_RENAME_DELAY_MS);
    }
  }
}

async function retryWindowsTransientRead<T>(
  action: () => Promise<T>,
  maxAttempts = WINDOWS_CLAIM_READ_ATTEMPTS
): Promise<T> {
  if (process.platform !== 'win32') return action();
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await action();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (attempt >= maxAttempts || !RETRYABLE_WINDOWS_FS_CODES.has(String(code))) {
        throw error;
      }
      await delay(WINDOWS_CLAIM_READ_DELAY_MS);
    }
  }
}

function shouldRetryClaimRename(
  error: unknown,
  sourcePath: string,
  destinationPath: string,
  attempt: number
): boolean {
  if (attempt >= WINDOWS_CLAIM_RENAME_ATTEMPTS) return false;
  return isRetryableWindowsLockGenerationRenameError(error, sourcePath, destinationPath, process.platform);
}

export function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function requireNonEmptyText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${label} must be non-empty.`);
  return value;
}

export function isMissingError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

export function isAlreadyExistsError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EEXIST' || code === 'ENOTEMPTY';
}

function isClaimContention(error: unknown, claimPath: string): boolean {
  return isAlreadyExistsError(error)
    || isRetryableWindowsLockPublicationRenameError(error, claimPath, process.platform);
}
