import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import test from 'node:test';
import { serialize } from 'node:v8';
import { startService } from './fixtures/ci-storage-authority.mjs';
import { createBehaviorRuntime, ReliableConversationRunner, repo as behaviorRepo } from './fixtures/runtime-behavior-fixture.mjs';

const require = createRequire(import.meta.url);
const compiled = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT ?? 'dist/extension');
const kernel = require(path.join(compiled, 'backend/reliableKernel/index.js'));
const shared = require(path.join(compiled, 'shared/reliableKernelClientFeed.js'));
const NativeDatabase = require('better-sqlite3');
const {
  ExternalClientCommits,
  sendExternalCommitWakeup
} = require(path.join(compiled, 'backend/reliableKernel/externalClientCommits.js'));
const {
  runtimeHostLivenessDirectory
} = require(path.join(compiled, 'backend/reliableKernel/runtimeHostControl.js'));
const {
  ReliableChildAgentCoordinator
} = require(path.join(compiled, 'backend/reliableKernel/childAgentCoordinator.js'));

const NOW = '2026-10-25T00:00:00.000Z';
const insert = (domain, record) => kernel.DOMAIN_REPOSITORIES.domain(domain).insert(record);
const update = (domain, id, patch) => kernel.DOMAIN_REPOSITORIES.domain(domain).update(id, patch);

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForCondition(predicate, timeoutMs = 4_000, message = 'Timed out waiting for condition.') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(10);
  }
  throw new Error(message);
}

function sendRawFrame(port, payloadBuffer, declaredLength = payloadBuffer.length, timeoutMs = 200) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: '127.0.0.1', port });
    let closed = false;
    let received = Buffer.alloc(0);
    const done = (result) => {
      if (closed) return;
      closed = true;
      socket.destroy();
      resolve(result);
    };
    socket.on('data', (chunk) => { received = Buffer.concat([received, chunk]); });
    socket.once('error', () => done({ ok: false, bytes: received.length }));
    socket.once('close', () => done({ ok: received.length > 0, bytes: received.length }));
    socket.setTimeout(timeoutMs, () => done({ ok: false, timeout: true, bytes: received.length }));
    socket.once('connect', () => {
      const header = Buffer.allocUnsafe(4);
      header.writeUInt32BE(declaredLength);
      socket.write(header);
      if (payloadBuffer.length > 0) socket.write(payloadBuffer);
    });
  });
}

async function openSeededDatabase(t, prefix = 'limcode-stage-c-wakeup-') {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  const root = await kernel.resetCandidateRuntimeRoot(directory);
  const database = await kernel.RuntimeDatabase.open(root.authority);
  t.after(async () => {
    await database.close().catch(() => undefined);
    await fs.rm(directory, { recursive: true, force: true }).catch(() => undefined);
  });
  await database.transaction(['self', 'peer'].flatMap((id) => [
    insert('Conversation', { id, title: id, status: 'active', created_at: NOW, updated_at: NOW }),
    insert('Turn', {
      id: `${id}-turn`,
      conversation_id: id,
      status: 'terminated',
      created_at: NOW,
      updated_at: NOW,
      terminal_at: NOW
    })
  ]));
  return { directory, root, database };
}

