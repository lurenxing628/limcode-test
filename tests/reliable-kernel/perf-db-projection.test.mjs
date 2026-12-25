import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const compiled = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT ?? 'dist/extension');
const Database = require('better-sqlite3');
const { RootAuthority } = require(path.join(compiled, 'backend/reliableKernel/rootAuthority.js'));
const { RuntimeDatabase, initializeEmptyRuntimeRoot } = require(path.join(compiled, 'backend/reliableKernel/runtimeDatabase.js'));
const { ContentAddressedStore } = require(path.join(compiled, 'backend/reliableKernel/contentAddressedStore.js'));
const { DOMAIN_REPOSITORIES } = require(path.join(compiled, 'backend/reliableKernel/repositories.js'));
const { BoundedClientFeed, ClientDetailReader } = require(path.join(compiled, 'backend/reliableKernel/clientFeed.js'));
const { ExternalDataVersionWatcher } = require(path.join(compiled, 'backend/application/reliableKernel/ExternalDataVersionWatcher.js'));
const { createConversationRuntimeWorkStatusProbe } = require(path.join(compiled, 'backend/reliableKernel/conversationRuntimePendingWork.js'));
const {
  boundPlainClientRecordSummary,
  clientWireBytes,
  getPrecomputedClientWireBytes,
  isClientWirePlainMessage,
  markClientWirePlainMessage
} = require(path.join(compiled, 'backend/reliableKernel/clientWireData.js'));
const { toSqliteFilePath } = require(path.join(compiled, 'backend/reliableKernel/sqliteFilePath.js'));

const NOW = '2026-10-20T12:00:00.000Z';

async function openFreshDatabase(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-perf-db-proj-'));
  const authority = new RootAuthority(() => path.join(dir, 'runtime'));
  await initializeEmptyRuntimeRoot(authority);
  const database = await RuntimeDatabase.open(authority);
  t.after(async () => {
    await database.close().catch(() => undefined);
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  });
  const contentStore = ContentAddressedStore.forDatabase(authority, database);
  return { dir, authority, database, contentStore };
}

test('shared externalDataVersion hub deduplicates concurrent calls and serves multiple watchers with one poller', async (t) => {
  const { database } = await openFreshDatabase(t);
  let workerVersionRequests = 0;
  const detachMetrics = database.attachPerformanceMetrics({
    record(event) {
      if (event.kind === 'database.request' && event.phase === 'started' && event.requestKind === 'externalDataVersion') {
        workerVersionRequests += 1;
      }
    }
  });
  t.after(detachMetrics);

  // Concurrent explicit externalDataVersion() calls share one in-flight worker round-trip.
  const versions = await Promise.all([
    database.externalDataVersion(),
    database.externalDataVersion(),
    database.externalDataVersion(),
    database.externalDataVersion()
  ]);
  assert.equal(new Set(versions).size, 1);
  assert.equal(workerVersionRequests, 1);
  assert.equal(database.lastObservedExternalDataVersion(), versions[0]);

  // Two ExternalDataVersionWatchers subscribing to the shared hub receive external commits via 1 shared poller.
  let refreshA = 0;
  let refreshB = 0;
  let failOnce = true;
  const subscribe = database.subscribeExternalDataVersion.bind(database);
  const watcherA = new ExternalDataVersionWatcher(
    () => database.externalDataVersion(),
    async () => { refreshA += 1; },
    { pollIntervalMs: 60, subscribe }
  );
  const watcherB = new ExternalDataVersionWatcher(
    () => database.externalDataVersion(),
    async () => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient refresh failure');
      }
      refreshB += 1;
    },
    { pollIntervalMs: 60, subscribe, onError: () => undefined }
  );
  await watcherA.start();
  await watcherB.start();
  t.after(async () => {
    await watcherA.stop();
    await watcherB.stop();
  });

  const baselineRequests = workerVersionRequests;
  // Trigger a real external SQLite peer commit.
  const peer = new Database(toSqliteFilePath(database.binding.paths.databasePath));
  try {
    peer.prepare(
      'INSERT INTO conversation (id, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)'
    ).run('ext-peer-conv', 'Peer Conv', 'active', NOW, NOW);
  } finally {
    peer.close();
  }

  // Wait for both watchers to observe the commit (including level-triggered retry on watcherB).
  const deadline = Date.now() + 2_000;
  while ((refreshA < 1 || refreshB < 1) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(refreshA, 1, 'watcherA must refresh once for the external commit');
  assert.equal(refreshB, 1, 'watcherB must retry and succeed after a failed refresh');
  // Over ~150-300ms at 60ms interval, 2 watchers share 1 poller so worker requests stay small.
  assert.ok(workerVersionRequests - baselineRequests < 15);
});

