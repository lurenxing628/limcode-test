import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

const require = createRequire(import.meta.url);
const load = name => require(path.join(process.cwd(), 'dist/extension/backend/reliableKernel', name));
const { createRuntimeSchemaSql, RUNTIME_DOMAIN_SCHEMA_BY_KEY } = load('schema/domainManifest.js');
const { DOMAIN_REPOSITORIES } = load('repositories.js');
const { attachRuntimeStatementCache, detachRuntimeStatementCache } = load('runtimeStatementCache.js');
const {
  assertModelRequestAggregate, assertModelRequestAggregateRows, decodeModelRequestAggregateRow,
  decodeModelStreamIdentity, readModelRequestAggregateRelations
} = load('runtimeModelRequestAggregate.js');
const { MergeAggregatePreflight, readMergeModelAggregates } = load('runtimeMergeAggregatePreflight.js');
const NOW = '2026-12-03T02:42:56.000Z';

// Small correctness fixtures use the current production DDL, indexes, FKs and row codecs.
// Query assertions count executed statements, not timings or synthetic workload throughput.
function fixture(t, { empty = false, status = 'prepared', attemptCount = 1, suffix = '' } = {}) {
  const sql = [];
  const database = new Database(':memory:', { verbose: statement => sql.push(statement) });
  database.defaultSafeIntegers(true);
  database.pragma('foreign_keys = ON');
  for (const statement of createRuntimeSchemaSql()) database.exec(statement);
  attachRuntimeStatementCache(database);
  t.after(() => { detachRuntimeStatementCache(database); database.close(); });
  const insert = (domain, value) => {
    const schema = RUNTIME_DOMAIN_SCHEMA_BY_KEY.get(domain);
    const row = DOMAIN_REPOSITORIES.codec(domain).encodeInsert(value);
    const columns = Object.keys(row);
    database.prepare(`INSERT INTO ${schema.table} (${columns.join(',')}) VALUES (${columns.map(column => `@${column}`).join(',')})`).run(row);
  };
  const read = domain => {
    const schema = RUNTIME_DOMAIN_SCHEMA_BY_KEY.get(domain);
    return database.prepare(`SELECT * FROM ${schema.table}`).all().map(raw => DOMAIN_REPOSITORIES.codec(domain).decode(raw));
  };
  if (empty) return { database, sql, insert, read };
  insert('Conversation', { id: 'conversation', title: 'Aggregate correctness', status: 'active', created_at: NOW, updated_at: NOW });
  insert('Turn', { id: 'turn', conversation_id: 'conversation', status: 'active', terminal_at: null, created_at: NOW, updated_at: NOW });
  insert('ContentObject', { id: 'recipe', content_type: 'application/json', sha256: 'existing-fixture-content-identity',
    byte_length: 2n, storage_key: 'fixture-recipe', created_at: NOW });
  const terminal = status === 'terminal';
  const retrying = status === 'retrying';
  const operationStatus = terminal ? 'completed' : status === 'prepared' ? 'pending' : 'running';
  const stats = { attemptSeq: String(attemptCount), socketGeneration: status === 'prepared' || retrying ? '0' : '1', retryReason: null,
    ...(attemptCount > 1 ? { retryMaxAttempts: 10 } : {}), ...(retrying ? { retryDelayMs: 1, retryNotBeforeAt: 1 } : {}) };
  insert('ModelRequest', { id: 'request', turn_id: 'turn', request_seq: 1n, status,
    terminal_state: terminal ? 'completed' : null, provider_id: 'provider', model_id: 'model',
    context_window_tokens: 1000n, compression_threshold_tokens: 900n, estimated_context_tokens: 1n,
    authority_snapshot_id: 'authority', settings_snapshot_object_id: null, recipe_object_id: 'recipe',
    usage_json: { output_tokens: 1 }, stream_stats_json: stats, created_at: NOW, updated_at: NOW });
  insert('Operation', { id: `operation${suffix}`, owner_kind: 'model_request', owner_id: 'request', operation_seq: 1n,
    tool_call_id: null, status: operationStatus, created_at: NOW, updated_at: NOW });
  for (let seq = 1; seq <= attemptCount; seq++) {
    insert('Attempt', { id: `attempt-${seq}${suffix}`, operation_id: `operation${suffix}`, attempt_seq: BigInt(seq),
      status: seq < attemptCount ? 'transient_failed' : retrying ? 'pending' : operationStatus,
      completed_at: seq < attemptCount || terminal ? NOW : null, created_at: NOW, updated_at: NOW });
  }
  if (terminal) insert('ModelStreamFence', { id: `fence${suffix}`, model_request_id: 'request', attempt_seq: BigInt(attemptCount),
    socket_generation: 1n, terminal_stream_seq: 1n, outcome: 'completed', created_at: NOW });
  return { database, sql, insert, read };
}