test('(a1) loopback wakeup bell wakes a peer RuntimeDatabase and idle BoundedClientFeed well before 1s/15s poll interval', { timeout: 15_000 }, async (t) => {
  const { database } = await openSeededDatabase(t, 'limcode-wakeup-cross-host-');

  // Start a real peer Host process on the same Runtime root BEFORE connecting the feed so
  // writer membership is stable (testing bounded navigation-only delta via wakeup bell).
  const service = startService(database, { name: 'wakeup-bell-peer' });
  t.after(async () => { await service.stop().catch(() => undefined); });
  await service.ready;
  await service.command('writer-open');

  // Use production defaults: 1_000ms active, 15_000ms idle.
  const feed = new kernel.BoundedClientFeed(database);
  t.after(() => feed.close());

  const frames = [];
  let onFrame;
  const connection = await feed.connect({
    activeConversationId: 'self',
    send(frame) {
      frames.push(frame);
      onFrame?.(frame);
    }
  });
  const initialApplied = shared.applyReliableKernelDataMessage(
    shared.createEmptyReliableKernelClientState(),
    frames[0]
  );
  assert.equal(initialApplied.snapshotRequired, false);
  feed.acknowledge(initialApplied.ack);

  // Mutate an unrelated conversation from the peer Host WITHOUT calling feed.pollExternalCommits().
  // Because this feed is idle (15_000ms timer), arriving well under 800ms proves loopback wakeup bell works!
  let nextFramePromise = new Promise((resolve) => { onFrame = resolve; });
  const navStartMs = performance.now();
  await service.command('mutate', {
    steps: [update('Conversation', 'peer', { title: 'Wakeup Bell Title', updated_at: '2026-10-25T00:01:00.000Z' })]
  });
  const navFrame = await Promise.race([
    nextFramePromise,
    delay(800).then(() => { throw new Error('Loopback wakeup bell did not wake peer BoundedClientFeed before 800ms.'); })
  ]);
  const navElapsedMs = performance.now() - navStartMs;
  assert.ok(navElapsedMs < 800, `Expected wakeup <800ms (well before 1s/15s poll), got ${navElapsedMs.toFixed(1)}ms`);
  assert.equal(navFrame.type, shared.RELIABLE_KERNEL_CHANGES_MESSAGE);
  const appliedNav = shared.applyReliableKernelDataMessage(initialApplied.state, navFrame);
  assert.equal(appliedNav.snapshotRequired, false);
  assert.equal(appliedNav.state.records.Conversation.peer.title, 'Wakeup Bell Title');
  feed.acknowledge({ ...connection, messageSeq: navFrame.messageSeq });

  // Also verify a relevant active-conversation mutation from the peer triggers a fast snapshot refresh via wakeup bell.
  nextFramePromise = new Promise((resolve) => { onFrame = resolve; });
  const snapStartMs = performance.now();
  await service.command('mutate', {
    steps: [update('Turn', 'self-turn', { updated_at: '2026-10-25T00:02:00.000Z' })]
  });
  const snapFrame = await Promise.race([
    nextFramePromise,
    delay(800).then(() => { throw new Error('Loopback wakeup bell did not refresh relevant snapshot before 800ms.'); })
  ]);
  const snapElapsedMs = performance.now() - snapStartMs;
  assert.ok(snapElapsedMs < 800, `Expected snapshot wakeup <800ms, got ${snapElapsedMs.toFixed(1)}ms`);
  assert.equal(snapFrame.type, shared.RELIABLE_KERNEL_SNAPSHOT_MESSAGE);
  feed.acknowledge({ ...connection, messageSeq: snapFrame.messageSeq });
});

