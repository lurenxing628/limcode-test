import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { openStopFixture, load, repo } from './stop-control-fixture.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const { ChildOwnedProcessCleanupControlPlane } = load('backend/reliableKernel/childOwnedProcessCleanup.js');
const { ProcessCompletionDeliveryControlPlane } = load('backend/reliableKernel/processCompletionDelivery.js');
const { toSqliteFilePath } = load('backend/reliableKernel/sqliteFilePath.js');

const NOW = '2026-10-20T12:00:00.000Z';

async function openFixture(t) {
  const f = await openStopFixture();
  t.after(async () => {
    await f.close().catch(() => undefined);
  });
  return f;
}

function attachIpcCounter(database) {
  const byKind = new Map();
  const detach = database.attachPerformanceMetrics({
    record(event) {
      if (event.kind === 'database.request' && event.phase === 'started') {
        byKind.set(event.requestKind, (byKind.get(event.requestKind) ?? 0) + 1);
      }
    }
  });
  return {
    byKind,
    reset() { byKind.clear(); },
    detach
  };
}

test('PhaseD & PhaseF recovery scanners batch clean scans with zero snapshotAll IPCs', async (t) => {
  const f = await openFixture(t);
  const counter = attachIpcCounter(f.app.database);
  t.after(counter.detach);

  counter.reset();
  const phaseD = await f.app.phaseDRecovery.runAll();
  assert.equal(phaseD.length, 2);
  assert.equal(counter.byKind.get('snapshotAll') ?? 0, 0, 'PhaseD runAll should use batched snapshot, not snapshotAll');
  assert.ok((counter.byKind.get('snapshot') ?? 0) <= 2, `Expected <=2 snapshots in clean PhaseD runAll, got ${counter.byKind.get('snapshot')}`);
  assert.equal(counter.byKind.get('effectReceiptReconciliationCandidates') ?? 0, 1, 'Clean PhaseD runAll should skip redundant second receipt scan');

  counter.reset();
  const phaseF = await f.app.runtime.recovery.runAll();
  assert.equal(phaseF.length, 4);
  assert.equal(counter.byKind.get('snapshotAll') ?? 0, 0, 'PhaseF runAll should use batched snapshot, not snapshotAll');
  assert.equal(counter.byKind.get('snapshot') ?? 0, 1, 'Clean PhaseF runAll should consolidate all 7 candidate reads into 1 snapshot IPC');
});

test('ConversationDeletionControlPlane batches multi-child subtree inspect & delete with zero snapshotAll IPCs', async (t) => {
  const f = await openFixture(t);
  const rootConvId = 'conv_root_batch';
  const childConvIds = ['conv_child_1', 'conv_child_2', 'conv_child_3', 'conv_child_4'];
  const childExecIds = ['child_exec_1', 'child_exec_2', 'child_exec_3', 'child_exec_4'];

  await f.app.database.transaction([
    repo('Conversation').insert({
      id: rootConvId, title: 'Root', status: 'active', created_at: NOW, updated_at: NOW
    }),
    ...childConvIds.flatMap((cid, idx) => [
      repo('Conversation').insert({
        id: cid, title: `Child ${idx + 1}`, status: 'active', created_at: NOW, updated_at: NOW
      }),
      repo('ConversationOriginLink').insert({
        id: `origin_${idx + 1}`,
        conversation_id: cid,
        source_conversation_id: rootConvId,
        source_turn_id: null,
        source_tool_call_id: null,
        source_message_revision_id: null,
        created_at: NOW
      }),
      repo('ChildExecution').insert({
        id: childExecIds[idx],
        child_conversation_id: cid,
        status: 'closed',
        created_at: NOW,
        updated_at: NOW
      }),
      repo('AnswerBridge').insert({
        id: `bridge_${idx + 1}`,
        child_execution_id: childExecIds[idx],
        current_submission_id: null,
        status: 'closed',
        created_at: NOW,
        updated_at: NOW
      })
    ])
  ]);

  const counter = attachIpcCounter(f.app.database);
  t.after(counter.detach);

  counter.reset();
  const inventory = await f.app.conversationDeletion.inspect(rootConvId);
  assert.ok(inventory);
  assert.equal(inventory.conversationIds.length, 5);
  assert.equal(inventory.work.length, 0);
  assert.equal(counter.byKind.get('snapshotAll') ?? 0, 0, 'inspect() on 5-conv subtree must not issue snapshotAll IPCs');
  assert.ok((counter.byKind.get('snapshot') ?? 0) <= 5, `Expected <=5 snapshot IPCs for 5-conv inspect(), got ${counter.byKind.get('snapshot')}`);
  assert.equal(counter.byKind.get('childContinuationWaitFacts') ?? 0, 0, 'inspect() must short-circuit childContinuationWaitFacts when no waiting_answer ops exist');

  counter.reset();
  const deleted = await f.app.conversationDeletion.delete(rootConvId);
  assert.ok(deleted);
  assert.equal(deleted.deletedConversationIds.length, 5);
  assert.equal(deleted.deletedConversationIds[4], rootConvId);
  assert.equal(await f.app.conversationDeletion.inspect(rootConvId), null);
});