const invariant = expression => error => error.code === 'RUNTIME_DATA_INVARIANT' && expression.test(error.message);

test('aggregate reads use two indexed statements and decode request JSON only once across eleven Attempts', t => {
  const f = fixture(t, { status: 'retrying', attemptCount: 11 });
  const codec = DOMAIN_REPOSITORIES.codec('ModelRequest');
  const decode = codec.decode.bind(codec);
  let decodes = 0;
  t.mock.method(codec, 'decode', row => { decodes++; return decode(row); });
  f.sql.length = 0;
  assertModelRequestAggregate(f.database, 'request');
  assert.equal(f.sql.length, 2);
  assert.equal(decodes, 1);
  assert.match(f.sql[0], /SELECT \* FROM model_request/);
  assert.match(f.sql[1], /LEFT JOIN model_stream_fence[\s\S]*LEFT JOIN attempt/);
  const request = f.read('ModelRequest')[0];
  const identity = decodeModelStreamIdentity(request.stream_stats_json);
  f.sql.length = 0;
  const before = decodes;
  assertModelRequestAggregate(f.database, 'request', request, identity);
  assert.equal(f.sql.length, 1);
  assert.equal(decodes, before);
  assert.equal(readModelRequestAggregateRelations(f.database, 'request').attempts.length, 11);
});

test('LEFT JOIN preserves an extra Operation without Attempts and a missing first Attempt', t => {
  const f = fixture(t);
  f.insert('Operation', { ...f.read('Operation')[0], id: 'extra-operation', operation_seq: 2n });
  assert.throws(() => assertModelRequestAggregate(f.database, 'request'), invariant(/exactly one Operation/));
  f.database.prepare('DELETE FROM operation WHERE id = ?').run('extra-operation');
  f.database.exec('DELETE FROM attempt');
  assert.throws(() => assertModelRequestAggregate(f.database, 'request'), invariant(/between one and eleven Attempts/));
});

test('Attempt gaps, duplicate sequence numbers, a non-tail identity and excessive cardinality are refused', t => {
  const f = fixture(t, { status: 'retrying', attemptCount: 2 });
  const request = f.read('ModelRequest')[0];
  const relations = readModelRequestAggregateRelations(f.database, 'request');
  const check = (nextRequest, nextRelations) => assertModelRequestAggregateRows('request', nextRequest, nextRelations);
  assert.throws(() => check(request, { ...relations, attempts: [relations.attempts[1]] }), invariant(/not contiguous/));
  assert.throws(() => check(request, { ...relations, attempts: [relations.attempts[0], { ...relations.attempts[0], id: 'duplicate-sequence' }] }), invariant(/not contiguous/));
  assert.throws(() => check({ ...request, stream_stats_json: { ...request.stream_stats_json, attemptSeq: '1' } }, relations), invariant(/contiguous tail/));
  assert.throws(() => check({ ...request, stream_stats_json: { ...request.stream_stats_json, attemptSeq: '3' } }, relations), invariant(/no matching Attempt/));
  const excessive = Array.from({ length: 12 }, (_, index) => ({ ...relations.attempts[0], id: `excess-${index}`, attempt_seq: BigInt(index + 1) }));
  assert.throws(() => check(request, { ...relations, attempts: excessive }), invariant(/between one and eleven Attempts/));
});

test('retry state preserves settled prior Attempts, frozen budget, pending tail and durable delay', t => {
  const f = fixture(t, { status: 'retrying', attemptCount: 3 });
  const request = f.read('ModelRequest')[0];
  const relations = readModelRequestAggregateRelations(f.database, 'request');
  assertModelRequestAggregateRows('request', request, relations);
  for (const prior of [{ ...relations.attempts[0], status: 'running' }, { ...relations.attempts[0], completed_at: null }]) {
    assert.throws(() => assertModelRequestAggregateRows('request', request,
      { ...relations, attempts: [prior, ...relations.attempts.slice(1)] }), invariant(/durably transient_failed/));
  }
  assert.throws(() => assertModelRequestAggregateRows('request', { ...request,
    stream_stats_json: { ...request.stream_stats_json, retryMaxAttempts: 1 } }, relations), invariant(/frozen retry budget/));
  const withoutDelay = { ...request.stream_stats_json };
  delete withoutDelay.retryNotBeforeAt;
  assert.throws(() => assertModelRequestAggregateRows('request', { ...request, stream_stats_json: withoutDelay }, relations), invariant(/Retrying .* inconsistent/));
});

