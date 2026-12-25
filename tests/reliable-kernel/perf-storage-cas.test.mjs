import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { compiled, kernel, kernelFile } from './fixtures/runtime-merge-fixture.mjs';

const require = createRequire(import.meta.url);
const { LocalCasTransferSession } = kernelFile('runtimeCasTransfer.js');
const { writeFileAtomicDurable, writeFileAtomicDurableSync } = require(
  path.join(compiled, 'backend/capabilities/vscodeStorage/durableWrite.js')
);

let directory;
let authority;
let binding;
let database;
let store;

before(async () => {
  directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'limcode-perf-storage-cas-'));
  authority = new kernel.RootAuthority(() => path.join(directory, 'runtime'));
  binding = await kernel.initializeEmptyRuntimeRoot(authority);
  database = await kernel.RuntimeDatabase.open(authority);
  store = kernel.ContentAddressedStore.forDatabase(authority, database);
});

after(async () => {
  await database?.close();
  await fsp.rm(directory, { recursive: true, force: true });
});

test('RuntimeCasAccess skips packed worker IPC for >8192-byte objects', async (t) => {
  const largeBytes = Buffer.alloc(8193, 0x55);
  const smallBytes = Buffer.alloc(128, 0x44);
  const [largePrepared, smallPrepared] = await store.prepareBatch(database, [
    { content: largeBytes, contentType: 'application/x-perf-large' },
    { content: smallBytes, contentType: 'application/x-perf-small' }
  ]);
  await database.transaction([largePrepared.insert, smallPrepared.insert].filter(Boolean));

  const readSpy = t.mock.method(database.casAccess.packed, 'readBytes');
  const inspectSpy = t.mock.method(database.casAccess.packed, 'inspectByteLength');

  assert.equal(await database.casAccess.readPackedBytes(largePrepared.metadata), undefined);
  assert.equal(await database.casAccess.inspectPackedByteLength(largePrepared.metadata), undefined);
  assert.equal(readSpy.mock.callCount(), 0);
  assert.equal(inspectSpy.mock.callCount(), 0);

  assert.deepEqual(await database.casAccess.readPackedBytes(smallPrepared.metadata), smallBytes);
  assert.equal(await database.casAccess.inspectPackedByteLength(smallPrepared.metadata), 128n);
  assert.equal(readSpy.mock.callCount(), 1);
  assert.equal(inspectSpy.mock.callCount(), 1);
});