test('prepareTerminalDeliverySteps scopes runtime_delivery lookup & assertExactIds by target_conversation_id (indexed, 0 FULL_SCAN)', async (t) => {
  const f = await openFixture(t);
  const convId = 'conv_delivery_idx';
  const turnId = 'turn_delivery_idx';

  await f.app.database.transaction([
    repo('Conversation').insert({
      id: convId, title: 'Delivery Index', status: 'active', created_at: NOW, updated_at: NOW
    }),
    repo('Turn').insert({
      id: turnId, conversation_id: convId, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null
    })
  ]);

  const counter = attachIpcCounter(f.app.database);
  t.after(counter.detach);

  // Warm cache via prepareNextTurnDeliverySteps (also verifies 0 snapshotAll on next_turn check).
  counter.reset();
  const nextSteps = await f.app.runtime.deliveries.prepareNextTurnDeliverySteps(convId, turnId, NOW);
  assert.deepEqual(nextSteps, []);
  assert.equal(counter.byKind.get('snapshotAll') ?? 0, 0);

  // prepareTerminalDeliverySteps reuses cached turn->conversation mapping (1 snapshot IPC, 0 Turn.get)
  // and emits assertExactIds including target_conversation_id.
  counter.reset();
  const terminalSteps = await f.app.runtime.deliveries.prepareTerminalDeliverySteps(turnId, NOW);
  assert.equal(counter.byKind.get('snapshotAll') ?? 0, 0);
  assert.equal(counter.byKind.get('snapshot') ?? 0, 1);
  assert.equal(terminalSteps.length, 1);
  assert.equal(terminalSteps[0].kind, 'assertExactIds');
  assert.equal(terminalSteps[0].domain, 'RuntimeDelivery');
  assert.deepEqual(terminalSteps[0].where, {
    target_conversation_id: convId,
    target_turn_id: turnId,
    phase: 'current_turn',
    state: 'pending'
  });

  // Verify SQLite query planner uses ix_runtime_delivery_03 / ix_runtime_delivery_04 (SEARCH, never SCAN).
  const rawDb = new Database(toSqliteFilePath(f.app.database.binding.paths.databasePath), { readonly: true });
  try {
    const planRows = rawDb.prepare(
      'EXPLAIN QUERY PLAN SELECT * FROM "runtime_delivery" WHERE "target_conversation_id" = ? AND "target_turn_id" = ? AND "phase" = ? AND "state" = ? ORDER BY "id" ASC LIMIT 1000'
    ).all(convId, turnId, 'current_turn', 'pending');
    const detail = planRows.map((row) => String(row.detail)).join(' | ');
    assert.match(detail, /SEARCH runtime_delivery USING INDEX ix_runtime_delivery_0[34]/, `Expected indexed lookup, got: ${detail}`);
    assert.doesNotMatch(detail, /\bSCAN runtime_delivery\b/, `Must not full-scan runtime_delivery: ${detail}`);
  } finally {
    rawDb.close();
  }
});