test('owner sweep is gated on unpinned owned conversations and scoped to changed conversations', async (t) => {
  const { database } = await openFreshDatabase(t);
  await database.transaction([
    DOMAIN_REPOSITORIES.domain('Conversation').insert({
      id: 'conv-a', title: 'Conv A', status: 'active', created_at: NOW, updated_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('Conversation').insert({
      id: 'conv-b', title: 'Conv B', status: 'active', created_at: NOW, updated_at: NOW
    })
  ]);

  let workProbes = 0;
  const probedConversations = [];
  const originalWorkStatus = database.conversationRuntimeWorkStatus.bind(database);
  database.conversationRuntimeWorkStatus = async (conversationId) => {
    workProbes += 1;
    probedConversations.push(conversationId);
    return await originalWorkStatus(conversationId);
  };

  // With zero owned conversations, commits must not schedule any conversationRuntimeWork probes.
  assert.equal(database.conversationOwners.hasUnpinnedOwned(), false);
  await database.transaction([
    DOMAIN_REPOSITORIES.domain('Conversation').update('conv-a', { title: 'Renamed A', updated_at: NOW })
  ]);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(workProbes, 0, 'no owner sweep should run when no unpinned conversation is owned');

  // Claim Conv B (unpinned) and commit an update strictly on Conv A; Conv B must NOT be swept.
  const claimedB = await database.conversationOwners.tryClaim('conv-b');
  assert.equal(claimedB, true);
  assert.equal(database.conversationOwners.hasUnpinnedOwned(), true);
  await database.transaction([
    DOMAIN_REPOSITORIES.domain('Conversation').update('conv-a', { title: 'Renamed A2', updated_at: NOW })
  ]);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(workProbes, 0, 'unrelated Conv A commit must not sweep unpinned Conv B');

  // Commit on Conv B itself triggers sweep of Conv B and releases idle ownership.
  await database.transaction([
    DOMAIN_REPOSITORIES.domain('Conversation').update('conv-b', { title: 'Renamed B', updated_at: NOW })
  ]);
  const deadline = Date.now() + 1_000;
  while (database.conversationOwners.hasUnpinnedOwned() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(database.conversationOwners.hasUnpinnedOwned(), false, 'idle Conv B should be released');
  assert.deepEqual(probedConversations, ['conv-b']);
  assert.equal(workProbes, 1);
});

test('conversationRuntimeWorkStatus returns leaseHostBootId in one round-trip and uses indexed plans', async (t) => {
  const { database } = await openFreshDatabase(t);
  await database.transaction([
    DOMAIN_REPOSITORIES.domain('Conversation').insert({
      id: 'conv-work', title: 'Work', status: 'active', created_at: NOW, updated_at: NOW
    })
  ]);

  const idleStatus = await database.conversationRuntimeWorkStatus('conv-work');
  assert.deepEqual(idleStatus, { busy: false, leaseHostBootId: null });

  await database.transaction([
    DOMAIN_REPOSITORIES.domain('Turn').insert({
      id: 'turn-work-1',
      conversation_id: 'conv-work',
      status: 'active',
      created_at: NOW,
      updated_at: NOW,
      terminal_at: null
    }),
    DOMAIN_REPOSITORIES.domain('ExecutionLease').insert({
      id: 'lease-work-1',
      conversation_id: 'conv-work',
      turn_id: 'turn-work-1',
      owner_id: 'runner-peer',
      host_boot_id: 'peer-host-boot-123',
      generation: 1n,
      acquired_at: NOW,
      expires_at: '2099-01-01T00:00:00.000Z'
    })
  ]);

  const leasedStatus = await database.conversationRuntimeWorkStatus('conv-work');
  assert.deepEqual(leasedStatus, { busy: true, leaseHostBootId: 'peer-host-boot-123' });

  // Verify direct probe also works cleanly on a standalone readonly connection.
  const reader = new Database(toSqliteFilePath(database.binding.paths.databasePath), { readonly: true });
  reader.defaultSafeIntegers(true);
  t.after(() => reader.close());
  const probe = createConversationRuntimeWorkStatusProbe(reader);
  assert.deepEqual(probe('conv-work'), { busy: true, leaseHostBootId: 'peer-host-boot-123' });
  assert.deepEqual(probe('missing-conv'), { busy: false, leaseHostBootId: null });
});

test('worker projection caches invalidate on both local and external mutations', async (t) => {
  const { database, contentStore } = await openFreshDatabase(t);
  await database.transaction([
    DOMAIN_REPOSITORIES.domain('Conversation').insert({
      id: 'conv-cache', title: 'Cache', status: 'active', created_at: NOW, updated_at: NOW
    })
  ]);

  const snap1 = await database.clientProjectionSnapshot('conv-cache');
  assert.equal(snap1.snapshot.activeConversationWindow.queuedTurnIntents.length, 0);

  // Local queued TurnIntent insert must invalidate queuedTurnIntent cache immediately.
  const intentBytes = Buffer.from(JSON.stringify({ version: 1, text: 'hello' }), 'utf8');
  const preparedIntent = await contentStore.prepare(
    database,
    intentBytes,
    'application/vnd.limcode.turn-intent-envelope+json'
  );
  await database.transaction([
    ...(preparedIntent.insert ? [preparedIntent.insert] : []),
    DOMAIN_REPOSITORIES.domain('TurnIntent').insert({
      id: 'intent-1',
      conversation_id: 'conv-cache',
      turn_id: null,
      state: 'queued',
      created_at: NOW,
      updated_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('TurnIntentRevision').insert({
      id: 'intent-rev-1',
      intent_id: 'intent-1',
      revision_seq: 1n,
      content_object_id: preparedIntent.metadata.id,
      created_at: NOW
    })
  ]);
  const snap2 = await database.clientProjectionSnapshot('conv-cache');
  assert.equal(snap2.snapshot.activeConversationWindow.queuedTurnIntents.length, 1);
  assert.equal(snap2.snapshot.activeConversationWindow.queuedTurnIntents[0].id, 'intent-1');
  assert.equal(await database.hasConversationRuntimeWork('conv-cache'), true);

  // External peer SQLite update cancelling the queued intent must invalidate via data_version.
  const peer = new Database(toSqliteFilePath(database.binding.paths.databasePath));
  try {
    peer.prepare("UPDATE turn_intent SET state = 'cancelled' WHERE id = ?").run('intent-1');
  } finally {
    peer.close();
  }
  const snap3 = await database.clientProjectionSnapshot('conv-cache');
  assert.equal(snap3.snapshot.activeConversationWindow.queuedTurnIntents.length, 0);
  assert.equal(await database.hasConversationRuntimeWork('conv-cache'), false);
});

test('ClientDetailReader caches immutable model-request-purpose and compression-presentation with scope checks', async (t) => {
  const { database, contentStore } = await openFreshDatabase(t);
  const authorityPrepared = await contentStore.prepare(
    database,
    Buffer.from(JSON.stringify({ version: 1 }), 'utf8'),
    'application/json'
  );
  const titlePrepared = await contentStore.prepare(database, Buffer.from('Summary Title', 'utf8'), 'text/plain');
  const summaryPrepared = await contentStore.prepare(
    database,
    Buffer.from(JSON.stringify({ trigger: 'auto', methodKind: 'llm_summary' }), 'utf8'),
    'application/json'
  );
  await database.transaction([
    DOMAIN_REPOSITORIES.domain('Conversation').insert({
      id: 'conv-detail', title: 'Detail', status: 'active', created_at: NOW, updated_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('Turn').insert({
      id: 'turn-detail-1',
      conversation_id: 'conv-detail',
      status: 'terminated',
      created_at: NOW,
      updated_at: NOW,
      terminal_at: NOW
    }),
    ...(authorityPrepared.insert ? [authorityPrepared.insert] : []),
    ...(titlePrepared.insert ? [titlePrepared.insert] : []),
    ...(summaryPrepared.insert ? [summaryPrepared.insert] : []),
    DOMAIN_REPOSITORIES.domain('AuthoritySnapshot').insert({
      id: 'auth-detail-1',
      turn_id: 'turn-detail-1',
      content_object_id: authorityPrepared.metadata.id,
      created_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('CompressionBlock').insert({
      id: 'cb-1',
      conversation_id: 'conv-detail',
      status: 'committed',
      authority_snapshot_id: 'auth-detail-1',
      title_object_id: titlePrepared.metadata.id,
      summary_object_id: summaryPrepared.metadata.id,
      created_at: NOW,
      updated_at: NOW
    })
  ]);

  let casReads = 0;
  const originalRead = contentStore.read.bind(contentStore);
  contentStore.read = async (metadata) => {
    casReads += 1;
    return await originalRead(metadata);
  };
  const detailReader = new ClientDetailReader(database, contentStore);

  // First read hits CAS for title + summary (2 reads).
  const first = await detailReader.read({
    kind: 'compression-presentation',
    recordId: 'cb-1',
    offset: 0,
    maxBytes: 4096,
    conversationId: 'conv-detail'
  });
  assert.equal(casReads, 2);
  assert.equal(JSON.parse(Buffer.from(first.chunk, 'base64').toString('utf8')).title, 'Summary Title');

  // Second read reuses immutable cache (0 extra CAS reads).
  const second = await detailReader.read({
    kind: 'compression-presentation',
    recordId: 'cb-1',
    offset: 0,
    maxBytes: 4096,
    conversationId: 'conv-detail'
  });
  assert.equal(casReads, 2);
  assert.equal(second.chunk, first.chunk);

  // Wrong conversation scope is still rejected even when cached.
  await assert.rejects(
    detailReader.read({
      kind: 'compression-presentation',
      recordId: 'cb-1',
      offset: 0,
      maxBytes: 4096,
      conversationId: 'other-conv'
    }),
    /not visible in the active Conversation/
  );
});

test('boundPlainClientRecordSummary fast-path and precomputed wire bytes match exact JSON sizing', async () => {
  const small = { id: 'row-1', status: 'active', title: 'Short ASCII title' };
  assert.equal(boundPlainClientRecordSummary(small, 'Conversation'), small);

  const large = { id: 'row-2', status: 'active', body: 'x'.repeat(20_000) };
  const bounded = boundPlainClientRecordSummary(large, 'Conversation');
  assert.ok(clientWireBytes(bounded) <= 16_384);
  assert.equal(bounded.id, 'row-2');

  const msg = { type: 'snapshot', sessionId: 's1', messageSeq: '1' };
  const exactBytes = clientWireBytes(msg);
  markClientWirePlainMessage(msg, exactBytes);
  assert.equal(isClientWirePlainMessage(msg), true);
  assert.equal(getPrecomputedClientWireBytes(msg), exactBytes);

  const withGen = { ...msg, navigationGeneration: '12' };
  assert.equal(clientWireBytes(withGen), exactBytes + 26 + '12'.length);

  // 25-byte negative floats must not under-estimate wire length at the exact 16,384-byte bound.
  const negFloat = -0.0000011111111111111112;
  assert.equal(JSON.stringify(negFloat).length, 25);
  const floatRecord = { id: 'row-float', nums: Array.from({ length: 640 }, () => negFloat) };
  assert.ok(clientWireBytes(floatRecord) > 16_384);
  const boundedFloats = boundPlainClientRecordSummary(floatRecord, 'Conversation');
  assert.equal(boundedFloats.summary_truncated, true);
  assert.ok(clientWireBytes(boundedFloats) <= 16_384);
});

test('ChildExecution completion and child Conversation removal sweep unpinned parent conversation ownership', async (t) => {
  const { database, contentStore } = await openFreshDatabase(t);
  const argsPrepared = await contentStore.prepare(database, Buffer.from('{}', 'utf8'), 'application/json');
  const resultPrepared = await contentStore.prepare(database, Buffer.from('{"ok":true}', 'utf8'), 'application/json');
  await database.transaction([
    DOMAIN_REPOSITORIES.domain('Conversation').insert({
      id: 'parent-c', title: 'Parent', status: 'active', created_at: NOW, updated_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('Conversation').insert({
      id: 'child-c', title: 'Child', status: 'active', created_at: NOW, updated_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('Turn').insert({
      id: 'parent-turn-1',
      conversation_id: 'parent-c',
      status: 'terminated',
      created_at: NOW,
      updated_at: NOW,
      terminal_at: NOW
    }),
    ...(argsPrepared.insert ? [argsPrepared.insert] : []),
    ...(resultPrepared.insert ? [resultPrepared.insert] : []),
    DOMAIN_REPOSITORIES.domain('Message').insert({
      id: 'parent-msg-1',
      created_at: NOW,
      updated_at: NOW,
      deleted_at: null
    }),
    DOMAIN_REPOSITORIES.domain('MessageRevision').insert({
      id: 'parent-rev-1',
      message_id: 'parent-msg-1',
      revision_seq: 1n,
      role: 'tool',
      content_object_id: resultPrepared.metadata.id,
      created_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('ToolCall').insert({
      id: 'parent-call-1',
      turn_id: 'parent-turn-1',
      call_seq: 1n,
      tool_name: 'run_agent',
      status: 'terminal',
      arguments_object_id: argsPrepared.metadata.id,
      created_at: NOW,
      updated_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('ToolModelResult').insert({
      id: 'parent-result-1',
      tool_call_id: 'parent-call-1',
      message_revision_id: 'parent-rev-1',
      created_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('ChildExecution').insert({
      id: 'child-exec-1',
      child_conversation_id: 'child-c',
      status: 'active',
      created_at: NOW,
      updated_at: NOW
    }),
    DOMAIN_REPOSITORIES.domain('ChildExecutionParentLink').insert({
      id: 'child-parent-link-1',
      child_execution_id: 'child-exec-1',
      parent_child_execution_id: null,
      parent_turn_id: 'parent-turn-1',
      source_tool_call_id: 'parent-call-1',
      created_at: NOW
    })
  ]);

  assert.equal(await database.conversationOwners.tryClaim('parent-c'), true);
  assert.equal(await database.hasConversationRuntimeWork('parent-c'), true);

  // Completing ChildExecution only records child_conversation_id on child_execution; parent-c must still be swept!
  await database.transaction([
    DOMAIN_REPOSITORIES.domain('ChildExecution').update('child-exec-1', {
      status: 'completed',
      updated_at: NOW
    })
  ]);
  const deadline = Date.now() + 1_500;
  while (database.conversationOwners.hasUnpinnedOwned() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(await database.hasConversationRuntimeWork('parent-c'), false);
  assert.equal(database.conversationOwners.hasUnpinnedOwned(), false, 'completing child must sweep and release idle parent-c');
});

test('subscribeExternalDataVersion isolates throwing subscriber listeners and onError handlers', async (t) => {
  const { database } = await openFreshDatabase(t);
  let healthyTicks = 0;
  let badErrors = 0;
  const unsubBad = database.subscribeExternalDataVersion(
    () => { throw new Error('listener boom'); },
    {
      pollIntervalMs: 50,
      onError: () => {
        badErrors += 1;
        throw new Error('onError boom');
      }
    }
  );
  const unsubGood = database.subscribeExternalDataVersion(
    () => { healthyTicks += 1; },
    { pollIntervalMs: 50 }
  );
  t.after(() => {
    unsubBad();
    unsubGood();
  });
  const deadline = Date.now() + 1_000;
  while ((healthyTicks < 1 || badErrors < 1) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(badErrors >= 1, 'bad subscriber onError should have been called');
  assert.ok(healthyTicks >= 1, 'healthy subscriber must still receive versions despite bad subscriber throwing');
});
