import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createConfigurationRoot,
  removeConfigurationRoot,
  withRuntime,
  kernelFile,
  repo,
  NOW
} from './fixtures/runtime-merge-fixture.mjs';

function instrumentDatabase(database) {
  const counts = {
    snapshot: 0,
    snapshotAll: 0,
    toolFactsSnapshot: 0,
    toolOutcomeListQueries: 0
  };
  const origSnapshot = database.snapshot.bind(database);
  const origSnapshotAll = database.snapshotAll.bind(database);
  const origToolFacts = database.toolFactsSnapshot.bind(database);
  database.snapshot = async (queries, ...rest) => {
    counts.snapshot += 1;
    if (Array.isArray(queries)) {
      for (const query of queries) {
        if (query?.domain === 'ToolOutcome' && query?.kind === 'list') {
          counts.toolOutcomeListQueries += 1;
        }
      }
    }
    return origSnapshot(queries, ...rest);
  };
  database.snapshotAll = async (...args) => {
    counts.snapshotAll += 1;
    return origSnapshotAll(...args);
  };
  database.toolFactsSnapshot = async (...args) => {
    counts.toolFactsSnapshot += 1;
    return origToolFacts(...args);
  };
  return {
    counts,
    reset() {
      counts.snapshot = 0;
      counts.snapshotAll = 0;
      counts.toolFactsSnapshot = 0;
      counts.toolOutcomeListQueries = 0;
    },
    restore() {
      database.snapshot = origSnapshot;
      database.snapshotAll = origSnapshotAll;
      database.toolFactsSnapshot = origToolFacts;
    }
  };
}

test('EffectControlPlane sequential finalization stays O(N) with zero snapshotAll and enforces order', async (t) => {
  const { EffectControlPlane, ToolCallOrderBlockedError } = kernelFile('effectControlPlane.js');
  const env = await createConfigurationRoot();
  t.after(async () => removeConfigurationRoot(env.root));

  await withRuntime(env.current, async (database, store) => {
    const effects = new EffectControlPlane(database, store, { now: () => NOW });
    const convId = 'conv-hotpath-effect';
    const turnId = 'turn-hotpath-effect';
    const leaseId = 'lease-hotpath-effect';

    await database.transaction([
      repo('Conversation').insert({
        id: convId, title: 'hotpath', status: 'active', created_at: NOW, updated_at: NOW
      }),
      repo('Turn').insert({
        id: turnId, conversation_id: convId, status: 'active',
        created_at: NOW, updated_at: NOW, terminal_at: null
      }),
      repo('ExecutionLease').insert({
        id: leaseId, conversation_id: convId, turn_id: turnId,
        owner_id: 'owner-1', host_boot_id: 'boot-1', generation: 1n,
        acquired_at: NOW, expires_at: '2099-01-01T00:00:00.000Z'
      })
    ]);

    const spy = instrumentDatabase(database);
    const totalCalls = 12;
    for (let i = 1; i <= totalCalls; i += 1) {
      const toolCallId = `call-seq-${i}`;
      await effects.createToolCall({
        source: { kind: 'internal', key: `create-${i}` },
        toolCallId,
        turnId,
        toolName: 'read',
        arguments: { path: `file-${i}.txt` }
      });
      const settled = await effects.settleWithoutEffect({
        source: { kind: 'internal', key: `settle-${i}` },
        toolCallId,
        status: 'succeeded',
        detail: { ok: true, index: i }
      });
      assert.equal(settled.status, 'succeeded');
      assert.equal(settled.terminal?.toolCallId, toolCallId);
    }

    // Zero snapshotAll IPCs and O(N) ToolOutcome queries (not O(N^2) = 66+).
    assert.equal(spy.counts.snapshotAll, 0);
    assert.ok(
      spy.counts.toolOutcomeListQueries <= totalCalls * 3,
      `expected O(N) ToolOutcome:list queries, got ${spy.counts.toolOutcomeListQueries}`
    );

    // Ordering guard: a later call cannot finalize while an earlier call has no ToolOutcome.
    await effects.createToolCall({
      source: { kind: 'internal', key: 'create-order-1' },
      toolCallId: 'call-order-1',
      turnId,
      toolName: 'read',
      arguments: { path: 'a.txt' }
    });
    await effects.createToolCall({
      source: { kind: 'internal', key: 'create-order-2' },
      toolCallId: 'call-order-2',
      turnId,
      toolName: 'read',
      arguments: { path: 'b.txt' }
    });
    await assert.rejects(
      () => effects.prepareTerminalPlan('call-order-2', 'succeeded', { ok: true }),
      ToolCallOrderBlockedError
    );
    spy.restore();
  });
});