test('(a2) wakeup server rejects invalid tokens/hostBootId/oversized frames, coalesces bursts, and unreachable peers never fail local commits', { timeout: 15_000 }, async (t) => {
  let wakeups = 0;
  const server = new ExternalClientCommits();
  await server.start('secret-token', async () => undefined, {
    hostBootId: 'host-alpha',
    wakeupMinIntervalMs: 35,
    onWakeup: () => { wakeups += 1; }
  });
  t.after(() => server.close());

  // 1. Invalid token rejected.
  assert.equal(
    await sendExternalCommitWakeup({ hostBootId: 'host-alpha', livenessId: 'wrong-token', clientCommitPort: server.port }),
    false
  );
  // 2. Mismatched hostBootId rejected.
  assert.equal(
    await sendExternalCommitWakeup({ hostBootId: 'host-other', livenessId: 'secret-token', clientCommitPort: server.port }),
    false
  );
  // 3. Unknown request kind rejected.
  await sendRawFrame(server.port, serialize({ kind: 'parallel-delta', token: 'secret-token', hostBootId: 'host-alpha' }));
  // 4. Oversized frame (>1024 bytes) rejected without invoking onWakeup.
  const hugeBody = serialize({
    kind: 'wakeup',
    token: 'secret-token',
    hostBootId: 'host-alpha',
    padding: 'x'.repeat(2048)
  });
  await sendRawFrame(server.port, hugeBody);
  // 5. Oversized declared header length rejected immediately.
  await sendRawFrame(server.port, Buffer.from('tiny'), 2 * 1024 * 1024);
  await delay(30);
  assert.equal(wakeups, 0, 'invalid/mismatched/oversized wakeup requests must never trigger onWakeup');

  // 6. Valid wakeup fires immediately.
  assert.equal(
    await sendExternalCommitWakeup({ hostBootId: 'host-alpha', livenessId: 'secret-token', clientCommitPort: server.port }),
    true
  );
  assert.equal(wakeups, 1);

  // 7. Burst of 10 valid wakeups coalesces via wakeupMinIntervalMs into at most 1 trailing wakeup.
  const burstResults = await Promise.all(
    Array.from({ length: 10 }, () =>
      sendExternalCommitWakeup({ hostBootId: 'host-alpha', livenessId: 'secret-token', clientCommitPort: server.port })
    )
  );
  assert.ok(burstResults.every(Boolean));
  assert.equal(wakeups, 1, 'burst inside coalesce window must not synchronously fan out');
  await delay(60);
  assert.equal(wakeups, 2, 'burst must coalesce into a single trailing wakeup');

  // 8. Unreachable (ECONNREFUSED) and hanging/blackhole peers never stall or fail local commits.
  const { database } = await openSeededDatabase(t, 'limcode-wakeup-unreachable-');
  const closedServer = net.createServer();
  await new Promise((resolve) => closedServer.listen(0, '127.0.0.1', resolve));
  const deadPort = closedServer.address().port;
  await new Promise((resolve) => closedServer.close(resolve));

  const blackholeSockets = new Set();
  const blackholeServer = net.createServer((socket) => {
    blackholeSockets.add(socket);
    socket.on('error', () => undefined);
    socket.once('close', () => blackholeSockets.delete(socket));
    // Intentionally never reply to simulate a stalled peer.
  });
  await new Promise((resolve) => blackholeServer.listen(0, '127.0.0.1', resolve));
  const blackholePort = blackholeServer.address().port;
  t.after(() => {
    for (const s of blackholeSockets) s.destroy();
    blackholeServer.close();
  });

  const livenessDir = runtimeHostLivenessDirectory(database.binding.paths);
  const deadReg = path.join(livenessDir, 'dead-port-peer.json');
  const hangReg = path.join(livenessDir, 'blackhole-peer.json');
  await fs.writeFile(deadReg, JSON.stringify({
    kind: 'limcode-runtime-host-liveness',
    dataSetId: database.binding.dataSetId,
    rootInstanceId: database.binding.rootInstanceId,
    rootGeneration: database.binding.rootGeneration,
    hostBootId: 'dead-port-peer',
    livenessId: 'dead-token',
    processId: process.pid,
    startedAt: NOW,
    heartbeatAt: NOW,
    clientCommitPort: deadPort
  }));
  await fs.writeFile(hangReg, JSON.stringify({
    kind: 'limcode-runtime-host-liveness',
    dataSetId: database.binding.dataSetId,
    rootInstanceId: database.binding.rootInstanceId,
    rootGeneration: database.binding.rootGeneration,
    hostBootId: 'blackhole-peer',
    livenessId: 'hang-token',
    processId: process.pid,
    startedAt: NOW,
    heartbeatAt: NOW,
    clientCommitPort: blackholePort
  }));

  const commitStartMs = performance.now();
  for (let i = 1; i <= 5; i += 1) {
    await database.transaction([
      update('Conversation', 'self', { title: `Local Commit ${i}`, updated_at: `2026-10-25T00:03:0${i}.000Z` })
    ]);
  }
  const commitElapsedMs = performance.now() - commitStartMs;
  assert.ok(commitElapsedMs < 500, `Local commits must stay non-blocking despite unreachable/stalled peers (took ${commitElapsedMs.toFixed(1)}ms)`);
});