test('PackedCasStore and RuntimeSynchronousCasByteAccess batch reads and proofs with single fence', async (t) => {
  const bodies = [
    Buffer.from('batch-item-0'),
    Buffer.from('batch-item-1'),
    Buffer.alloc(8192, 0x61),
    Buffer.alloc(8193, 0x62)
  ];
  const prepared = await store.prepareBatch(database, bodies.map((content, index) => ({
    content,
    contentType: `application/x-perf-sync-${index}`
  })));
  await database.transaction(prepared.map(entry => entry.insert).filter(Boolean));

  // PackedCasStore enforces worker-thread ownership; exercise it inside a real Worker thread.
  const workerResult = await new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { PackedCasStore } = require(path.join(workerData.compiled, 'backend/reliableKernel/packedCasStore.js'));
      const { RuntimeSynchronousCasByteAccess } = require(path.join(workerData.compiled, 'backend/reliableKernel/synchronousCasAccess.js'));
      const { binding, items, bodies, largeItem } = workerData;
      const syncAccess = new RuntimeSynchronousCasByteAccess(binding, { readOnly: true });
      try {
        const packedStore = syncAccess.packed;
        let fenceCalls = 0;
        const origFence = packedStore.assertFileIdentity.bind(packedStore);
        packedStore.assertFileIdentity = () => { fenceCalls += 1; return origFence(); };

        const readResults = syncAccess.readBytesBatch(items);
        assert.deepEqual(readResults.map(b => Buffer.from(b)), bodies.map(b => Buffer.from(b)));
        readResults[0].fill(0);
        assert.deepEqual(Buffer.from(readResults[2]), Buffer.from(bodies[0]));
        const readFenceCalls = fenceCalls;

        fenceCalls = 0;
        syncAccess.assertPublishedBatch(items);
        const assertFenceCalls = fenceCalls;

        assert.throws(
          () => syncAccess.assertPublishedBatch([{ ...items[0], byte_length: 999n }]),
          /wrong length/
        );

        const direct = new PackedCasStore(binding, { readOnly: true });
        try {
          assert.deepEqual(direct.readBytesBatch([largeItem]), [undefined]);
          assert.deepEqual(direct.inspectByteLengthBatch([largeItem]), [undefined]);
        } finally {
          direct.close();
        }
        parentPort.postMessage({ readFenceCalls, assertFenceCalls });
      } finally {
        syncAccess.close();
      }
    `, {
      eval: true,
      workerData: {
        compiled,
        binding,
        items: [
          prepared[0].metadata,
          prepared[1].metadata,
          prepared[0].metadata,
          prepared[2].metadata,
          prepared[3].metadata
        ],
        bodies: [bodies[0], bodies[1], bodies[0], bodies[2], bodies[3]],
        largeItem: prepared[3].metadata
      }
    });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => {
      if (code !== 0) reject(new Error(`Worker exited with code ${code}`));
    });
  });

  assert.ok(workerResult.readFenceCalls <= 2, `expected <=2 fence calls on first batch read, got ${workerResult.readFenceCalls}`);
  assert.equal(workerResult.assertFenceCalls, 2, 'one pre-fence and one post-fence for the entire batch');
});

test('ContentAddressedStore seeds verifiedReadCache, retains >128 entries, and batches cold readMany', async (t) => {
  const freshStore = kernel.ContentAddressedStore.forDatabase(authority, database);
  const items = Array.from({ length: 200 }, (_, index) => ({
    content: Buffer.from(`cached-entry-${index}`),
    contentType: 'application/x-perf-cache'
  }));

  // Verify prepareIdentifiedBatch uses PK lookup (get), not secondary-index list.
  const snapshotSpy = t.mock.method(database, 'snapshot');
  const identified = items.map(item => freshStore.identify(item.content, item.contentType));
  const prepared = await freshStore.prepareIdentifiedBatch(database, identified);
  assert.equal(snapshotSpy.mock.callCount(), 1);
  const queries = snapshotSpy.mock.calls[0].arguments[0];
  assert.equal(queries.length, 200);
  assert.ok(queries.every(query => query.kind === 'get'), 'prepareContent must use PK get lookups');

  await database.transaction(prepared.map(entry => entry.insert).filter(Boolean));
  const metadata = prepared.map(entry => entry.metadata);

  // Cache was seeded on publish and retains all 200 entries (> old 128 cap).
  assert.equal(freshStore.inspectReadCache().entries, 200);
  const batchSpyOnWarm = t.mock.method(database.casAccess.packed, 'readBytesBatch');
  const singleSpyOnWarm = t.mock.method(database.casAccess.packed, 'readBytes');
  const warmRead = await freshStore.readMany(metadata);
  assert.equal(warmRead.length, 200);
  assert.deepEqual(warmRead[199], items[199].content);
  assert.equal(batchSpyOnWarm.mock.callCount(), 0);
  assert.equal(singleSpyOnWarm.mock.callCount(), 0);

  // Cold store batches all 200 packed misses into 1 readBytesBatch IPC instead of 200 single reads.
  const coldStore = kernel.ContentAddressedStore.forDatabase(authority, database);
  batchSpyOnWarm.mock.resetCalls();
  singleSpyOnWarm.mock.resetCalls();
  const coldRead = await coldStore.readMany([metadata[0], ...metadata]);
  assert.equal(coldRead.length, 201);
  assert.deepEqual(coldRead[0], items[0].content);
  assert.deepEqual(coldRead[200], items[199].content);
  assert.equal(batchSpyOnWarm.mock.callCount(), 1);
  assert.equal(singleSpyOnWarm.mock.callCount(), 0);
  // Returned buffers are isolated from cache.
  coldRead[0].fill(0xff);
  assert.deepEqual(await coldStore.read(metadata[0]), items[0].content);
});

test('LocalCasTransferSession batches small packed transfers and needsCopyBatch checks', async (t) => {
  const sourceAuthority = new kernel.RootAuthority(() => path.join(directory, 'source', 'runtime'));
  const targetAuthority = new kernel.RootAuthority(() => path.join(directory, 'target', 'runtime'));
  const sourceBinding = await kernel.initializeEmptyRuntimeRoot(sourceAuthority);
  const targetBinding = await kernel.initializeEmptyRuntimeRoot(targetAuthority);
  const sourceDb = await kernel.RuntimeDatabase.open(sourceAuthority);
  const targetDb = await kernel.RuntimeDatabase.open(targetAuthority);
  try {
    const sourceStore = kernel.ContentAddressedStore.forDatabase(sourceAuthority, sourceDb);
    const count = 24;
    const prepared = await sourceStore.prepareBatch(sourceDb, Array.from({ length: count }, (_, index) => ({
      content: Buffer.from(`transfer-small-${index}`),
      contentType: 'application/x-perf-transfer'
    })));
    await sourceDb.transaction(prepared.map(entry => entry.insert).filter(Boolean));
    const objects = prepared.map(entry => entry.metadata);

    const publishSpy = t.mock.method(targetDb.casAccess.packed, 'publishBatch');
    const inspectBatchSpy = t.mock.method(targetDb.casAccess.packed, 'inspectByteLengthBatch');

    const session = new LocalCasTransferSession(
      sourceBinding.paths.casRootPath,
      targetBinding.paths.casRootPath,
      {
        sourceAccess: sourceDb.casAccess,
        targetAccess: targetDb.casAccess
      }
    );
    try {
      const neededBefore = await session.needsCopyBatch(objects);
      assert.deepEqual(neededBefore, Array(count).fill(true));
      assert.equal(inspectBatchSpy.mock.callCount(), 1);

      for (const object of objects) {
        assert.equal(await session.transfer(object), 'copied');
      }
      // Buffered in memory until threshold or finish() — zero publishBatch calls so far for 24 small items.
      assert.equal(publishSpy.mock.callCount(), 0);
      // Duplicate digest while pending is reused without re-reading/re-buffering.
      assert.equal(await session.transfer(objects[0]), 'reused');
      assert.equal(await session.needsCopy(objects[0]), false);

      await session.finish();
      assert.equal(publishSpy.mock.callCount(), 1, 'all 24 small packed objects flush in one publishBatch');

      const neededAfter = await session.needsCopyBatch(objects);
      assert.deepEqual(neededAfter, Array(count).fill(false));
    } finally {
      await session.close();
    }

    // Verify target actually persisted every transferred object.
    const targetStore = kernel.ContentAddressedStore.forDatabase(targetAuthority, targetDb);
    const readBack = await targetStore.readMany(objects);
    for (let index = 0; index < count; index += 1) {
      assert.deepEqual(readBack[index], Buffer.from(`transfer-small-${index}`));
    }
  } finally {
    await sourceDb.close();
    await targetDb.close();
  }
});

test('durableWrite uses single open+write+fsync+close for async and sync atomic writes', async (t) => {
  const asyncTarget = path.join(directory, 'durable-async.json');
  const syncTarget = path.join(directory, 'durable-sync.json');

  const asyncOpenSpy = t.mock.method(fsp, 'open');
  const asyncWriteFileSpy = t.mock.method(fsp, 'writeFile');
  await writeFileAtomicDurable(asyncTarget, '{"ok":"async"}');
  assert.equal(await fsp.readFile(asyncTarget, 'utf8'), '{"ok":"async"}');
  assert.equal(asyncWriteFileSpy.mock.callCount(), 0, 'should write through the opened handle instead of fsp.writeFile');
  const tempOpensAsync = asyncOpenSpy.mock.calls.filter(call => String(call.arguments[0]).includes('durable-async.json'));
  assert.equal(tempOpensAsync.length, 1);
  assert.equal(tempOpensAsync[0].arguments[1], 'w');

  const syncOpenSpy = t.mock.method(fs, 'openSync');
  writeFileAtomicDurableSync(syncTarget, '{"ok":"sync"}');
  assert.equal(await fsp.readFile(syncTarget, 'utf8'), '{"ok":"sync"}');
  const tempOpensSync = syncOpenSpy.mock.calls.filter(call => String(call.arguments[0]).includes('durable-sync.json'));
  assert.equal(tempOpensSync.length, 1);
  assert.equal(tempOpensSync[0].arguments[1], 'w');
});

test('readMany batch failure does not poison concurrent callers reading intact objects', async () => {
  const validBytes = Buffer.from('intact-concurrent-object');
  const [validPrepared] = await store.prepareBatch(database, [
    { content: validBytes, contentType: 'application/x-perf-concurrent' }
  ]);
  await database.transaction([validPrepared.insert].filter(Boolean));
  const missingObj = {
    id: 'content_missing_sibling',
    content_type: 'application/x-perf-concurrent',
    sha256: 'f'.repeat(64),
    byte_length: 16n,
    storage_key: `sha256/ff/${'f'.repeat(64)}`,
    created_at: validPrepared.metadata.created_at
  };

  const coldStore = kernel.ContentAddressedStore.forDatabase(authority, database);
  const failingBatch = coldStore.readMany([validPrepared.metadata, missingObj]);
  const independentRead = coldStore.read(validPrepared.metadata);
  const independentOptional = coldStore.readOptionalMany([validPrepared.metadata]);

  await assert.rejects(failingBatch);
  assert.deepEqual(await independentRead, validBytes);
  assert.deepEqual(await independentOptional, [validBytes]);
});

test('PackedCasWorkerClient caps batch chunks well below global queue budget and enforces fencing on empty inputs', async (t) => {
  const smallBytes = Buffer.alloc(128, 0x77);
  const [prepared] = await store.prepareBatch(database, [
    { content: smallBytes, contentType: 'application/x-perf-chunk' }
  ]);
  await database.transaction([prepared.insert].filter(Boolean));

  const readManyInput = Array.from({ length: 300 }, () => prepared.metadata);
  const inspectManyInput = Array.from({ length: 1_200 }, () => prepared.metadata);

  const reqSpy = t.mock.method(database.casAccess.packed, 'request');
  const [readRes, inspectRes] = await Promise.all([
    database.casAccess.packed.readBytesBatch(readManyInput),
    database.casAccess.packed.inspectByteLengthBatch(inspectManyInput),
    database.casAccess.packed.readBytes(prepared.metadata)
  ]);
  assert.equal(readRes.length, 300);
  assert.deepEqual(readRes[299], smallBytes);
  assert.equal(inspectRes.length, 1_200);
  assert.equal(inspectRes[1_199], 128n);
  const readBatchCalls = reqSpy.mock.calls.filter(c => c.arguments[0]?.kind === 'readBytesBatch');
  const inspectBatchCalls = reqSpy.mock.calls.filter(c => c.arguments[0]?.kind === 'inspectByteLengthBatch');
  assert.equal(readBatchCalls.length, 2, '300 reads split into 256 + 44');
  assert.equal(inspectBatchCalls.length, 2, '1200 inspects split into 1024 + 176');

  // Empty inputs on closed/fenced worker client and closed PackedCasStore must still throw.
  const tempAuthority = new kernel.RootAuthority(() => path.join(directory, 'fence-check', 'runtime'));
  const tempBinding = await kernel.initializeEmptyRuntimeRoot(tempAuthority);
  const tempDb = await kernel.RuntimeDatabase.open(tempAuthority);
  const closedClient = tempDb.casAccess.packed;
  await tempDb.close();
  await assert.rejects(() => closedClient.readBytesBatch([]), /closed|closing/i);
  await assert.rejects(() => closedClient.inspectByteLengthBatch([]), /closed|closing/i);

  await new Promise((resolve, reject) => {
    const worker = new Worker(`
      const { parentPort, workerData } = require('node:worker_threads');
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const { PackedCasStore } = require(path.join(workerData.compiled, 'backend/reliableKernel/packedCasStore.js'));
      const store = new PackedCasStore(workerData.binding, { readOnly: true });
      store.close();
      const large = { sha256: 'a'.repeat(64), byte_length: 8193n, storage_key: 'sha256/aa/' + 'a'.repeat(64) };
      assert.throws(() => store.readBytes(large), /closed/i);
      assert.throws(() => store.readBytesBatch([]), /closed/i);
      assert.throws(() => store.readBytesBatch([large]), /closed/i);
      assert.throws(() => store.inspectByteLength(large), /closed/i);
      assert.throws(() => store.inspectByteLengthBatch([]), /closed/i);
      assert.throws(() => store.inspectByteLengthBatch([large]), /closed/i);
      parentPort.postMessage('ok');
    `, { eval: true, workerData: { compiled, binding: tempBinding } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', (code) => { if (code !== 0) reject(new Error(`Worker exited with ${code}`)); });
  });
});

test('LocalCasTransferSession retains buffered packed objects when publishBatch fails so finish retry publishes them', async (t) => {
  const sourceAuthority = new kernel.RootAuthority(() => path.join(directory, 'retry-src', 'runtime'));
  const targetAuthority = new kernel.RootAuthority(() => path.join(directory, 'retry-dst', 'runtime'));
  const sourceBinding = await kernel.initializeEmptyRuntimeRoot(sourceAuthority);
  const targetBinding = await kernel.initializeEmptyRuntimeRoot(targetAuthority);
  const sourceDb = await kernel.RuntimeDatabase.open(sourceAuthority);
  const targetDb = await kernel.RuntimeDatabase.open(targetAuthority);
  try {
    const sourceStore = kernel.ContentAddressedStore.forDatabase(sourceAuthority, sourceDb);
    const prepared = await sourceStore.prepareBatch(sourceDb, [
      { content: Buffer.from('retry-packed-0'), contentType: 'application/x-perf-retry' },
      { content: Buffer.from('retry-packed-1'), contentType: 'application/x-perf-retry' }
    ]);
    await sourceDb.transaction(prepared.map(entry => entry.insert).filter(Boolean));
    const objects = prepared.map(entry => entry.metadata);

    const origPublish = targetDb.casAccess.packed.publishBatch.bind(targetDb.casAccess.packed);
    let failedOnce = false;
    t.mock.method(targetDb.casAccess.packed, 'publishBatch', async (entries) => {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error('transient publish failure');
      }
      return origPublish(entries);
    });

    const session = new LocalCasTransferSession(
      sourceBinding.paths.casRootPath,
      targetBinding.paths.casRootPath,
      { sourceAccess: sourceDb.casAccess, targetAccess: targetDb.casAccess }
    );
    try {
      assert.equal(await session.transfer(objects[0]), 'copied');
      assert.equal(await session.transfer(objects[1]), 'copied');
      await assert.rejects(() => session.finish(), /transient publish failure/);
      // Retrying finish() must still publish the buffered objects instead of succeeding with an empty buffer.
      await session.finish();
    } finally {
      await session.close();
    }

    const targetStore = kernel.ContentAddressedStore.forDatabase(targetAuthority, targetDb);
    assert.deepEqual(await targetStore.readMany(objects), [
      Buffer.from('retry-packed-0'),
      Buffer.from('retry-packed-1')
    ]);
  } finally {
    await sourceDb.close();
    await targetDb.close();
  }
});