test('external-version pollers subscribe to shared RuntimeDatabase.subscribeExternalDataVersion hub and unsubscribe on dispose', async (t) => {
  const f = await openFixture(t);
  let subscribeCalls = 0;
  let activeSubscriptions = 0;
  const origSubscribe = f.app.database.subscribeExternalDataVersion.bind(f.app.database);
  f.app.database.subscribeExternalDataVersion = (listener, options) => {
    subscribeCalls += 1;
    activeSubscriptions += 1;
    const unsub = origSubscribe(listener, options);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeSubscriptions -= 1;
      unsub();
    };
  };

  const cleanup = new ChildOwnedProcessCleanupControlPlane(f.app.database, f.app.processes);
  const completion = new ProcessCompletionDeliveryControlPlane(
    f.app.database,
    f.app.contentStore,
    f.app.processes,
    f.app.runtime.deliveries,
    { scanIntervalMs: 500 }
  );
  await cleanup.start();
  await completion.start();

  assert.equal(subscribeCalls, 2, 'Both ChildOwnedProcessCleanup and ProcessCompletionDelivery should subscribe to shared hub');
  assert.equal(activeSubscriptions, 2);

  // Verify clean scanOnce batches all 6 outbox reads into 1 snapshot IPC (0 snapshotAll).
  const counter = attachIpcCounter(f.app.database);
  t.after(counter.detach);
  counter.reset();
  await completion.scanNow();
  assert.equal(counter.byKind.get('snapshotAll') ?? 0, 0);
  assert.equal(counter.byKind.get('snapshot') ?? 0, 1);

  await cleanup.dispose();
  await completion.dispose();
  assert.equal(activeSubscriptions, 0, 'Both control planes must unsubscribe on dispose');
});