test('(b) dropped wakeup bell and short-lived peer writer still converge via .client-membership and safety-net poll', { timeout: 15_000 }, async (t) => {
  const { database } = await openSeededDatabase(t, 'limcode-wakeup-fallback-');
  const feed = new kernel.BoundedClientFeed(database, {
    activePollIntervalMs: 80,
    idlePollIntervalMs: 140
  });
  const peerDb = new NativeDatabase(database.binding.paths.databasePath);
  const notices = new ExternalClientCommits();
  await notices.start('silent-peer-token', async () => undefined);
  const livenessDir = runtimeHostLivenessDirectory(database.binding.paths);
  const regPath = path.join(livenessDir, 'silent-peer.json');
  await fs.writeFile(regPath, JSON.stringify({
    kind: 'limcode-runtime-host-liveness',
    dataSetId: database.binding.dataSetId,
    rootInstanceId: database.binding.rootInstanceId,
    rootGeneration: database.binding.rootGeneration,
    hostBootId: 'silent-peer',
    livenessId: 'silent-peer-token',
    processId: process.pid,
    startedAt: NOW,
    heartbeatAt: NOW,
    clientCommitPort: notices.port
  }));
  t.after(async () => {
    feed.close();
    peerDb.close();
    notices.close();
    await fs.rm(regPath, { force: true }).catch(() => undefined);
  });

  const frames = [];
  const connection = await feed.connect({
    activeConversationId: 'self',
    send(frame) { frames.push(frame); }
  });
  const initialApplied = shared.applyReliableKernelDataMessage(
    shared.createEmptyReliableKernelClientState(),
    frames[0]
  );
  feed.acknowledge(initialApplied.ack);

  // Part 1: Dropped wakeup bell (peer commits + records notice, never rings wakeup port).
  peerDb.prepare('UPDATE conversation SET title = ? WHERE id = ?').run('Safety-Net Title', 'peer');
  const peerRow = peerDb.prepare('SELECT * FROM conversation WHERE id = ?').get('peer');
  notices.record({
    commitSeq: '0',
    allocatedSequences: [],
    changes: [{ domain: 'Conversation', id: 'peer', kind: 'upsert', record: peerRow }]
  });
  await waitForCondition(() => frames.length >= 2, 2_000, 'Safety-net poll did not converge dropped wakeup bell.');
  assert.equal(frames[1].type, shared.RELIABLE_KERNEL_CHANGES_MESSAGE);
  const afterDrop = shared.applyReliableKernelDataMessage(initialApplied.state, frames[1]);
  assert.equal(afterDrop.state.records.Conversation.peer.title, 'Safety-Net Title');
  feed.acknowledge({ ...connection, messageSeq: frames[1].messageSeq });

  // Part 2: Short-lived peer opens, commits to 'self-turn', updates .client-membership, and exits without ringing.
  peerDb.prepare('UPDATE turn SET updated_at = ? WHERE id = ?').run('2026-10-25T00:05:00.000Z', 'self-turn');
  peerDb.prepare('UPDATE turn SET updated_at = ? WHERE id = ?').run('2026-10-25T00:05:00.000Z', 'peer-turn');
  const peerTurnRow = peerDb.prepare('SELECT * FROM turn WHERE id = ?').get('peer-turn');
  notices.record({
    commitSeq: '0',
    allocatedSequences: [],
    changes: [{ domain: 'Turn', id: 'peer-turn', kind: 'upsert', record: peerTurnRow }]
  });
  await fs.writeFile(path.join(livenessDir, '.client-membership'), 'short-lived-peer-exited');
  await waitForCondition(() => frames.length >= 3, 2_000, 'Short-lived peer commit did not converge via .client-membership.');
  assert.equal(frames[2].type, shared.RELIABLE_KERNEL_SNAPSHOT_MESSAGE);
  feed.acknowledge({ ...connection, messageSeq: frames[2].messageSeq });
});

