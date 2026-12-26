const INITIAL_DELAY_MS = 1_000;
const MAX_DELAY_MS = 30_000;
const MAX_ATTEMPTS = 12;
const MAX_AGE_MS = 5 * 60_000;
const TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'EMFILE', 'ENFILE']);

interface Release {
  readonly ownerToken: string;
  readonly run: (retry: boolean) => Promise<void>;
  readonly retryable: (error: unknown) => boolean;
}

interface Pending extends Release {
  readonly createdAt: number;
  attempts: number;
  nextRetryAt: number;
}

// Keys are canonical paths. Only a settled operation may register its exact owner for release.
const pending = new Map<string, Pending>();
const inFlight = new Map<string, { ownerToken: string; promise: Promise<void> }>();
let timer: NodeJS.Timeout | undefined;
let timerDue = Infinity;

export function isTransientReleaseError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return typeof code === 'string' && TRANSIENT_CODES.has(code);
}

function schedule(at: number): void {
  if (at >= timerDue) return;
  if (timer) clearTimeout(timer);
  timerDue = at;
  timer = setTimeout(drain, Math.max(1, at - Date.now()));
  timer.unref?.();
}

function drain(): void {
  timer = undefined;
  timerDue = Infinity;
  const now = Date.now();
  let next = Infinity;
  for (const [key, entry] of pending) {
    if (entry.nextRetryAt > now) next = Math.min(next, entry.nextRetryAt);
    else void retry(key, entry).catch(() => undefined);
  }
  schedule(next);
}

function forget(key: string): void {
  pending.delete(key);
  if (!pending.size && timer) {
    clearTimeout(timer);
    timer = undefined;
    timerDue = Infinity;
  }
}

async function singleFlight(key: string, ownerToken: string, run: () => Promise<void>): Promise<void> {
  for (;;) {
    const current = inFlight.get(key);
    if (!current) break;
    if (current.ownerToken === ownerToken) return current.promise;
    await current.promise.catch(() => undefined);
  }
  const promise = run();
  inFlight.set(key, { ownerToken, promise });
  try {
    await promise;
  } finally {
    inFlight.delete(key);
  }
}

export function releaseCompletedLock(key: string, release: Release): Promise<void> {
  return singleFlight(key, release.ownerToken, async () => {
    // Acquiring a new generation supersedes any unfinished cleanup of an older generation.
    if (pending.has(key)) forget(key);
    try {
      await release.run(false);
    } catch (error) {
      if (release.retryable(error)) {
        const createdAt = Date.now();
        const nextRetryAt = createdAt + INITIAL_DELAY_MS;
        pending.set(key, { ...release, createdAt, attempts: 0, nextRetryAt });
        schedule(nextRetryAt);
      }
      throw error;
    }
  });
}

function retry(key: string, entry: Pending): Promise<void> {
  return singleFlight(key, entry.ownerToken, async () => {
    if (pending.get(key) !== entry) return;
    try {
      await entry.run(true);
      forget(key);
    } catch (error) {
      const now = Date.now();
      if (!entry.retryable(error)) {
        forget(key);
      } else if (now >= entry.nextRetryAt) {
        // An early foreground probe costs no background attempt. Exhaustion stops the
        // timer, but keeps the owner so that a later caller can finish the release.
        entry.attempts++;
        if (entry.attempts >= MAX_ATTEMPTS || now - entry.createdAt >= MAX_AGE_MS) {
          entry.nextRetryAt = Infinity;
          console.warn(`[LimCode] Stopped background release for ${key} after ${entry.attempts} attempt(s).`, error);
        } else {
          entry.nextRetryAt = now + Math.min(MAX_DELAY_MS, INITIAL_DELAY_MS * 2 ** entry.attempts);
          schedule(entry.nextRetryAt);
        }
      }
      throw error;
    }
  });
}

export function retryPendingLockRelease(key: string): Promise<void> | undefined {
  const entry = pending.get(key);
  return entry && retry(key, entry);
}

export function isReleaseExhausted(key: string, ownerToken: string): boolean {
  const entry = pending.get(key);
  return entry?.ownerToken === ownerToken && entry.nextRetryAt === Infinity;
}