test('prepareNextTurnDeliverySteps handles mixed intentLink + collaboration_message deliveries without batch2 misalignment', async (t) => {
  const f = await openFixture(t);
  const { preparedContentObjectSteps } = load('backend/reliableKernel/contentObjectTransaction.js');
  const targetConvId = 'conv_mixed_target';
  const senderConvId = 'conv_mixed_sender';
  const nextTurnId = 'turn_mixed_next';
  const earlierAt = '2026-10-20T12:00:00.000Z';
  const laterAt = '2026-10-20T12:00:01.000Z';

  const payloadA = await f.app.contentStore.prepare(f.app.database, JSON.stringify({ processId: 'proc_1' }), 'application/vnd.limcode.process-completion+json');
  const payloadB = await f.app.contentStore.prepare(f.app.database, 'hello from peer', 'text/vnd.limcode.collaboration-message');
  const intentPayload = await f.app.contentStore.prepare(f.app.database, JSON.stringify({ version: 1, kind: 'runtime_continuation', sourceTurnId: null }), 'application/vnd.limcode.turn-intent+json');

  await f.app.database.transaction([
    ...preparedContentObjectSteps([payloadA, payloadB, intentPayload], 'mixed_delivery_test'),
    repo('Conversation').insert({ id: targetConvId, title: 'Target', status: 'active', created_at: earlierAt, updated_at: earlierAt }),
    repo('Conversation').insert({ id: senderConvId, title: 'Sender', status: 'active', created_at: earlierAt, updated_at: earlierAt }),
    // Delivery 0 (earlier): process_receipt delivery with a queued continuation TurnIntent + RuntimeDeliveryIntentLink.
    repo('RuntimeInboxItem').insert({
      id: 'inbox_mixed_0',
      dedupe_key: 'mixed:proc:0',
      source_kind: 'process_receipt',
      source_id: 'receipt_mixed_0',
      state: 'routed',
      created_at: earlierAt,
      updated_at: earlierAt
    }),
    repo('RuntimeInboxPayloadLink').insert({
      id: 'inbox_payload_mixed_0',
      inbox_item_id: 'inbox_mixed_0',
      content_object_id: payloadA.metadata.id,
      created_at: earlierAt
    }),
    repo('RuntimeDelivery').insert({
      id: 'delivery_mixed_0',
      inbox_item_id: 'inbox_mixed_0',
      target_conversation_id: targetConvId,
      target_turn_id: null,
      phase: 'next_turn',
      attempt_seq: 1n,
      retry_of_delivery_id: null,
      state: 'pending',
      failure_reason: null,
      created_at: earlierAt,
      updated_at: earlierAt
    }),
    repo('TurnIntent').insert({
      id: 'intent_mixed_0',
      conversation_id: targetConvId,
      turn_id: null,
      state: 'queued',
      created_at: earlierAt,
      updated_at: earlierAt
    }),
    repo('TurnIntentRevision').insert({
      id: 'intent_rev_mixed_0',
      intent_id: 'intent_mixed_0',
      revision_seq: 1n,
      content_object_id: intentPayload.metadata.id,
      created_at: earlierAt
    }),
    repo('RuntimeDeliveryIntentLink').insert({
      id: 'delivery_intent_link_mixed_0',
      delivery_id: 'delivery_mixed_0',
      turn_intent_id: 'intent_mixed_0',
      created_at: earlierAt
    }),
    // Delivery 1 (later): collaboration_message delivery (follows index 0's intentLink in batch2).
    repo('CollaborationMessage').insert({
      id: 'collab_msg_mixed_1',
      dedupe_key: 'collab:mixed:1',
      mode: 'message',
      message_seq: 1n,
      created_at: laterAt
    }),
    repo('CollaborationMessageSourceLink').insert({
      id: 'collab_src_mixed_1',
      message_id: 'collab_msg_mixed_1',
      source_kind: 'tool',
      source_key: 'collab-src-mixed-1',
      conversation_id: senderConvId,
      turn_id: null,
      tool_call_id: null,
      board_post_id: null,
      created_at: laterAt
    }),
    repo('RuntimeInboxItem').insert({
      id: 'inbox_mixed_1',
      dedupe_key: 'mixed:collab:1',
      source_kind: 'collaboration_message',
      source_id: 'collab_msg_mixed_1',
      state: 'routed',
      created_at: laterAt,
      updated_at: laterAt
    }),
    repo('RuntimeInboxPayloadLink').insert({
      id: 'inbox_payload_mixed_1',
      inbox_item_id: 'inbox_mixed_1',
      content_object_id: payloadB.metadata.id,
      created_at: laterAt
    }),
    repo('CollaborationMessageTargetLink').insert({
      id: 'collab_tgt_mixed_1',
      message_id: 'collab_msg_mixed_1',
      conversation_id: targetConvId,
      inbox_item_id: 'inbox_mixed_1',
      anchor_turn_id: null,
      created_at: laterAt
    }),
    repo('CollaborationMessagePayloadLink').insert({
      id: 'collab_pay_mixed_1',
      message_id: 'collab_msg_mixed_1',
      content_object_id: payloadB.metadata.id,
      created_at: laterAt
    }),
    repo('RuntimeDelivery').insert({
      id: 'delivery_mixed_1',
      inbox_item_id: 'inbox_mixed_1',
      target_conversation_id: targetConvId,
      target_turn_id: null,
      phase: 'next_turn',
      attempt_seq: 1n,
      retry_of_delivery_id: null,
      state: 'pending',
      failure_reason: null,
      created_at: laterAt,
      updated_at: laterAt
    })
  ]);

  const steps = await f.app.runtime.deliveries.prepareNextTurnDeliverySteps(targetConvId, nextTurnId, laterAt, null);
  const injectedDeliveryIds = steps
    .filter((step) => step.kind === 'update' && step.domain === 'RuntimeDelivery' && step.patch.state === 'consumed')
    .map((step) => step.id);
  assert.deepEqual(injectedDeliveryIds, ['delivery_mixed_0', 'delivery_mixed_1']);
  const cancelledIntentStep = steps.find(
    (step) => step.kind === 'update' && step.domain === 'TurnIntent' && step.id === 'intent_mixed_0'
  );
  assert.ok(cancelledIntentStep, 'Expected superseded continuation TurnIntent to be cancelled');
  assert.equal(cancelledIntentStep.patch.state, 'cancelled');
});