test('(c) ReliableConversationRunner fires childDeadlineAt, deferredRecovery, and pendingLeaseHandBacks on time with 0 DB commits; ChildCoordinator slows/releases cleanly', { timeout: 15_000 }, async (t) => {
  const f = await createBehaviorRuntime('stage-c-runner-liveness');
  t.after(async () => { await f.close(); });

  const takeovers = [];
  const runner = new ReliableConversationRunner(f.app, 'stage-c-runner-liveness');
  runner.setConversationTakeover(
    async (conversationId) => { takeovers.push(conversationId); },
    { includeChildExecutions: true }
  );
  t.after(() => runner.dispose());

  const convId = 'conv-liveness-check';
  const turnId = 'turn-liveness-check';
  await f.app.database.transaction([
    behaviorRepo('Conversation').insert({ id: convId, title: 'Liveness', status: 'active', created_at: NOW, updated_at: NOW }),
    behaviorRepo('Turn').insert({
      id: turnId,
      conversation_id: convId,
      status: 'active',
      created_at: NOW,
      updated_at: NOW,
      terminal_at: null
    })
  ]);
  const baselineVersion = await f.app.database.externalDataVersion();

  // 1. childDeadlineAt fires on time with 0 DB commits.
  const origObserve = runner.observeWaitingWake.bind(runner);
  const dueAt = Date.now() + 180;
  runner.observeWaitingWake = async () => ({
    externalDataVersion: baselineVersion,
    fingerprint: 'stable-fp',
    childDeadlineAt: dueAt
  });
  runner.waitingOwned.set(turnId, {
    conversationId: convId,
    turnId,
    externalDataVersion: baselineVersion,
    wakeFingerprint: 'stable-fp',
    childDeadlineAt: dueAt
  });
  runner.ensureExternalWakePolling();
  assert.ok(runner.unsubscribeExternalVersion, 'waitingOwned turn must keep active external subscription');

  await waitForCondition(() => takeovers.includes(convId), 2_500, 'childDeadlineAt did not fire on time with 0 DB commits.');
  assert.equal(await f.app.database.externalDataVersion(), baselineVersion, '0 external DB commits occurred');

  // Clear waitingOwned -> subscription releases cleanly when truly idle.
  runner.waitingOwned.delete(turnId);
  runner.observeWaitingWake = origObserve;
  runner.ensureExternalWakePolling();
  assert.equal(runner.unsubscribeExternalVersion, undefined, 'idle runner must release external version subscription');

  // 2. deferredRecovery fires on time with 0 DB commits (and releases when settled).
  let recoveryProbes = 0;
  const origRecoveryFacts = runner.recoveryFactsUnlessDeleted.bind(runner);
  runner.recoveryFactsUnlessDeleted = async () => {
    recoveryProbes += 1;
    return undefined; // marks candidate gone so it retires on first poll
  };
  runner.deferredRecovery.set('deferred-turn-1', { conversationId: convId, turnId: 'deferred-turn-1' });
  runner.ensureExternalWakePolling();
  await waitForCondition(() => recoveryProbes >= 1 && runner.deferredRecovery.size === 0, 2_000, 'deferredRecovery did not fire with 0 DB commits.');
  runner.recoveryFactsUnlessDeleted = origRecoveryFacts;
  assert.equal(runner.externalWakeTimer, undefined, 'idle runner must clear wake timer after deferredRecovery settles');

  // 3. pendingLeaseHandBacks fires on time with 0 DB commits and releases cleanly.
  let handBackCalls = 0;
  const origReleaseWaiting = runner.releaseWaitingTurn.bind(runner);
  const origEligibility = f.app.database.conversationOwners.executionEligibility.bind(f.app.database.conversationOwners);
  f.app.database.conversationOwners.executionEligibility = async () => 'ineligible';
  runner.releaseWaitingTurn = async (_cid, tid) => {
    handBackCalls += 1;
    runner.pendingLeaseHandBacks.delete(tid);
    runner.ensureExternalWakePolling();
    return 'released';
  };
  runner.pendingLeaseHandBacks.set('handback-turn-1', convId);
  runner.ensureExternalWakePolling();
  await waitForCondition(() => handBackCalls >= 1 && runner.pendingLeaseHandBacks.size === 0, 2_000, 'pendingLeaseHandBacks did not fire with 0 DB commits.');
  f.app.database.conversationOwners.executionEligibility = origEligibility;
  runner.releaseWaitingTurn = origReleaseWaiting;
  assert.equal(runner.externalWakeTimer, undefined, 'idle runner must clear wake timer after pendingLeaseHandBacks settles');

  // 4. ReliableChildAgentCoordinator marks idle when only background recoveryPollingNeeded is set,
  // switches to fast when activeTurns/waitingOwned are present, and releases when completely idle.
  const subEvents = [];
  const origSub = f.app.database.subscribeExternalDataVersion.bind(f.app.database);
  f.app.database.subscribeExternalDataVersion = (listener, options) => {
    const entry = { pollIntervalMs: options?.pollIntervalMs, idlePollIntervalMs: options?.idlePollIntervalMs, idle: options?.idle, unsubscribed: false };
    subEvents.push(entry);
    const sub = origSub(listener, options);
    const wrapped = () => {
      entry.unsubscribed = true;
      sub();
    };
    wrapped.setIdle = (next) => {
      entry.idle = next;
      sub.setIdle(next);
    };
    wrapped.setPollIntervalMs = (ms) => sub.setPollIntervalMs(ms);
    return wrapped;
  };
  t.after(() => { f.app.database.subscribeExternalDataVersion = origSub; });

  const coordinator = new ReliableChildAgentCoordinator({
    database: f.app.database,
    effects: f.app.runtime.effects,
    children: f.app.runtime.children,
    answers: f.app.runtime.answers,
    deliveries: f.app.runtime.deliveries,
    modelProvider: f.app.modelProvider,
    turns: f.app.turns,
    agentLoop: f.app.agentLoop,
    agents: { async resolve() { return { agentId: 'a', agentType: 'default' }; } },
    modelProfiles: { async initializeConversation() { return { created: true }; } }
  });
  t.after(async () => { await coordinator.dispose(); });

  // Only recoveryPollingNeeded -> subscribes as idle with idlePollIntervalMs = 2000ms.
  coordinator.recoveryPollingNeeded = true;
  coordinator.ensureRecoveryPolling();
  assert.equal(subEvents.length, 1);
  assert.equal(subEvents[0].pollIntervalMs, 500);
  assert.equal(subEvents[0].idlePollIntervalMs, 2000);
  assert.equal(subEvents[0].idle, true);

  // Active child turn -> switches immediately to fast (idle = false).
  coordinator.activeTurns.set('child-turn-1', Promise.resolve({ terminalStatus: 'completed' }));
  coordinator.ensureRecoveryPolling();
  assert.equal(subEvents[0].idle, false);

  // Active child finishes, recoveryPollingNeeded still true -> returns to idle = true.
  coordinator.activeTurns.delete('child-turn-1');
  coordinator.ensureRecoveryPolling();
  assert.equal(subEvents[0].idle, true);

  // Completely idle -> unsubscribes cleanly.
  coordinator.recoveryPollingNeeded = false;
  coordinator.ensureRecoveryPolling();
  assert.equal(subEvents[0].unsubscribed, true);
});

