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

test('single-pass memoized handle catalog matches buildModelHandleCatalog and selectContextHandleBindings bit-for-bit', () => {
  const {
    buildModelHandleCatalog,
    createModelHandleCatalogBuilder,
    prepareModelHandleCatalog,
    scanContextSegmentModelHandles,
    scanImmutableModelHandleValue
  } = kernelFile('modelHandleCatalog.js');
  const {
    selectContextHandleBindings,
    selectContextHandleBindingsFromSelection
  } = kernelFile('contextHandleOccurrenceEvidence.js');

  const scope = {};
  const segments = [
    {
      id: 'seg-1',
      contentObjectId: 'obj-1',
      content: JSON.stringify({
        role: 'user',
        parts: [{ text: 'Check P1 and work-env-alpha and {"processId":"proc-1","nextOutputHandle":"rk-process-output:cur-1"}' }]
      })
    },
    {
      id: 'seg-2',
      contentObjectId: 'obj-2',
      content: JSON.stringify({
        kind: 'agent_collaboration',
        conversationId: 'conv-child-1',
        messageId: 'msg-collab-1',
        answerBridgeId: 'bridge-1',
        note: 'Also references A1 and C1'
      })
    },
    {
      id: 'seg-3',
      contentObjectId: 'obj-3',
      content: JSON.stringify({
        toolCall: { toolName: 'agent_board' },
        channelId: 'chan-1',
        threadId: 'thread-1',
        postId: 'post-1',
        fromEnvironment: 'work-env-beta'
      })
    }
  ];
  const tools = Object.freeze([
    Object.freeze({
      name: 'switch_work_environment',
      description: Object.freeze('Environments: work-env-alpha, work-env-gamma, W1')
    })
  ]);
  const reinjected = 'Reinjected input referencing work-env-delta and M1';
  const nonReinjected = JSON.stringify({ processId: 'proc-2' });
  const seeds = [
    { kind: 'process', ref: 'P1', target: 'proc-seed' }
  ];

  // Baseline two-pass path
  const baselineBuilder = createModelHandleCatalogBuilder(seeds);
  const contextInputSources = segments.map((s) => s.content);
  for (const source of [...contextInputSources, tools, reinjected, nonReinjected]) {
    baselineBuilder.add(source);
  }
  const baselineCatalog = baselineBuilder.finish();
  const baselinePrepared = prepareModelHandleCatalog(baselineCatalog);
  const baselineBindings = selectContextHandleBindings(
    [...contextInputSources, reinjected, tools],
    baselinePrepared
  );

  // New single-pass memoized path (run twice to verify warm cache hit determinism)
  for (let round = 0; round < 2; round += 1) {
    const fastBuilder = createModelHandleCatalogBuilder(seeds);
    for (const seg of segments) {
      fastBuilder.addFacts(scanContextSegmentModelHandles(scope, seg.id, seg.contentObjectId, seg.content), true);
    }
    fastBuilder.addFacts(scanImmutableModelHandleValue(tools), true);
    fastBuilder.addForBindings(reinjected);
    fastBuilder.add(nonReinjected);
    const fastCatalog = fastBuilder.finish();
    const fastPrepared = prepareModelHandleCatalog(fastCatalog);
    const { refs, targets } = fastBuilder.bindingSelection();
    const fastBindings = selectContextHandleBindingsFromSelection(refs, targets, fastPrepared);

    assert.deepEqual(fastCatalog, baselineCatalog);
    assert.deepEqual(fastBindings, baselineBindings);
    assert.deepEqual(fastBuilder.delta(), baselineBuilder.delta());
  }

  // Verify buildModelHandleCatalog parity too
  assert.deepEqual(
    buildModelHandleCatalog([...contextInputSources, tools, reinjected, nonReinjected], seeds),
    baselineCatalog
  );
});

