import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

// Count the real worker's executed statements, including cached statements, without changing
// production sources or the shared build. The preload transforms only this child process's
// CommonJS modules in memory; workers inherit --require. No SQL parameters or elapsed times.
const PRELOAD = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const compiled = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT || 'dist/extension');
const runtime = path.join(compiled, 'backend/reliableKernel');
const Database = Module.createRequire(path.join(runtime, 'databaseWorker.js'))('better-sqlite3');
const probe = new Database(':memory:');
const prototype = Object.getPrototypeOf(probe.prepare('SELECT 1'));
for (const method of ['get', 'all', 'iterate', 'run']) {
  const original = prototype[method];
  prototype[method] = function (...args) {
    if (globalThis.__writerObservation) globalThis.__writerObservation.statements.push({
      method, reader: this.reader, sql: this.source.replace(/\s+/g, ' ').trim()
    });
    return original.apply(this, args);
  };
}
probe.close();
const summarizeSteps = steps => (steps || []).flatMap(step => step.kind === 'savepoint'
  ? summarizeSteps(step.steps)
  : [{ kind: step.kind, domain: step.domain, id: step.id || step.row?.id,
      status: step.patch?.status || step.row?.status }]);
globalThis.__beginWriterObservation = request => {
  globalThis.__writerObservation = { kind: request.kind, modelRequestId: request.input?.modelRequestId,
    checkpointKind: request.input?.checkpointKind, checkpointId: request.input?.checkpointId,
    terminalState: request.input?.terminalState,
    steps: summarizeSteps(request.steps), statements: [], modelRequestDecodes: 0, identityDecodes: 0 };
};
globalThis.__finishWriterObservation = () => {
  fs.appendFileSync(process.env.LIMCODE_TEST_WRITER_OBSERVATIONS,
    JSON.stringify(globalThis.__writerObservation) + '\n');
  globalThis.__writerObservation = undefined;
};
const originalJs = Module._extensions['.js'];
const replaceOne = (source, before, after) => {
  if (before instanceof RegExp) {
    const matches = [...source.matchAll(new RegExp(before.source, before.flags.includes('g') ? before.flags : before.flags + 'g'))];
    if (matches.length !== 1) throw new Error('Writer observation hook changed: ' + before);
    return source.replace(before, after);
  }
  if (source.split(before).length !== 2) throw new Error('Writer observation hook changed: ' + before);
  return source.replace(before, after);
};
const hookModelRequestDecode = source => replaceOne(source, /\bdecode\([a-zA-Z_$][\w$]*\)\s*\{/, match => match + '\n'
  + 'if (this.schema.key === "ModelRequest" && globalThis.__writerObservation) '
  + 'globalThis.__writerObservation.modelRequestDecodes += 1;');
const hookIdentityDecode = source => replaceOne(source, 'function decodeModelStreamIdentity(value) {',
  'function decodeModelStreamIdentity(value) {\n'
  + 'if (globalThis.__writerObservation) globalThis.__writerObservation.identityDecodes += 1;');
Module._extensions['.js'] = (module, filename) => {
  if (![path.join(runtime, 'databaseWorker.js'), path.join(runtime, 'repositories.js'),
        path.join(runtime, 'runtimeModelRequestAggregate.js')].includes(filename)) {
    return originalJs(module, filename);
  }
  let source = fs.readFileSync(filename, 'utf8');
  if (path.basename(filename) === 'databaseWorker.js') {
    source = replaceOne(source, 'measuringRequest = measurement;',
      'measuringRequest = measurement; globalThis.__beginWriterObservation(request);');
    source = replaceOne(source, /measuringRequest = (?:undefined|void 0);/,
      match => 'globalThis.__finishWriterObservation(); ' + match);
    if (source.includes('function decodeModelStreamIdentity(value) {')) {
      source = hookModelRequestDecode(source);
      source = hookIdentityDecode(source);
    }
  } else if (path.basename(filename) === 'repositories.js') {
    source = hookModelRequestDecode(source);
  } else {
    source = hookIdentityDecode(source);
  }
  module._compile(source, filename);
};
`;

async function observeWriter() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'limcode-writer-observation-'));
  const preload = path.join(directory, 'observe.cjs');
  const observations = path.join(directory, 'statements.jsonl');
  try {
    await fs.writeFile(preload, PRELOAD);
    const child = spawn(process.execPath, ['--require', preload, fileURLToPath(import.meta.url), '--writer-fixture'], {
      cwd: process.cwd(), env: { ...process.env, LIMCODE_TEST_WRITER_OBSERVATIONS: observations },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const status = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve(code));
    });
    assert.equal(status, 0, stderr || stdout);
    const result = JSON.parse(stdout);
    const records = (await fs.readFile(observations, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const summary = record => {
      assert.ok(record, 'expected worker call was observed');
      const reads = record.statements.filter(statement => statement.reader && /^(?:SELECT|WITH)\b/i.test(statement.sql));
      const aggregateReads = reads.filter(statement => /\b(?:FROM|JOIN)\s+"?(?:model_request|operation|attempt|model_stream_fence)"?\b/i.test(statement.sql));
      return { reads: reads.length, aggregateReads: aggregateReads.length,
        modelRequestDecodes: record.modelRequestDecodes, identityDecodes: record.identityDecodes,
        aggregateSql: aggregateReads.map(statement => statement.sql) };
    };
    const requestStep = (record, id, kind, status) => record.kind === 'transaction'
      && record.steps.some(step => step.domain === 'ModelRequest' && step.id === id
        && step.kind === kind && (!status || step.status === status));
    const stream = (id, kind, checkpointId) => records.find(record => record.kind === 'modelStreamEvent'
      && record.modelRequestId === id && record.checkpointKind === kind
      && (!checkpointId || record.checkpointId === checkpointId));
    return {
      create: summary(records.find(record => requestStep(record, result.completedId, 'insert'))),
      openSocket: summary(records.find(record => record.kind === 'openSocketGeneration' && record.modelRequestId === result.completedId)),
      activity: summary(records.find(record => record.kind === 'modelStreamActivity' && record.modelRequestId === result.completedId)),
      outputDelta: summary(stream(result.completedId, 'output_delta')),
      completed: summary(stream(result.completedId, 'terminal_summary')),
      duplicate: summary(records.filter(record => record.kind === 'modelStreamEvent'
        && record.checkpointId === result.terminalCheckpointId).at(-1)),
      oldAttempt: summary(stream(result.completedId, 'output_delta', 'writer-old-attempt')),
      oldSocket: summary(stream(result.completedId, 'output_delta', 'writer-old-socket')),
      cancel: summary(records.find(record => record.kind === 'cancelCurrentModelRequest' && record.modelRequestId === result.cancelledId
        && record.terminalState === 'cancelled-by-user')),
      cancelTerminal: summary(records.filter(record => record.kind === 'cancelCurrentModelRequest'
        && record.modelRequestId === result.cancelledId).at(-1)),
      retry: summary(records.find(record => requestStep(record, result.retriedId, 'update', 'retrying'))),
      retryCompleted: summary(stream(result.retriedId, 'terminal_summary')),
      failed: summary(records.find(record => requestStep(record, result.failedId, 'update', 'terminal')))
    };
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

async function exerciseWriter() {
  const { openProviderRuntimeFixture } = await import('./fixtures/ci-model-provider-runtime.mjs');
  const { kernel } = await import('./fixtures/ci-model-provider-support.mjs');
  const { default: Database } = await import('better-sqlite3');
  const fixture = await openProviderRuntimeFixture();
  const database = fixture.app.database;
  const provider = fixture.app.modelProvider;
  const commitStream = database.commitModelStreamEvent.bind(database);
  let terminalInput, deltaInput;
  database.commitModelStreamEvent = (input, options) => {
    if (input.checkpointKind === 'terminal_summary') terminalInput = input;
    if (input.checkpointKind === 'output_delta') deltaInput = input;
    return commitStream(input, options);
  };
  const prepare = async (name, retryPolicy) => {
    await fixture.createConversation(name);
    const { turnId } = await fixture.input(name, 'Inspect the current request.', { retryPolicy });
    const created = await fixture.request(name, turnId, `${name}-request`);
    const [lease] = await fixture.rows('ExecutionLease', { turn_id: turnId });
    return { id: created.modelRequestId, fence: { id: lease.id, conversationId: name, turnId,
      ownerId: lease.owner_id, hostBootId: lease.host_boot_id, generation: BigInt(lease.generation) } };
  };
  const dispatch = (request, sendFullRequest) => kernel.runWithExecutionLeaseFence(request.fence,
    () => provider.dispatch(request.id, { providerId: 'compatible', sendFullRequest }));
  const completedEvent = { kind: 'completed', streamSeq: '3',
    content: { role: 'model', parts: [{ text: 'Completed.' }] }, usage: { input_tokens: 4, output_tokens: 2 } };
  try {
    const completed = await prepare('writer-completed');
    const outcome = await dispatch(completed, async (request, controls) => {
      const activity = await database.recordModelStreamActivity({ modelRequestId: completed.id,
        attemptSeq: BigInt(request.attemptSeq), socketGeneration: BigInt(request.socketGeneration),
        streamSeq: 1n, observedAt: Date.now(), now: new Date().toISOString() });
      assert.equal(activity.accepted, true);
      await controls.onEvent({ kind: 'output_delta', streamSeq: '2', content: { text: 'Completed.' } });
      const oldAttempt = await commitStream({ ...deltaInput, checkpointId: 'writer-old-attempt',
        attemptSeq: BigInt(request.attemptSeq) + 1n });
      assert.equal(oldAttempt.ignoredReason, 'old-attempt');
      const oldSocket = await commitStream({ ...deltaInput, checkpointId: 'writer-old-socket',
        socketGeneration: BigInt(request.socketGeneration) + 1n });
      assert.equal(oldSocket.ignoredReason, 'old-socket-generation');
      await controls.onEvent(completedEvent);
    });
    assert.equal(outcome.terminalState, 'completed');
    const firstTerminalInput = terminalInput;
    const duplicate = await kernel.runWithExecutionLeaseFence(completed.fence, () => commitStream(firstTerminalInput));
    assert.equal(duplicate.ignoredReason, 'duplicate');
    assert.equal((await fixture.rows('ModelStreamFence', { model_request_id: completed.id })).length, 1);
    const checkpoints = kernel.DOMAIN_REPOSITORIES.domain('ModelStreamCheckpoint');
    const prune = (generation, checkpointId) => kernel.runWithExecutionLeaseFence(completed.fence,
      () => database.transaction([checkpoints.pruneAfterTerminalFence(completed.id,
        firstTerminalInput.attemptSeq, generation, checkpointId)]));
    await assert.rejects(prune(firstTerminalInput.socketGeneration + 1n, firstTerminalInput.checkpointId),
      /matching terminal fence identity/);
    await assert.rejects(prune(firstTerminalInput.socketGeneration, deltaInput.checkpointId),
      /matching terminal summary/);
    await prune(firstTerminalInput.socketGeneration, firstTerminalInput.checkpointId);

    const cancelled = await prepare('writer-cancelled');
    await assert.rejects(dispatch(cancelled, async () => {
      const [operation] = await fixture.rows('Operation', { owner_kind: 'model_request', owner_id: cancelled.id });
      const [attempt] = await fixture.rows('Attempt', { operation_id: operation.id });
      const sql = new Database(database.binding.paths.databasePath);
      try {
        // Loading transition rows once must not bypass their terminal-state rules. Corrupt only
        // this fixture's row; a failed cancellation must roll back its earlier Attempt update.
        for (const [table, id, domain] of [['operation', operation.id, 'Operation'], ['attempt', attempt.id, 'Attempt']]) {
          sql.prepare(`UPDATE ${table} SET status = 'completed' WHERE id = ?`).run(id);
          try {
            await assert.rejects(database.cancelCurrentModelRequest({ modelRequestId: cancelled.id,
              terminalState: 'invalid-transition', now: new Date().toISOString() }),
            new RegExp(`${domain} status cannot transition from completed to cancelled`));
            assert.equal((await fixture.rows('ModelRequest', { id: cancelled.id }))[0].status, 'streaming');
            if (table === 'operation') {
              assert.equal((await fixture.rows('Attempt', { id: attempt.id }))[0].status, 'running');
            }
          } finally { sql.prepare(`UPDATE ${table} SET status = 'running' WHERE id = ?`).run(id); }
        }
      } finally { sql.close(); }
      assert.equal((await database.cancelCurrentModelRequest({ modelRequestId: cancelled.id,
        terminalState: 'cancelled-by-user', now: new Date().toISOString() })).cancelled, true);
    }), { name: 'AbortError' });
    const alreadyTerminal = await kernel.runWithExecutionLeaseFence(cancelled.fence,
      () => database.cancelCurrentModelRequest({ modelRequestId: cancelled.id,
        terminalState: 'another-cancel', now: new Date().toISOString() }));
    assert.equal(alreadyTerminal.cancelled, false);
    assert.equal(alreadyTerminal.terminalState, 'cancelled-by-user');
    assert.equal((await fixture.rows('ModelStreamFence', { model_request_id: cancelled.id })).length, 0);

    const retried = await prepare('writer-retried', { enabled: true, maxRetries: 1, retryDelayMs: 1 });
    let calls = 0;
    const recovered = await dispatch(retried, async (_request, controls) => {
      if (++calls === 1) throw new kernel.ProviderTransientError('temporary_service_error', 'Retry this request.', true);
      await controls.onEvent(completedEvent);
    });
    assert.equal(calls, 2);
    assert.equal(recovered.terminalState, 'completed');
    const [operation] = await fixture.rows('Operation', { owner_kind: 'model_request', owner_id: retried.id });
    const attempts = (await fixture.rows('Attempt', { operation_id: operation.id }))
      .sort((a, b) => Number(a.attempt_seq) - Number(b.attempt_seq));
    assert.deepEqual(attempts.map(attempt => [String(attempt.attempt_seq), attempt.status]),
      [['1', 'transient_failed'], ['2', 'completed']]);
    assert.ok(attempts.every(attempt => typeof attempt.completed_at === 'string'));
    const [retryFence] = await fixture.rows('ModelStreamFence', { model_request_id: retried.id });
    assert.equal(String(retryFence.attempt_seq), '2');

    const failed = await prepare('writer-failed', { enabled: false, maxRetries: 0 });
    await assert.rejects(dispatch(failed, async () => {
      throw new kernel.ProviderTransientError('temporary_service_error', 'No retry allowance.', true);
    }), /No retry allowance/);
    const [failure] = await fixture.rows('ModelRequest', { id: failed.id });
    assert.equal(failure.status, 'terminal');
    assert.notEqual(failure.terminal_state, 'completed');
    assert.equal((await fixture.rows('ModelStreamFence', { model_request_id: failed.id })).length, 0);
    return { completedId: completed.id, terminalCheckpointId: firstTerminalInput.checkpointId,
      cancelledId: cancelled.id, retriedId: retried.id, failedId: failed.id };
  } finally { await fixture.close(); }
}

if (process.argv.includes('--writer-fixture')) {
  process.stdout.write(JSON.stringify(await exerciseWriter()));
} else if (process.argv.includes('--observe-writer')) {
  process.stdout.write(`${JSON.stringify(await observeWriter(), null, 2)}\n`);
} else {
  test('model request writer reuses rows and stream identities through completion, cancellation, activity and retry', async () => {
    const observed = await observeWriter();
    for (const [name, aggregateReads, modelRequestDecodes, identityDecodes] of [
      ['create', 9, 1, 2], ['openSocket', 7, 2, 2], ['retry', 13, 2, 3], ['failed', 10, 2, 3],
      ['completed', 7, 2, 2], ['retryCompleted', 7, 2, 2], ['cancel', 7, 2, 1],
      ['activity', 3, 2, 2], ['outputDelta', 2, 1, 1],
      ['duplicate', 1, 1, 0], ['oldAttempt', 2, 1, 1], ['oldSocket', 2, 1, 1],
      ['cancelTerminal', 1, 1, 1]
    ]) {
      assert.deepEqual({ aggregateReads: observed[name].aggregateReads,
        modelRequestDecodes: observed[name].modelRequestDecodes, identityDecodes: observed[name].identityDecodes },
      { aggregateReads, modelRequestDecodes, identityDecodes }, `${name}: ${observed[name].aggregateSql.join('\n')}`);
    }
  });
}