test('readOrderedTurnInputMessages preserves message_seq order with zero snapshotAll IPCs', async (t) => {
  const { readOrderedTurnInputMessages } = kernelFile('turnInputMessages.js');
  const env = await createConfigurationRoot();
  t.after(async () => removeConfigurationRoot(env.root));

  await withRuntime(env.current, async (database) => {
    const convId = 'conv-turn-inputs';
    const turnId = 'turn-inputs';
    await database.transaction([
      repo('Conversation').insert({
        id: convId, title: 'inputs', status: 'active', created_at: NOW, updated_at: NOW
      }),
      repo('Turn').insert({
        id: turnId, conversation_id: convId, status: 'active',
        created_at: NOW, updated_at: NOW, terminal_at: null
      }),
      repo('Message').insert({ id: 'msg-b', created_at: NOW, updated_at: NOW, deleted_at: null }),
      repo('Message').insert({ id: 'msg-a', created_at: NOW, updated_at: NOW, deleted_at: null }),
      repo('MessagePartOfConversation').insert({
        id: 'mp-b', conversation_id: convId, message_id: 'msg-b', message_seq: '2', created_at: NOW
      }),
      repo('MessagePartOfConversation').insert({
        id: 'mp-a', conversation_id: convId, message_id: 'msg-a', message_seq: '1', created_at: NOW
      }),
      repo('MessageTurnLink').insert({
        id: 'mtl-1', turn_id: turnId, message_id: 'msg-b', role: 'input', created_at: NOW
      }),
      repo('MessageTurnLink').insert({
        id: 'mtl-2', turn_id: turnId, message_id: 'msg-a', role: 'input', created_at: NOW
      })
    ]);

    const spy = instrumentDatabase(database);
    const ordered = await readOrderedTurnInputMessages(database, turnId);
    assert.deepEqual(ordered.map((entry) => entry.link.message_id), ['msg-a', 'msg-b']);
    assert.equal(spy.counts.snapshotAll, 0);
    assert.equal(spy.counts.snapshot, 2);

    spy.reset();
    const orderedWithHint = await readOrderedTurnInputMessages(database, turnId, convId);
    assert.deepEqual(orderedWithHint.map((entry) => entry.link.message_id), ['msg-a', 'msg-b']);
    assert.equal(spy.counts.snapshotAll, 0);
    assert.equal(spy.counts.snapshot, 2);
    spy.restore();
  });
});