test('frozen authority and request settings caches eliminate repeated DB/CAS reads, freeze values, and invalidate on removal', async () => {
  const configuration = await createConfigurationRoot();
  try {
    await withRuntime(configuration.current, async (database, store) => {
      const { frozenModelSelection, readFrozenTurnAuthority } = kernelFile('frozenAuthority.js');
      const { readRequestSettings, readRequestTurnAuthority } = kernelFile('requestCompressionSettings.js');

      const cid = 'cache-conv';
      const tid = 'cache-turn';
      const authDoc = {
        model: {
          provider: 'openai-responses',
          providerConfigId: 'openai-main',
          modelId: 'gpt-4o',
          maxOutputTokens: 4096
        },
        modelProfile: {
          contextWindowTokens: 128000,
          compressionThresholdTokens: 100000,
          tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
        },
        compression: {
          enabled: false,
          methodKind: 'disabled',
          thresholdTokens: 100000,
          config: { kind: 'disabled' }
        }
      };
      const settingsDoc = {
        requestCompression: {
          model: frozenModelSelection(authDoc),
          modelProfile: {
            contextWindowTokens: 128000,
            compressionThresholdTokens: 80000,
            tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
          },
          compression: {
            enabled: false,
            methodKind: 'disabled',
            thresholdTokens: 80000,
            config: { kind: 'disabled' }
          }
        }
      };
      const authContent = await store.ingest(database, JSON.stringify(authDoc), 'application/json');
      const settingsContent = await store.ingest(database, JSON.stringify(settingsDoc), 'application/json');
      await database.transaction([
        repo('Conversation').insert({ id: cid, title: cid, status: 'active', created_at: NOW, updated_at: NOW }),
        repo('Turn').insert({ id: tid, conversation_id: cid, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
        repo('AuthoritySnapshot').insert({
          id: 'auth-snap-1',
          turn_id: tid,
          content_object_id: authContent.id,
          created_at: NOW
        })
      ]);

      let snapshotCalls = 0;
      const origSnapshot = database.snapshot.bind(database);
      database.snapshot = async (reads) => {
        snapshotCalls += 1;
        return origSnapshot(reads);
      };

      const first = await readFrozenTurnAuthority(database, store, 'auth-snap-1', tid);
      const afterFirst = snapshotCalls;
      assert.ok(afterFirst > 0);
      assert.ok(Object.isFrozen(first));
      assert.ok(Object.isFrozen(first.document));

      const second = await readFrozenTurnAuthority(database, store, 'auth-snap-1', tid);
      assert.equal(snapshotCalls, afterFirst, 'second frozen authority read should hit cache without DB snapshot');
      assert.strictEqual(second, first);

      await assert.rejects(
        () => readFrozenTurnAuthority(database, store, 'auth-snap-1', 'wrong-turn'),
        /AuthoritySnapshot belongs to another Turn/
      );

      const merged1 = await readRequestTurnAuthority(database, store, 'auth-snap-1', tid, settingsContent.id);
      const afterFirstMerge = snapshotCalls;
      const merged2 = await readRequestTurnAuthority(database, store, 'auth-snap-1', tid, settingsContent.id);
      assert.equal(snapshotCalls, afterFirstMerge, 'second merged authority read should hit cache');
      assert.strictEqual(merged2, merged1);
      assert.equal(merged2.document.modelProfile.compressionThresholdTokens, 80000);

      const s1 = await readRequestSettings(database, store, settingsContent.id);
      const s2 = await readRequestSettings(database, store, settingsContent.id);
      assert.equal(snapshotCalls, afterFirstMerge, 'request settings should already be cached');
      assert.strictEqual(s2, s1);

      // Remove conversation -> must invalidate cached AuthoritySnapshot cleanly
      await database.transaction([repo('Conversation').delete(cid)]);
      await assert.rejects(
        () => readFrozenTurnAuthority(database, store, 'auth-snap-1', tid),
        /does not exist/
      );
    });
  } finally {
    await removeConfigurationRoot(configuration.root);
  }
});

test('ReliableContextTokenEstimator incremental prefix projection matches cold projection bit-for-bit', async () => {
  const configuration = await createConfigurationRoot();
  try {
    await withRuntime(configuration.current, async (database, store) => {
      const { ReliableContextTokenEstimator, estimateMaterializedContextTokens } = kernelFile('contextTokenEstimator.js');
      const { ContextSequenceControlPlane } = kernelFile('contextSequence.js');
      const { emptyConversationContextHandleStateStep } = kernelFile('conversationContextHandleState.js');

      const cid = 'est-conv';
      const tid = 'est-turn';
      await database.transaction([
        repo('Conversation').insert({ id: cid, title: cid, status: 'active', created_at: NOW, updated_at: NOW }),
        emptyConversationContextHandleStateStep(cid, NOW),
        repo('Turn').insert({ id: tid, conversation_id: cid, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null })
      ]);

      const context = new ContextSequenceControlPlane(database, store, { now: () => NOW });
      let msgSeq = 0n;
      const appendMsg = async (id, role, parts) => {
        msgSeq += 1n;
        const body = JSON.stringify({ role, parts });
        const content = await store.ingest(database, body, 'application/vnd.limcode.message+json');
        const mut = await context.prepareMessageAppendMutation({
          conversationId: cid,
          messageRevisionId: `${id}-rev`,
          contentObjectId: content.id,
          contentByteLength: content.byte_length
        });
        await database.transaction([
          repo('Message').insert({ id, created_at: NOW, updated_at: NOW, deleted_at: null }),
          repo('MessageRevision').insertWithNextSequence({
            id: `${id}-rev`, message_id: id, role, content_object_id: content.id, created_at: NOW
          }, { column: 'revision_seq', scope: { message_id: id } }),
          repo('MessagePartOfConversation').insert({
            id: `${id}-part`, conversation_id: cid, message_id: id, message_seq: msgSeq, created_at: NOW
          }),
          ...mut.steps
        ]);
        const headSnap = await database.snapshot([
          repo('ConversationContextHeadLink').list({ where: { conversation_id: cid }, limit: 1 })
        ]);
        return headSnap.snapshot[0][0].root_id;
      };

      const root1 = await appendMsg('m1', 'user', [{ text: 'Hello, inspect file a.ts please.' }]);
      const warmEstimator = new ReliableContextTokenEstimator(database, store);
      const coldEstimator = new ReliableContextTokenEstimator(database, store);

      const est1Warm = await warmEstimator.estimateRoot(root1);
      const est1Cold = await coldEstimator.estimateRoot(root1);
      assert.deepEqual(est1Warm, est1Cold);

      // Record completed ModelRequest for root1 with observed usage -> anchors round 2 (root3)
      await appendMsg('m2', 'model', [{ functionCall: { name: 'read', args: { path: 'a.ts' } } }]);
      const { modelRequestAggregate } = await import('./fixtures/runtime-merge-fixture.mjs');
      const recipeContent = await store.ingest(database, JSON.stringify({
        kind: 'reliable-agent-turn',
        modelHandleCatalog: { entries: [] }
      }), 'application/json');
      const reqSteps = modelRequestAggregate(tid, 'req-round-1', 1n, {
        recipe: recipeContent.id,
        body: recipeContent.id,
        checkpoints: 0
      });
      const reqInsert = reqSteps.find((s) => s.domain === 'ModelRequest' && s.kind === 'insert');
      reqInsert.row.usage_json = { prompt_tokens: 150, total_tokens: 180 };
      const argsContent = await store.ingest(database, JSON.stringify({ path: 'a.ts' }), 'application/json');
      const resultContent = await store.ingest(
        database,
        JSON.stringify({ status: 'succeeded', detail: { output: 'export const x = 42;\n'.repeat(20) } }),
        'application/vnd.limcode.tool-model-result+json'
      );
      msgSeq += 1n;
      await database.transaction([
        ...reqSteps,
        repo('ModelRequestMessageLink').insert({
          id: 'req-round-1-msg', model_request_id: 'req-round-1', message_id: 'm2', created_at: NOW
        }),
        repo('ModelContextProjection').insert({
          id: 'req-round-1-proj', owner_kind: 'model_request', owner_id: 'req-round-1',
          root_id: root1, purpose: 'provider-request', created_at: NOW
        }),
        repo('ToolCall').insert({
          id: 'tc-1', turn_id: tid, call_seq: 1n, tool_name: 'read', status: 'terminal',
          arguments_object_id: argsContent.id, created_at: NOW, updated_at: NOW
        }),
        repo('ToolCallSourceLink').insert({
          id: 'tc-1-src', tool_call_id: 'tc-1', model_request_id: 'req-round-1',
          message_id: 'm2', provider_call_id: 'call_1', provider_ordinal: 0n,
          batch_id: 'batch-1', batch_ordinal: 0n, thought_signature: null, created_at: NOW
        }),
        repo('Message').insert({ id: 'm-tool-res', created_at: NOW, updated_at: NOW, deleted_at: null }),
        repo('MessageRevision').insert({
          id: 'm-tool-res-rev', message_id: 'm-tool-res', revision_seq: 1n, role: 'tool',
          content_object_id: resultContent.id, created_at: NOW
        }),
        repo('MessagePartOfConversation').insert({
          id: 'm-tool-res-part', conversation_id: cid, message_id: 'm-tool-res', message_seq: msgSeq, created_at: NOW
        }),
        repo('ToolModelResult').insert({
          id: 'tmr-1', tool_call_id: 'tc-1', message_revision_id: 'm-tool-res-rev',
          created_at: NOW
        })
      ]);
      const appendedPair = await context.appendToolPair({
        conversationId: cid,
        toolCallId: 'tc-1',
        toolModelResultId: 'tmr-1'
      });
      const root3 = appendedPair.rootId;

      const { AttachmentCatalogProjection } = kernelFile('attachmentCatalogProjection.js');
      const materialized3 = await context.materialize(root3);
      const preparedProjection = await new AttachmentCatalogProjection(database).prepare(
        cid,
        materialized3.segments.map((s) => ({ segmentId: s.segmentId }))
      );
      const preparedSource = {
        ...materialized3,
        preparedAttachments: {
          conversationId: cid,
          segmentCount: materialized3.segments.length,
          projection: preparedProjection,
          handles: { entries: [] }
        }
      };

      const est3Warm = await warmEstimator.estimateRoot(root3, preparedSource);
      const est3Cold = await coldEstimator.estimateRoot(root3);
      assert.deepEqual(est3Warm, est3Cold);
      assert.equal(est3Warm.source, 'provider-observed-delta');
      assert.equal(est3Warm.coveredSegmentCount, 2);

      // Second call on same root3 should hit full projection cache + rootSegmentIdsCache identically
      const est3WarmRepeat = await warmEstimator.estimateRoot(root3, preparedSource);
      assert.deepEqual(est3WarmRepeat, est3Cold);
      assert.ok(estimateMaterializedContextTokens(materialized3.segments) > 0);
    });
  } finally {
    await removeConfigurationRoot(configuration.root);
  }
});

test('authority and settings caches guard against concurrent remove during assertUsableBinding and in-flight load, and normalize IDs', async () => {
  const configuration = await createConfigurationRoot();
  try {
    await withRuntime(configuration.current, async (database, store) => {
      const { frozenModelSelection, readFrozenTurnAuthority } = kernelFile('frozenAuthority.js');
      const { readRequestSettings, readRequestTurnAuthority } = kernelFile('requestCompressionSettings.js');

      const cid = 'race-conv';
      const tid = 'race-turn';
      const authDoc = {
        model: {
          provider: 'openai-responses',
          providerConfigId: 'openai-main',
          modelId: 'gpt-4o',
          maxOutputTokens: 4096
        },
        modelProfile: {
          contextWindowTokens: 128000,
          compressionThresholdTokens: 100000,
          tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
        },
        compression: {
          enabled: false,
          methodKind: 'disabled',
          thresholdTokens: 100000,
          config: { kind: 'disabled' }
        }
      };
      const settingsDoc = {
        requestCompression: {
          model: frozenModelSelection(authDoc),
          modelProfile: {
            contextWindowTokens: 128000,
            compressionThresholdTokens: 80000,
            tokenEstimator: { kind: 'utf8-bytes-ceil', bytesPerToken: 4 }
          },
          compression: {
            enabled: false,
            methodKind: 'disabled',
            thresholdTokens: 80000,
            config: { kind: 'disabled' }
          }
        }
      };
      const authContent = await store.ingest(database, JSON.stringify(authDoc), 'application/json');
      const settingsContent = await store.ingest(database, JSON.stringify(settingsDoc), 'application/json');
      await database.transaction([
        repo('Conversation').insert({ id: cid, title: cid, status: 'active', created_at: NOW, updated_at: NOW }),
        repo('Turn').insert({ id: tid, conversation_id: cid, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
        repo('AuthoritySnapshot').insert({
          id: 'auth-race-1',
          turn_id: tid,
          content_object_id: authContent.id,
          created_at: NOW
        })
      ]);

      // Normalized whitespace IDs work consistently and reject empty IDs
      const merged = await readRequestTurnAuthority(database, store, ' auth-race-1 ', ` ${tid} `, ` ${settingsContent.id} `);
      assert.equal(merged.turnId, tid);
      assert.equal(merged.document.modelProfile.compressionThresholdTokens, 80000);
      await assert.rejects(() => readRequestTurnAuthority(database, store, '   ', tid, settingsContent.id), TypeError);
      await assert.rejects(() => readRequestSettings(database, store, '   '), TypeError);

      // Concurrent delete during assertUsableBinding() on cache hit must NOT return the deleted cached value
      const origAssertUsable = database.assertUsableBinding.bind(database);
      let injectedDelete = false;
      database.assertUsableBinding = async () => {
        await origAssertUsable();
        if (!injectedDelete) {
          injectedDelete = true;
          await database.transaction([repo('Conversation').delete(cid)]);
        }
      };
      await assert.rejects(
        () => readFrozenTurnAuthority(database, store, 'auth-race-1', tid),
        /does not exist/
      );
      database.assertUsableBinding = origAssertUsable;

      // Re-insert and verify concurrent delete during in-flight load does NOT re-populate cache
      const cid2 = 'race-conv-2';
      const tid2 = 'race-turn-2';
      await database.transaction([
        repo('Conversation').insert({ id: cid2, title: cid2, status: 'active', created_at: NOW, updated_at: NOW }),
        repo('Turn').insert({ id: tid2, conversation_id: cid2, status: 'active', created_at: NOW, updated_at: NOW, terminal_at: null }),
        repo('AuthoritySnapshot').insert({
          id: 'auth-race-2',
          turn_id: tid2,
          content_object_id: authContent.id,
          created_at: NOW
        })
      ]);
      const origRead = store.read.bind(store);
      let deletedInFlight = false;
      store.read = async (meta) => {
        const bytes = await origRead(meta);
        if (!deletedInFlight) {
          deletedInFlight = true;
          await database.transaction([repo('Conversation').delete(cid2)]);
        }
        return bytes;
      };
      // In-flight load completes from the snapshot it read, but must NOT cache after the concurrent delete
      await readFrozenTurnAuthority(database, store, 'auth-race-2', tid2);
      store.read = origRead;
      await assert.rejects(
        () => readFrozenTurnAuthority(database, store, 'auth-race-2', tid2),
        /does not exist/
      );
    });
  } finally {
    await removeConfigurationRoot(configuration.root);
  }
});

test('cleanupArchivedSpools short-circuits when empty and falls back cleanly when spool_locator differs from Process.id', async () => {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const configuration = await createConfigurationRoot();
  try {
    await withRuntime(configuration.current, async (database, store) => {
      const { ProcessControlPlane } = kernelFile('processEffects.js');
      const { EffectControlPlane } = kernelFile('effectControlPlane.js');
      const authority = configuration.current.authority;
      const effects = new EffectControlPlane(database, store, { now: () => NOW });
      const processes = new ProcessControlPlane(database, store, effects, authority, database.binding, { now: () => NOW });

      // Empty spool root + zero mismatches -> short-circuit without scanning Process table
      let processListCalls = 0;
      const origSnapshotAll = database.snapshotAll.bind(database);
      database.snapshotAll = async (read) => {
        if (read.domain === 'Process' || read.domain === 'ProcessReceipt') processListCalls += 1;
        return origSnapshotAll(read);
      };
      const emptyReport = await processes.cleanupArchivedSpools();
      assert.equal(emptyReport.scanned, 0);
      assert.equal(processListCalls, 0, 'empty spool root must skip full Process/ProcessReceipt scan');

      // Custom spool_locator !== Process.id -> must fall back and remove the archived spool without leaking
      const { processSpoolRoot } = kernelFile('processProtocol.js');
      const spoolRoot = processSpoolRoot(database.binding);
      const customLocator = 'custom-spool-dir-legacy';
      const spoolDir = path.join(spoolRoot, customLocator);
      await fs.mkdir(spoolDir, { recursive: true });
      await fs.writeFile(path.join(spoolDir, 'identity.json'), '{}');

      const pid = 'proc-custom-locator';
      const nonce = '0123456789abcdef0123456789abcdef';
      const digest = 'a'.repeat(64);
      await database.transaction([
        repo('Process').insert({
          id: pid,
          status: 'exited',
          wrapper_nonce: nonce,
          wrapper_pid: 1001n,
          child_pid: 1002n,
          process_group_id: 1001n,
          start_fingerprint: 'fp-1',
          command_digest: digest,
          spool_locator: customLocator,
          retained_bytes: 0n,
          retained_chunks: 0n,
          dropped_bytes: 0n,
          truncated: 0n,
          started_at: NOW,
          updated_at: NOW,
          completed_at: NOW
        }),
        repo('ProcessReceipt').insert({
          id: 'proc-receipt-custom',
          process_id: pid,
          outcome: 'succeeded',
          exit_code: 0n,
          exit_signal: null,
          wrapper_nonce: nonce,
          start_fingerprint: 'fp-1',
          received_at: NOW
        })
      ]);

      const report = await processes.cleanupArchivedSpools();
      assert.equal(report.removed, 1);
      await assert.rejects(() => fs.stat(spoolDir), { code: 'ENOENT' });
    });
  } finally {
    await removeConfigurationRoot(configuration.root);
  }
});

test('dirty-domain convergence triggers taskWaits on Operation commits and receipts on receipt_written EffectIntent commits', async () => {
  const configuration = await createConfigurationRoot();
  try {
    const { ReliableKernelApplication } = kernelFile('runtimeApplication.js');
    const authority = configuration.current.authority;
      const app = await ReliableKernelApplication.open(authority, {
      authorityCompiler: { compile: async () => { throw new Error('unused'); } },
      resolveWorkEnvironment: async () => { throw new Error('unused'); },
      mcpConnections: { list: () => [], get: () => undefined },
      mcpPolicyGate: { evaluate: async () => ({ decision: 'allow' }) },
      attachmentSettings: { getSettings: () => ({ maxInlineBytes: 1024, maxTotalBytes: 4096 }) },
      providers: { get: () => undefined },
      toolDispatcher: {
        definitions: async () => [],
        dispatch: async () => { throw new Error('unused'); },
        dispatchBatch: async () => { throw new Error('unused'); }
      },
      holdRuntimeConvergence: true
    });
    try {
      let taskWaitCalls = 0;
      let receiptCalls = 0;
      app.runtime.recovery.reconcileInterruptedTaskWaits = async () => { taskWaitCalls += 1; return { scanned: 0, settled: 0 }; };
      app.phaseDRecovery.reconcileCommittedFacts = async (_signal, opts) => {
        if (opts?.receipts) receiptCalls += 1;
        return { receipts: 0, toolResults: 0, failed: 0 };
      };
      app.runtime.collaboration.reconcile = async () => undefined;

      // 1) Non-model_request Operation commit -> must mark taskWaits dirty
      await app.database.transaction([
        repo('Operation').insert({
          id: 'op-wait-test',
          owner_kind: 'child_execution',
          owner_id: 'child-1',
          operation_seq: 1n,
          tool_call_id: null,
          status: 'waiting_answer',
          created_at: NOW,
          updated_at: NOW
        })
      ]);
      app.releaseRuntimeConvergence();
      await new Promise((r) => setTimeout(r, 200));
      await app.convergenceTask;
      assert.ok(taskWaitCalls >= 1, 'non-model_request Operation commit must run reconcileInterruptedTaskWaits');

      // 2) Non-file_mutation EffectIntent with dispatch_state='receipt_written' -> must mark receipts dirty
      receiptCalls = 0;
      const reqObj = await app.contentStore.ingest(app.database, '{}', 'application/json');
      await app.database.transaction([
        repo('Attempt').insert({
          id: 'att-receipt-test',
          operation_id: 'op-wait-test',
          attempt_seq: 1n,
          status: 'dispatched',
          created_at: NOW,
          updated_at: NOW,
          completed_at: null
        }),
        repo('EffectIntent').insert({
          id: 'ei-receipt-test',
          attempt_id: 'att-receipt-test',
          effect_kind: 'process_exit',
          request_object_id: reqObj.id,
          dispatch_state: 'receipt_written',
          created_at: NOW,
          updated_at: NOW
        })
      ]);
      await new Promise((r) => setTimeout(r, 200));
      await app.convergenceTask;
      assert.ok(receiptCalls >= 1, 'receipt_written EffectIntent commit must run reconcileReceiptCandidates');
    } finally {
      await app.close();
    }
  } finally {
    await removeConfigurationRoot(configuration.root);
  }
});
