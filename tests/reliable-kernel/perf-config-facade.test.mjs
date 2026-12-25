import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { after, test } from 'node:test';

const require = createRequire(import.meta.url);
const compiled = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT ?? 'dist/extension');

class FileUri {
  constructor(filePath) {
    this.scheme = 'file';
    this.fsPath = path.resolve(filePath);
    this.path = this.fsPath.replaceAll('\\', '/');
  }
  static file(filePath) { return new FileUri(filePath); }
  static parse(value) { return new FileUri(value.replace(/^file:\/\//, '')); }
  static joinPath(root, ...parts) { return new FileUri(path.join(root.fsPath, ...parts)); }
  toString() { return `file://${this.path}`; }
}

class EventEmitter {
  listeners = new Set();
  event = (listener) => { this.listeners.add(listener); return { dispose: () => this.listeners.delete(listener) }; };
  fire(value) { for (const listener of this.listeners) listener(value); }
  dispose() { this.listeners.clear(); }
}

const vscodeMock = {
  Uri: FileUri,
  EventEmitter,
  TabInputText: class {},
  FileType: { File: 1, Directory: 2 },
  window: {},
  workspace: {
    workspaceFolders: [],
    fs: {
      createDirectory: (uri) => fsp.mkdir(uri.fsPath, { recursive: true }),
      readDirectory: async (uri) => (await fsp.readdir(uri.fsPath, { withFileTypes: true }))
        .map((entry) => [entry.name, entry.isDirectory() ? 2 : 1]),
      readFile: (uri) => fsp.readFile(uri.fsPath),
      writeFile: (uri, bytes) => fsp.writeFile(uri.fsPath, bytes),
      delete: (uri) => fsp.rm(uri.fsPath, { recursive: true, force: true })
    }
  }
};

const originalLoad = Module._load;
let recordStore, pathsMod, scopedProfiles, authorityMod, attentionMod, FacadeMod, kernel;
try {
  Module._load = function (request, parent, isMain) {
    return request === 'vscode' ? vscodeMock : originalLoad.call(this, request, parent, isMain);
  };
  recordStore = require(path.join(compiled, 'backend/capabilities/vscodeStorage/recordStore.js'));
  pathsMod = require(path.join(compiled, 'backend/capabilities/vscodeStorage/paths.js'));
  scopedProfiles = require(path.join(compiled, 'backend/reliableKernel/scopedModelProfiles.js'));
  authorityMod = require(path.join(compiled, 'backend/reliableKernel/vscodeConfigurationAuthority.js'));
  attentionMod = require(path.join(compiled, 'backend/application/reliableKernel/interactionAttention.js'));
  FacadeMod = require(path.join(compiled, 'backend/application/reliableKernel/VscodeReliableKernelApplicationFacade.js'));
  kernel = require(path.join(compiled, 'backend/reliableKernel/index.js'));
} finally {
  Module._load = originalLoad;
}

const tmpRoots = [];
after(async () => {
  for (const dir of tmpRoots) await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

async function makeTempRoot(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `limcode-perf-cfg-${prefix}-`));
  tmpRoots.push(dir);
  return dir;
}

test('recordStore：无锁读取不建锁目录，stat 缓存零读盘且跨 Host 写入即时可见，防调用方修改污染缓存', async () => {
  const dir = await makeTempRoot('store');
  const root = FileUri.file(dir);
  const index = FileUri.joinPath(root, 'index.json');
  const initial = Array.from({ length: 20 }, (_, i) => ({ id: `rec-${i}`, name: `Item ${i}`, value: i }));
  await recordStore.saveRecordStore(root, index, initial, 'record', (r) => r.name, { pruneMissing: true });

  const origReadFile = fsp.readFile;
  const origMkdir = fsp.mkdir;
  const origRename = fsp.rename;
  let readCalls = 0;
  let lockOps = 0;
  fsp.readFile = async (target, ...args) => {
    const text = String(target);
    if (text.startsWith(dir) && !text.includes('.lock')) readCalls++;
    return origReadFile(target, ...args);
  };
  fsp.mkdir = async (target, ...args) => {
    if (String(target).includes('.lock')) lockOps++;
    return origMkdir(target, ...args);
  };
  fsp.rename = async (src, dst) => {
    if (String(src).includes('.lock') || String(dst).includes('.lock')) lockOps++;
    return origRename(src, dst);
  };
  try {
    // 1. Warm snapshot read: 0 file reads, 0 lock dirs.
    const snap1 = await recordStore.loadRecordStoreSnapshot(root, index, 'record');
    assert.equal(snap1.records.length, 20);
    assert.ok(snap1.revision.startsWith('sha256:'));
    assert.equal(readCalls, 0, '保存后直接命中 stat 缓存，零 readFile');
    assert.equal(lockOps, 0, '无锁快照读取不创建锁目录');

    // 2. Mutating caller result must not corrupt cache.
    snap1.records[0].name = 'MUTATED_BY_CALLER';
    const snap2 = await recordStore.loadRecordStoreSnapshot(root, index, 'record');
    assert.equal(snap2.records[0].name, 'Item 0');
    assert.equal(snap2.revision, snap1.revision);
    assert.equal(readCalls, 0);

    // 3. Simulated peer-Host write modifying 1 of 20 records: immediately visible (no TTL).
    const rawIndex = JSON.parse(await origReadFile(index.fsPath, 'utf8'));
    const entry0 = rawIndex.records.find((r) => r.id === 'rec-0');
    const peerSavedAt1 = new Date(Date.now() + 5000).toISOString();
    const record0Path = path.join(dir, ...entry0.file.split('/'));
    await fsp.writeFile(record0Path, JSON.stringify({
      schemaVersion: 1,
      savedAt: peerSavedAt1,
      record: { id: 'rec-0', name: 'Peer Updated', value: 999 }
    }) + '\n');
    entry0.updatedAt = peerSavedAt1;
    rawIndex.savedAt = peerSavedAt1;
    const tempIndex1 = `${index.fsPath}.peer1.tmp`;
    await fsp.writeFile(tempIndex1, JSON.stringify(rawIndex, null, 2) + '\n');
    await origRename(tempIndex1, index.fsPath);

    readCalls = 0;
    const snap3 = await recordStore.loadRecordStoreSnapshot(root, index, 'record');
    assert.equal(snap3.records.find((r) => r.id === 'rec-0').name, 'Peer Updated');
    assert.notEqual(snap3.revision, snap1.revision);
    assert.equal(lockOps, 0);

    // 3b. A subsequent peer write at T2 modifying rec-2 reuses the 18 unchanged older entries (updatedAt=T0 !== T1, T2)
    // and only reads index.json + rec-2 (T2) + rec-0 (whose updatedAt equaled previous savedAt T1).
    const entry2 = rawIndex.records.find((r) => r.id === 'rec-2');
    const peerSavedAt2 = new Date(Date.now() + 10_000).toISOString();
    const record2Path = path.join(dir, ...entry2.file.split('/'));
    await fsp.writeFile(record2Path, JSON.stringify({
      schemaVersion: 1,
      savedAt: peerSavedAt2,
      record: { id: 'rec-2', name: 'Peer Updated 2', value: 222 }
    }) + '\n');
    entry2.updatedAt = peerSavedAt2;
    rawIndex.savedAt = peerSavedAt2;
    const tempIndex2 = `${index.fsPath}.peer2.tmp`;
    await fsp.writeFile(tempIndex2, JSON.stringify(rawIndex, null, 2) + '\n');
    await origRename(tempIndex2, index.fsPath);

    readCalls = 0;
    const snap4 = await recordStore.loadRecordStoreSnapshot(root, index, 'record');
    assert.equal(snap4.records.find((r) => r.id === 'rec-2').name, 'Peer Updated 2');
    assert.equal(readCalls, 3, '后续跨 Host 修改只读 index.json、本次修改项及上次同毫秒保守项，复用 18 条历史记录');
    assert.equal(lockOps, 0);

    // 4. Subsequent saveRecordStore compares against stat-validated cache without re-reading all 20 files.
    readCalls = 0;
    const next = snap4.records.map((r) => (r.id === 'rec-1' ? { ...r, value: 111 } : r));
    await recordStore.saveRecordStore(root, index, next, 'record', (r) => r.name, { pruneMissing: true });
    assert.equal(readCalls, 0, 'saveRecordStore 复用 stat 校验缓存，不再二次全盘重读 20 个文件');
  } finally {
    fsp.readFile = origReadFile;
    fsp.mkdir = origMkdir;
    fsp.rename = origRename;
  }
});

test('recordStore：并发写锁中不返回/缓存撕裂快照，同毫秒覆写后不被后续无关写入复用旧缓存，损坏索引走加锁修复', async () => {
  // (a) In-place write under lock: an unlocked cold miss must fall back to the lock and observe the atomic post-commit snapshot.
  const dir1 = await makeTempRoot('torn');
  const root1 = FileUri.file(dir1);
  const index1 = FileUri.joinPath(root1, 'index.json');
  await recordStore.saveRecordStore(root1, index1, [
    { id: 'a', name: 'A', value: 1 },
    { id: 'b', name: 'B', value: 1 }
  ], 'record', (r) => r.name, { pruneMissing: true });

  // Simulate another writer holding index.json.lock while having overwritten A=2 in place before writing B=2 and index.json.
  const indexBefore = JSON.parse(await fsp.readFile(index1.fsPath, 'utf8'));
  const fileA = path.join(dir1, ...indexBefore.records.find((r) => r.id === 'a').file.split('/'));
  const fileB = path.join(dir1, ...indexBefore.records.find((r) => r.id === 'b').file.split('/'));
  let releaseWriter;
  const writerHeld = new Promise((resolve) => { releaseWriter = resolve; });
  let readerResult;
  const writerPromise = recordStore.withRecordStoreTransaction(index1, async () => {
    const savedAt = new Date(Date.now() + 2000).toISOString();
    await fsp.writeFile(fileA, JSON.stringify({ schemaVersion: 1, savedAt, record: { id: 'a', name: 'A', value: 2 } }) + '\n');
    // Force a cold read by using a fresh store path? Actually we already cached index1 — simulate peer touching index1 or test via a brand-new dir2 where cache is cold!
    releaseWriter();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await fsp.writeFile(fileB, JSON.stringify({ schemaVersion: 1, savedAt, record: { id: 'b', name: 'B', value: 2 } }) + '\n');
    const nextIndex = {
      schemaVersion: 1,
      savedAt,
      records: indexBefore.records.map((r) => ({ ...r, updatedAt: savedAt }))
    };
    const tmp = `${index1.fsPath}.tmp-commit`;
    await fsp.writeFile(tmp, JSON.stringify(nextIndex, null, 2) + '\n');
    await fsp.rename(tmp, index1.fsPath);
  });
  await writerHeld;
  // Warm complete cache hit is linearizable at v1 (both a=1 and b=1, never torn a=2,b=1!).
  readerResult = await recordStore.loadRecordStoreSnapshot(root1, index1, 'record');
  assert.deepEqual(readerResult.records.map((r) => r.value), [1, 1], '热缓存命中线性化于提交前，绝不撕裂');
  await writerPromise;

  // Cold miss while lock is held mid-write: must wait on lock and observe consistent [2, 2], never torn [2, 1].
  const dir2 = await makeTempRoot('torn-cold');
  const root2 = FileUri.file(dir2);
  const index2 = FileUri.joinPath(root2, 'index.json');
  const t0 = new Date(Date.now() - 5000).toISOString();
  await fsp.mkdir(path.join(dir2, 'records'), { recursive: true });
  await fsp.writeFile(path.join(dir2, 'records', 'a.json'), JSON.stringify({ schemaVersion: 1, savedAt: t0, record: { id: 'a', name: 'A', value: 1 } }));
  await fsp.writeFile(path.join(dir2, 'records', 'b.json'), JSON.stringify({ schemaVersion: 1, savedAt: t0, record: { id: 'b', name: 'B', value: 1 } }));
  await fsp.writeFile(index2.fsPath, JSON.stringify({
    schemaVersion: 1,
    savedAt: t0,
    records: [
      { id: 'a', file: 'records/a.json', updatedAt: t0 },
      { id: 'b', file: 'records/b.json', updatedAt: t0 }
    ]
  }));
  let coldSignal;
  const coldWriterReady = new Promise((resolve) => { coldSignal = resolve; });
  const coldWriter = recordStore.withRecordStoreTransaction(index2, async () => {
    const t1 = new Date(Date.now() + 2000).toISOString();
    await fsp.writeFile(path.join(dir2, 'records', 'a.json'), JSON.stringify({ schemaVersion: 1, savedAt: t1, record: { id: 'a', name: 'A', value: 2 } }));
    coldSignal();
    await new Promise((resolve) => setTimeout(resolve, 40));
    await fsp.writeFile(path.join(dir2, 'records', 'b.json'), JSON.stringify({ schemaVersion: 1, savedAt: t1, record: { id: 'b', name: 'B', value: 2 } }));
    const tmp = `${index2.fsPath}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify({
      schemaVersion: 1,
      savedAt: t1,
      records: [
        { id: 'a', file: 'records/a.json', updatedAt: t1 },
        { id: 'b', file: 'records/b.json', updatedAt: t1 }
      ]
    }));
    await fsp.rename(tmp, index2.fsPath);
  });
  await coldWriterReady;
  const coldSnap = await recordStore.loadRecordStoreSnapshot(root2, index2, 'record');
  await coldWriter;
  assert.deepEqual(coldSnap.records.map((r) => r.value), [2, 2], '冷读遇写锁回退加锁，等待提交后读到完整 [2, 2]');

  // (b) Same-millisecond stale cache reuse guard:
  // Host 1 caches A(v1) at T1 (index.savedAt === T1, A.updatedAt === T1);
  // Host 2 overwrites A(v2) in the same ms T1, then saves unrelated B at T2 (index.savedAt === T2, A.updatedAt === T1).
  const dir3 = await makeTempRoot('same-ms');
  const root3 = FileUri.file(dir3);
  const index3 = FileUri.joinPath(root3, 'index.json');
  const T1 = '2026-10-20T00:00:00.100Z';
  const T2 = '2026-10-20T00:00:01.200Z';
  await fsp.mkdir(path.join(dir3, 'records'), { recursive: true });
  await fsp.writeFile(path.join(dir3, 'records', 'a.json'), JSON.stringify({ schemaVersion: 1, savedAt: T1, record: { id: 'a', name: 'A-v1' } }));
  await fsp.writeFile(index3.fsPath, JSON.stringify({
    schemaVersion: 1,
    savedAt: T1,
    records: [{ id: 'a', file: 'records/a.json', updatedAt: T1 }]
  }));
  const beforeSameMs = await recordStore.loadRecordStoreSnapshot(root3, index3, 'record');
  assert.equal(beforeSameMs.records[0].name, 'A-v1');
  // Peer overwrites A(v2) at T1, then adds B at T2.
  await fsp.writeFile(path.join(dir3, 'records', 'a.json'), JSON.stringify({ schemaVersion: 1, savedAt: T1, record: { id: 'a', name: 'A-v2' } }));
  await fsp.writeFile(path.join(dir3, 'records', 'b.json'), JSON.stringify({ schemaVersion: 1, savedAt: T2, record: { id: 'b', name: 'B-v1' } }));
  const tmp3 = `${index3.fsPath}.tmp`;
  await fsp.writeFile(tmp3, JSON.stringify({
    schemaVersion: 1,
    savedAt: T2,
    records: [
      { id: 'a', file: 'records/a.json', updatedAt: T1 },
      { id: 'b', file: 'records/b.json', updatedAt: T2 }
    ]
  }));
  await fsp.rename(tmp3, index3.fsPath);
  const afterSameMs = await recordStore.loadRecordStoreSnapshot(root3, index3, 'record');
  assert.equal(afterSameMs.records.find((r) => r.id === 'a').name, 'A-v2', '同毫秒覆写记录不得在后续无关保存时复用旧缓存');

  // (c) Duplicate index entries requiring repair fall back to mutation lock instead of writing unlocked.
  const dir4 = await makeTempRoot('repair');
  const root4 = FileUri.file(dir4);
  const index4 = FileUri.joinPath(root4, 'index.json');
  await fsp.mkdir(path.join(dir4, 'records'), { recursive: true });
  await fsp.writeFile(path.join(dir4, 'records', 'a.json'), JSON.stringify({ schemaVersion: 1, savedAt: T1, record: { id: 'a', name: 'A' } }));
  await fsp.writeFile(index4.fsPath, JSON.stringify({
    schemaVersion: 1,
    savedAt: T1,
    records: [
      { id: 'a', file: 'records/a.json', updatedAt: T1 },
      { id: 'a', file: 'records/a.json', updatedAt: T1 }
    ]
  }));
  const origMkdir4 = fsp.mkdir;
  let repairLockTaken = 0;
  fsp.mkdir = async (target, ...args) => {
    if (String(target).includes('index.json.lock')) repairLockTaken++;
    return origMkdir4(target, ...args);
  };
  try {
    const repaired = await recordStore.loadRecordStoreSnapshot(root4, index4, 'record');
    assert.equal(repaired.records.length, 1);
    assert.ok(repairLockTaken > 0, '索引修复必须回退到资源锁内执行');
  } finally {
    fsp.mkdir = origMkdir4;
  }
});

test('scopedModelProfiles & readModelProfileScope：按索引 ID 精确定位且无锁观测', async () => {
  const dir = await makeTempRoot('scoped');
  const paths = pathsMod.createVscodeStoragePaths(FileUri.file(dir));
  const authority = new authorityMod.VscodeConfigurationAuthority(() => paths);
  const providers = await authority.loadGlobalSettings('llmProviderConfigs');
  const p = { ...providers.settings.configs[0], id: 'p-1', model: 'm-1', models: [{ id: 'm-1', name: 'm-1' }] };
  await authority.saveGlobalSettings('llmProviderConfigs', { configs: [p] }, providers.revision);
  const llm = await authority.loadGlobalSettings('llm');
  await authority.saveGlobalSettings('llm', { activeProviderConfigId: p.id }, llm.revision);

  // Seed 25 conversations' model profiles.
  for (let i = 0; i < 25; i++) {
    await authority.mutations.setModelProfile({
      scopeKind: 'conversation',
      scopeId: `conv-${i}`,
      providerConfigId: p.id,
      provider: p.provider,
      model: 'm-1'
    });
  }

  const origMkdir = fsp.mkdir;
  let lockCreated = 0;
  fsp.mkdir = async (target, ...args) => {
    if (String(target).includes('.configuration-authority.lock')) lockCreated++;
    return origMkdir(target, ...args);
  };
  try {
    const capture = authority.mutations.captureModelProfileRoot();
    const observed = await authority.mutations.readModelProfileScope(
      capture,
      { scopeKind: 'conversation', scopeId: 'conv-7' },
      () => authority.effectiveConversationModel('conv-7', 'main')
    );
    assert.equal(observed.profile?.model, 'm-1');
    assert.equal(observed.effectiveModel?.model, 'm-1');
    assert.equal(lockCreated, 0, '只读 readModelProfileScope 不创建 .configuration-authority.lock');

    const scoped = await scopedProfiles.loadScopedModelProfiles(paths, [{ scopeKind: 'conversation', scopeId: 'conv-12' }]);
    assert.equal(scoped.modelProfileScopeLinks.length, 1);
    assert.equal(scoped.modelProfiles.length, 1);

    // Concurrent .configuration-authority.lock held during readModelProfileScope must fall back to lock (no torn pair).
    const configLockUri = FileUri.joinPath(paths.settingsRootUri, '.configuration-authority');
    let heldSignal;
    const configLockHeld = new Promise((resolve) => { heldSignal = resolve; });
    const holder = recordStore.withRecordStoreTransaction(configLockUri, async () => {
      heldSignal();
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    await configLockHeld;
    const lockedRead = await authority.mutations.readModelProfileScope(
      capture,
      { scopeKind: 'conversation', scopeId: 'conv-7' },
      () => authority.effectiveConversationModel('conv-7', 'main')
    );
    await holder;
    assert.equal(lockedRead.profile?.model, 'm-1');
    assert.ok(lockCreated > 0, '存在活跃配置写锁时 readModelProfileScope 回退加锁，避免撕裂对');
  } finally {
    fsp.mkdir = origMkdir;
  }
});

test('Facade.onRuntimeCommit 增量更新标题并通知侧栏，不再触发 50 条全量历史投影', async () => {
  const Facade = FacadeMod.VscodeReliableKernelApplicationFacade;
  const facade = Object.create(Facade.prototype);
  let projections = 0;
  let historyFired = 0;
  Object.assign(facade, {
    disposed: false,
    productClosing: false,
    historyEntries: [{
      id: 'c-1', title: 'Old Title', preview: '', messageCount: 0, status: 'empty',
      createdAt: 1, updatedAt: 1, isRunning: false
    }],
    originLinks: [],
    historyLeaseSignatures: new Map(),
    interactionLeaseEdges: new attentionMod.InteractionLeaseEdgeTracker('host-1'),
    historyEmitter: { fire() { historyFired++; } },
    product: {
      application: {
        database: {
          hostBootId: 'host-1',
          async conversationHistoryProjection() { projections++; throw new Error('must not project on commit'); }
        }
      }
    }
  });

  facade.onRuntimeCommit({
    observedExternal: false,
    changes: [{
      domain: 'Conversation',
      kind: 'upsert',
      id: 'c-1',
      record: { id: 'c-1', title: 'New Title', updated_at: '2026-10-20T00:00:00.000Z' }
    }]
  });
  assert.equal(facade.getConversationDisplayTitle('c-1'), 'New Title');

  // Default/empty title commit must NOT overwrite a previously cached message-derived title in conversationTitleById.
  facade.conversationTitleById.set('c-derived', 'First User Question');
  facade.onRuntimeCommit({
    observedExternal: false,
    changes: [{
      domain: 'Conversation',
      kind: 'upsert',
      id: 'c-derived',
      record: { id: 'c-derived', title: '新对话', updated_at: '2026-10-20T00:00:01.000Z' }
    }]
  });
  assert.equal(facade.getConversationDisplayTitle('c-derived'), 'First User Question', '默认标题提交不得覆盖已缓存的消息派生标题');

  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(historyFired, 1);
  assert.equal(projections, 0, 'commit 通知侧栏不应触发全量 conversationHistoryProjection');
});

test('SidebarEntryView：同项目切标签页不重置游标不重查，隐藏时暂停刷新、重新可见时补刷一次', async () => {
  const file = path.join(compiled, 'vscode/views/SidebarEntryView.js');
  let now = 0, nextId = 0, provider, receive, visibilityHandler, historyListener;
  const timers = new Map();
  const requests = [];
  let visible = true;
  let currentScope = { kind: 'project', folderUri: 'file:///proj-a' };
  const folders = [{ uri: 'file:///proj-a', name: 'proj-a', index: 0 }];
  const disposable = () => ({ dispose() {} });
  const backend = {
    onDidChangeConversationHistory(fn) { historyListener = fn; return disposable(); },
    onDidRevealConversationHistoryTop() { return disposable(); },
    async getConversationHistoryPage(input) {
      requests.push(input);
      return {
        scope: currentScope,
        entries: [],
        originLinks: [],
        pageInfo: { cursor: input.cursor ?? 'page-1', pageIndex: 0, pageSize: 50, total: 0, hasNext: false, hasPrevious: false }
      };
    },
    getCurrentProjectHistoryScope: () => currentScope,
    getProjectFolderCandidates: () => folders
  };
  const load = vm.runInThisContext(`(function(exports, require, setTimeout, clearTimeout) {${fs.readFileSync(file, 'utf8')}\n})`, { filename: file });
  const exports = {}, localRequire = createRequire(file);
  load(exports, (name) => {
    if (name === 'vscode') return {
      window: { registerWebviewViewProvider(_id, value) { provider = value; return disposable(); }, onDidChangeActiveTextEditor: disposable },
      workspace: { onDidChangeWorkspaceFolders: disposable },
      Uri: { joinPath: () => ({}) }
    };
    if (name === '../panels/MainPanel') return { MainPanel: { onDidChangeConversationPanelState: disposable, getOpenConversationPanelStates: () => [] } };
    if (name === '../webview/getWebviewHtml') return { getWebviewHtml: () => 'ready', getUnavailableWebviewHtml: () => 'unavailable' };
    return localRequire(name);
  }, (fn, delay) => { const key = ++nextId; timers.set(key, { fn, at: now + delay }); return key; }, (key) => timers.delete(key));

  exports.registerSidebarEntryView({ extensionUri: {}, subscriptions: [] }, { wait: async () => backend });
  const webview = {
    options: {},
    html: '',
    onDidReceiveMessage(fn) { receive = fn; return disposable(); },
    async postMessage() { return true; }
  };
  provider.resolveWebviewView({
    webview,
    get visible() { return visible; },
    onDidChangeVisibility(fn) { visibilityHandler = fn; return disposable(); },
    onDidDispose() { return disposable(); }
  });
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const advance = async (ms) => {
    const end = now + ms;
    for (;;) {
      const next = [...timers].filter(([, v]) => v.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      now = next[1].at; timers.delete(next[0]); next[1].fn(); await flush();
    }
    now = end; await flush();
  };

  // Initial load on page-2 cursor.
  receive({ type: 'sidebar.historyPage.get', scopeKind: 'currentProject', cursor: 'page-2' });
  await flush();
  assert.equal(requests.length, 1);

  // Same project scope tab switches: must be a complete no-op.
  provider.refreshWorkspaceContext();
  provider.refreshWorkspaceContext();
  await advance(500);
  assert.equal(requests.length, 1, '同项目切换标签页不应重置游标或重新查询');

  // Hide sidebar: history changes mark dirty but run 0 queries.
  visible = false;
  visibilityHandler();
  historyListener();
  historyListener();
  await advance(1000);
  assert.equal(requests.length, 1, '侧栏隐藏期间不发起后台历史查询');
  assert.equal(timers.size, 0);

  // Reveal sidebar: flushes once immediately with preserved cursor.
  visible = true;
  visibilityHandler();
  await flush();
  assert.equal(requests.length, 2, '侧栏重新可见后立即补刷一次');
  assert.equal(requests[1].cursor, 'page-2');

  // Switching to a different project folder resets cursor and refreshes.
  currentScope = { kind: 'project', folderUri: 'file:///proj-b' };
  provider.refreshWorkspaceContext();
  await advance(200);
  assert.equal(requests.length, 3);
  assert.equal(requests[2].cursor, undefined);

  // Rapid A -> B -> A switch while Project B refresh is in flight must discard stale B response and refresh A.
  currentScope = { kind: 'project', folderUri: 'file:///proj-a' };
  provider.refreshWorkspaceContext();
  await advance(200);
  assert.equal(requests.length, 4);
  let releaseB;
  const holdB = new Promise((resolve) => { releaseB = resolve; });
  const origGetPage = backend.getConversationHistoryPage;
  const postedScopes = [];
  webview.postMessage = async (msg) => { postedScopes.push(msg.history.scope.folderUri); return true; };
  backend.getConversationHistoryPage = async (input) => {
    const scopeAtRequest = currentScope;
    requests.push(input);
    if (scopeAtRequest.folderUri === 'file:///proj-b') await holdB;
    return {
      scope: scopeAtRequest,
      entries: [],
      originLinks: [],
      pageInfo: { cursor: input.cursor ?? 'page-1', pageIndex: 0, pageSize: 50, total: 0, hasNext: false, hasPrevious: false }
    };
  };
  currentScope = { kind: 'project', folderUri: 'file:///proj-b' };
  provider.refreshWorkspaceContext();
  await advance(180); // Starts in-flight request for B.
  currentScope = { kind: 'project', folderUri: 'file:///proj-a' };
  provider.refreshWorkspaceContext(); // Must NOT short-circuit while B is in flight!
  releaseB();
  await flush();
  await advance(200);
  assert.deepEqual(postedScopes, ['file:///proj-a'], '快速 A->B->A 切换必须丢弃迟到的 B 响应并刷新 A');
  backend.getConversationHistoryPage = origGetPage;

  provider.dispose();
});

test('readPendingInteractionAttention：按宿主租约短路径过滤并批量 snapshot', async () => {
  const dir = await makeTempRoot('attention');
  const root = await kernel.resetCandidateRuntimeRoot(dir);
  const database = await kernel.RuntimeDatabase.open(root.authority);
  try {
    const now = '2026-10-20T00:00:00.000Z';
    const repo = (domain) => kernel.DOMAIN_REPOSITORIES.domain(domain);
    const contentStore = kernel.ContentAddressedStore.forDatabase(root.authority, database);
    const promptObj = await contentStore.ingest(database, '{}', 'application/json');
    await database.transaction([
      repo('Conversation').insert({ id: 'conv-1', title: 'Attention Conv', status: 'active', created_at: now, updated_at: now }),
      repo('Turn').insert({ id: 'turn-1', conversation_id: 'conv-1', status: 'active', created_at: now, updated_at: now, terminal_at: null }),
      repo('ExecutionLease').insert({
        id: 'lease-1', conversation_id: 'conv-1', turn_id: 'turn-1', host_boot_id: 'other-host',
        owner_id: 'owner-1', generation: 1n, acquired_at: now, expires_at: '2099-01-01T00:00:00.000Z'
      }),
      repo('InteractionRequest').insert({
        id: 'req-1', request_kind: 'ask_user', status: 'pending', prompt_object_id: promptObj.id, created_at: now, updated_at: now
      }),
      repo('InteractionOwnerLink').insert({
        id: 'link-1', request_id: 'req-1', turn_id: 'turn-1', created_at: now
      })
    ]);

    let snapshotCalls = 0;
    const origSnapshot = database.snapshot.bind(database);
    database.snapshot = async (reads) => { snapshotCalls++; return origSnapshot(reads); };

    // Foreign host holds no leases -> 1 single snapshot IPC!
    const foreignResult = await attentionMod.readPendingInteractionAttention(database, 'this-host');
    assert.deepEqual(foreignResult, []);
    assert.equal(snapshotCalls, 1, '无本宿主租约时仅需 1 次 snapshot IPC');

    // Lease owner host -> batched 4 snapshot IPCs (initial + owners + turn/lease/child + conversations).
    snapshotCalls = 0;
    const ownerResult = await attentionMod.readPendingInteractionAttention(database, 'other-host');
    assert.equal(ownerResult.length, 1);
    assert.equal(ownerResult[0].requestId, 'req-1');
    assert.equal(ownerResult[0].conversationTitle, 'Attention Conv');
    assert.ok(snapshotCalls <= 4, `批量 snapshot 次数应 <= 4，实际 ${snapshotCalls}`);
  } finally {
    await database.close();
  }
});

async function seedConfigAuthority(prefix) {
  const dir = await makeTempRoot(prefix);
  const paths = pathsMod.createVscodeStoragePaths(FileUri.file(dir));
  const authority = new authorityMod.VscodeConfigurationAuthority(() => paths);
  const providers = await authority.loadGlobalSettings('llmProviderConfigs');
  const p = {
    ...providers.settings.configs[0],
    id: 'p-1',
    model: 'm-1',
    models: [
      { id: 'm-1', name: 'm-1' },
      { id: 'm-2', name: 'm-2' },
      { id: 'm-3', name: 'm-3' },
      { id: 'm-4', name: 'm-4' }
    ]
  };
  await authority.saveGlobalSettings('llmProviderConfigs', { configs: [p] }, providers.revision);
  const llm = await authority.loadGlobalSettings('llm');
  await authority.saveGlobalSettings('llm', { activeProviderConfigId: p.id }, llm.revision);
  return { dir, paths, authority, p };
}

test('initializeConversationModelProfile：6 并发合批落盘，锁与索引写入收敛为单次且全量可读', async () => {
  const { paths, authority, p } = await seedConfigAuthority('init-batch-6');
  const profileIndexPath = path.resolve(paths.modelProfilesIndexUri.fsPath);
  const linkIndexPath = path.resolve(paths.modelProfileScopeLinksIndexUri.fsPath);
  const profileRecordsDir = path.resolve(paths.modelProfilesRootUri.fsPath, 'records');
  const linkRecordsDir = path.resolve(paths.modelProfileScopeLinksRootUri.fsPath, 'records');

  const origRename = fsp.rename;
  let configLockAcquires = 0;
  let profileIndexWrites = 0;
  let linkIndexWrites = 0;
  let recordFileWrites = 0;
  fsp.rename = async (src, dst) => {
    const target = path.resolve(String(dst));
    if (target.endsWith('.configuration-authority.lock')) configLockAcquires++;
    if (target === profileIndexPath) profileIndexWrites++;
    if (target === linkIndexPath) linkIndexWrites++;
    if (target.startsWith(`${profileRecordsDir}${path.sep}`) || target.startsWith(`${linkRecordsDir}${path.sep}`)) {
      recordFileWrites++;
    }
    return origRename(src, dst);
  };
  try {
    const childIds = Array.from({ length: 6 }, (_, i) => `child-${i}`);
    const results = await Promise.all(childIds.map((conversationId) =>
      authority.mutations.initializeConversationModelProfile({
        conversationId,
        providerConfigId: p.id,
        provider: p.provider,
        model: 'm-1'
      })
    ));
    assert.deepEqual(results, childIds.map(() => ({ created: true })));
    assert.equal(configLockAcquires, 1, '6 并发初始化应收敛为 1 次配置锁获取');
    assert.equal(profileIndexWrites, 1, '6 并发初始化应仅写 1 次 model-profiles index.json');
    assert.equal(linkIndexWrites, 1, '6 并发初始化应仅写 1 次 model-profile-scope-links index.json');
    assert.equal(recordFileWrites, 12, '应落盘 6 条 profile 记录与 6 条 link 记录');

    const scopes = childIds.map((scopeId) => ({ scopeKind: 'conversation', scopeId }));
    const loaded = await scopedProfiles.loadScopedModelProfiles(paths, scopes);
    assert.equal(loaded.modelProfileScopeLinks.length, 6);
    assert.equal(loaded.modelProfiles.length, 6);
    for (const conversationId of childIds) {
      const link = loaded.modelProfileScopeLinks.find((item) => item.scopeId === conversationId);
      assert.ok(link, `应存在 ${conversationId} 的 active link`);
      const profile = loaded.modelProfiles.find((item) => item.id === link.modelProfileId);
      assert.equal(profile?.model, 'm-1');
      assert.equal(profile?.providerConfigId, p.id);
    }

    // Re-running all 6 concurrently when already persisted must take 1 lock and 0 store writes.
    configLockAcquires = 0;
    profileIndexWrites = 0;
    linkIndexWrites = 0;
    recordFileWrites = 0;
    const second = await Promise.all(childIds.map((conversationId) =>
      authority.mutations.initializeConversationModelProfile({
        conversationId,
        providerConfigId: p.id,
        provider: p.provider,
        model: 'm-2'
      })
    ));
    assert.deepEqual(second, childIds.map(() => ({ created: false })));
    assert.equal(configLockAcquires, 1);
    assert.equal(profileIndexWrites, 0);
    assert.equal(linkIndexWrites, 0);
    assert.equal(recordFileWrites, 0);
  } finally {
    fsp.rename = origRename;
  }
});

test('initializeConversationModelProfile：同批重复 id 首条创建后续 created=false，写失败时同批写依赖项均 reject', async () => {
  const { paths, authority, p } = await seedConfigAuthority('init-batch-dup');
  const firstResults = await Promise.all([
    authority.mutations.initializeConversationModelProfile({
      conversationId: 'conv-dup',
      providerConfigId: p.id,
      provider: p.provider,
      model: 'm-1'
    }),
    authority.mutations.initializeConversationModelProfile({
      conversationId: 'conv-dup',
      providerConfigId: p.id,
      provider: p.provider,
      model: 'm-2'
    }),
    authority.mutations.initializeConversationModelProfile({
      conversationId: 'conv-other',
      providerConfigId: p.id,
      provider: p.provider,
      model: 'm-2'
    })
  ]);
  assert.deepEqual(firstResults, [{ created: true }, { created: false }, { created: true }]);
  const loaded = await scopedProfiles.loadScopedModelProfiles(paths, [
    { scopeKind: 'conversation', scopeId: 'conv-dup' },
    { scopeKind: 'conversation', scopeId: 'conv-other' }
  ]);
  assert.equal(loaded.modelProfiles.find((item) => item.id === 'model-profile:conversation:conv-dup')?.model, 'm-1');
  assert.equal(loaded.modelProfiles.find((item) => item.id === 'model-profile:conversation:conv-other')?.model, 'm-2');

  // Inject an index publish failure: both the creator and the same-batch duplicate must reject,
  // while an already-persisted conversation in the same batch still resolves { created: false }
  // and an earlier per-item validation failure preserves its own error.
  const profileIndexPath = path.resolve(paths.modelProfilesIndexUri.fsPath);
  const origRename = fsp.rename;
  fsp.rename = async (src, dst) => {
    if (path.resolve(String(dst)) === profileIndexPath) {
      throw Object.assign(new Error('simulated index publish EIO'), { code: 'EIO' });
    }
    return origRename(src, dst);
  };
  try {
    const failed = await Promise.allSettled([
      authority.mutations.initializeConversationModelProfile({
        conversationId: 'conv-dup',
        providerConfigId: p.id,
        provider: p.provider,
        model: 'm-3'
      }),
      authority.mutations.initializeConversationModelProfile({
        conversationId: 'conv-bad-thinking',
        providerConfigId: 'missing-provider',
        provider: p.provider,
        model: 'm-1',
        thinkingOverride: { kind: 'openai-effort', value: 'high' }
      }),
      authority.mutations.initializeConversationModelProfile({
        conversationId: 'conv-dup-fail',
        providerConfigId: p.id,
        provider: p.provider,
        model: 'm-1'
      }),
      authority.mutations.initializeConversationModelProfile({
        conversationId: 'conv-dup-fail',
        providerConfigId: p.id,
        provider: p.provider,
        model: 'm-2'
      })
    ]);
    assert.deepEqual(failed[0], { status: 'fulfilled', value: { created: false } }, '同批已存在项不受 saveStore 失败连累');
    assert.equal(failed[1].status, 'rejected');
    assert.match(String(failed[1].reason), /渠道或模型不存在/, '同批前面已判定的单条校验失败保留原错误');
    assert.equal(failed[2].status, 'rejected');
    assert.equal(failed[3].status, 'rejected');
    assert.match(String(failed[2].reason), /simulated index publish EIO/);
    assert.match(String(failed[3].reason), /simulated index publish EIO/);
  } finally {
    fsp.rename = origRename;
  }
  const afterFail = await scopedProfiles.loadScopedModelProfiles(paths, [{ scopeKind: 'conversation', scopeId: 'conv-dup-fail' }]);
  assert.equal(afterFail.modelProfileScopeLinks.length, 0);
});

test('initializeConversationModelProfile：同批单条校验失败隔离，不影响有效项提交', async () => {
  const { paths, authority, p } = await seedConfigAuthority('init-batch-isolate');

  // Seed a dangling active link for conv-dangling pointing to a missing profile record.
  await recordStore.saveRecordStore(
    paths.modelProfileScopeLinksRootUri,
    paths.modelProfileScopeLinksIndexUri,
    [{
      id: 'model-profile-scope:conversation:conv-dangling',
      scopeKind: 'conversation',
      scopeId: 'conv-dangling',
      modelProfileId: 'model-profile:conversation:missing-record',
      role: 'active',
      createdAt: 1,
      updatedAt: 1
    }],
    'link',
    (record) => record.id,
    { pruneMissing: true }
  );

  const settled = await Promise.allSettled([
    authority.mutations.initializeConversationModelProfile({
      conversationId: 'conv-ok-1',
      providerConfigId: p.id,
      provider: p.provider,
      model: 'm-1'
    }),
    authority.mutations.initializeConversationModelProfile({
      conversationId: 'conv-bad-thinking',
      providerConfigId: 'missing-provider',
      provider: p.provider,
      model: 'm-1',
      thinkingOverride: { kind: 'openai-effort', value: 'high' }
    }),
    authority.mutations.initializeConversationModelProfile({
      conversationId: 'conv-dangling',
      providerConfigId: p.id,
      provider: p.provider,
      model: 'm-1'
    }),
    authority.mutations.initializeConversationModelProfile({
      conversationId: 'conv-ok-2',
      providerConfigId: p.id,
      provider: p.provider,
      model: 'm-2'
    })
  ]);

  assert.deepEqual(settled[0], { status: 'fulfilled', value: { created: true } });
  assert.equal(settled[1].status, 'rejected');
  assert.match(String(settled[1].reason), /渠道或模型不存在/);
  assert.equal(settled[2].status, 'rejected');
  assert.match(String(settled[2].reason), /指向不存在的记录/);
  assert.deepEqual(settled[3], { status: 'fulfilled', value: { created: true } });

  const loaded = await scopedProfiles.loadScopedModelProfiles(paths, [
    { scopeKind: 'conversation', scopeId: 'conv-ok-1' },
    { scopeKind: 'conversation', scopeId: 'conv-bad-thinking' },
    { scopeKind: 'conversation', scopeId: 'conv-ok-2' }
  ]);
  assert.equal(loaded.modelProfiles.find((item) => item.id === 'model-profile:conversation:conv-ok-1')?.model, 'm-1');
  assert.equal(loaded.modelProfiles.find((item) => item.id === 'model-profile:conversation:conv-ok-2')?.model, 'm-2');
  assert.equal(loaded.modelProfileScopeLinks.some((item) => item.scopeId === 'conv-bad-thinking'), false);
});

test('initializeConversationModelProfile：跨越 setModelProfile / clearModelProfile / writeModelProfileScope 严格 FIFO 封口', async () => {
  const { paths, authority, p } = await seedConfigAuthority('init-batch-fifo');

  // (a) Interleaving through mutate(): init(m-1) -> set(m-2) -> init(m-3) -> clear -> init(m-4).
  const p1 = authority.mutations.initializeConversationModelProfile({
    conversationId: 'conv-fifo',
    providerConfigId: p.id,
    provider: p.provider,
    model: 'm-1'
  });
  const p2 = authority.mutations.setModelProfile({
    scopeKind: 'conversation',
    scopeId: 'conv-fifo',
    providerConfigId: p.id,
    provider: p.provider,
    model: 'm-2'
  });
  const p3 = authority.mutations.initializeConversationModelProfile({
    conversationId: 'conv-fifo',
    providerConfigId: p.id,
    provider: p.provider,
    model: 'm-3'
  });
  const p4 = authority.mutations.clearModelProfile('conversation', 'conv-fifo');
  const p5 = authority.mutations.initializeConversationModelProfile({
    conversationId: 'conv-fifo',
    providerConfigId: p.id,
    provider: p.provider,
    model: 'm-4'
  });
  const [r1, , r3, , r5] = await Promise.all([p1, p2, p3, p4, p5]);
  assert.deepEqual(r1, { created: true });
  assert.deepEqual(r3, { created: false }, 'setModelProfile 之后的 init 不得越过 setModelProfile');
  assert.deepEqual(r5, { created: true }, 'clearModelProfile 之后的 init 不得合并进前批并被 clear 抹掉');
  const fifoLoaded = await scopedProfiles.loadScopedModelProfiles(paths, [{ scopeKind: 'conversation', scopeId: 'conv-fifo' }]);
  assert.equal(fifoLoaded.modelProfiles.find((item) => item.id === 'model-profile:conversation:conv-fifo')?.model, 'm-4');

  // (b) Interleaving through writeModelProfileScope(): init(other) -> writeModelProfileScope(clear conv-ui) -> init(conv-ui, m-3).
  await authority.mutations.setModelProfile({
    scopeKind: 'conversation',
    scopeId: 'conv-ui-fifo',
    providerConfigId: p.id,
    provider: p.provider,
    model: 'm-1'
  });
  const capture = authority.mutations.captureModelProfileRoot();
  const observed = await authority.mutations.readModelProfileScope(
    capture,
    { scopeKind: 'conversation', scopeId: 'conv-ui-fifo' }
  );
  const u1 = authority.mutations.initializeConversationModelProfile({
    conversationId: 'conv-ui-other',
    providerConfigId: p.id,
    provider: p.provider,
    model: 'm-1'
  });
  const u2 = authority.mutations.writeModelProfileScope(
    capture,
    {
      scopeKind: 'conversation',
      scopeId: 'conv-ui-fifo',
      authorityId: capture.authorityId,
      expectedRevision: observed.revision
    },
    true
  );
  const u3 = authority.mutations.initializeConversationModelProfile({
    conversationId: 'conv-ui-fifo',
    providerConfigId: p.id,
    provider: p.provider,
    model: 'm-3'
  });
  const [ur1, ur2, ur3] = await Promise.all([u1, u2, u3]);
  assert.deepEqual(ur1, { created: true });
  assert.equal(ur2.profile, undefined);
  assert.deepEqual(ur3, { created: true }, 'writeModelProfileScope 之后的 init 不得越过 clear 合并进前批');
  const uiLoaded = await scopedProfiles.loadScopedModelProfiles(paths, [{ scopeKind: 'conversation', scopeId: 'conv-ui-fifo' }]);
  assert.equal(uiLoaded.modelProfiles.find((item) => item.id === 'model-profile:conversation:conv-ui-fifo')?.model, 'm-3');
});
