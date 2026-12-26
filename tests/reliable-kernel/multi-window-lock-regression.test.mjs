import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  compiled,
  createConfigurationRoot,
  Database,
  kernel,
  kernelFile,
  NOW,
  removeConfigurationRoot,
  repo,
  seedConversations
} from './fixtures/runtime-merge-fixture.mjs';
import { createPublishedRuntime } from './fixtures/ci-storage-upgrade.mjs';
import { authorityAt, installVscode, Uri } from './configuration-smoke-fixture.mjs';

const require = createRequire(import.meta.url);
const selfFilePath = fileURLToPath(import.meta.url);

const claimPrimitives = kernelFile('runtimeClaimPrimitives.js');
const hostControl = kernelFile('runtimeHostControl.js');
const exclusiveMaintenance = kernelFile('runtimeExclusiveMaintenance.js');
const processProtocol = kernelFile('processProtocol.js');
const historyRegistry = kernelFile('runtimeHistoryRegistry.js');
const storageInspection = kernelFile('runtimeStorageInspection.js');
const mergeModule = kernelFile('runtimeDataSetMerge.js');
const upgradeModule = kernelFile('runtimeDataSetUpgrade.js');
const { PackedCasWorkerClient } = kernelFile('packedCasWorkerClient.js');
const placement = kernelFile('vscodeRootAuthority.js');
const { ApplicationStartup } = require(path.join(compiled, 'vscode/ApplicationStartup.js'));
const { BridgeMessageType } = require(path.join(compiled, 'shared/protocol.js'));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms: ${label}`)), ms);
      })
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function casEntryForText(text) {
  const bytes = Buffer.from(text, 'utf8');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    object: {
      sha256,
      byte_length: BigInt(bytes.byteLength),
      storage_key: `sha256/${sha256.slice(0, 2)}/${sha256}`
    },
    bytes
  };
}

async function exists(targetPath) {
  try {
    await fs.lstat(targetPath);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

async function runChildMode(mode, payloadJson) {
  const payload = payloadJson ? JSON.parse(payloadJson) : {};
  if (mode === 'print-identity') {
    const identity = await claimPrimitives.ownProcessStartIdentityAsync();
    process.stdout.write(`${JSON.stringify({ pid: process.pid, identity })}\n`);
    return;
  }
  if (mode === 'packed-cas-writer') {
    const { rootPath, readyFile, stopFile, snapshotDir } = payload;
    const authority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: rootPath })
    );
    const binding = await authority.current();
    const client = await PackedCasWorkerClient.open(binding);
    let publishedBatches = 0;
    let snapshots = 0;
    const sampleItems = [];
    try {
      const initial = Array.from({ length: 6 }, (_, i) =>
        casEntryForText(`packed-init-${i}-${randomUUID()}`)
      );
      await client.publishBatch(initial);
      publishedBatches += 1;
      sampleItems.push({
        sha256: initial[0].object.sha256,
        storageKey: initial[0].object.storage_key,
        byteLength: Number(initial[0].object.byte_length),
        text: initial[0].bytes.toString('utf8')
      });
      await fs.writeFile(readyFile, `${JSON.stringify({ sample: sampleItems[0] })}\n`, 'utf8');

      for (let round = 1; round <= 120; round += 1) {
        if (await exists(stopFile)) break;
        const batch = Array.from({ length: 8 }, (_, idx) =>
          casEntryForText(`packed-burst-${round}-${idx}-${'x'.repeat(200)}-${randomUUID()}`)
        );
        const placements = await client.publishBatch(batch);
        assert.equal(placements.length, batch.length);
        publishedBatches += 1;
        if (round % 3 === 0) {
          const snapshotPath = path.join(snapshotDir, `snap-${round}.sqlite`);
          const created = await client.snapshot(snapshotPath);
          assert.equal(created, true);
          snapshots += 1;
          await fs.rm(snapshotPath, { force: true }).catch(() => undefined);
        }
        await delay(5);
      }
    } finally {
      await client.close();
    }
    process.stdout.write(`${JSON.stringify({ publishedBatches, snapshots, sample: sampleItems[0] })}\n`);
    return;
  }
  if (mode === 'packed-cas-opener') {
    const { rootPath, rounds = 3, sample } = payload;
    const authority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: rootPath })
    );
    const binding = await authority.current();
    let openedRuntimes = 0;
    let verifiedReads = 0;
    for (let round = 0; round < rounds; round += 1) {
      const db = await kernel.RuntimeDatabase.open(authority, {
        hostBootId: `cold-opener-${process.pid}-${round}-${randomUUID()}`
      });
      try {
        await db.inspect();
        openedRuntimes += 1;
      } finally {
        await db.close();
      }
      const reader = await PackedCasWorkerClient.open(binding, { readOnly: true });
      try {
        const bytes = await reader.readBytes({
          sha256: sample.sha256,
          storage_key: sample.storageKey,
          byte_length: BigInt(sample.byteLength)
        });
        assert.ok(bytes, 'Expected published packed CAS object to be readable.');
        assert.equal(bytes.toString('utf8'), sample.text);
        verifiedReads += 1;
      } finally {
        await reader.close();
      }
    }
    process.stdout.write(`${JSON.stringify({ openedRuntimes, verifiedReads })}\n`);
    return;
  }
  if (mode === 'backup-wal-writer') {
    const { rootPath, readyFile, stopFile } = payload;
    const authority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: rootPath })
    );
    const db = await kernel.RuntimeDatabase.open(authority, {
      hostBootId: `backup-wal-writer-${process.pid}-${randomUUID()}`
    });
    let commits = 0;
    try {
      await fs.writeFile(readyFile, `${JSON.stringify({ pid: process.pid })}\n`, 'utf8');
      for (let round = 0; round < 600; round += 1) {
        if (await exists(stopFile)) break;
        const id = `wal_churn_${process.pid}_${round}`;
        try {
          await db.transaction([
            repo('Conversation').insert({
              id,
              title: `WAL churn ${round} ${'w'.repeat(4096)}`,
              status: 'active',
              created_at: NOW,
              updated_at: NOW
            })
          ]);
          commits += 1;
        } catch (error) {
          const code = error?.code ?? error?.cause?.code;
          if (code !== 'SQLITE_BUSY' && code !== 'SQLITE_LOCKED') throw error;
        }
        await delay(2);
      }
    } finally {
      await db.close();
    }
    process.stdout.write(`${JSON.stringify({ commits })}\n`);
    return;
  }
  throw new Error(`Unknown child mode: ${mode}`);
}

const childModeFlagIndex = process.argv.indexOf('--child-mode');
if (childModeFlagIndex !== -1) {
  const mode = process.argv[childModeFlagIndex + 1];
  const payload = process.argv[childModeFlagIndex + 2];
  runChildMode(mode, payload).then(
    () => process.exit(0),
    (error) => {
      console.error(error instanceof Error ? error.stack || error.message : String(error));
      process.exit(1);
    }
  );
} else {
  function spawnSelfChild(mode, payload = {}) {
    const child = spawn(process.execPath, [selfFilePath, '--child-mode', mode, JSON.stringify(payload)], {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => {
        if (code === 0) {
          const trimmed = stdout.trim();
          try {
            resolve(trimmed ? JSON.parse(trimmed) : undefined);
          } catch (parseError) {
            reject(new Error(`Child ${mode} produced invalid JSON (${trimmed}): ${parseError.message}`));
          }
          return;
        }
        reject(new Error(`Child ${mode} exited with code=${code} signal=${signal}\nstderr:\n${stderr}\nstdout:\n${stdout}`));
      });
    });
    return { child, exited };
  }

  async function spawnDeadProcessIdentity() {
    const { exited } = spawnSelfChild('print-identity');
    const info = await withTimeout(exited, 10_000, 'spawn dead process identity');
    assert.ok(Number.isSafeInteger(info.pid) && info.pid > 0);
    return info;
  }

  let tempRoot;
  let vscodeHost;
  let recordStore;

  before(async () => {
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-multi-window-lock-reg-'));
    vscodeHost = installVscode();
    class EventEmitter {
      listeners = new Set();
      event = (listener) => {
        this.listeners.add(listener);
        return { dispose: () => this.listeners.delete(listener) };
      };
      fire(value) {
        for (const listener of this.listeners) listener(value);
      }
      dispose() {
        this.listeners.clear();
      }
    }
    vscodeHost.vscode.workspace.registerTextDocumentContentProvider = () => ({ dispose() {} });
    Object.assign(vscodeHost.vscode, {
      EventEmitter,
      ViewColumn: { One: 1 },
      ProgressLocation: { Notification: 15 },
      window: {
        state: { focused: true },
        activeTextEditor: undefined,
        onDidChangeActiveTextEditor: () => ({ dispose() {} }),
        async showInformationMessage() {},
        async showWarningMessage() {},
        async showErrorMessage() {},
        withProgress: (_options, task) =>
          task({ report() {} }, { isCancellationRequested: false, onCancellationRequested: () => ({ dispose() {} }) })
      },
      commands: {
        async executeCommand() {}
      },
      extensions: {
        getExtension: () => undefined
      }
    });
    recordStore = require(path.join(compiled, 'backend/capabilities/vscodeStorage/recordStore.js'));
  });

  after(async () => {
    try {
      vscodeHost?.dispose();
    } finally {
      if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });

  test('1. Packed CAS 高频 publishBatch + snapshot 与跨进程并发冷启动 RuntimeDatabase 不再触发 50ms / SQLITE_BUSY_* 崩溃', async (t) => {
    const rootPath = path.join(tempRoot, 'packed-cas-contention');
    const snapshotDir = path.join(tempRoot, 'packed-cas-snapshots');
    const readyFile = path.join(tempRoot, 'packed-writer-ready.json');
    const stopFile = path.join(tempRoot, 'packed-writer-stop');
    await fs.mkdir(rootPath, { recursive: true });
    await fs.mkdir(snapshotDir, { recursive: true });
    t.after(async () => {
      await fs.writeFile(stopFile, 'stop').catch(() => undefined);
      await removeConfigurationRoot(rootPath);
    });

    const authority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: rootPath })
    );
    const binding = await kernel.initializeEmptyRuntimeRoot(authority);

    const writer = spawnSelfChild('packed-cas-writer', { rootPath, readyFile, stopFile, snapshotDir });
    t.after(async () => {
      await fs.writeFile(stopFile, 'stop').catch(() => undefined);
      writer.child.kill('SIGTERM');
      await writer.exited.catch(() => undefined);
    });

    let readyPayload;
    const writerFailedEarly = writer.exited.then(
      (result) => {
        throw new Error(`Packed CAS writer exited before ready: ${JSON.stringify(result)}`);
      },
      (error) => {
        throw error;
      }
    );
    const waitForReady = (async () => {
      const waitReadyDeadline = Date.now() + 10_000;
      while (Date.now() < waitReadyDeadline) {
        try {
          return JSON.parse(await fs.readFile(readyFile, 'utf8'));
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        await delay(20);
      }
      throw new Error('Packed CAS writer did not reach ready state in time.');
    })();
    readyPayload = await Promise.race([waitForReady, writerFailedEarly]);
    void writerFailedEarly.catch(() => undefined);
    assert.ok(readyPayload?.sample, 'Packed CAS writer did not reach ready state in time.');

    const opener = spawnSelfChild('packed-cas-opener', {
      rootPath,
      rounds: 3,
      sample: readyPayload.sample
    });

    // Also open concurrent read-only PackedCasWorkerClient in the parent process while writer + opener run.
    const parentReads = (async () => {
      for (let i = 0; i < 2; i += 1) {
        const reader = await PackedCasWorkerClient.open(binding, { readOnly: true });
        try {
          const bytes = await reader.readBytes({
            sha256: readyPayload.sample.sha256,
            storage_key: readyPayload.sample.storageKey,
            byte_length: BigInt(readyPayload.sample.byteLength)
          });
          assert.equal(bytes?.toString('utf8'), readyPayload.sample.text);
        } finally {
          await reader.close();
        }
      }
    })();

    const [openerResult] = await withTimeout(
      Promise.all([opener.exited, parentReads]),
      25_000,
      'concurrent cold opener + parent reads during packed CAS burst'
    );
    await fs.writeFile(stopFile, 'stop', 'utf8');
    const writerResult = await withTimeout(writer.exited, 10_000, 'packed CAS writer shutdown');

    assert.equal(openerResult.openedRuntimes, 3);
    assert.equal(openerResult.verifiedReads, 3);
    assert.ok(writerResult.publishedBatches >= 2, `Expected multiple publishBatch calls, got ${writerResult.publishedBatches}`);
    assert.ok(writerResult.snapshots >= 1, `Expected at least one concurrent snapshot, got ${writerResult.snapshots}`);
  });

  test('2. 进程退出判死、同 token 死墓碑后缀隔离、同级 activity.json 清理、AbortSignal 立即中断与释放失败后台补偿', async (t) => {
    // 2a. ownProcessStartIdentity / ownProcessStartIdentityAsync + inspectRecordedProcess on exited child
    const asyncIdentity = await claimPrimitives.ownProcessStartIdentityAsync();
    const syncIdentity = claimPrimitives.ownProcessStartIdentity();
    assert.equal(typeof asyncIdentity, 'string');
    assert.ok(asyncIdentity.length > 0);
    assert.equal(syncIdentity, asyncIdentity);
    assert.deepEqual(await claimPrimitives.inspectRecordedProcess(process.pid, asyncIdentity), { state: 'alive' });
    assert.deepEqual(await claimPrimitives.inspectRecordedProcess(process.pid, 'forged-start-identity'), { state: 'dead' });

    const deadChild = await spawnDeadProcessIdentity();
    const inspectedDead = await claimPrimitives.inspectRecordedProcess(deadChild.pid, deadChild.identity);
    assert.equal(inspectedDead.state, 'dead', `Exited child must be classified as dead, not ${inspectedDead.state}`);

    // 2b. isolateDeadClaimRecord with pre-existing dead-<ownerToken> tombstone collision
    const claimDirRoot = path.join(tempRoot, 'claim-collision');
    await fs.mkdir(claimDirRoot, { recursive: true });
    const claimPath = path.join(claimDirRoot, 'sample.claim');
    const deadToken = 'dead-token-same';
    const parseToken = (value) =>
      value && typeof value === 'object' && typeof value.ownerToken === 'string'
        ? { ownerToken: value.ownerToken }
        : undefined;
    const invalidFactory = (cause) => Object.assign(new Error('invalid claim'), { cause });

    await fs.mkdir(claimPath, { recursive: true });
    await fs.writeFile(path.join(claimPath, 'owner.json'), JSON.stringify({ ownerToken: deadToken }), 'utf8');
    const primaryTombstone = claimPrimitives.claimGenerationPath(claimPath, `dead-${deadToken}`);
    await fs.mkdir(primaryTombstone, { recursive: true });
    await fs.writeFile(path.join(primaryTombstone, 'owner.json'), JSON.stringify({ ownerToken: deadToken, existing: true }), 'utf8');

    await withTimeout(
      claimPrimitives.isolateDeadClaimRecord(claimPath, 'owner.json', deadToken, parseToken, invalidFactory),
      3_000,
      'isolateDeadClaimRecord with tombstone collision'
    );
    assert.equal(await exists(claimPath), false, 'Canonical dead claim must be moved out of the way.');
    assert.equal(await exists(path.join(primaryTombstone, 'owner.json')), true, 'Existing tombstone must remain intact.');
    const siblings = await fs.readdir(claimDirRoot);
    const suffixedTombstones = siblings.filter((name) =>
      name.startsWith(`${path.basename(primaryTombstone)}-`)
    );
    assert.equal(suffixedTombstones.length, 1, `Expected one suffixed tombstone, got: ${siblings.join(', ')}`);
    const movedOwner = JSON.parse(
      await fs.readFile(path.join(claimDirRoot, suffixedTombstones[0], 'owner.json'), 'utf8')
    );
    assert.equal(movedOwner.ownerToken, deadToken);

    // 2c. Sibling `${claimPath}.activity.json` lifecycle + AbortSignal immediate cancellation
    const admissionConfigRoot = path.join(tempRoot, 'admission-activity-root');
    await fs.mkdir(admissionConfigRoot, { recursive: true });
    t.after(() => removeConfigurationRoot(admissionConfigRoot));
    const admissionClaimPath = hostControl.runtimeDataRootAdmissionClaimPath(admissionConfigRoot);
    const activitySiblingPath = `${admissionClaimPath}.activity.json`;

    const holderEntered = deferred();
    const releaseHolder = deferred();
    const holderTask = hostControl.withRuntimeDataRootAdmission(admissionConfigRoot, async () => {
      await hostControl.withRuntimeMaintenanceActivity(
        { operation: 'lock-regression-test', description: '验证同级活动文件与取消信号', stage: 'holding' },
        async () => {
          const ownerRecord = JSON.parse(await fs.readFile(path.join(admissionClaimPath, 'owner.json'), 'utf8'));
          const activityRecord = JSON.parse(await fs.readFile(activitySiblingPath, 'utf8'));
          assert.equal(activityRecord.claimToken, ownerRecord.claimToken);
          assert.equal(activityRecord.operation, 'lock-regression-test');
          assert.equal(await exists(path.join(admissionClaimPath, 'activity.json')), false,
            'activity.json must live as a sibling file, not inside the claim directory.');
          holderEntered.resolve();
          await releaseHolder.promise;
        }
      );
    });

    await holderEntered.promise;
    const controller = new AbortController();
    let waiterBodyRan = false;
    const abortReason = Object.assign(new Error('abort-waiting-admission'), { code: 'TEST_ABORT' });
    const abortTimer = setTimeout(() => controller.abort(abortReason), 50);
    const waitStartedAt = Date.now();
    try {
      await assert.rejects(
        withTimeout(
          hostControl.withRuntimeDataRootAdmission(
            admissionConfigRoot,
            async () => {
              waiterBodyRan = true;
            },
            { signal: controller.signal }
          ),
          2_000,
          'AbortSignal should interrupt waiting withRuntimeDataRootAdmission'
        ),
        (error) => error === abortReason || error?.code === 'TEST_ABORT'
      );
    } finally {
      clearTimeout(abortTimer);
      releaseHolder.resolve();
      await holderTask;
    }
    assert.equal(waiterBodyRan, false);
    assert.ok(Date.now() - waitStartedAt < 1_500, 'Aborted wait must exit promptly.');
    assert.equal(await exists(admissionClaimPath), false, 'Claim directory must be removed on release.');
    assert.equal(await exists(activitySiblingPath), false, 'Sibling activity.json must be cleaned up on release.');

    // 2d. Background compensation when release fails transiently
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const releaseRetryParent = path.join(tempRoot, 'release-retry-parent');
      const releaseRetryRoot = path.join(releaseRetryParent, 'config-root');
      await fs.mkdir(releaseRetryRoot, { recursive: true });
      const retryClaimPath = hostControl.runtimeDataRootAdmissionClaimPath(releaseRetryRoot);
      t.after(async () => {
        await fs.chmod(releaseRetryParent, 0o700).catch(() => undefined);
        await removeConfigurationRoot(releaseRetryRoot);
      });

      await assert.rejects(
        hostControl.withRuntimeDataRootAdmission(releaseRetryRoot, async () => {
          await fs.chmod(releaseRetryParent, 0o500);
        }),
        (error) => error?.code === 'EACCES' || error?.code === 'EPERM'
      );
      assert.equal(await exists(retryClaimPath), true, 'Claim remains on disk after blocked release.');
      await fs.chmod(releaseRetryParent, 0o700);

      // Wait for the background unref timer (1000ms) without any new acquirer.
      const retryDeadline = Date.now() + 3_500;
      while (Date.now() < retryDeadline && (await exists(retryClaimPath))) {
        await delay(50);
      }
      assert.equal(await exists(retryClaimPath), false, 'Background runtime claim release timer must clear the leaked claim.');
    }
  });

  test('3. recordStore 死进程 0 秒立清与空 .lock 目录自愈', async () => {
    const storeRoot = path.join(tempRoot, 'record-store-recovery');
    const rootUri = Uri.file(storeRoot);
    const indexPath = path.join(storeRoot, 'index.json');
    const indexUri = Uri.file(indexPath);
    const lockPath = `${indexPath}.lock`;
    await fs.mkdir(storeRoot, { recursive: true });

    const deadChild = await spawnDeadProcessIdentity();

    // 3a. Fresh dead-owner lock (age < 1s, far below 30s stale threshold) recovers immediately for saveRecordStore
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(
      path.join(lockPath, 'owner.json'),
      JSON.stringify({
        ownerToken: randomUUID(),
        pid: deadChild.pid,
        ...(deadChild.identity ? { processStartIdentity: deadChild.identity } : {}),
        createdAt: Date.now(),
        indexPath: path.resolve(indexPath)
      }),
      'utf8'
    );

    const saveStart = Date.now();
    await withTimeout(
      recordStore.saveRecordStore(rootUri, indexUri, [{ id: 'rec-1', title: 'dead-owner-recovered' }], 'item'),
      3_000,
      'saveRecordStore should isolate fresh dead PID immediately without waiting 30s'
    );
    const saveElapsed = Date.now() - saveStart;
    assert.ok(saveElapsed < 2_000, `Expected immediate dead-owner recovery (<2s), took ${saveElapsed}ms`);
    assert.equal(await exists(lockPath), false);

    // Also verify loadRecordStore cold-read fallback path isolates a fresh dead-owner lock (without processStartIdentity) immediately
    const coldStoreRoot = path.join(tempRoot, 'record-store-recovery-cold-load');
    await fs.cp(storeRoot, coldStoreRoot, { recursive: true });
    const coldRootUri = Uri.file(coldStoreRoot);
    const coldIndexPath = path.join(coldStoreRoot, 'index.json');
    const coldIndexUri = Uri.file(coldIndexPath);
    const coldLockPath = `${coldIndexPath}.lock`;
    await fs.mkdir(coldLockPath, { recursive: true });
    await fs.writeFile(
      path.join(coldLockPath, 'owner.json'),
      JSON.stringify({
        ownerToken: randomUUID(),
        pid: deadChild.pid,
        createdAt: Date.now(),
        indexPath: path.resolve(coldIndexPath)
      }),
      'utf8'
    );
    const loadStart = Date.now();
    const loadedAfterDead = await withTimeout(
      recordStore.loadRecordStore(coldRootUri, coldIndexUri, 'item'),
      3_000,
      'loadRecordStore should isolate fresh dead PID immediately'
    );
    const loadElapsed = Date.now() - loadStart;
    assert.ok(loadElapsed < 2_000, `Expected immediate loadRecordStore recovery (<2s), took ${loadElapsed}ms`);
    assert.deepEqual(loadedAfterDead, [{ id: 'rec-1', title: 'dead-owner-recovered' }]);
    assert.equal(await exists(coldLockPath), false);

    // 3b-1. Empty .lock/ directory (missing owner.json) self-heals cleanly without throwing
    // "publish without an existing owner".
    await fs.mkdir(lockPath, { recursive: true });
    await withTimeout(
      recordStore.saveRecordStore(rootUri, indexUri, [{ id: 'rec-2', title: 'empty-lock-healed' }], 'item'),
      3_000,
      'saveRecordStore should self-heal empty .lock directory'
    );
    assert.equal(await exists(lockPath), false);
    assert.deepEqual(
      await recordStore.loadRecordStore(rootUri, indexUri, 'item'),
      [{ id: 'rec-2', title: 'empty-lock-healed' }]
    );

    // 3b-2. Orphan .lock/ directory missing owner.json (non-empty so POSIX rename returns ENOTEMPTY
    // and enters recoverExistingRecordStoreLock's missing-owner.json -> invalidWaitMs quarantine path).
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(path.join(lockPath, 'orphan.tmp'), 'leftover', 'utf8');
    await withTimeout(
      recordStore.saveRecordStore(rootUri, indexUri, [{ id: 'rec-3', title: 'orphan-lock-quarantined' }], 'item'),
      3_000,
      'saveRecordStore should quarantine .lock directory missing owner.json after invalidWaitMs'
    );
    assert.equal(await exists(lockPath), false);

    const storeEntries = await fs.readdir(storeRoot);
    assert.ok(
      storeEntries.some((name) => name.startsWith('index.json.lock.generation-invalid-')),
      `Expected quarantined invalid lock directory, entries: ${storeEntries.join(', ')}`
    );
    const loadedAfterOrphan = await recordStore.loadRecordStore(rootUri, indexUri, 'item');
    assert.deepEqual(loadedAfterOrphan, [{ id: 'rec-3', title: 'orphan-lock-quarantined' }]);
  });

  test('4. RuntimeDatabase 心跳注销删先于写 + POSIX fcntl 同进程裸拷贝拦截', async (t) => {
    const rootPath = path.join(tempRoot, 'runtime-db-guards');
    await fs.mkdir(rootPath, { recursive: true });
    t.after(() => removeConfigurationRoot(rootPath));

    const authority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: rootPath })
    );
    const binding = await kernel.initializeEmptyRuntimeRoot(authority);
    const db = await kernel.RuntimeDatabase.open(authority, { hostBootId: `guard-host-${randomUUID()}` });
    const hardLinkPath = path.join(rootPath, 'hardlinked-limcode.sqlite');
    let closed = false;
    t.after(async () => {
      if (!closed) await db.close().catch(() => undefined);
    });

    // 4a. POSIX fcntl guard rejects copying the open SQLite file and any hard link sharing its dev:ino
    await assert.rejects(
      storageInspection.copyRuntimeSqliteFiles(rootPath, binding.paths.databasePath),
      /POSIX lock guard|Refusing to copy an in-process open SQLite file/i
    );
    await fs.link(binding.paths.databasePath, hardLinkPath);
    await assert.rejects(
      storageInspection.copyRuntimeSqliteFiles(rootPath, hardLinkPath),
      /POSIX lock guard|Refusing to copy an in-process open SQLite file/i
    );

    // 4b. Unregister deletes host-liveness/<hash>.json BEFORE attempting .client-membership write
    const livenessDir = hostControl.runtimeHostLivenessDirectory(binding.paths);
    const hostRecordPath = db.hostLivenessPath(db.hostBootId);
    assert.equal(await exists(hostRecordPath), true);
    const activeBeforeClose = await hostControl.listActiveRuntimeHosts(binding.paths);
    assert.equal(activeBeforeClose.length, 1);
    assert.equal(activeBeforeClose[0].hostBootId, db.hostBootId);

    const membershipPath = path.join(livenessDir, '.client-membership');
    await fs.rm(membershipPath, { recursive: true, force: true });
    await fs.mkdir(membershipPath, { recursive: true });
    await fs.writeFile(path.join(membershipPath, 'blocker'), 'block-rename', 'utf8');

    await db.close();
    closed = true;

    assert.equal(await exists(hostRecordPath), false, 'host-liveness record must be deleted even if .client-membership write fails.');
    const activeAfterClose = await hostControl.listActiveRuntimeHosts(binding.paths);
    assert.deepEqual(activeAfterClose, [], 'listActiveRuntimeHosts must confirm host is offline after close.');

    // Once closed, copyRuntimeSqliteFiles succeeds cleanly.
    const copied = await storageInspection.copyRuntimeSqliteFiles(rootPath, binding.paths.databasePath);
    try {
      assert.equal(await exists(copied.databasePath), true);
    } finally {
      await copied.remove();
    }
  });

  test('5. 后台合并停止退出跳过全局准入锁 & 非当前旧库升级不锁死当前库打开', async (t) => {
    // 5a. Stopped online merge skips final :688 withRuntimeDataRootAdmission cleanup while peer holds admission
    const mergeFixture = await createConfigurationRoot({ tmp: tempRoot });
    t.after(() => removeConfigurationRoot(mergeFixture.root));
    await seedConversations(mergeFixture.alpha, [{ id: 'conv-alpha-stop', title: 'Alpha Stop' }]);

    const targetDb = await kernel.RuntimeDatabase.open(mergeFixture.current.authority, {
      hostBootId: `merge-stop-${randomUUID()}`
    });
    t.after(() => targetDb.close().catch(() => undefined));

    const controller = new AbortController();
    let keepRunning = true;
    const sourceStarted = deferred();
    const admissionAcquired = deferred();
    const releaseAdmission = deferred();

    const mergePromise = mergeModule.mergeHistoricalDataSetsOnline(
      mergeFixture.paths,
      { configurationRootPath: mergeFixture.root, database: targetDb },
      {
        signal: controller.signal,
        shouldContinue: () => keepRunning,
        async onSourceStart() {
          sourceStarted.resolve();
          await admissionAcquired.promise;
          keepRunning = false;
          controller.abort(new Error('peer-requested-reload'));
        }
      }
    );

    await withTimeout(sourceStarted.promise, 5_000, 'merge should pick source and invoke onSourceStart');
    const peerAdmissionTask = hostControl.withRuntimeDataRootAdmission(mergeFixture.root, async () => {
      admissionAcquired.resolve();
      await releaseAdmission.promise;
    });

    try {
      const report = await withTimeout(
        mergePromise,
        3_000,
        'Stopped mergeHistoricalDataSetsOnline must exit immediately without deadlocking on global .runtime-admission'
      );
      assert.equal(report.stopped, true);
    } finally {
      releaseAdmission.resolve();
      await peerAdmissionTask;
    }

    // 5b. Upgrading a non-selected published epoch-6 root holds only its own maintenance claim,
    // never blocking global .runtime-admission or opening the selected current RuntimeDatabase.
    const upgradeRoot = path.join(tempRoot, 'non-blocking-old-upgrade');
    await fs.mkdir(upgradeRoot, { recursive: true });
    t.after(() => removeConfigurationRoot(upgradeRoot));
    const upgradePaths = { globalStoragePath: upgradeRoot };

    const defaultAuthority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot(upgradePaths)
    );
    await kernel.initializeEmptyRuntimeRoot(defaultAuthority);
    await placement.selectVscodeRuntimeDataSet(upgradePaths, 'default');

    const oldScope = placement.resolveVscodeWorkspaceRuntimeScope({
      workspaceFolderUris: ['file:///workspace/old-epoch6-scope']
    });
    const oldPublished = await createPublishedRuntime(6, {
      configurationRoot: upgradeRoot,
      workspaceScope: oldScope.key
    });
    const oldCandidateId = `workspace:${oldScope.key}`;

    const pausedAtBackup = deferred();
    const resumeUpgrade = deferred();
    const upgradePromise = upgradeModule.upgradeRuntimeDataSet(
      upgradePaths,
      {
        candidateId: oldCandidateId,
        expectedDataSetId: oldPublished.previous.dataSetId,
        expectedRootInstanceId: oldPublished.previous.rootInstanceId
      },
      {
        async onFaultPoint(point) {
          if (point === 'before-backup') {
            pausedAtBackup.resolve();
            await resumeUpgrade.promise;
          }
        }
      }
    );

    try {
      await withTimeout(pausedAtBackup.promise, 5_000, 'non-selected upgrade should reach Stage 2 before-backup');

      // Global .runtime-admission must be free while Stage 2 runs on the non-selected root.
      const admissionCheck = await withTimeout(
        hostControl.withRuntimeDataRootAdmission(
          upgradeRoot,
          async () => 'admission-free',
          { refuseWhenHeld: true }
        ),
        1_000,
        'global .runtime-admission must not be held during Stage 2 old-root upgrade'
      );
      assert.equal(admissionCheck, 'admission-free');

      // Opening the current selected RuntimeDatabase via full VS Code authority must succeed immediately.
      const selectedCandidate = await placement.resolveVscodeRuntimeDataSet(upgradePaths, 'default');
      const currentAuthority = placement.createVscodeRootAuthority(selectedCandidate);
      const currentDb = await withTimeout(
        kernel.RuntimeDatabase.open(currentAuthority, { hostBootId: `concurrent-current-${randomUUID()}` }),
        5_000,
        'opening current RuntimeDatabase must not be blocked by non-selected old-root upgrade'
      );
      try {
        await currentDb.inspect();
      } finally {
        await currentDb.close();
      }
    } finally {
      resumeUpgrade.resolve();
    }

    const upgradeResult = await withTimeout(upgradePromise, 15_000, 'non-selected epoch-6 upgrade completion');
    assert.equal(upgradeResult.migrated, true);
    assert.equal(upgradeResult.previousEpoch, 6);
    assert.equal(upgradeResult.binding.runtimeKernelEpoch, 7);
  });

  test('6. ApplicationStartup.retry() 单飞自愈与 VscodeConfigurationAuthority workspaceSynchronizationError 冷却及自动重同步', async (t) => {
    // 6a. ApplicationStartup.retry()
    const startup = new ApplicationStartup();
    const transientError = new Error('Transient lock failure during startup');
    const fakeApplication = { kind: 'fake-facade', id: randomUUID() };
    let starterAttempts = 0;
    let resetNotifications = 0;
    const resetSub = startup.onDidReset(() => {
      resetNotifications += 1;
    });

    startup.setStarter(() => {
      starterAttempts += 1;
      if (starterAttempts === 1) {
        queueMicrotask(() => startup.reject(transientError));
      } else {
        queueMicrotask(() => startup.resolve(fakeApplication));
      }
    });

    await assert.rejects(startup.wait(), (error) => error === transientError);
    assert.equal(startup.error(), transientError);
    assert.equal(startup.current(), undefined);
    assert.equal(starterAttempts, 1);

    const retryFirst = startup.retry();
    const retrySecond = startup.retry();
    assert.equal(retryFirst, retrySecond, 'Concurrent retry() calls must share a single-flight attempt.');
    assert.equal(resetNotifications, 1);
    const recovered = await retryFirst;
    assert.equal(recovered, fakeApplication);
    assert.equal(startup.current(), fakeApplication);
    assert.equal(startup.error(), undefined);
    assert.equal(starterAttempts, 2);

    // Calling retry() after success returns the resolved instance without resetting.
    assert.equal(await startup.retry(), fakeApplication);
    assert.equal(resetNotifications, 1);
    assert.equal(starterAttempts, 2);
    resetSub.dispose();

    // 6b. VscodeConfigurationAuthority workspaceSynchronizationError cooldown + self-healing
    const projectDir = path.join(tempRoot, 'config-recovery-project');
    await fs.mkdir(projectDir, { recursive: true });
    const folder = {
      uri: Uri.file(projectDir).toString(),
      rootPath: projectDir,
      name: 'RecoveryProject',
      index: 0
    };

    const realDateNow = Date.now;
    let clockOffsetMs = 0;
    t.mock.method(Date, 'now', () => realDateNow() + clockOffsetMs);

    for (const firstRecoveryEntry of ['workEnvironments', 'configurationClientState']) {
      const configRoot = path.join(tempRoot, `config-sync-heal-${firstRecoveryEntry}`);
      const { paths, authority } = authorityAt(configRoot, [folder]);
      const workEnvDir = path.dirname(paths.workEnvironmentsIndexUri.fsPath);
      await fs.mkdir(path.dirname(workEnvDir), { recursive: true });
      // Place a regular file where the work-environments store directory must be created so initial sync fails.
      await fs.writeFile(workEnvDir, 'blocking-file', 'utf8');

      await assert.rejects(authority.synchronizeWorkspaceFolders([folder]));

      // Remove the transient blocker; during the 1500ms failure cooldown, read calls must re-throw
      // the cached synchronization error without hammering the configuration lock.
      await fs.rm(workEnvDir, { force: true });
      await assert.rejects(
        firstRecoveryEntry === 'workEnvironments'
          ? authority.workEnvironments()
          : authority.configurationClientState(),
        (error) => error?.code === 'EEXIST'
      );

      // Once the cooldown expires, subsequent read calls automatically re-synchronize and clear the error.
      clockOffsetMs += 2_000;
      if (firstRecoveryEntry === 'workEnvironments') {
        const environments = await authority.workEnvironments();
        assert.ok(
          environments.some((env) => env.rootPath === projectDir && env.available === true),
          'workEnvironments() must re-sync workspace folders and clear workspaceSynchronizationError.'
        );
        const state = await authority.configurationClientState();
        assert.ok(state.workEnvironments.some((env) => env.rootPath === projectDir));
      } else {
        const state = await authority.configurationClientState();
        assert.ok(
          state.workEnvironments.some((env) => env.rootPath === projectDir && env.available === true),
          'configurationClientState() must re-sync workspace folders and clear workspaceSynchronizationError.'
        );
        const environments = await authority.workEnvironments();
        assert.ok(environments.some((env) => env.rootPath === projectDir));
      }
    }

    // Explicit synchronizeWorkspaceFolders() clears cooldown immediately without waiting.
    const immediateRoot = path.join(tempRoot, 'config-sync-immediate');
    const { paths: immediatePaths, authority: immediateAuthority } = authorityAt(immediateRoot, [folder]);
    const immediateWorkEnvDir = path.dirname(immediatePaths.workEnvironmentsIndexUri.fsPath);
    await fs.mkdir(path.dirname(immediateWorkEnvDir), { recursive: true });
    await fs.writeFile(immediateWorkEnvDir, 'blocking-file', 'utf8');
    await assert.rejects(immediateAuthority.synchronizeWorkspaceFolders([folder]));
    await fs.rm(immediateWorkEnvDir, { force: true });
    await immediateAuthority.synchronizeWorkspaceFolders([folder]);
    const immediateEnvs = await immediateAuthority.workEnvironments();
    assert.ok(immediateEnvs.some((env) => env.rootPath === projectDir && env.available === true));
  });

  test('7. recordStore 正常释放 .generation-released-* 与死锁隔离墓碑分离 + 并发/单飞 pending release 不窃取新持有者活锁', async (t) => {
    const storeRoot = path.join(tempRoot, 'record-store-release-separation');
    const rootUri = Uri.file(storeRoot);
    const indexPath = path.join(storeRoot, 'index.json');
    const indexUri = Uri.file(indexPath);
    const lockPath = `${indexPath}.lock`;
    await fs.mkdir(storeRoot, { recursive: true });

    // 7a. Normal release uses `.generation-released-*` and cleans it up, while dead-lock isolation
    // leaves permanent `.generation-owner-*` tombstones (with deterministic `-2` suffix on collision).
    const realRename = fs.rename.bind(fs);
    const observedLockRenames = [];
    const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
      if (from === lockPath) observedLockRenames.push(path.basename(to));
      return realRename(from, to);
    });

    await recordStore.saveRecordStore(rootUri, indexUri, [{ id: 'sep-1', title: 'normal-release' }], 'item');
    assert.equal(observedLockRenames.length, 1);
    assert.ok(
      observedLockRenames[0].startsWith('index.json.lock.generation-released-'),
      `Normal release must stage under .generation-released-*, got ${observedLockRenames[0]}`
    );
    const entriesAfterNormal = await fs.readdir(storeRoot);
    assert.equal(
      entriesAfterNormal.some((name) => name.includes('.generation-released-') || name.includes('.generation-owner-')),
      false,
      `Normal release must leave no staging or tombstone directories, got: ${entriesAfterNormal.join(', ')}`
    );

    const deadChild = await spawnDeadProcessIdentity();
    const deadToken = `dead-sep-${randomUUID()}`;
    const existingTombstone = `${lockPath}.generation-owner-${deadToken}`;
    await fs.mkdir(existingTombstone, { recursive: true });
    await fs.writeFile(path.join(existingTombstone, 'owner.json'), JSON.stringify({ ownerToken: deadToken, preExisting: true }), 'utf8');
    await fs.mkdir(lockPath, { recursive: true });
    await fs.writeFile(
      path.join(lockPath, 'owner.json'),
      JSON.stringify({
        ownerToken: deadToken,
        pid: deadChild.pid,
        ...(deadChild.identity ? { processStartIdentity: deadChild.identity } : {}),
        createdAt: Date.now(),
        indexPath: path.resolve(indexPath)
      }),
      'utf8'
    );

    observedLockRenames.length = 0;
    await withTimeout(
      recordStore.saveRecordStore(rootUri, indexUri, [{ id: 'sep-2', title: 'dead-isolated' }], 'item'),
      3_000,
      'recordStore dead-lock tombstone separation'
    );
    assert.ok(
      observedLockRenames.some((name) => name === `index.json.lock.generation-owner-${deadToken}-2`),
      `Dead-lock collision must isolate to -2 tombstone, saw: ${observedLockRenames.join(', ')}`
    );
    assert.ok(
      observedLockRenames.some((name) => name.startsWith('index.json.lock.generation-released-')),
      `Subsequent normal release must still use .generation-released-*, saw: ${observedLockRenames.join(', ')}`
    );
    assert.equal(await exists(path.join(existingTombstone, 'owner.json')), true, 'Pre-existing tombstone must stay intact.');
    assert.equal(
      await exists(path.join(`${lockPath}.generation-owner-${deadToken}-2`, 'owner.json')),
      true,
      'Isolated dead-lock tombstone must remain on disk and never be deleted.'
    );

    // 7b. Single-flight pending release: foreground acquire + background timer share one release rename.
    const sfRoot = path.join(tempRoot, 'record-store-pending-single-flight');
    const sfRootUri = Uri.file(sfRoot);
    const sfIndexPath = path.join(sfRoot, 'index.json');
    const sfIndexUri = Uri.file(sfIndexPath);
    const sfLockPath = `${sfIndexPath}.lock`;
    await fs.mkdir(sfRoot, { recursive: true });

    let failedInitialRelease = false;
    let firstTokenReleasedTarget;
    let releaseAttemptCalls = 0;
    const releaseStarted = deferred();
    const allowReleaseFinish = deferred();

    renameMock.mock.mockImplementation(async (from, to) => {
      if (from === sfLockPath && path.basename(to).startsWith('index.json.lock.generation-released-')) {
        if (!failedInitialRelease) {
          failedInitialRelease = true;
          firstTokenReleasedTarget = to;
          // EMFILE is retryable in record store release without burning 100 inline fs retries.
          throw Object.assign(new Error('simulated transient EMFILE during release'), { code: 'EMFILE' });
        }
        if (to === firstTokenReleasedTarget) {
          releaseAttemptCalls += 1;
          releaseStarted.resolve();
          await allowReleaseFinish.promise;
        }
      }
      return realRename(from, to);
    });

    await assert.rejects(
      recordStore.saveRecordStore(sfRootUri, sfIndexUri, [{ id: 'sf-1', title: 'first' }], 'item'),
      (error) => error?.cause?.code === 'EMFILE' || error?.code === 'EMFILE'
    );
    assert.equal(await exists(sfLockPath), true, 'Lock remains on disk while pending release is queued.');

    // Trigger foreground acquire which drains the pending release; hold it open past the 1000ms timer
    // so the background drain overlaps and must join the in-flight single-flight promise.
    const secondSave = recordStore.saveRecordStore(sfRootUri, sfIndexUri, [{ id: 'sf-2', title: 'second' }], 'item');
    await withTimeout(releaseStarted.promise, 2_000, 'foreground pending release should start');
    await delay(1_150);
    assert.equal(releaseAttemptCalls, 1, 'Background timer must join single-flight in-flight release instead of issuing a second rename.');
    allowReleaseFinish.resolve();
    await withTimeout(secondSave, 3_000, 'second save completes after single-flight pending release');
    assert.deepEqual(await recordStore.loadRecordStore(sfRootUri, sfIndexUri, 'item'), [{ id: 'sf-2', title: 'second' }]);

    // 7c. Pending release must NEVER steal a replacement live holder's lock when the timer fires.
    const stealRoot = path.join(tempRoot, 'record-store-pending-no-steal');
    const stealRootUri = Uri.file(stealRoot);
    const stealIndexPath = path.join(stealRoot, 'index.json');
    const stealIndexUri = Uri.file(stealIndexPath);
    const stealLockPath = `${stealIndexPath}.lock`;
    await fs.mkdir(stealRoot, { recursive: true });

    let stealFailedOnce = false;
    let stolenRenameTarget;
    renameMock.mock.mockImplementation(async (from, to) => {
      if (from === stealLockPath && path.basename(to).startsWith('index.json.lock.generation-released-')) {
        if (!stealFailedOnce) {
          stealFailedOnce = true;
          throw Object.assign(new Error('simulated transient EMFILE'), { code: 'EMFILE' });
        }
        stolenRenameTarget = to;
      }
      return realRename(from, to);
    });

    await assert.rejects(
      recordStore.saveRecordStore(stealRootUri, stealIndexUri, [{ id: 'ns-1', title: 'holder-a' }], 'item'),
      (error) => error?.cause?.code === 'EMFILE' || error?.code === 'EMFILE'
    );
    assert.equal(await exists(stealLockPath), true);

    // Simulate holder A's lock having been cleaned up and replaced by a new live holder B before the timer fires.
    const replacementToken = `live-holder-b-${randomUUID()}`;
    const ownIdentity = await claimPrimitives.ownProcessStartIdentityAsync();
    await fs.rm(stealLockPath, { recursive: true, force: true });
    await fs.mkdir(stealLockPath, { recursive: true });
    await fs.writeFile(
      path.join(stealLockPath, 'owner.json'),
      JSON.stringify({
        ownerToken: replacementToken,
        pid: process.pid,
        ...(ownIdentity ? { processStartIdentity: ownIdentity } : {}),
        createdAt: Date.now(),
        indexPath: path.resolve(stealIndexPath)
      }),
      'utf8'
    );

    // Wait past the 1000ms pending-release retry timer so the background retry runs.
    await delay(1_250);
    assert.equal(stolenRenameTarget, undefined, 'Pending release for old holder A must not attempt to rename holder B lock.');
    assert.equal(await exists(stealLockPath), true, 'Replacement live holder B lock must remain intact.');
    const survivingOwner = JSON.parse(await fs.readFile(path.join(stealLockPath, 'owner.json'), 'utf8'));
    assert.equal(survivingOwner.ownerToken, replacementToken);

    // Clean up simulated live holder B lock and confirm normal writes succeed.
    await fs.rm(stealLockPath, { recursive: true, force: true });
    renameMock.mock.restore();
    await recordStore.saveRecordStore(stealRootUri, stealIndexUri, [{ id: 'ns-2', title: 'after-holder-b' }], 'item');
    assert.deepEqual(await recordStore.loadRecordStore(stealRootUri, stealIndexUri, 'item'), [{ id: 'ns-2', title: 'after-holder-b' }]);
  });

  test('8. 在线备份 runtimeBackupWorker（RuntimeDatabase.backupTo）在跨进程持续 WAL 写入竞争下有界完成不活锁', async (t) => {
    const rootPath = path.join(tempRoot, 'online-backup-wal-contention');
    const readyFile = path.join(tempRoot, 'backup-wal-writer-ready.json');
    const stopFile = path.join(tempRoot, 'backup-wal-writer-stop');
    await fs.mkdir(rootPath, { recursive: true });
    const authority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: rootPath })
    );
    const binding = await kernel.initializeEmptyRuntimeRoot(authority);
    const backupDest = path.join(path.dirname(binding.paths.dataRootPath), 'online-backup-dest.sqlite');
    t.after(async () => {
      await fs.writeFile(stopFile, 'stop').catch(() => undefined);
      await fs.rm(backupDest, { force: true }).catch(() => undefined);
      await removeConfigurationRoot(rootPath);
    });
    const db = await kernel.RuntimeDatabase.open(authority, { hostBootId: `backup-parent-${randomUUID()}` });
    let closed = false;
    t.after(async () => {
      if (!closed) await db.close().catch(() => undefined);
    });

    // Seed > 4096 SQLite pages (~18MB) so online backup spans multiple BACKUP_STEP_PAGES batches
    // and genuinely encounters cross-process WAL restarts before escalating to single-pass completion.
    const bulkPayload = 'p'.repeat(48 * 1024);
    for (let batch = 0; batch < 10; batch += 1) {
      const steps = [];
      for (let i = 0; i < 40; i += 1) {
        const idx = batch * 40 + i;
        steps.push(
          repo('Conversation').insert({
            id: `seed_backup_${idx}`,
            title: `seed-${idx}-${bulkPayload}`,
            status: 'active',
            created_at: NOW,
            updated_at: NOW
          })
        );
      }
      await db.transaction(steps);
    }

    const walWriter = spawnSelfChild('backup-wal-writer', { rootPath, readyFile, stopFile });
    t.after(async () => {
      await fs.writeFile(stopFile, 'stop').catch(() => undefined);
      walWriter.child.kill('SIGTERM');
      await walWriter.exited.catch(() => undefined);
    });

    const writerFailedEarly = walWriter.exited.then(
      (result) => {
        throw new Error(`WAL writer exited before ready: ${JSON.stringify(result)}`);
      },
      (error) => {
        throw error;
      }
    );
    const waitReady = (async () => {
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        try {
          return JSON.parse(await fs.readFile(readyFile, 'utf8'));
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
        }
        await delay(20);
      }
      throw new Error('backup-wal-writer did not reach ready state in time.');
    })();
    await Promise.race([waitReady, writerFailedEarly]);
    void writerFailedEarly.catch(() => undefined);

    // Let cross-process WAL churn get underway, then run RuntimeDatabase.backupTo under continuous writes.
    await delay(40);
    await withTimeout(
      db.backupTo(backupDest),
      15_000,
      'RuntimeDatabase.backupTo must complete boundedly under continuous cross-process WAL writes'
    );

    await fs.writeFile(stopFile, 'stop', 'utf8');
    const writerResult = await withTimeout(walWriter.exited, 10_000, 'backup-wal-writer shutdown');
    assert.ok(writerResult.commits >= 1, `Expected concurrent cross-process WAL commits, got ${writerResult.commits}`);

    // Verify backup is a consistent, readable SQLite database containing all seeded conversations.
    const backupConn = new Database(backupDest, { readonly: true, fileMustExist: true });
    try {
      const row = backupConn.prepare("SELECT COUNT(*) AS cnt FROM Conversation WHERE id LIKE 'seed_backup_%'").get();
      assert.equal(row.cnt, 400);
    } finally {
      backupConn.close();
    }

    // Confirm RuntimeDatabase.close() also completes promptly after online backup.
    await withTimeout(db.close(), 5_000, 'RuntimeDatabase.close after backupTo');
    closed = true;
  });

  test('9. Linux 僵尸/已退出态错误兼容 ENOENT（processNotRunning: true）且 inspectRecordedProcess 判 dead', async (t) => {
    const realReadFileSync = fsSync.readFileSync.bind(fsSync);
    const targetPid = process.pid;
    const procStatPath = `/proc/${targetPid}/stat`;
    let syntheticState = 'Z';

    t.mock.method(fsSync, 'readFileSync', (filePath, ...rest) => {
      if (filePath === procStatPath) {
        // Format: pid (comm) state ppid pgrp session tty_nr tpgid flags minflt cminflt majflt cmajflt
        // utime stime cutime cstime priority nice num_threads itrealvalue starttime ...
        return `${targetPid} (node) ${syntheticState} 1 1 1 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0\n`;
      }
      return realReadFileSync(filePath, ...rest);
    });

    for (const state of ['Z', 'X']) {
      syntheticState = state;
      assert.throws(
        () => processProtocol.readLinuxStartFingerprint(targetPid),
        (error) => {
          assert.equal(error?.code, 'ENOENT', `Linux state ${state} must preserve ENOENT contract for processEffects/processWrapper`);
          assert.equal(error?.processNotRunning, true, `Linux state ${state} must set processNotRunning: true`);
          return true;
        }
      );

      if (process.platform === 'linux') {
        // process.kill(process.pid, 0) succeeds (just like a real unreaped Linux zombie),
        // yet inspectRecordedProcess must classify it as 'dead' via processNotRunning: true.
        const inspected = await claimPrimitives.inspectRecordedProcess(targetPid, `linux-proc:${targetPid}:987654`);
        assert.deepEqual(
          inspected,
          { state: 'dead' },
          `Linux state ${state} must be classified as dead by inspectRecordedProcess`
        );
      }
    }
  });

  test('10. 损坏 selection 原字节备份恢复 default 选择 & VscodeReliableKernelApplicationFacade 故障后晚到 Webview 消息返回 runtime_unavailable', async (t) => {
    // 10a. inspectVscodeRuntimeDataSetSelection + publishDefaultSelectionAfterOfflineReset
    const configRoot = path.join(tempRoot, 'corrupt-selection-recovery');
    const storagePaths = { globalStoragePath: configRoot };
    await fs.mkdir(configRoot, { recursive: true });
    t.after(() => removeConfigurationRoot(configRoot));

    const defaultAuthority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot(storagePaths)
    );
    await kernel.initializeEmptyRuntimeRoot(defaultAuthority);

    // Seed a second workspace scope to verify first-selection pending registration on reset.
    const extraScope = placement.resolveVscodeWorkspaceRuntimeScope({
      workspaceFolderUris: ['file:///workspace/corrupt-selection-extra']
    });
    const extraScopeRoot = placement.resolveVscodeWorkspaceRuntimeScopeRoot(storagePaths, extraScope);
    await fs.mkdir(extraScopeRoot, { recursive: true });
    const extraAuthority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: extraScopeRoot })
    );
    await kernel.initializeEmptyRuntimeRoot(extraAuthority);

    const selectionPath = placement.resolveVscodeRuntimeSelectionPath(storagePaths);
    assert.deepEqual(await placement.inspectVscodeRuntimeDataSetSelection(configRoot), { state: 'missing' });

    // Truncated/invalid JSON -> corrupt
    await fs.writeFile(selectionPath, '{truncated-json\n', 'utf8');
    const invalidJsonInspection = await placement.inspectVscodeRuntimeDataSetSelection(configRoot);
    assert.equal(invalidJsonInspection.state, 'corrupt');
    assert.equal(invalidJsonInspection.selectionPath, selectionPath);

    // Partial schema (only id, missing required 5 fields) -> must ALSO be classified as corrupt (#47 B3)
    const rawPartialSelection = '{"id":"default","note":"missing-required-fields"}\n';
    await fs.writeFile(selectionPath, rawPartialSelection, 'utf8');
    const partialInspection = await placement.inspectVscodeRuntimeDataSetSelection(configRoot);
    assert.equal(partialInspection.state, 'corrupt');
    assert.equal(partialInspection.selectionPath, selectionPath);

    // Symlink at selection path -> fail closed (throws)
    const symlinkTarget = path.join(tempRoot, 'selection-symlink-target.json');
    await fs.writeFile(symlinkTarget, '{}', 'utf8');
    await fs.rm(selectionPath, { force: true });
    await fs.symlink(symlinkTarget, selectionPath);
    await assert.rejects(placement.inspectVscodeRuntimeDataSetSelection(configRoot));

    // Restore corrupt regular bytes and run publishDefaultSelectionAfterOfflineReset
    await fs.rm(selectionPath, { force: true });
    await fs.writeFile(selectionPath, rawPartialSelection, 'utf8');
    const backupRootPath = path.join(configRoot, '.limcode-runtime-reset-backups');

    const { selectionBackupPath } = await hostControl.withRuntimeDataRootAdmission(configRoot, () =>
      placement.publishDefaultSelectionAfterOfflineReset(configRoot, {
        archiveCorruptSelection: { selectionPath, backupRootPath }
      })
    );
    assert.ok(selectionBackupPath, 'Corrupt selection must be archived to a backup path.');
    assert.equal(
      await fs.readFile(selectionBackupPath, 'utf8'),
      rawPartialSelection,
      'Archived corrupt selection must preserve exact raw bytes.'
    );

    const validInspection = await placement.inspectVscodeRuntimeDataSetSelection(configRoot);
    assert.equal(validInspection.state, 'valid');
    assert.equal(validInspection.selection.id, 'default');
    assert.equal(validInspection.selection.initialized, true);
    assert.equal(validInspection.selection.selectionRevision, 1);

    const pendingAfterReset = await historyRegistry.readRuntimeHistoryPending(storagePaths);
    assert.ok(
      pendingAfterReset.has(`workspace:${extraScope.key}`),
      'Other workspace scopes must be registered as pending after offline reset.'
    );

    // 10b. VscodeReliableKernelApplicationFacade runtime failure:
    // beforeClose -> closeProduct -> afterClose ordering + late Ready/business/control messages get `runtime_unavailable`.
    const facadeRoot = path.join(tempRoot, 'facade-runtime-failure');
    await fs.mkdir(facadeRoot, { recursive: true });
    t.after(() => removeConfigurationRoot(facadeRoot));

    const globalStateMap = new Map();
    const workspaceStateMap = new Map();
    const fakeContext = {
      globalStorageUri: Uri.file(facadeRoot),
      extensionPath: path.resolve('.'),
      extensionUri: Uri.file(path.resolve('.')),
      subscriptions: [],
      globalState: {
        get: (key) => globalStateMap.get(key),
        update: async (key, value) => {
          if (value === undefined) globalStateMap.delete(key);
          else globalStateMap.set(key, value);
        },
        keys: () => [...globalStateMap.keys()]
      },
      workspaceState: {
        get: (key) => workspaceStateMap.get(key),
        update: async (key, value) => {
          if (value === undefined) workspaceStateMap.delete(key);
          else workspaceStateMap.set(key, value);
        },
        keys: () => [...workspaceStateMap.keys()]
      }
    };

    const { VscodeReliableKernelApplicationFacade } = require(
      path.join(compiled, 'backend/application/reliableKernel/VscodeReliableKernelApplicationFacade.js')
    );

    const lifecycleOrder = [];
    const beforeCloseEntered = deferred();
    const releaseBeforeClose = deferred();
    const afterCloseDone = deferred();

    const facade = await VscodeReliableKernelApplicationFacade.open(fakeContext, {
      onRuntimeFailure: {
        async beforeClose() {
          lifecycleOrder.push('beforeClose');
          beforeCloseEntered.resolve();
          await releaseBeforeClose.promise;
        },
        afterClose() {
          lifecycleOrder.push('afterClose');
          afterCloseDone.resolve();
        }
      }
    });
    t.after(() => facade.dispose().catch(() => undefined));

    const originalCloseProduct = facade.closeProduct.bind(facade);
    facade.closeProduct = async (...args) => {
      lifecycleOrder.push('closeProduct');
      return originalCloseProduct(...args);
    };

    const postedMessages = [];
    const fakeWebview = {
      async postMessage(message) {
        postedMessages.push(message);
        return true;
      }
    };
    const clientId = facade.attachWebview(fakeWebview, { kind: 'chat' });

    // Trigger a fatal database worker failure to invoke facade.onRuntimeFailure().
    facade.product.application.database.worker.emit('message', {
      type: 'fatal',
      error: { name: 'SqliteError', message: 'simulated fatal disk fault', code: 'SQLITE_IOERR' }
    });

    // Wait until onRuntimeFailure is paused inside beforeClose (BEFORE closeProduct has run).
    await withTimeout(beforeCloseEntered.promise, 3_000, 'onRuntimeFailure should invoke beforeClose');
    assert.ok(
      postedMessages.some((msg) => msg?.type === BridgeMessageType.Error && msg?.payload?.code === 'runtime_unavailable'),
      'Initial runtime failure must broadcast runtime_unavailable to attached webviews.'
    );

    // Late-arriving Ready and business request during the beforeClose gap must BOTH return runtime_unavailable.
    postedMessages.length = 0;
    facade.handleWebviewMessage(clientId, {
      id: 'late-ready-during-gap',
      type: BridgeMessageType.Ready,
      channel: 'control'
    });
    facade.handleWebviewMessage(clientId, {
      id: 'late-workspace-during-gap',
      type: BridgeMessageType.GetWorkspaceInfo,
      channel: 'control'
    });
    const controlAcceptedDuringGap = await facade.handleReliableKernelControl(clientId, { kind: 'resync' });
    assert.equal(controlAcceptedDuringGap, false);

    assert.equal(
      postedMessages.some(
        (msg) =>
          msg?.type === BridgeMessageType.Error
          && msg?.correlationId === 'late-ready-during-gap'
          && msg?.payload?.code === 'runtime_unavailable'
          && msg?.payload?.requestType === BridgeMessageType.Ready
      ),
      true,
      'Late Ready during beforeClose gap must receive code: runtime_unavailable.'
    );
    assert.equal(
      postedMessages.some(
        (msg) =>
          msg?.type === BridgeMessageType.Error
          && msg?.correlationId === 'late-workspace-during-gap'
          && msg?.payload?.code === 'runtime_unavailable'
          && msg?.payload?.requestType === BridgeMessageType.GetWorkspaceInfo
      ),
      true,
      'Late business request during beforeClose gap must receive code: runtime_unavailable.'
    );

    // Release beforeClose and verify strict ordering: beforeClose -> closeProduct -> afterClose.
    releaseBeforeClose.resolve();
    await withTimeout(afterCloseDone.promise, 5_000, 'onRuntimeFailure should complete closeProduct and afterClose');
    assert.deepEqual(lifecycleOrder, ['beforeClose', 'closeProduct', 'afterClose']);

    // Even after closeProduct completes, late Ready must still receive code: runtime_unavailable.
    postedMessages.length = 0;
    facade.handleWebviewMessage(clientId, {
      id: 'late-ready-after-close',
      type: BridgeMessageType.Ready,
      channel: 'control'
    });
    assert.equal(
      postedMessages.some(
        (msg) =>
          msg?.type === BridgeMessageType.Error
          && msg?.correlationId === 'late-ready-after-close'
          && msg?.payload?.code === 'runtime_unavailable'
      ),
      true,
      'Late Ready after closeProduct must still receive code: runtime_unavailable.'
    );
  });

  test('11. 前台连续 >12 次未到期机会式探测不耗尽 运行时锁与记录库锁 后台释放预算', async (t) => {
    const realRename = fs.rename.bind(fs);

    // 11a. runtimeHostControl runtime claim release budget survives >12 premature foreground probes.
    const claimBudgetRoot = path.join(tempRoot, 'pending-claim-budget');
    await fs.mkdir(claimBudgetRoot, { recursive: true });
    t.after(() => removeConfigurationRoot(claimBudgetRoot));
    const claimPath = hostControl.runtimeDataRootAdmissionClaimPath(claimBudgetRoot);
    const claimBase = path.basename(claimPath);

    let blockClaimRelease = true;
    let claimReleaseAttempts = 0;
    const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
      if (from === claimPath && path.basename(to).startsWith(`${claimBase}.generation-released-`)) {
        claimReleaseAttempts += 1;
        if (blockClaimRelease) {
          throw Object.assign(new Error('simulated transient EBUSY on claim release'), { code: 'EBUSY' });
        }
      }
      return realRename(from, to);
    });

    await assert.rejects(
      hostControl.withRuntimeDataRootAdmission(claimBudgetRoot, async () => {}),
      (error) => error?.code === 'EBUSY'
    );
    assert.equal(await exists(claimPath), true, 'Claim must remain on disk while release is transiently blocked.');

    // Fire 15 premature foreground probes well before the 1000ms nextRetryAt.
    for (let i = 0; i < 15; i += 1) {
      await assert.rejects(
        hostControl.withRuntimeDataRootAdmission(claimBudgetRoot, async () => {}, { refuseWhenHeld: true }),
        (error) => error?.code === 'runtime-claim-held'
      );
    }
    assert.ok(
      claimReleaseAttempts >= 16,
      `Expected initial release + 15 opportunistic probes, saw ${claimReleaseAttempts}`
    );
    assert.equal(await exists(claimPath), true);

    // Unblock transient OS error; do NOT trigger any foreground acquire — the background timer must
    // still be alive with its budget intact and clean up the claim once nextRetryAt arrives.
    blockClaimRelease = false;
    const claimDeadline = Date.now() + 3_500;
    while (Date.now() < claimDeadline && (await exists(claimPath))) {
      await delay(50);
    }
    assert.equal(
      await exists(claimPath),
      false,
      'Background runtime claim release timer must survive >12 premature foreground probes and release the claim.'
    );
    await hostControl.withRuntimeDataRootAdmission(claimBudgetRoot, async () => 'ok');

    // 11b. record store release budget survives >12 premature foreground probes.
    const storeBudgetRoot = path.join(tempRoot, 'record-store-pending-budget');
    const storeRootUri = Uri.file(storeBudgetRoot);
    const storeIndexPath = path.join(storeBudgetRoot, 'index.json');
    const storeIndexUri = Uri.file(storeIndexPath);
    const storeLockPath = `${storeIndexPath}.lock`;
    await fs.mkdir(storeBudgetRoot, { recursive: true });

    let blockStoreRelease = true;
    let storeReleaseAttempts = 0;
    renameMock.mock.mockImplementation(async (from, to) => {
      if (from === storeLockPath && path.basename(to).startsWith('index.json.lock.generation-released-')) {
        storeReleaseAttempts += 1;
        if (blockStoreRelease) {
          throw Object.assign(new Error('simulated transient EMFILE on recordStore release'), { code: 'EMFILE' });
        }
      }
      return realRename(from, to);
    });

    await assert.rejects(
      recordStore.saveRecordStore(storeRootUri, storeIndexUri, [{ id: 'bg-1', title: 'first' }], 'item'),
      (error) => error?.cause?.code === 'EMFILE' || error?.code === 'EMFILE'
    );
    assert.equal(await exists(storeLockPath), true);

    // Fire 15 premature foreground saves before the 1000ms nextRetryAt.
    for (let i = 0; i < 15; i += 1) {
      await assert.rejects(
        recordStore.saveRecordStore(storeRootUri, storeIndexUri, [{ id: `bg-probe-${i}`, title: 'probe' }], 'item'),
        (error) => error?.cause?.code === 'EMFILE' || error?.code === 'EMFILE'
      );
    }
    assert.ok(
      storeReleaseAttempts >= 16,
      `Expected initial release + 15 opportunistic probes, saw ${storeReleaseAttempts}`
    );
    assert.equal(await exists(storeLockPath), true);

    // Unblock transient OS error; background timer alone must clear the lock without another acquire.
    blockStoreRelease = false;
    const storeDeadline = Date.now() + 3_500;
    while (Date.now() < storeDeadline && (await exists(storeLockPath))) {
      await delay(50);
    }
    assert.equal(
      await exists(storeLockPath),
      false,
      'Background record store release timer must survive >12 premature foreground probes and release the lock.'
    );
    renameMock.mock.restore();

    await recordStore.saveRecordStore(storeRootUri, storeIndexUri, [{ id: 'bg-2', title: 'recovered' }], 'item');
    assert.deepEqual(
      await recordStore.loadRecordStore(storeRootUri, storeIndexUri, 'item'),
      [{ id: 'bg-2', title: 'recovered' }]
    );
  });

  test('12. recordStore 锁代际换手重读与 isSameUnrecoveredRecordStoreLock 遇 EACCES/EBUSY fail-closed 不误隔离活锁', async (t) => {
    const realReadFile = fs.readFile.bind(fs);
    const realRename = fs.rename.bind(fs);
    const ownIdentity = await claimPrimitives.ownProcessStartIdentityAsync();

    // 12a. recoverExistingRecordStoreLock follows generational handoff (changed dev/ino) instead of
    // treating the new live writer's lock directory as raw = undefined invalid lock.
    const handoffRoot = path.join(tempRoot, 'record-store-handoff-reread');
    const handoffRootUri = Uri.file(handoffRoot);
    const handoffIndexPath = path.join(handoffRoot, 'index.json');
    const handoffIndexUri = Uri.file(handoffIndexPath);
    const handoffLockPath = `${handoffIndexPath}.lock`;
    const handoffOwnerPath = path.join(handoffLockPath, 'owner.json');
    await fs.mkdir(handoffRoot, { recursive: true });

    const writeLiveLock = async (dirPath, ownerToken, backdateMs = 0) => {
      await fs.mkdir(dirPath, { recursive: true });
      await fs.writeFile(
        path.join(dirPath, 'owner.json'),
        JSON.stringify({
          ownerToken,
          pid: process.pid,
          ...(ownIdentity ? { processStartIdentity: ownIdentity } : {}),
          createdAt: Date.now() - backdateMs,
          indexPath: path.resolve(handoffIndexPath)
        }),
        'utf8'
      );
      if (backdateMs > 0) {
        const past = new Date(Date.now() - backdateMs);
        await fs.utimes(dirPath, past, past);
      }
    };

    await writeLiveLock(handoffLockPath, 'holder-a');
    let handoffInjected = false;
    let handoffQuarantineAttempted = false;
    let holderBReadSeen = false;

    const readFileMock = t.mock.method(fs, 'readFile', async (filePath, ...rest) => {
      if (filePath === handoffOwnerPath && !handoffInjected) {
        handoffInjected = true;
        // Replace holder-a with a brand-new directory (new inode) holding live holder-b whose
        // mtime is backdated >100ms (simulating AV pause between writeFile and rename), then
        // return ENOENT for the stale pre-handoff read.
        const replacementDir = `${handoffLockPath}.live-replacement`;
        await writeLiveLock(replacementDir, 'holder-b', 5_000);
        await fs.rm(handoffLockPath, { recursive: true, force: true });
        await realRename(replacementDir, handoffLockPath);
        throw Object.assign(new Error('simulated handoff ENOENT'), { code: 'ENOENT' });
      }
      const result = await realReadFile(filePath, ...rest);
      if (filePath === handoffOwnerPath && typeof result === 'string' && result.includes('"holder-b"')) {
        holderBReadSeen = true;
      }
      return result;
    });
    const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
      if (from === handoffLockPath && path.basename(to).includes('.generation-invalid-')) {
        handoffQuarantineAttempted = true;
      }
      return realRename(from, to);
    });

    const releaseHolderBTimer = setTimeout(() => {
      void fs.rm(handoffLockPath, { recursive: true, force: true }).catch(() => undefined);
    }, 150);
    t.after(() => clearTimeout(releaseHolderBTimer));

    await withTimeout(
      recordStore.saveRecordStore(handoffRootUri, handoffIndexUri, [{ id: 'ho-1', title: 'handoff-safe' }], 'item'),
      3_000,
      'saveRecordStore should respect live holder-b after generational handoff'
    );
    assert.equal(handoffInjected, true);
    assert.equal(holderBReadSeen, true, 'recoverExistingRecordStoreLock must re-read owner.json from the new lock generation.');
    assert.equal(handoffQuarantineAttempted, false, 'Live replacement lock must never be quarantined as invalid.');
    const handoffEntries = await fs.readdir(handoffRoot);
    assert.equal(
      handoffEntries.some((name) => name.includes('.generation-invalid-')),
      false,
      `No invalid quarantine should exist after live handoff, got: ${handoffEntries.join(', ')}`
    );

    // 12b. isSameUnrecoveredRecordStoreLock fails closed on EACCES and EBUSY instead of quarantining a live lock.
    for (const ioErrorCode of ['EACCES', 'EBUSY']) {
      const guardRoot = path.join(tempRoot, `record-store-guard-${ioErrorCode.toLowerCase()}`);
      const guardRootUri = Uri.file(guardRoot);
      const guardIndexPath = path.join(guardRoot, 'index.json');
      const guardIndexUri = Uri.file(guardIndexPath);
      const guardLockPath = `${guardIndexPath}.lock`;
      const guardOwnerPath = path.join(guardLockPath, 'owner.json');
      await fs.mkdir(guardRoot, { recursive: true });

      // Place a live lock directory with backdated mtime (>100ms). On the initial inspection read,
      // inject malformed content so execution enters the invalid-lock quarantine guard; on the
      // guard's verification read inside isSameUnrecoveredRecordStoreLock, inject EACCES/EBUSY.
      await fs.mkdir(guardLockPath, { recursive: true });
      await fs.writeFile(
        guardOwnerPath,
        JSON.stringify({
          ownerToken: `live-guard-${ioErrorCode}`,
          pid: process.pid,
          ...(ownIdentity ? { processStartIdentity: ownIdentity } : {}),
          createdAt: Date.now() - 5_000,
          indexPath: path.resolve(guardIndexPath)
        }),
        'utf8'
      );
      const past = new Date(Date.now() - 5_000);
      await fs.utimes(guardLockPath, past, past);

      let ownerReadCount = 0;
      let quarantineRenameTried = false;
      const guardIoErrorObserved = deferred();

      readFileMock.mock.mockImplementation(async (filePath, ...rest) => {
        if (filePath === guardOwnerPath) {
          ownerReadCount += 1;
          if (ownerReadCount === 1) {
            // Simulate a transient invalid parse on the first inspection to reach isSameUnrecoveredRecordStoreLock.
            return '{malformed-first-read';
          }
          if (ownerReadCount === 2) {
            guardIoErrorObserved.resolve();
            throw Object.assign(new Error(`simulated transient ${ioErrorCode}`), { code: ioErrorCode });
          }
        }
        return realReadFile(filePath, ...rest);
      });
      renameMock.mock.mockImplementation(async (from, to) => {
        if (from === guardLockPath && path.basename(to).includes('.generation-invalid-')) {
          quarantineRenameTried = true;
        }
        return realRename(from, to);
      });

      const savePromise = recordStore.saveRecordStore(
        guardRootUri,
        guardIndexUri,
        [{ id: `guard-${ioErrorCode}`, title: 'preserved' }],
        'item'
      );

      await withTimeout(guardIoErrorObserved.promise, 2_000, `guard should observe ${ioErrorCode}`);
      await delay(80);
      assert.equal(
        quarantineRenameTried,
        false,
        `isSameUnrecoveredRecordStoreLock must fail closed on ${ioErrorCode} and never quarantine the live lock.`
      );
      assert.equal(await exists(guardLockPath), true, `Live lock must remain intact after ${ioErrorCode}.`);

      // Release the simulated live lock atomically so the pending save cannot rename into a half-removed empty directory.
      const releasedGuardLockPath = `${guardLockPath}.test-released-${randomUUID()}`;
      await realRename(guardLockPath, releasedGuardLockPath);
      await fs.rm(releasedGuardLockPath, { recursive: true, force: true });
      await withTimeout(savePromise, 3_000, `saveRecordStore completes after live lock release (${ioErrorCode})`);
      const guardEntries = await fs.readdir(guardRoot);
      assert.equal(
        guardEntries.some((name) => name.includes('.generation-invalid-')),
        false,
        `No quarantine directory may be created on ${ioErrorCode}, got: ${guardEntries.join(', ')}`
      );
    }

    readFileMock.mock.restore();
    renameMock.mock.restore();
  });

  test('13. readClaimRecord 连续多代目录换手不误抛 runtime-maintenance-invalid，真正缺文件仍 fail-closed', async (t) => {
    const realReadFile = fs.readFile.bind(fs);
    const realRename = fs.rename.bind(fs);
    const parseToken = (value) =>
      value && typeof value === 'object' && typeof value.ownerToken === 'string'
        ? { ownerToken: value.ownerToken }
        : undefined;
    const invalidFactory = (cause) =>
      Object.assign(new Error('invalid claim record'), { code: 'runtime-maintenance-invalid', cause });

    const writeClaimGen = async (targetDir, token) => {
      const staging = `${targetDir}.stage-${randomUUID()}`;
      await fs.mkdir(staging, { recursive: true });
      await fs.writeFile(path.join(staging, 'owner.json'), JSON.stringify({ ownerToken: token }), 'utf8');
      await fs.rm(targetDir, { recursive: true, force: true });
      await realRename(staging, targetDir);
    };

    // 13a. Three consecutive generational handoffs (gen-1 -> gen-2 -> gen-3 -> gen-4) resolve to gen-4.
    const multiHandoffDir = path.join(tempRoot, 'claim-multi-handoff');
    await fs.mkdir(multiHandoffDir, { recursive: true });
    const claimPath = path.join(multiHandoffDir, 'admission.claim');
    const recordPath = `${claimPath}/owner.json`;
    await writeClaimGen(claimPath, 'gen-1');

    let handoffStep = 0;
    const readFileMock = t.mock.method(fs, 'readFile', async (filePath, ...rest) => {
      if (filePath === recordPath && handoffStep < 3) {
        handoffStep += 1;
        await writeClaimGen(claimPath, `gen-${handoffStep + 1}`);
        throw Object.assign(new Error(`simulated handoff ${handoffStep} ENOENT`), { code: 'ENOENT' });
      }
      return realReadFile(filePath, ...rest);
    });

    const record = await claimPrimitives.readClaimRecord(claimPath, 'owner.json', parseToken, invalidFactory);
    assert.deepEqual(record, { ownerToken: 'gen-4' });
    assert.equal(handoffStep, 3);

    // 13b. Sustained continuous handoffs beyond the bounded cap (>6) return undefined (never invalid).
    let sustainedSteps = 0;
    readFileMock.mock.mockImplementation(async (filePath, ...rest) => {
      if (filePath === recordPath) {
        sustainedSteps += 1;
        await writeClaimGen(claimPath, `churn-${sustainedSteps}`);
        throw Object.assign(new Error(`sustained handoff ${sustainedSteps} ENOENT`), { code: 'ENOENT' });
      }
      return realReadFile(filePath, ...rest);
    });

    const boundedResult = await claimPrimitives.readClaimRecord(claimPath, 'owner.json', parseToken, invalidFactory);
    assert.equal(boundedResult, undefined, 'Continuous generational handoffs past bounded cap must yield undefined.');
    assert.equal(sustainedSteps, 7, 'Expected initial read + 6 bounded handoff retries before yielding undefined.');

    // 13c. Unchanged directory identity genuinely missing owner.json still fails closed with invalid.
    readFileMock.mock.restore();
    const emptyClaimPath = path.join(multiHandoffDir, 'empty.claim');
    await fs.mkdir(emptyClaimPath, { recursive: true });
    await assert.rejects(
      claimPrimitives.readClaimRecord(emptyClaimPath, 'owner.json', parseToken, invalidFactory),
      (error) => error?.code === 'runtime-maintenance-invalid'
    );
  });

  test('14. RuntimeDatabase.open 与 VscodeReliableKernelApplicationFacade.open 在外层锁释放抛错时自动关闭已打开实例，立即重试可成功打开', async (t) => {
    const realRename = fs.rename.bind(fs);
    const { VscodeReliableKernelApplicationFacade } = require(
      path.join(compiled, 'backend/application/reliableKernel/VscodeReliableKernelApplicationFacade.js')
    );

    const createFakeExtensionContext = (rootDir) => {
      const globalStateMap = new Map();
      const workspaceStateMap = new Map();
      return {
        globalStorageUri: Uri.file(rootDir),
        extensionPath: path.resolve('.'),
        extensionUri: Uri.file(path.resolve('.')),
        subscriptions: [],
        globalState: {
          get: (key) => globalStateMap.get(key),
          update: async (key, value) => {
            if (value === undefined) globalStateMap.delete(key);
            else globalStateMap.set(key, value);
          },
          keys: () => [...globalStateMap.keys()]
        },
        workspaceState: {
          get: (key) => workspaceStateMap.get(key),
          update: async (key, value) => {
            if (value === undefined) workspaceStateMap.delete(key);
            else workspaceStateMap.set(key, value);
          },
          keys: () => [...workspaceStateMap.keys()]
        }
      };
    };

    const listParticipantFiles = async (rootPaths) => {
      const dir = path.join(exclusiveMaintenance.runtimeExclusiveMaintenanceDirectory(rootPaths), 'hosts');
      try {
        return (await fs.readdir(dir)).filter((name) => name.endsWith('.json'));
      } catch (error) {
        if (error?.code === 'ENOENT') return [];
        throw error;
      }
    };

    // 14a. RuntimeDatabase.open standalone: outer maintenance claim release throws EBUSY once after open completes.
    const dbRoot = path.join(tempRoot, 'open-release-fail-db');
    await fs.mkdir(dbRoot, { recursive: true });
    t.after(() => removeConfigurationRoot(dbRoot));

    const dbAuthority = new kernel.RootAuthority(() =>
      placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: dbRoot })
    );
    const dbBinding = await kernel.initializeEmptyRuntimeRoot(dbAuthority);
    const dbMaintClaimPath = hostControl.runtimeMaintenanceClaimPath(dbAuthority.expectedPaths());
    const dbMaintBase = path.basename(dbMaintClaimPath);

    let dbReleaseInjected = false;
    const renameMock = t.mock.method(fs, 'rename', async (from, to) => {
      if (
        !dbReleaseInjected
        && from === dbMaintClaimPath
        && path.basename(to).startsWith(`${dbMaintBase}.generation-released-`)
      ) {
        dbReleaseInjected = true;
        throw Object.assign(new Error('simulated transient EBUSY on RuntimeDatabase.open claim release'), { code: 'EBUSY' });
      }
      return realRename(from, to);
    });

    await assert.rejects(
      kernel.RuntimeDatabase.open(dbAuthority, { hostBootId: `open-fail-db-${randomUUID()}` }),
      (error) => error?.code === 'EBUSY'
    );
    assert.equal(dbReleaseInjected, true, 'Expected RuntimeDatabase.open outer claim release failure to trigger.');
    assert.deepEqual(
      await hostControl.listActiveRuntimeHosts(dbBinding.paths),
      [],
      'Failed RuntimeDatabase.open must close the opened database and clear host-liveness.'
    );

    const retriedDb = await withTimeout(
      kernel.RuntimeDatabase.open(dbAuthority, { hostBootId: `open-retry-db-${randomUUID()}` }),
      5_000,
      'Immediate RuntimeDatabase.open retry must succeed without OPEN_ROOT_POINTERS leak'
    );
    try {
      await retriedDb.inspect();
    } finally {
      await retriedDb.close();
    }

    // 14b. VscodeReliableKernelApplicationFacade.open Path A: outer .runtime-maintenance release throws EBUSY once
    // after ProductRuntime opened and opening maintenance participant registered.
    const facadeMaintRoot = path.join(tempRoot, 'open-release-fail-facade-maint');
    await fs.mkdir(facadeMaintRoot, { recursive: true });
    t.after(() => removeConfigurationRoot(facadeMaintRoot));

    const facadeMaintContext = createFakeExtensionContext(facadeMaintRoot);
    const facadeMaintDataRoot = placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: facadeMaintRoot });
    const facadeMaintPaths = kernel.createRuntimeRootPaths(facadeMaintDataRoot);
    const facadeMaintClaimPath = hostControl.runtimeMaintenanceClaimPath(facadeMaintPaths);
    const facadeMaintClaimBase = path.basename(facadeMaintClaimPath);

    let facadeMaintReleaseInjected = false;
    let sawActiveHostBeforeMaintReleaseFail = false;
    let sawOpeningParticipantBeforeMaintReleaseFail = false;
    renameMock.mock.mockImplementation(async (from, to) => {
      if (
        !facadeMaintReleaseInjected
        && from === facadeMaintClaimPath
        && path.basename(to).startsWith(`${facadeMaintClaimBase}.generation-released-`)
      ) {
        const activeHosts = await hostControl.listActiveRuntimeHosts(facadeMaintPaths);
        const participants = await listParticipantFiles(facadeMaintPaths);
        if (activeHosts.length > 0) {
          facadeMaintReleaseInjected = true;
          sawActiveHostBeforeMaintReleaseFail = true;
          sawOpeningParticipantBeforeMaintReleaseFail = participants.length > 0;
          throw Object.assign(new Error('simulated transient EBUSY on Facade .runtime-maintenance release'), { code: 'EBUSY' });
        }
      }
      return realRename(from, to);
    });

    await assert.rejects(
      VscodeReliableKernelApplicationFacade.open(facadeMaintContext),
      (error) => error?.code === 'EBUSY'
    );
    assert.equal(facadeMaintReleaseInjected, true, 'Expected Facade.open .runtime-maintenance release failure to trigger.');
    assert.equal(sawActiveHostBeforeMaintReleaseFail, true);
    assert.equal(sawOpeningParticipantBeforeMaintReleaseFail, true);
    assert.deepEqual(
      await hostControl.listActiveRuntimeHosts(facadeMaintPaths),
      [],
      'Path A failure must close ProductRuntime and clear host-liveness.'
    );
    assert.deepEqual(
      await listParticipantFiles(facadeMaintPaths),
      [],
      'Path A failure must unregister the opening participant after closing ProductRuntime.'
    );

    const retriedMaintFacade = await withTimeout(
      VscodeReliableKernelApplicationFacade.open(facadeMaintContext),
      10_000,
      'Immediate Facade.open retry after .runtime-maintenance release failure must succeed'
    );
    try {
      await retriedMaintFacade.product.application.database.inspect();
    } finally {
      await retriedMaintFacade.dispose();
    }

    // 14c. VscodeReliableKernelApplicationFacade.open Path B: outer .runtime-admission release throws EBUSY once
    // after facade is constructed.
    const facadeAdmissionRoot = path.join(tempRoot, 'open-release-fail-facade-admission');
    await fs.mkdir(facadeAdmissionRoot, { recursive: true });
    t.after(() => removeConfigurationRoot(facadeAdmissionRoot));

    const facadeAdmissionContext = createFakeExtensionContext(facadeAdmissionRoot);
    const facadeAdmissionDataRoot = placement.resolveVscodeRuntimeDataRoot({ globalStoragePath: facadeAdmissionRoot });
    const facadeAdmissionPaths = kernel.createRuntimeRootPaths(facadeAdmissionDataRoot);
    const facadeAdmissionClaimPath = hostControl.runtimeDataRootAdmissionClaimPath(facadeAdmissionRoot);
    const facadeAdmissionClaimBase = path.basename(facadeAdmissionClaimPath);

    let facadeAdmissionReleaseInjected = false;
    let sawActiveHostBeforeAdmissionReleaseFail = false;
    let sawOpeningParticipantBeforeAdmissionReleaseFail = false;
    renameMock.mock.mockImplementation(async (from, to) => {
      if (
        !facadeAdmissionReleaseInjected
        && from === facadeAdmissionClaimPath
        && path.basename(to).startsWith(`${facadeAdmissionClaimBase}.generation-released-`)
      ) {
        const activeHosts = await hostControl.listActiveRuntimeHosts(facadeAdmissionPaths);
        const participants = await listParticipantFiles(facadeAdmissionPaths);
        if (activeHosts.length > 0) {
          facadeAdmissionReleaseInjected = true;
          sawActiveHostBeforeAdmissionReleaseFail = true;
          sawOpeningParticipantBeforeAdmissionReleaseFail = participants.length > 0;
          throw Object.assign(new Error('simulated transient EBUSY on Facade .runtime-admission release'), { code: 'EBUSY' });
        }
      }
      return realRename(from, to);
    });

    await assert.rejects(
      VscodeReliableKernelApplicationFacade.open(facadeAdmissionContext),
      (error) => error?.code === 'EBUSY'
    );
    assert.equal(facadeAdmissionReleaseInjected, true, 'Expected Facade.open .runtime-admission release failure to trigger.');
    assert.equal(sawActiveHostBeforeAdmissionReleaseFail, true);
    assert.equal(sawOpeningParticipantBeforeAdmissionReleaseFail, true);
    assert.deepEqual(
      await hostControl.listActiveRuntimeHosts(facadeAdmissionPaths),
      [],
      'Path B failure must dispose constructed facade and clear host-liveness.'
    );
    assert.deepEqual(
      await listParticipantFiles(facadeAdmissionPaths),
      [],
      'Path B failure must unregister the opening participant after disposing facade.'
    );

    const retriedAdmissionFacade = await withTimeout(
      VscodeReliableKernelApplicationFacade.open(facadeAdmissionContext),
      10_000,
      'Immediate Facade.open retry after .runtime-admission release failure must succeed'
    );
    try {
      await retriedAdmissionFacade.product.application.database.inspect();
    } finally {
      await retriedAdmissionFacade.dispose();
    }

    renameMock.mock.restore();
  });

  test('15. 两种锁耗尽后台重试后停止唤醒，文件系统恢复后下次访问可释放自己的旧锁', { timeout: 10_000 }, async (t) => {
    const root = path.join(tempRoot, 'exhausted-releases');
    const index = Uri.file(path.join(root, 'index.json'));
    const claim = hostControl.runtimeDataRootAdmissionClaimPath(root);
    const lock = index.fsPath + '.lock';
    const enter = () => hostControl.withRuntimeDataRootAdmission(root, async () => 'entered', { refuseWhenHeld: true });
    const transact = () => recordStore.withRecordStoreTransaction(index, async () => 'committed');
    const rename = fs.rename.bind(fs);
    const attempts = new Map([[claim, 0], [lock, 0]]);
    let blocked = true;
    let round = deferred();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    t.mock.method(fs, 'rename', async (from, to) => {
      if (blocked && attempts.has(from) && to.startsWith(from + '.generation-released-')) {
        attempts.set(from, attempts.get(from) + 1);
        // Let both asynchronous release handlers finish updating their deadlines before advancing time.
        if (attempts.get(claim) === attempts.get(lock)) setImmediate(round.resolve);
        throw Object.assign(new Error('release blocked'), { code: 'EMFILE' });
      }
      return rename(from, to);
    });

    await assert.rejects(enter(), { code: 'EMFILE' });
    await assert.rejects(transact(), (error) => error.cause?.code === 'EMFILE');
    await round.promise;
    for (let retry = 0; retry < 12; retry++) {
      round = deferred();
      t.mock.timers.tick(Math.min(1000 * 2 ** retry, 30_000));
      await round.promise;
    }
    t.mock.timers.tick(600_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...attempts.values()], [13, 13]);
    assert.ok(await exists(claim));
    assert.ok(await exists(lock));
    // A regular waiter cannot wait for a timer that has already stopped.
    await assert.rejects(hostControl.withRuntimeDataRootAdmission(root, async () => {}), { code: 'runtime-claim-held' });
    await assert.rejects(transact(), (error) => error.cause?.code === 'EMFILE');
    t.mock.timers.tick(60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual([...attempts.values()], [14, 14]);
    blocked = false;
    assert.equal(await enter(), 'entered');
    assert.equal(await transact(), 'committed');
    assert.equal(await exists(claim), false);
    assert.equal(await exists(lock), false);
  });
}
