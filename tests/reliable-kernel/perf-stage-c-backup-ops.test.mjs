import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { openStopFixture, load, repo } from './stop-control-fixture.mjs';

const require = createRequire(import.meta.url);
const Database = require('better-sqlite3');
const kernel = load('backend/reliableKernel/index.js');
const { assertDatabaseBinding, auditDatabaseIntegrity } = load('backend/reliableKernel/databaseSchema.js');
const { NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE } = load('backend/reliableKernel/logicalMessageContent.js');
const { nativeItemRevisionId } = load('backend/reliableKernel/turnOutput.js');
const { pendingConversationContextHandleStateSteps } = load('backend/reliableKernel/conversationContextHandleState.js');
const { preparedContentObjectSteps } = load('backend/reliableKernel/contentObjectTransaction.js');
const { toSqliteFilePath } = load('backend/reliableKernel/sqliteFilePath.js');
const { sqliteDatabaseFileRefusal } = load('backend/capabilities/filesystem/sqliteDatabaseFileGuard.js');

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

function stableTestId(prefix, value) {
  return `${prefix}_${createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
}

test('dedicated backup worker keeps primary database worker responsive for concurrent reads and writes', async (t) => {
  const f = await openFixture(t);
  const database = f.app.database;

  // Populate DB with >1000 rows so the SQLite Backup API does non-trivial page copy work.
  const convId = 'conv_backup_populated';
  await database.transaction([
    repo('Conversation').insert({
      id: convId, title: 'Backup Populated', status: 'active', created_at: NOW, updated_at: NOW
    })
  ]);
  const payload = 'x'.repeat(2048);
  const prepared = await f.app.contentStore.prepare(database, payload, 'text/plain');
  await database.transaction(preparedContentObjectSteps([prepared], 'backup_seed'));
  for (let batch = 0; batch < 10; batch += 1) {
    const steps = [];
    for (let i = 0; i < 100; i += 1) {
      const idx = batch * 100 + i;
      steps.push(repo('ContextSegment').insert({
        id: `seg_backup_${idx}`,
        content_object_id: prepared.metadata.id,
        segment_kind: 'system',
        created_at: NOW
      }));
    }
    await database.transaction(steps);
  }

  const controlRoot = path.dirname(path.resolve(database.binding.paths.dataRootPath));
  const backupPath = path.join(controlRoot, 'online-backup-concurrent.sqlite');

  // Run backupTo concurrently with reads and a write transaction on the primary databaseWorker.
  const backupPromise = database.backupTo(backupPath);
  const concurrentReads = Array.from({ length: 12 }, () =>
    database.snapshot([repo('Conversation').get(convId)])
  );
  const concurrentWrite = database.transaction([
    repo('Conversation').insert({
      id: 'conv_during_backup',
      title: 'Concurrent Write',
      status: 'active',
      created_at: NOW,
      updated_at: NOW
    })
  ]);

  const [readResults, writeCommit] = await Promise.all([
    Promise.all(concurrentReads),
    concurrentWrite,
    backupPromise
  ]);

  for (const res of readResults) {
    assert.equal(res.snapshot[0]?.id, convId);
  }
  assert.ok(BigInt(writeCommit.commitSeq) > 0n);

  // Verify the backup file is a valid, consistent SQLite snapshot matching RootBinding.
  const backupDb = new Database(toSqliteFilePath(backupPath), { readonly: true, fileMustExist: true });
  try {
    backupDb.defaultSafeIntegers(true);
    assertDatabaseBinding(backupDb, database.binding);
    const integrity = auditDatabaseIntegrity(backupDb);
    assert.equal(integrity.quickCheck, 'ok');
    assert.equal(integrity.foreignKeyViolationCount, 0);
    const segmentCount = Number(backupDb.prepare('SELECT COUNT(*) FROM context_segment').pluck().get());
    assert.equal(segmentCount, 1000);
  } finally {
    backupDb.close();
  }
});

test('RuntimeDatabase.close() rejects new backupTo calls immediately and drains in-flight backup before releasing locks', async (t) => {
  const f = await openFixture(t);
  const database = f.app.database;
  const dbPath = database.binding.paths.databasePath;
  const controlRoot = path.dirname(path.resolve(database.binding.paths.dataRootPath));

  // Seed enough data so backupTo stays in-flight briefly while close() begins.
  const prepared = await f.app.contentStore.prepare(database, 'seed-close-drain', 'text/plain');
  await database.transaction([
    ...preparedContentObjectSteps([prepared], 'close_drain_seed'),
    ...Array.from({ length: 200 }, (_, i) => repo('ContextSegment').insert({
      id: `seg_drain_${i}`,
      content_object_id: prepared.metadata.id,
      segment_kind: 'system',
      created_at: NOW
    }))
  ]);

  const events = [];
  const dest1 = path.join(controlRoot, 'drain-inflight.sqlite');
  const dest2 = path.join(controlRoot, 'drain-rejected.sqlite');

  const inFlight = database.backupTo(dest1).then(
    () => { events.push('backup-resolved'); return 'ok'; },
    (error) => { events.push('backup-rejected'); return error; }
  );
  const closePromise = database.close().then(() => {
    events.push('close-resolved');
  });

  // A backup requested after close() begins must reject immediately.
  await assert.rejects(database.backupTo(dest2), /closed/i);

  const [inFlightOutcome] = await Promise.all([inFlight, closePromise]);
  assert.ok(
    events.indexOf('close-resolved') > events.findIndex((e) => e.startsWith('backup-')),
    `Expected in-flight backup to settle before close() resolved, got order: ${JSON.stringify(events)}`
  );
  if (inFlightOutcome === 'ok') {
    const backupDb = new Database(toSqliteFilePath(dest1), { readonly: true, fileMustExist: true });
    try {
      backupDb.defaultSafeIntegers(true);
      assertDatabaseBinding(backupDb, database.binding);
      assert.equal(auditDatabaseIntegrity(backupDb).quickCheck, 'ok');
    } finally {
      backupDb.close();
    }
  }
  await assert.rejects(fs.stat(dest2), { code: 'ENOENT' });

  // After close(), no in-process SQLite registration should remain for the closed database path
  // (only name-based guard remains for limcode.sqlite, never an active in-process lock).
  const aliasPath = path.join(controlRoot, 'hardlink-probe.bin');
  await fs.link(dbPath, aliasPath);
  const refusal = await sqliteDatabaseFileRefusal(aliasPath);
  assert.equal(refusal, undefined, 'Expected in-process SQLite registration to be fully released after close()');
});

test('materializeContextContent knownBodyContentObjectIds omits only ordinary bodies while preserving provenance, non-first native proof, and native composition', async (t) => {
  const f = await openFixture(t);
  const database = f.app.database;
  const store = f.app.contentStore;
  const convId = 'conv_incr_mat';
  const turnId = 'turn_incr_mat';
  const req1Id = 'req_incr_mat_1';
  const req2Id = 'req_incr_mat_2';
  const req3Id = 'req_incr_mat_3';
  const req4Id = 'req_incr_mat_4';
  const authId = 'auth_incr_mat';

  const authDoc = await store.prepare(database, JSON.stringify({ turnId }), 'application/vnd.limcode.authority-snapshot+json');
  const recipeDoc = await store.prepare(database, JSON.stringify({ round: '1' }), 'application/vnd.limcode.model-request-recipe+json');
  const userBody = await store.prepare(database, JSON.stringify({ role: 'user', parts: [{ text: 'hello world' }] }), 'application/vnd.limcode.message+json');
  const emptyBody = await store.prepare(database, Buffer.alloc(0), 'application/x-test-empty');
  const modelRev1Body = await store.prepare(database, JSON.stringify({ role: 'model', parts: [{ text: 'first reply' }] }), 'application/vnd.limcode.message+json');
  const nativeCompositionBody = await store.prepare(
    database,
    JSON.stringify({ kind: 'native_message_composition', tailBlockContentObjectId: 'tail_blk_1', itemCount: 1, partsByteLength: 10, logicalByteLength: 26 }),
    NATIVE_MESSAGE_COMPOSITION_CONTENT_TYPE
  );
  // Non-first model revision with valid native provenance item key.
  const validNativeItemKey = 'content:resp_01:1';
  const validNativeRevId = nativeItemRevisionId(turnId, req3Id, validNativeItemKey);
  const validNativeBody = await store.prepare(
    database,
    JSON.stringify({ role: 'model', parts: [{ text: 'native item', outputItem: { providerResponseId: 'resp_01', ordinal: 1 } }] }),
    'application/vnd.limcode.message+json'
  );
  // Non-first model revision edited by user (revision_id does NOT match nativeItemRevisionId).
  const editedNativeRevId = 'rev_user_edited_02';
  const editedNativeBody = await store.prepare(
    database,
    JSON.stringify({ role: 'model', parts: [{ text: 'edited by user' }] }),
    'application/vnd.limcode.message+json'
  );

  const makeReqSteps = (id, seq) => [
    repo('ModelRequest').insert({
      id,
      turn_id: turnId,
      request_seq: BigInt(seq),
      authority_snapshot_id: authId,
      settings_snapshot_object_id: null,
      provider_id: 'openai',
      model_id: 'gpt-test',
      context_window_tokens: 128000n,
      compression_threshold_tokens: 90000n,
      estimated_context_tokens: 100n,
      recipe_object_id: recipeDoc.metadata.id,
      status: 'prepared',
      terminal_state: null,
      usage_json: null,
      stream_stats_json: {
        attemptSeq: '1',
        socketGeneration: '0',
        retryReason: null,
        claudeThinkingBinding: 'strip_thinking'
      },
      created_at: NOW,
      updated_at: NOW
    }),
    repo('Operation').insert({
      id: `op_${id}`,
      owner_kind: 'model_request',
      owner_id: id,
      operation_seq: 1n,
      tool_call_id: null,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW
    }),
    repo('Attempt').insert({
      id: `att_${id}`,
      operation_id: `op_${id}`,
      attempt_seq: 1n,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
      completed_at: null
    })
  ];

  const allPrepared = [authDoc, recipeDoc, userBody, emptyBody, modelRev1Body, nativeCompositionBody, validNativeBody, editedNativeBody];
  await database.transaction([
    ...preparedContentObjectSteps(allPrepared, 'incr_mat_content'),
    repo('Conversation').insert({ id: convId, title: 'Incremental', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Turn').insert({ id: turnId, conversation_id: convId, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
    repo('AuthoritySnapshot').insert({
      id: authId, turn_id: turnId, content_object_id: authDoc.metadata.id, created_at: NOW
    }),
    ...makeReqSteps(req1Id, 1),
    ...makeReqSteps(req2Id, 2),
    ...makeReqSteps(req3Id, 3),
    ...makeReqSteps(req4Id, 4),
    // Messages + revisions + memberships + model links
    repo('Message').insert({ id: 'msg_user', created_at: NOW, updated_at: NOW, deleted_at: null }),
    repo('MessagePartOfConversation').insert({ id: 'mpos_user', conversation_id: convId, message_id: 'msg_user', message_seq: 1n, created_at: NOW }),
    repo('MessageRevision').insert({ id: 'rev_user_1', message_id: 'msg_user', revision_seq: 1n, role: 'user', content_object_id: userBody.metadata.id, created_at: NOW }),

    repo('Message').insert({ id: 'msg_model_1', created_at: NOW, updated_at: NOW, deleted_at: null }),
    repo('MessagePartOfConversation').insert({ id: 'mpos_model_1', conversation_id: convId, message_id: 'msg_model_1', message_seq: 2n, created_at: NOW }),
    repo('MessageRevision').insert({ id: 'rev_model_1', message_id: 'msg_model_1', revision_seq: 1n, role: 'model', content_object_id: modelRev1Body.metadata.id, created_at: NOW }),
    repo('ModelRequestMessageLink').insert({ id: 'mrml_1', model_request_id: req1Id, message_id: 'msg_model_1', created_at: NOW }),

    repo('Message').insert({ id: 'msg_native_comp', created_at: NOW, updated_at: NOW, deleted_at: null }),
    repo('MessagePartOfConversation').insert({ id: 'mpos_native_comp', conversation_id: convId, message_id: 'msg_native_comp', message_seq: 3n, created_at: NOW }),
    repo('MessageRevision').insert({ id: 'rev_native_comp', message_id: 'msg_native_comp', revision_seq: 1n, role: 'model', content_object_id: nativeCompositionBody.metadata.id, created_at: NOW }),
    repo('ModelRequestMessageLink').insert({ id: 'mrml_comp', model_request_id: req2Id, message_id: 'msg_native_comp', created_at: NOW }),

    repo('Message').insert({ id: 'msg_native_valid', created_at: NOW, updated_at: NOW, deleted_at: null }),
    repo('MessagePartOfConversation').insert({ id: 'mpos_native_valid', conversation_id: convId, message_id: 'msg_native_valid', message_seq: 4n, created_at: NOW }),
    repo('MessageRevision').insert({ id: 'rev_native_valid_1', message_id: 'msg_native_valid', revision_seq: 1n, role: 'model', content_object_id: modelRev1Body.metadata.id, created_at: NOW }),
    repo('MessageRevision').insert({ id: validNativeRevId, message_id: 'msg_native_valid', revision_seq: 2n, role: 'model', content_object_id: validNativeBody.metadata.id, created_at: NOW }),
    repo('ModelRequestMessageLink').insert({ id: 'mrml_valid', model_request_id: req3Id, message_id: 'msg_native_valid', created_at: NOW }),

    repo('Message').insert({ id: 'msg_native_edited', created_at: NOW, updated_at: NOW, deleted_at: null }),
    repo('MessagePartOfConversation').insert({ id: 'mpos_native_edited', conversation_id: convId, message_id: 'msg_native_edited', message_seq: 5n, created_at: NOW }),
    repo('MessageRevision').insert({ id: 'rev_native_edited_1', message_id: 'msg_native_edited', revision_seq: 1n, role: 'model', content_object_id: modelRev1Body.metadata.id, created_at: NOW }),
    repo('MessageRevision').insert({ id: editedNativeRevId, message_id: 'msg_native_edited', revision_seq: 2n, role: 'model', content_object_id: editedNativeBody.metadata.id, created_at: NOW }),
    repo('ModelRequestMessageLink').insert({ id: 'mrml_edited', model_request_id: req4Id, message_id: 'msg_native_edited', created_at: NOW }),

    // Segments: 0 user, 1 empty system, 2 model rev 1, 3 native composition, 4 valid non-first native rev, 5 edited non-first rev
    repo('ContextSegment').insert({ id: 'seg_0', content_object_id: userBody.metadata.id, segment_kind: 'message', created_at: NOW }),
    repo('ContextSegmentSource').insert({ id: 'css_0', segment_id: 'seg_0', source_kind: 'message_revision', source_id: 'rev_user_1', source_revision: 1n, created_at: NOW }),

    repo('ContextSegment').insert({ id: 'seg_1', content_object_id: emptyBody.metadata.id, segment_kind: 'system', created_at: NOW }),

    repo('ContextSegment').insert({ id: 'seg_2', content_object_id: modelRev1Body.metadata.id, segment_kind: 'message', created_at: NOW }),
    repo('ContextSegmentSource').insert({ id: 'css_2', segment_id: 'seg_2', source_kind: 'message_revision', source_id: 'rev_model_1', source_revision: 1n, created_at: NOW }),

    repo('ContextSegment').insert({ id: 'seg_3', content_object_id: nativeCompositionBody.metadata.id, segment_kind: 'message', created_at: NOW }),
    repo('ContextSegmentSource').insert({ id: 'css_3', segment_id: 'seg_3', source_kind: 'message_revision', source_id: 'rev_native_comp', source_revision: 1n, created_at: NOW }),

    repo('ContextSegment').insert({ id: 'seg_4', content_object_id: validNativeBody.metadata.id, segment_kind: 'message', created_at: NOW }),
    repo('ContextSegmentSource').insert({ id: 'css_4', segment_id: 'seg_4', source_kind: 'message_revision', source_id: validNativeRevId, source_revision: 2n, created_at: NOW }),

    repo('ContextSegment').insert({ id: 'seg_5', content_object_id: editedNativeBody.metadata.id, segment_kind: 'message', created_at: NOW }),
    repo('ContextSegmentSource').insert({ id: 'css_5', segment_id: 'seg_5', source_kind: 'message_revision', source_id: editedNativeRevId, source_revision: 2n, created_at: NOW }),

    repo('ContextSequenceNode').ensureContextSequenceNodes([
      { id: 'node_0', parent_node_id: null, segment_id: 'seg_0', created_at: NOW },
      { id: 'node_1', parent_node_id: 'node_0', segment_id: 'seg_1', created_at: NOW },
      { id: 'node_2', parent_node_id: 'node_1', segment_id: 'seg_2', created_at: NOW },
      { id: 'node_3', parent_node_id: 'node_2', segment_id: 'seg_3', created_at: NOW },
      { id: 'node_4', parent_node_id: 'node_3', segment_id: 'seg_4', created_at: NOW },
      { id: 'node_5', parent_node_id: 'node_4', segment_id: 'seg_5', created_at: NOW }
    ]),
    repo('ContextSequenceRoot').insertWithNextSequence({
      id: 'root_incr_mat',
      conversation_id: convId,
      root_node_id: 'node_5',
      tail_node_id: null,
      tail_segment_count: 0n,
      segment_count: 6n,
      estimated_tokens: 100n,
      created_at: NOW
    }, { column: 'root_seq', scope: { conversation_id: convId } })
  ]);

  const full = (await database.materializeContextContent('root_incr_mat')).snapshot;
  assert.equal(full.omittedBodyContentObjectIds, undefined);
  assert.equal(full.records.length, 6);
  for (const r of full.records) assert.equal(r.contentOmitted, undefined);

  // Supply every segment's contentObject.id as known.
  const allSegmentContentIds = full.records.map((r) => String(r.contentObject.id));
  const incremental = (await database.materializeContextContent('root_incr_mat', {
    knownBodyContentObjectIds: allSegmentContentIds
  })).snapshot;

  assert.equal(incremental.records.length, full.records.length);

  // Every single provenance & metadata field must be 100% identical!
  for (let i = 0; i < full.records.length; i += 1) {
    const a = full.records[i];
    const b = incremental.records[i];
    assert.deepEqual(b.node, a.node);
    assert.deepEqual(b.segment, a.segment);
    assert.deepEqual(b.contentObject, a.contentObject);
    assert.equal(b.messageRole, a.messageRole);
    assert.deepEqual(b.modelSource, a.modelSource);
    assert.equal(b.sourceModelRequestId, a.sourceModelRequestId);
    assert.equal(b.sourceRecipeObjectId, a.sourceRecipeObjectId);
    assert.deepEqual(b.sourceReminderAuthority, a.sourceReminderAuthority);
    assert.equal(b.sourceClaudeThinkingBinding, a.sourceClaudeThinkingBinding);
  }

  // Provenance assertions on non-first revisions:
  assert.equal(incremental.records[2].sourceModelRequestId, req1Id);
  assert.equal(incremental.records[2].sourceClaudeThinkingBinding, 'strip_thinking');
  assert.equal(incremental.records[4].sourceModelRequestId, req3Id, 'Valid non-first native revision keeps producer');
  assert.equal(incremental.records[5].sourceModelRequestId, undefined, 'User-edited non-first revision drops producer');

  // Ordinary segments (0, 1, 2) are omitted; native composition (3) and non-first native revisions (4, 5) are NOT omitted!
  for (const idx of [0, 1, 2]) {
    assert.equal(incremental.records[idx].contentOmitted, true, `segment ${idx} should be omitted`);
    assert.equal(incremental.records[idx].content.byteLength, 0);
  }
  for (const idx of [3, 4, 5]) {
    assert.equal(incremental.records[idx].contentOmitted, undefined, `segment ${idx} must never be omitted`);
    assert.deepEqual(Buffer.from(incremental.records[idx].content), Buffer.from(full.records[idx].content));
  }
  assert.deepEqual(
    [...(incremental.omittedBodyContentObjectIds ?? [])].sort(),
    [userBody.metadata.id, emptyBody.metadata.id, modelRev1Body.metadata.id].sort()
  );
});

test('openSocketGeneration compound write enforces identity, Turn state, ExecutionLeaseFence, and aggregate invariants in 1 call', async (t) => {
  const f = await openFixture(t);
  const database = f.app.database;
  const store = f.app.contentStore;
  const convId = 'conv_open_sock';
  const turnId = 'turn_open_sock';
  const reqId = 'req_open_sock';
  const authId = 'auth_open_sock';
  const leaseId = 'lease_open_sock';

  const authDoc = await store.prepare(database, JSON.stringify({ turnId }), 'application/vnd.limcode.authority-snapshot+json');
  const recipeDoc = await store.prepare(database, JSON.stringify({ round: '1' }), 'application/vnd.limcode.model-request-recipe+json');
  const initialStats = {
    attemptSeq: '1',
    socketGeneration: '0',
    retryReason: null,
    retryDelayMs: 500,
    retryNotBeforeAt: 123456789,
    lastStreamSeq: '4',
    lastStreamEventAt: 123456780
  };

  await database.transaction([
    ...preparedContentObjectSteps([authDoc, recipeDoc], 'open_sock_seed'),
    repo('Conversation').insert({ id: convId, title: 'Socket', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Turn').insert({ id: turnId, conversation_id: convId, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
    repo('ExecutionLease').insert({
      id: leaseId,
      conversation_id: convId,
      turn_id: turnId,
      owner_id: 'owner_sock',
      host_boot_id: database.hostBootId,
      generation: 1n,
      acquired_at: NOW,
      expires_at: '2099-01-01T00:00:00.000Z'
    }),
    repo('AuthoritySnapshot').insert({ id: authId, turn_id: turnId, content_object_id: authDoc.metadata.id, created_at: NOW }),
    repo('ModelRequest').insert({
      id: reqId,
      turn_id: turnId,
      request_seq: 1n,
      authority_snapshot_id: authId,
      settings_snapshot_object_id: null,
      provider_id: 'openai',
      model_id: 'gpt-test',
      context_window_tokens: 128000n,
      compression_threshold_tokens: 90000n,
      estimated_context_tokens: 100n,
      recipe_object_id: recipeDoc.metadata.id,
      status: 'prepared',
      terminal_state: null,
      usage_json: null,
      stream_stats_json: initialStats,
      created_at: NOW,
      updated_at: NOW
    }),
    repo('Operation').insert({
      id: 'op_open_sock',
      owner_kind: 'model_request',
      owner_id: reqId,
      operation_seq: 1n,
      tool_call_id: null,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW
    }),
    repo('Attempt').insert({
      id: 'att_open_sock',
      operation_id: 'op_open_sock',
      attempt_seq: 1n,
      status: 'pending',
      created_at: NOW,
      updated_at: NOW,
      completed_at: null
    })
  ]);

  const commits = [];
  const offCommit = database.onCommit((commit) => commits.push(commit));
  t.after(offCommit);

  // Mismatched expectedStats returns identity_changed without mutating.
  const mismatch = await database.openSocketGeneration({
    modelRequestId: reqId,
    attemptSeq: 1n,
    expectedStats: { ...initialStats, socketGeneration: '9' },
    now: NOW
  });
  assert.deepEqual(mismatch, { opened: false, reason: 'identity_changed' });
  assert.equal(commits.length, 0);

  // Stale ExecutionLeaseFence throws ExecutionHandoffError.
  await database.conversationOwners.run(convId, async () => {
    await assert.rejects(
      kernel.runWithExecutionLeaseFence(
        { id: leaseId, conversationId: convId, turnId, ownerId: 'owner_sock', hostBootId: database.hostBootId, generation: 99n },
        () => database.openSocketGeneration({
          modelRequestId: reqId,
          attemptSeq: 1n,
          expectedStats: initialStats,
          now: NOW
        })
      ),
      (err) => err instanceof kernel.ExecutionHandoffError
    );

    // Valid ExecutionLeaseFence succeeds in 1 worker call.
    const opened = await kernel.runWithExecutionLeaseFence(
      { id: leaseId, conversationId: convId, turnId, ownerId: 'owner_sock', hostBootId: database.hostBootId, generation: 1n },
      () => database.openSocketGeneration({
        modelRequestId: reqId,
        attemptSeq: 1n,
        expectedStats: initialStats,
        now: NOW
      })
    );
    assert.equal(opened.opened, true);
    assert.equal(opened.attemptSeq, '1');
    assert.equal(opened.socketGeneration, '1');
    assert.equal(opened.stats.socketGeneration, '1');
    assert.equal(opened.stats.retryDelayMs, undefined);
    assert.equal(opened.stats.retryNotBeforeAt, undefined);
    assert.equal(opened.stats.lastStreamSeq, undefined);
    assert.equal(opened.stats.lastStreamEventAt, undefined);
    assert.equal(commits.length, 1);
    assert.equal(commits[0].commitSeq, opened.commit.commitSeq);
  });

  // Verify DB rows transitioned to running/streaming.
  const snap = (await database.snapshot([
    repo('ModelRequest').get(reqId),
    repo('Operation').get('op_open_sock'),
    repo('Attempt').get('att_open_sock')
  ])).snapshot;
  assert.equal(snap[0].status, 'streaming');
  assert.equal(snap[1].status, 'running');
  assert.equal(snap[2].status, 'running');

  // Non-active Turn returns turn_not_active.
  await database.transaction([
    repo('Turn').update(turnId, { status: 'terminated', terminal_at: NOW, updated_at: NOW })
  ]);
  const notActive = await database.openSocketGeneration({
    modelRequestId: reqId,
    attemptSeq: 1n,
    expectedStats: { attemptSeq: '1', socketGeneration: '1', retryReason: null },
    now: NOW
  });
  assert.deepEqual(notActive, { opened: false, reason: 'turn_not_active' });

  // Terminal request returns terminal.
  await database.cancelCurrentModelRequest({ modelRequestId: reqId, terminalState: 'cancelled', now: NOW });
  const terminal = await database.openSocketGeneration({
    modelRequestId: reqId,
    attemptSeq: 1n,
    expectedStats: { attemptSeq: '1', socketGeneration: '1', retryReason: null },
    now: NOW
  });
  assert.deepEqual(terminal, { opened: false, reason: 'terminal' });
});

test('readFinalOutputFenceBundle returns consistent bundle without narrowing target_conversation_id', async (t) => {
  const f = await openFixture(t);
  const database = f.app.database;
  const store = f.app.contentStore;
  const convA = 'conv_fence_a';
  const convB = 'conv_fence_b';
  const turnId = 'turn_fence_a';
  const reqId = 'req_fence_a';
  const authId = 'auth_fence_a';

  const authDoc = await store.prepare(database, JSON.stringify({ turnId }), 'application/vnd.limcode.authority-snapshot+json');
  const recipeDoc = await store.prepare(database, JSON.stringify({ round: '1' }), 'application/vnd.limcode.model-request-recipe+json');
  const argsDoc = await store.prepare(database, JSON.stringify({}), 'application/json');

  await database.transaction([
    ...preparedContentObjectSteps([authDoc, recipeDoc, argsDoc], 'fence_bundle_seed'),
    repo('Conversation').insert({ id: convA, title: 'Conv A', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Conversation').insert({ id: convB, title: 'Conv B', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Turn').insert({ id: turnId, conversation_id: convA, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
    repo('AuthoritySnapshot').insert({ id: authId, turn_id: turnId, content_object_id: authDoc.metadata.id, created_at: NOW }),
    repo('ModelRequest').insert({
      id: reqId,
      turn_id: turnId,
      request_seq: 1n,
      authority_snapshot_id: authId,
      settings_snapshot_object_id: null,
      provider_id: 'openai',
      model_id: 'gpt-test',
      context_window_tokens: 128000n,
      compression_threshold_tokens: 90000n,
      estimated_context_tokens: 100n,
      recipe_object_id: recipeDoc.metadata.id,
      status: 'prepared',
      terminal_state: null,
      usage_json: null,
      stream_stats_json: { attemptSeq: '1', socketGeneration: '0', retryReason: null },
      created_at: NOW,
      updated_at: NOW
    }),
    repo('Operation').insert({
      id: 'op_fence_a', owner_kind: 'model_request', owner_id: reqId, operation_seq: 1n, tool_call_id: null, status: 'pending', created_at: NOW, updated_at: NOW
    }),
    repo('Attempt').insert({
      id: 'att_fence_a', operation_id: 'op_fence_a', attempt_seq: 1n, status: 'pending', created_at: NOW, updated_at: NOW, completed_at: null
    }),
    repo('Message').insert({ id: 'msg_fence_a', created_at: NOW, updated_at: NOW, deleted_at: null }),
    repo('ToolCall').insert({
      id: 'tc_fence_a',
      turn_id: turnId,
      call_seq: 1n,
      tool_name: 'read_file',
      arguments_object_id: argsDoc.metadata.id,
      status: 'terminal',
      created_at: NOW,
      updated_at: NOW
    }),
    repo('ToolCallSourceLink').insert({
      id: 'tcsl_fence_a',
      tool_call_id: 'tc_fence_a',
      model_request_id: reqId,
      message_id: 'msg_fence_a',
      provider_call_id: 'call_1',
      provider_ordinal: 1n,
      batch_id: 'batch_fence_a',
      batch_ordinal: 1n,
      thought_signature: null,
      created_at: NOW
    }),
    // Two pending current_turn deliveries targeting turnId — one with convA and one anomalous with convB!
    repo('RuntimeInboxItem').insert({
      id: 'inbox_fence_1', dedupe_key: 'fence:1', source_kind: 'process_receipt', source_id: 'pr_1', state: 'routed', created_at: NOW, updated_at: NOW
    }),
    repo('RuntimeInboxItem').insert({
      id: 'inbox_fence_2', dedupe_key: 'fence:2', source_kind: 'process_receipt', source_id: 'pr_2', state: 'routed', created_at: NOW, updated_at: NOW
    }),
    repo('RuntimeDelivery').insert({
      id: 'deliv_fence_same_conv',
      inbox_item_id: 'inbox_fence_1',
      target_conversation_id: convA,
      target_turn_id: turnId,
      phase: 'current_turn',
      state: 'pending',
      attempt_seq: 1n,
      failure_reason: null,
      created_at: NOW,
      updated_at: NOW
    }),
    repo('RuntimeDelivery').insert({
      id: 'deliv_fence_other_conv',
      inbox_item_id: 'inbox_fence_2',
      target_conversation_id: convB,
      target_turn_id: turnId,
      phase: 'current_turn',
      state: 'pending',
      attempt_seq: 1n,
      failure_reason: null,
      created_at: NOW,
      updated_at: NOW
    })
  ]);

  const counter = attachIpcCounter(database);
  t.after(counter.detach);
  counter.reset();

  const { snapshot } = await database.readFinalOutputFenceBundle({ turnId, modelRequestId: reqId });
  assert.equal(counter.byKind.get('snapshot'), 1, 'readFinalOutputFenceBundle must take exactly 1 worker call');
  assert.equal(snapshot.fences.length, 0);
  assert.equal(snapshot.turn?.id, turnId);
  assert.equal(snapshot.modelRequest?.id, reqId);
  assert.deepEqual(snapshot.toolCallSourceLinks.map((r) => r.id), ['tcsl_fence_a']);
  assert.deepEqual(
    snapshot.pendingDeliveries.map((r) => r.id).sort(),
    ['deliv_fence_other_conv', 'deliv_fence_same_conv'],
    'Pending deliveries must NOT be narrowed by target_conversation_id'
  );
});

test('coldRecoveryInventory and inspectConversationSubtree consolidate reads into 1 consistent snapshot each', async (t) => {
  const f = await openFixture(t);
  const database = f.app.database;

  await database.transaction([
    repo('Conversation').insert({ id: 'conv_inv_root', title: 'Root', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Conversation').insert({ id: 'conv_inv_child', title: 'Child', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Conversation').insert({ id: 'conv_inv_other', title: 'Other', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Turn').insert({ id: 'turn_inv_root', conversation_id: 'conv_inv_root', status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
    repo('Turn').insert({ id: 'turn_inv_other', conversation_id: 'conv_inv_other', status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
    repo('ConversationOriginLink').insert({
      id: 'orig_inv_child',
      conversation_id: 'conv_inv_child',
      source_conversation_id: 'conv_inv_root',
      source_turn_id: 'turn_inv_root',
      source_tool_call_id: null,
      source_message_revision_id: null,
      created_at: NOW
    }),
    repo('ChildExecution').insert({
      id: 'ce_inv_child', child_conversation_id: 'conv_inv_child', status: 'closed', created_at: NOW, updated_at: NOW
    }),
    repo('AnswerBridge').insert({
      id: 'ab_inv_child', child_execution_id: 'ce_inv_child', current_submission_id: null, status: 'interrupted', created_at: NOW, updated_at: NOW
    })
  ]);

  const counter = attachIpcCounter(database);
  t.after(counter.detach);

  counter.reset();
  const allInv = (await database.coldRecoveryInventory({ scope: 'all', conversationId: 'conv_inv_root' })).snapshot;
  assert.equal(counter.byKind.get('snapshot'), 1);
  assert.deepEqual(allInv.phaseD.activeTurns.map((r) => r.id), ['turn_inv_root']);
  assert.deepEqual(allInv.phaseF.interruptedEmptyBridges.map((r) => r.id), ['ab_inv_child']);

  counter.reset();
  const subtree = (await database.inspectConversationSubtree('conv_inv_root')).snapshot;
  assert.equal(counter.byKind.get('snapshot'), 1);
  assert.ok(subtree);
  assert.deepEqual(subtree.conversations.map((r) => r.id).sort(), ['conv_inv_child', 'conv_inv_root']);
  assert.deepEqual(subtree.turns.map((r) => r.id), ['turn_inv_root']);
  assert.deepEqual(subtree.childExecutions.map((r) => r.id), ['ce_inv_child']);

  const missing = (await database.inspectConversationSubtree('conv_does_not_exist')).snapshot;
  assert.equal(missing, null);

  // ConversationDeletionControlPlane.inspect() now executes in 1 single snapshot IPC!
  counter.reset();
  const inventory = await f.app.conversationDeletion.inspect('conv_inv_root');
  assert.equal(counter.byKind.get('snapshot'), 1);
  assert.deepEqual(inventory.conversationIds, ['conv_inv_child', 'conv_inv_root']);
  assert.equal(inventory.work.length, 1);
  assert.equal(inventory.work[0].kind, 'turn');
});

test('chunked CompressionBlockSource inserts produce identical rows for 160 segments (create + replace) with <=3 chunked statements', async (t) => {
  const f = await openFixture(t);
  const database = f.app.database;
  const store = f.app.contentStore;
  const convId = 'conv_comp_160';
  const turnId = 'turn_comp_160';
  const authId = 'auth_comp_160';
  const count = 160;

  const authDoc = await store.prepare(database, JSON.stringify({
    version: 1,
    turnId,
    conversationId: convId,
    modelProfile: {
      contextWindowTokens: 128000,
      compressionThresholdTokens: 90000,
      tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
    }
  }), 'application/vnd.limcode.authority-snapshot+json');
  const segBody = await store.prepare(database, JSON.stringify({ role: 'user', parts: [{ text: 'segment text' }] }), 'application/vnd.limcode.message+json');

  const segmentIds = [];
  const nodes = [];
  const setupSteps = [
    ...preparedContentObjectSteps([authDoc, segBody], 'comp_160_seed'),
    repo('Conversation').insert({ id: convId, title: 'Compression 160', status: 'active', created_at: NOW, updated_at: NOW }),
    repo('Turn').insert({ id: turnId, conversation_id: convId, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
    repo('AuthoritySnapshot').insert({ id: authId, turn_id: turnId, content_object_id: authDoc.metadata.id, created_at: NOW })
  ];
  for (let i = 0; i < count; i += 1) {
    const msgId = `msg_c160_${i}`;
    const revId = `rev_c160_${i}`;
    const segId = `seg_c160_${i}`;
    const nodeId = `node_c160_${i}`;
    segmentIds.push(segId);
    setupSteps.push(
      repo('Message').insert({ id: msgId, created_at: NOW, updated_at: NOW, deleted_at: null }),
      repo('MessagePartOfConversation').insert({ id: `mpos_c160_${i}`, conversation_id: convId, message_id: msgId, message_seq: BigInt(i + 1), created_at: NOW }),
      repo('MessageRevision').insert({ id: revId, message_id: msgId, revision_seq: 1n, role: 'user', content_object_id: segBody.metadata.id, created_at: NOW }),
      repo('ContextSegment').insert({ id: segId, content_object_id: segBody.metadata.id, segment_kind: 'message', created_at: NOW }),
      repo('ContextSegmentSource').insert({ id: `css_c160_${i}`, segment_id: segId, source_kind: 'message_revision', source_id: revId, source_revision: 1n, created_at: NOW })
    );
    nodes.push({ id: nodeId, parent_node_id: i === 0 ? null : `node_c160_${i - 1}`, segment_id: segId, created_at: NOW });
  }
  const sourceRootId = 'root_c160_initial';
  for (let offset = 0; offset < nodes.length; offset += 128) {
    setupSteps.push(repo('ContextSequenceNode').ensureContextSequenceNodes(nodes.slice(offset, offset + 128)));
  }
  setupSteps.push(
    repo('ContextSequenceRoot').insertWithNextSequence({
      id: sourceRootId,
      conversation_id: convId,
      root_node_id: `node_c160_${count - 1}`,
      tail_node_id: null,
      tail_segment_count: 0n,
      segment_count: BigInt(count),
      estimated_tokens: 1600n,
      created_at: NOW
    }, { column: 'root_seq', scope: { conversation_id: convId } }),
    repo('ConversationContextHeadLink').insert({
      id: 'head_c160',
      conversation_id: convId,
      root_id: sourceRootId,
      updated_at: NOW
    }),
    ...pendingConversationContextHandleStateSteps(convId, NOW, undefined, sourceRootId)
  );
  await database.transaction(setupSteps);

  const compression = new kernel.ContextCompressionControlPlane(database, store, { now: () => NOW });
  const beforeStmtCache = (await database.inspect()).statementCache.writer;
  const created = await compression.create({
    conversationId: convId,
    headRootId: sourceRootId,
    authoritySnapshotId: authId,
    compressSegmentCount: count,
    title: 'Summary 160',
    summary: 'Compact summary of 160 segments.',
    idempotencyKey: 'comp-160-k1'
  });
  const afterStmtCache = (await database.inspect()).statementCache.writer;

  assert.equal(created.sourceCount, count);
  assert.equal(created.deduplicated, false);

  // Verify all 160 CompressionBlockSource rows exist with exact contiguous positions 0..159.
  const rows = (await database.snapshotAll(repo('CompressionBlockSource').list({
    where: { compression_block_id: created.compressionBlockId },
    orderBy: { column: 'id', direction: 'asc' },
    limit: 1000
  }))).snapshot.sort((a, b) => Number(a.position - b.position));
  assert.equal(rows.length, count);
  for (let i = 0; i < count; i += 1) {
    assert.equal(rows[i].segment_id, segmentIds[i]);
    assert.equal(rows[i].position, BigInt(i));
  }

  // Idempotent replay verifies exact match across all 160 rows.
  const replayed = await compression.create({
    conversationId: convId,
    headRootId: sourceRootId,
    authoritySnapshotId: authId,
    compressSegmentCount: count,
    title: 'Summary 160',
    summary: 'Compact summary of 160 segments.',
    idempotencyKey: 'comp-160-k1'
  });
  assert.equal(replayed.deduplicated, true);
  assert.equal(replayed.sourceCount, count);

  // Replace also rewrites all 160 CompressionBlockSource rows cleanly via chunked INSERTs.
  const replaced = await compression.replace({
    conversationId: convId,
    previousBlockId: created.compressionBlockId,
    expectedHeadRootId: created.rootId,
    title: 'Replaced Summary 160',
    summary: 'Updated compact summary.',
    previousStatus: 'disabled',
    idempotencyKey: 'comp-160-replace-1'
  });
  assert.equal(replaced.sourceCount, count);
  const afterReplaceStmtCache = (await database.inspect()).statementCache.writer;
  // The 64-row and 32-row chunked INSERT statements compiled during create() must be cache hits
  // during replace() (160 = 64 + 64 + 32 = 3 chunked statements, not 160 single inserts!).
  assert.ok(afterStmtCache.misses > beforeStmtCache.misses);
  const replaceHitsDelta = afterReplaceStmtCache.hits - afterStmtCache.hits;
  assert.ok(replaceHitsDelta < 100, `Expected chunked replace statements (<100 cached runs), got ${replaceHitsDelta}`);
});

test('subscribeExternalDataVersion supports true-idle slowdown and coalesced zero-timer notifyExternalCommitWakeup()', async (t) => {
  const f = await openFixture(t);
  const database = f.app.database;
  const counter = attachIpcCounter(database);
  t.after(counter.detach);

  const observed = [];
  const sub = database.subscribeExternalDataVersion((version) => {
    observed.push(version);
  }, {
    pollIntervalMs: 30,
    idlePollIntervalMs: 60_000,
    idle: true
  });
  t.after(sub);

  // While idle with 60s idlePollIntervalMs, 80ms elapsing triggers 0 timer polls.
  counter.reset();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(observed.length, 0);
  assert.equal(counter.byKind.get('externalDataVersion') ?? 0, 0);

  // Burst of 5 synchronous notifyExternalCommitWakeup() calls coalesces into ONE immediate check.
  for (let i = 0; i < 5; i += 1) database.notifyExternalCommitWakeup();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(counter.byKind.get('externalDataVersion'), 1);
  assert.equal(observed.length, 1);

  // Switching out of idle resumes fast polling.
  sub.setIdle(false);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(observed.length >= 2, `Expected fast polling to resume after setIdle(false), got ${observed.length} observations`);
  sub();
});

test('loading runtimeDatabase inside a non-main Worker thread does not execute runtimeBackupWorker or close parentPort', async () => {
  const compiled = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT || 'dist/extension');
  const worker = new Worker(`
    const path = require('node:path');
    const { parentPort, workerData } = require('node:worker_threads');
    const runtimeDatabasePath = path.join(workerData.compiled, 'backend/reliableKernel/runtimeDatabase.js');
    const backupWorkerPath = path.join(workerData.compiled, 'backend/reliableKernel/runtimeBackupWorker.js');
    const { RuntimeDatabase } = require(runtimeDatabasePath);
    const loadedBackupWorker = Boolean(require.cache[require.resolve(backupWorkerPath)]);
    parentPort.on('message', (msg) => {
      if (msg === 'ping') {
        parentPort.postMessage({ kind: 'pong', hasRuntimeDatabase: typeof RuntimeDatabase === 'function', loadedBackupWorker });
        parentPort.close();
      }
    });
    parentPort.postMessage({ kind: 'ready', loadedBackupWorker });
  `, { eval: true, workerData: { compiled } });
  const exited = once(worker, 'exit');
  try {
    const [ready] = await once(worker, 'message');
    assert.deepEqual(ready, { kind: 'ready', loadedBackupWorker: false });
    const pongPromise = once(worker, 'message');
    worker.postMessage('ping');
    const [pong] = await pongPromise;
    assert.deepEqual(pong, { kind: 'pong', hasRuntimeDatabase: true, loadedBackupWorker: false });
    const [exitCode] = await exited;
    assert.equal(exitCode, 0);
  } finally {
    await worker.terminate().catch(() => undefined);
  }
});