test('OccurrenceReader batches tool_call and tool_result occurrence lookups with zero snapshotAll', async (t) => {
  const { readContextHandleOccurrenceCatalog } = kernelFile('contextHandleOccurrenceEvidence.js');
  const { CURRENT_MODEL_HANDLE_IDENTITY_CONTRACT_REVISION } = kernelFile('modelHandleCatalog.js');
  const env = await createConfigurationRoot();
  t.after(async () => removeConfigurationRoot(env.root));

  await withRuntime(env.current, async (database, store) => {
    const convId = 'conv-occ';
    const turnId = 'turn-occ';
    const authId = 'auth-occ';
    const reqId = 'req-occ';
    const msgId = 'msg-occ';
    const revId = 'rev-occ';
    const callId = 'call-occ';
    const resultId = 'res-occ';

    const [recipeObj, argsObj, resultObj, authObj] = await store.prepareBatch(database, [
      {
        content: JSON.stringify({
          kind: 'reliable-agent-turn',
          round: '1',
          modelHandleCatalog: {
            identityContractRevision: CURRENT_MODEL_HANDLE_IDENTITY_CONTRACT_REVISION,
            entries: [{ kind: 'process', ref: 'P1', target: 'proc-abc' }],
            retiredRefs: []
          }
        }),
        contentType: 'application/vnd.limcode.model-request-recipe+json'
      },
      {
        content: JSON.stringify({ processRef: 'P1' }),
        contentType: 'application/vnd.limcode.tool-arguments+json'
      },
      {
        content: JSON.stringify({ toolCallId: callId, status: 'succeeded', detail: { processId: 'proc-abc' } }),
        contentType: 'application/vnd.limcode.tool-model-result+json'
      },
      {
        content: JSON.stringify({ turnId }),
        contentType: 'application/vnd.limcode.authority-snapshot+json'
      }
    ]);

    const contentSteps = [recipeObj, argsObj, resultObj, authObj]
      .filter((item) => item.insert)
      .map((item) => item.insert);

    await database.transaction([
      ...contentSteps,
      repo('Conversation').insert({
        id: convId, title: 'occ', status: 'active', created_at: NOW, updated_at: NOW
      }),
      repo('Turn').insert({
        id: turnId, conversation_id: convId, status: 'active',
        created_at: NOW, updated_at: NOW, terminal_at: null
      }),
      repo('AuthoritySnapshot').insert({
        id: authId, turn_id: turnId, content_object_id: authObj.metadata.id, created_at: NOW
      }),
      repo('ModelRequest').insert({
        id: reqId, turn_id: turnId, request_seq: '1', status: 'prepared', terminal_state: null,
        provider_id: 'p', model_id: 'm', context_window_tokens: 100000n, compression_threshold_tokens: 80000n,
        estimated_context_tokens: 100n, authority_snapshot_id: authId, settings_snapshot_object_id: null,
        recipe_object_id: recipeObj.metadata.id, usage_json: null,
        stream_stats_json: { attemptSeq: '1', socketGeneration: '0', retryReason: null },
        created_at: NOW, updated_at: NOW
      }),
      repo('Operation').insert({
        id: 'op-occ', owner_kind: 'model_request', owner_id: reqId, tool_call_id: null,
        operation_seq: 1n, status: 'pending', created_at: NOW, updated_at: NOW
      }),
      repo('Attempt').insert({
        id: 'att-occ', operation_id: 'op-occ', attempt_seq: 1n, status: 'pending',
        created_at: NOW, updated_at: NOW, completed_at: null
      }),
      repo('Message').insert({ id: msgId, created_at: NOW, updated_at: NOW, deleted_at: null }),
      repo('MessageRevision').insert({
        id: revId, message_id: msgId, revision_seq: '1', role: 'tool',
        content_object_id: resultObj.metadata.id, created_at: NOW
      }),
      repo('ToolCall').insert({
        id: callId, turn_id: turnId, call_seq: '1', tool_name: 'bash', status: 'terminal',
        arguments_object_id: argsObj.metadata.id, created_at: NOW, updated_at: NOW
      }),
      repo('ToolCallSourceLink').insert({
        id: 'tcsl-occ', tool_call_id: callId, model_request_id: reqId, message_id: msgId,
        provider_call_id: 'pc-1', provider_ordinal: 0n, batch_id: 'b-1', batch_ordinal: 0n,
        thought_signature: null, created_at: NOW
      }),
      repo('ToolModelResult').insert({
        id: resultId, tool_call_id: callId, message_revision_id: revId, created_at: NOW
      })
    ]);

    const emptyBase = {
      entries: [],
      retiredRefs: [],
      identityContractRevision: CURRENT_MODEL_HANDLE_IDENTITY_CONTRACT_REVISION
    };
    const spy = instrumentDatabase(database);

    const callCatalog = await readContextHandleOccurrenceCatalog(
      database,
      store,
      { kind: 'tool_call', toolCallId: callId },
      emptyBase
    );
    assert.deepEqual(callCatalog.entries, [{ kind: 'process', ref: 'P1', target: 'proc-abc' }]);
    assert.equal(spy.counts.snapshotAll, 0);
    assert.ok(spy.counts.snapshot <= 3, `expected <= 3 batched snapshots for tool_call, got ${spy.counts.snapshot}`);

    spy.reset();
    const resultCatalog = await readContextHandleOccurrenceCatalog(
      database,
      store,
      { kind: 'tool_result', toolCallId: callId, toolModelResultId: resultId },
      emptyBase
    );
    assert.deepEqual(resultCatalog.entries, [{ kind: 'process', ref: 'P1', target: 'proc-abc' }]);
    assert.equal(spy.counts.snapshotAll, 0);
    assert.ok(spy.counts.snapshot <= 3, `expected <= 3 batched snapshots for tool_result, got ${spy.counts.snapshot}`);
    spy.restore();
  });
});