test('(d) true-idle BoundedClientFeed dramatically reduces externalDataVersion polls while pollExternalCommits() still detects direct SQLite writes immediately', { timeout: 15_000 }, async (t) => {
  const { database } = await openSeededDatabase(t, 'limcode-true-idle-feed-');
  const peerDb = new NativeDatabase(database.binding.paths.databasePath);
  t.after(() => peerDb.close());

  let versionCalls = 0;
  const origExternalDataVersion = database.externalDataVersion.bind(database);
  database.externalDataVersion = async () => {
    versionCalls += 1;
    return origExternalDataVersion();
  };

  // Part 1: Default BoundedClientFeed (1_000ms active / 15_000ms idle) performs 0 timer polls over 1,250ms while truly idle.
  const defaultFeed = new kernel.BoundedClientFeed(database);
  t.after(() => defaultFeed.close());
  const defaultFrames = [];
  const defaultConn = await defaultFeed.connect({
    activeConversationId: 'self',
    send(frame) { defaultFrames.push(frame); }
  });
  defaultFeed.acknowledge({ ...defaultConn, messageSeq: defaultFrames[0].messageSeq });

  versionCalls = 0;
  await delay(1_250);
  assert.equal(versionCalls, 0, `True-idle default BoundedClientFeed must perform 0 timer externalDataVersion polls over 1.25s, got ${versionCalls}`);
  defaultFeed.disconnect(defaultConn.sessionId);

  // Part 2: Dynamic active <-> idle transitions and immediate direct SQLite write detection via pollExternalCommits().
  const feed = new kernel.BoundedClientFeed(database, {
    activePollIntervalMs: 40,
    idlePollIntervalMs: 60_000
  });
  t.after(() => feed.close());

  const frames = [];
  const conn = await feed.connect({
    activeConversationId: 'self',
    send(frame) { frames.push(frame); }
  });
  feed.acknowledge({ ...conn, messageSeq: frames[0].messageSeq });

  // Idle visible session -> 0 timer polls over 160ms.
  versionCalls = 0;
  await delay(160);
  assert.equal(versionCalls, 0, 'idle visible session should have 0 timer polls');

  // Direct unregistered SQLite write detected immediately via pollExternalCommits().
  peerDb.prepare('UPDATE conversation SET title = ? WHERE id = ?').run('Direct SQLite Write', 'self');
  await feed.pollExternalCommits();
  await waitForCondition(() => frames.length >= 2, 1_000, 'pollExternalCommits did not emit refreshed snapshot for direct SQLite write.');
  assert.equal(frames[1].type, shared.RELIABLE_KERNEL_SNAPSHOT_MESSAGE);
  assert.equal(
    frames[1].projections.navigationSummary.conversations.find((c) => c.id === 'self').title,
    'Direct SQLite Write'
  );
  feed.acknowledge({ ...conn, messageSeq: frames[1].messageSeq });

  // Start an active Turn in 'self' -> feed transitions to active (40ms polling).
  await database.transaction([
    insert('Turn', {
      id: 'self-active-turn',
      conversation_id: 'self',
      status: 'active',
      created_at: NOW,
      updated_at: NOW,
      terminal_at: null
    })
  ]);
  await waitForCondition(() => frames.length >= 3, 1_000);
  feed.acknowledge({ ...conn, messageSeq: frames[2].messageSeq });

  versionCalls = 0;
  await delay(180);
  assert.ok(versionCalls >= 2, `Expected fast polling while active Turn is visible, got ${versionCalls} polls`);

  // Pause session (hidden tab) while Turn is still active -> returns to idle (0 timer polls).
  feed.pause(conn.sessionId);
  versionCalls = 0;
  await delay(160);
  assert.equal(versionCalls, 0, 'paused session must drop back to idle polling even while Turn is active');

  // Resume session while Turn is still active -> fast polling resumes.
  feed.resume(conn.sessionId);
  versionCalls = 0;
  await delay(180);
  assert.ok(versionCalls >= 2, `Expected fast polling after resuming active session, got ${versionCalls} polls`);

  // Terminate the active Turn -> returns cleanly to idle (0 timer polls).
  await database.transaction([
    update('Turn', 'self-active-turn', { status: 'terminated', terminal_at: NOW, updated_at: '2026-10-25T00:06:00.000Z' })
  ]);
  await waitForCondition(() => frames.length >= 4, 1_000);
  feed.acknowledge({ ...conn, messageSeq: frames[3].messageSeq });

  versionCalls = 0;
  await delay(160);
  assert.equal(versionCalls, 0, 'session must return to idle polling once active Turn terminates');
});