test('completed state requires the exact successful Fence while cancelled and failed states exclude it', t => {
  const f = fixture(t, { status: 'terminal', attemptCount: 2 });
  const request = f.read('ModelRequest')[0];
  const relations = readModelRequestAggregateRelations(f.database, 'request');
  assertModelRequestAggregateRows('request', request, relations);
  for (const fence of [undefined, { ...relations.fence, attempt_seq: 1n }, { ...relations.fence, socket_generation: 2n }, { ...relations.fence, outcome: 'failed' }]) {
    assert.throws(() => assertModelRequestAggregateRows('request', request, { ...relations, fence }), invariant(/Completed .* inconsistent/));
  }
  for (const status of ['cancelled', 'failed']) {
    const terminal = { ...request, terminal_state: `fixture-${status}` };
    const finalRelations = { operations: [{ ...relations.operations[0], status }],
      attempts: [relations.attempts[0], { ...relations.attempts[1], status }], fence: undefined };
    assertModelRequestAggregateRows('request', terminal, finalRelations);
    assert.throws(() => assertModelRequestAggregateRows('request', terminal, { ...finalRelations, fence: relations.fence }), invariant(/cannot have a terminal fence/));
  }
});

test('prepared and streaming aggregates retain their different socket and status requirements', t => {
  for (const status of ['prepared', 'streaming']) {
    const f = fixture(t, { status });
    const request = f.read('ModelRequest')[0];
    const relations = readModelRequestAggregateRelations(f.database, 'request');
    assertModelRequestAggregateRows('request', request, relations);
    assert.throws(() => assertModelRequestAggregateRows('request', { ...request, terminal_state: 'completed' }, relations), invariant(/cannot carry terminal_state/));
    assert.throws(() => assertModelRequestAggregateRows('request', { ...request, stream_stats_json: {
      ...request.stream_stats_json, socketGeneration: status === 'prepared' ? '1' : '0'
    } }, relations), invariant(/aggregate is inconsistent/));
  }
});

test('row and metadata format failures remain data invariants, and SQLite failures remain transient', t => {
  const f = fixture(t);
  f.database.prepare('UPDATE model_request SET usage_json = ? WHERE id = ?').run('{invalid', 'request');
  assert.throws(() => assertModelRequestAggregate(f.database, 'request'), invariant(/JSON|position|property/i));
  const raw = f.database.prepare('SELECT * FROM model_request WHERE id = ?').get('request');
  assert.throws(() => decodeModelRequestAggregateRow('request', { ...raw, usage_json: null, request_seq: 1 }), invariant(/safe integers/));
  f.database.prepare('UPDATE model_request SET usage_json = NULL, stream_stats_json = ? WHERE id = ?')
    .run(JSON.stringify({ attemptSeq: '1', socketGeneration: '0', retryReason: null, unknown: true }), 'request');
  assert.throws(() => assertModelRequestAggregate(f.database, 'request'), invariant(/invalid shape/));
  detachRuntimeStatementCache(f.database);
  const failure = Object.assign(new Error('injected SQLite engine failure'), { code: 'SQLITE_BUSY' });
  t.mock.method(f.database, 'prepare', () => { throw failure; });
  assert.throws(() => assertModelRequestAggregate(f.database, 'request'), error => error === failure);
});

function preflight(t, source, target) {
  const checker = new MergeAggregatePreflight(source.database, {
    async mergeModelAggregates(ids) { return readMergeModelAggregates(target.database, ids); }
  });
  t.after(() => checker.close());
  checker.touch('ModelRequest', { id: 'request' });
  return checker;
}

test('merge validates decoded source and target rows together without relaxing Operation or Attempt uniqueness', async t => {
  const source = fixture(t, { status: 'terminal' });
  const target = fixture(t, { status: 'terminal' });
  await preflight(t, source, target).validate();
  target.database.prepare('UPDATE attempt SET id = ?').run('same-sequence-other-id');
  await assert.rejects(preflight(t, source, target).validate(), invariant(/not contiguous/));
  target.database.prepare('UPDATE attempt SET id = ?').run('attempt-1');
  target.insert('Operation', { ...target.read('Operation')[0], id: 'second-operation', operation_seq: 2n });
  await assert.rejects(preflight(t, source, target).validate(), invariant(/exactly one Operation/));
});

test('merge rejects competing Fences, preserves historical-copy authority and recognizes a missing request', async t => {
  const source = fixture(t, { status: 'terminal' });
  const target = fixture(t, { status: 'terminal' });
  target.database.prepare('UPDATE model_stream_fence SET id = ?').run('other-fence');
  await assert.rejects(preflight(t, source, target).validate(), invariant(/more than one terminal fence/));
  const empty = fixture(t, { empty: true });
  const checker = new MergeAggregatePreflight(source.database, {
    async mergeModelAggregates(ids) { return readMergeModelAggregates(empty.database, ids); }
  });
  t.after(() => checker.close());
  checker.touch('ModelStreamFence', source.read('ModelStreamFence')[0]);
  await assert.rejects(checker.validate(), invariant(/copied in the same transaction/));
  checker.touch('ModelRequest', source.read('ModelRequest')[0]);
  await checker.validate();
  source.database.exec('DELETE FROM model_request');
  await assert.rejects(preflight(t, source, empty).validate(), invariant(/does not exist/));
});
