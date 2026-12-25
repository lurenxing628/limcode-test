import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { openChildFixture, policy } from './child-execution-fixture.mjs';
import { BOOT_CRITICAL_WORKERS } from '../../scripts/reliable-kernel/bundle-workers.mjs';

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

const vscodeMock = {
  Uri: FileUri,
  FileType: { File: 1, Directory: 2 },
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
let recordStore;
let pathsMod;
let authorityMod;
let llmProviderConfigsMod;
try {
  Module._load = function (request, parent, isMain) {
    return request === 'vscode' ? vscodeMock : originalLoad.call(this, request, parent, isMain);
  };
  recordStore = require(path.join(compiled, 'backend/capabilities/vscodeStorage/recordStore.js'));
  pathsMod = require(path.join(compiled, 'backend/capabilities/vscodeStorage/paths.js'));
  authorityMod = require(path.join(compiled, 'backend/reliableKernel/vscodeConfigurationAuthority.js'));
  llmProviderConfigsMod = require(path.join(compiled, 'backend/capabilities/vscodeStorage/llmProviderConfigs.js'));
} finally {
  Module._load = originalLoad;
}

const modelHandleCatalog = require(path.join(compiled, 'backend/reliableKernel/modelHandleCatalog.js'));
const compactReadFileShared = require(path.join(compiled, 'shared/compactReadFileToolArguments.js'));
const readFileIndex = require(path.join(compiled, 'backend/world/modules/tools/definitions/readFile/index.js'));

const tmpRoots = [];
after(async () => {
  for (const dir of tmpRoots) {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeTempRoot(prefix) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), `limcode-stage-b1-${prefix}-`));
  tmpRoots.push(dir);
  return dir;
}

test('Stage B1 (a): 2049 段句柄扫描命中 2048/2049 且句柄分配顺序逐位一致', () => {
  const scope = {};
  const total = 2049;
  const payloads = Array.from({ length: total }, (_, index) =>
    `segment-${index} work-env-env-${index} P${index + 1}`
  );

  // Pass 1: cold populate (2049 misses; LRU capacity 2048 retains segments 1..2048).
  let pass1Misses = 0;
  const pass1Items = payloads.map((text, index) => ({
    segmentId: `seg-${index}`,
    contentObjectId: `obj-${index}`,
    content: () => {
      pass1Misses += 1;
      return text;
    }
  }));
  const pass1Facts = modelHandleCatalog.scanContextSegmentModelHandlesBatch(scope, pass1Items);
  assert.equal(pass1Misses, total, '首遍冷扫描应恰好扫描全部 2049 段');
  assert.equal(pass1Facts.length, total);

  // Pass 2: hit-first batch collects 2048 cached hits before scanning the 1 evicted miss.
  let pass2Misses = 0;
  const pass2Items = payloads.map((text, index) => ({
    segmentId: `seg-${index}`,
    contentObjectId: `obj-${index}`,
    content: () => {
      pass2Misses += 1;
      return text;
    }
  }));
  const pass2Facts = modelHandleCatalog.scanContextSegmentModelHandlesBatch(scope, pass2Items);
  assert.equal(pass2Misses, 1, '第二遍 2049 段扫描应为 2048 命中 / 1 未命中（无 0 命中断崖）');

  // Pass 3: still 2048 hits / 1 miss (no cascading eviction).
  let pass3Misses = 0;
  const pass3Facts = modelHandleCatalog.scanContextSegmentModelHandlesBatch(
    scope,
    payloads.map((text, index) => ({
      segmentId: `seg-${index}`,
      contentObjectId: `obj-${index}`,
      content: () => {
        pass3Misses += 1;
        return text;
      }
    }))
  );
  assert.equal(pass3Misses, 1, '第三遍 2049 段扫描仍维持 2048 命中 / 1 未命中');

  // Exact original segment order -> bit-for-bit identical handle catalog allocation.
  const baselineBuilder = modelHandleCatalog.createModelHandleCatalogBuilder([]);
  for (const text of payloads) baselineBuilder.addForBindings(text);
  const baselineCatalog = baselineBuilder.finish();

  const batchBuilder2 = modelHandleCatalog.createModelHandleCatalogBuilder([]);
  for (const facts of pass2Facts) batchBuilder2.addFacts(facts, true);
  const batchCatalog2 = batchBuilder2.finish();

  const batchBuilder3 = modelHandleCatalog.createModelHandleCatalogBuilder([]);
  for (const facts of pass3Facts) batchBuilder3.addFacts(facts, true);
  const batchCatalog3 = batchBuilder3.finish();

  assert.deepEqual(batchCatalog2, baselineCatalog, '第二遍批量扫描生成的句柄目录必须与顺序扫描逐位一致');
  assert.deepEqual(batchCatalog3, baselineCatalog, '第三遍批量扫描生成的句柄目录必须与顺序扫描逐位一致');
  assert.equal(batchCatalog2.entries[0].target, 'work-env-env-0');
  assert.equal(batchCatalog2.entries[0].ref, 'W1');
  assert.equal(batchCatalog2.entries[total - 1].target, `work-env-env-${total - 1}`);
  assert.equal(batchCatalog2.entries[total - 1].ref, `W${total}`);
});

test('Stage B1 (b): childExecution.spawn 只读取一次父 Turn AuthoritySnapshot，且保留批准计划 executor 边界例外', async (t) => {
  const fixture = await openChildFixture();
  t.after(() => fixture.close());

  const p = await fixture.parent('single-authority-parent', policy({
    toolConfigs: { run_agent: { config: { maxConcurrentAgents: 2, maxChildAgentDepth: 2 } } }
  }));
  const admitted = await fixture.app.turns.input(p.input('start'));
  const parentTurnId = admitted.turnId;

  // Count AuthoritySnapshot queries issued by ChildExecutionControlPlane and total DB snapshots on parentTurnId.
  let childExecutionAuthorityLookups = 0;
  let totalParentAuthorityQueries = 0;
  const origListRows = fixture.app.runtime.children.listRows.bind(fixture.app.runtime.children);
  fixture.app.runtime.children.listRows = async (domain, where, limit) => {
    if (domain === 'AuthoritySnapshot' && where?.turn_id === parentTurnId) {
      childExecutionAuthorityLookups += 1;
    }
    return origListRows(domain, where, limit);
  };
  const origSnapshot = fixture.app.database.snapshot.bind(fixture.app.database);
  fixture.app.database.snapshot = async (reads, ...rest) => {
    for (const read of reads) {
      if (read?.domain === 'AuthoritySnapshot' && read?.where?.turn_id === parentTurnId) {
        totalParentAuthorityQueries += 1;
      }
    }
    return origSnapshot(reads, ...rest);
  };
  t.after(() => {
    fixture.app.runtime.children.listRows = origListRows;
    fixture.app.database.snapshot = origSnapshot;
  });

  // 1. Standard parent_turn spawn: 1 AuthoritySnapshot lookup inside childExecution (plus 1 in prepareCollaborationCapacity).
  const toolCallId1 = await fixture.source(parentTurnId, 'run_agent');
  childExecutionAuthorityLookups = 0;
  totalParentAuthorityQueries = 0;
  await fixture.app.runtime.children.spawn(fixture.command(toolCallId1));
  assert.equal(childExecutionAuthorityLookups, 1, 'childExecution.spawn 只能读取一次父 Turn AuthoritySnapshot（原为 3 次）');
  assert.equal(totalParentAuthorityQueries, 2, '含 prepareCollaborationCapacity 总计仅 2 次父 Turn AuthoritySnapshot 查询（原为 4 次）');
  const standardCompile = fixture.compileRequests.at(-1);
  assert.ok(standardCompile.inheritedToolPolicy, '普通子 Agent 必须继承父 Turn toolPolicy 边界');
  assert.ok(standardCompile.inheritedSkillPolicy, '普通子 Agent 必须继承父 Turn skillPolicy 边界');
  assert.ok(standardCompile.inheritedWorkEnvironmentPolicy, '普通子 Agent 必须继承父 Turn workEnvironmentPolicy');

  // 2. Approved-plan executor_agent spawn: 1 AuthoritySnapshot lookup inside childExecution, omits inherited tool & skill policies.
  const toolCallId2 = await fixture.source(parentTurnId, 'submit_plan');
  const toolExecutions = await fixture.rows('ToolExecution', { tool_call_id: toolCallId2 });
  const { DOMAIN_REPOSITORIES } = require(path.join(compiled, 'backend/reliableKernel/index.js'));
  await fixture.app.database.transaction([
    DOMAIN_REPOSITORIES.domain('ToolCall').update(toolCallId2, { status: 'waiting_answer', updated_at: fixture.now() }),
    DOMAIN_REPOSITORIES.domain('ToolExecution').update(toolExecutions[0].id, { status: 'waiting_answer', updated_at: fixture.now() })
  ]);
  childExecutionAuthorityLookups = 0;
  totalParentAuthorityQueries = 0;
  await fixture.app.runtime.children.spawn({
    ...fixture.command(toolCallId2),
    sourceSettlement: 'external',
    authorityBound: 'executor_agent'
  });
  assert.equal(childExecutionAuthorityLookups, 1, '批准计划 executor_agent spawn 在 childExecution 内只读取一次父 Turn AuthoritySnapshot');
  assert.equal(totalParentAuthorityQueries, 2, '批准计划 spawn 含容量预检总计 2 次父 Turn AuthoritySnapshot 查询');
  const planCompile = fixture.compileRequests.at(-1);
  assert.equal(planCompile.inheritedToolPolicy, undefined, 'executor_agent 必须保留不继承父 Turn toolPolicy 的例外');
  assert.equal(planCompile.inheritedSkillPolicy, undefined, 'executor_agent 必须保留不继承父 Turn skillPolicy 的例外');
  assert.ok(planCompile.inheritedWorkEnvironmentPolicy, 'executor_agent 仍继承父 Turn workEnvironmentPolicy');
});

test('Stage B1 (c1): 配置语义同值保存零落盘且保留 revision/receipt/重复记录清理语义', async (t) => {
  const dir = await makeTempRoot('semantic-noop');
  const paths = pathsMod.createVscodeStoragePaths(FileUri.file(dir));
  const authority = new authorityMod.VscodeConfigurationAuthority(() => paths);

  const initialProviders = await authority.loadGlobalSettings('llmProviderConfigs');
  const provider = {
    ...initialProviders.settings.configs[0],
    id: 'provider-noop',
    name: 'Noop Provider',
    provider: 'openai-responses',
    model: 'o4-mini',
    models: [{ id: 'o4-mini', name: 'o4-mini' }]
  };
  await authority.saveGlobalSettings(
    'llmProviderConfigs',
    { configs: [provider] },
    initialProviders.revision
  );
  const agent = await authority.mutations.createAgent({ name: 'NoopAgent', kind: 'custom' });
  const workflow = await authority.mutations.createWorkflow({ name: 'NoopFlow' });
  const env = await authority.mutations.upsertWorkEnvironment({
    id: 'work-env-noop',
    kind: 'localFolder',
    source: 'user',
    name: 'NoopEnv',
    uri: FileUri.file(dir).toString(),
    rootPath: dir,
    displayPath: dir,
    available: true
  });

  const convId = 'conv-noop-1';
  const scope = { scopeKind: 'conversation', scopeId: convId };
  const effective = () => authority.effectiveConversationModel(convId, agent.id);
  const capture = authority.mutations.captureModelProfileRoot();
  const initialScope = await authority.mutations.readModelProfileScope(capture, scope, effective);
  const selectPayload = {
    ...scope,
    providerConfigId: provider.id,
    provider: provider.provider,
    model: provider.model,
    name: 'LLM 配置',
    authorityId: capture.authorityId,
    expectedRevision: initialScope.revision,
    operation: 'select'
  };
  const firstCommit = await authority.mutations.writeModelProfileScope(capture, selectPayload, false, effective);
  await authority.mutations.selectConversationWorkflow({
    conversationId: convId,
    scopeKind: 'workflow',
    workflowId: workflow.id
  });
  await authority.mutations.selectConversationWorkEnvironment(convId, env.id);
  await authority.mutations.setToolPolicy({
    scopeKind: 'conversation',
    scopeId: convId,
    allowedTools: ['read']
  });

  // Instrument fs writes (excluding .lock files) to prove 0 disk writes on semantic same-value saves.
  const origWriteFile = fsp.writeFile;
  const origRename = fsp.rename;
  const origOpen = fsp.open;
  let dataWrites = 0;
  fsp.writeFile = async (target, ...args) => {
    if (String(target).startsWith(dir) && !String(target).includes('.lock')) dataWrites += 1;
    return origWriteFile(target, ...args);
  };
  fsp.rename = async (src, dst) => {
    if ((String(src).startsWith(dir) || String(dst).startsWith(dir)) && !String(src).includes('.lock') && !String(dst).includes('.lock')) {
      dataWrites += 1;
    }
    return origRename(src, dst);
  };
  fsp.open = async (target, flags, ...rest) => {
    const mode = typeof flags === 'string' ? flags : '';
    if (String(target).startsWith(dir) && !String(target).includes('.lock') && (mode.includes('w') || mode.includes('a'))) {
      dataWrites += 1;
    }
    return origOpen(target, flags, ...rest);
  };
  t.after(() => {
    fsp.writeFile = origWriteFile;
    fsp.rename = origRename;
    fsp.open = origOpen;
  });

  // 1. writeModelProfileScope same-value save: 0 writes, exact receipt & revision preserved.
  dataWrites = 0;
  const secondCommit = await authority.mutations.writeModelProfileScope(
    capture,
    { ...selectPayload, expectedRevision: firstCommit.revision },
    false,
    effective
  );
  assert.equal(dataWrites, 0, 'ModelProfile 语义同值保存不应触发任何数据文件/索引落盘');
  assert.equal(secondCommit.outcome, 'committed');
  assert.equal(secondCommit.operation, 'select');
  assert.equal(secondCommit.expectedRevision, firstCommit.revision);
  assert.equal(secondCommit.revision, firstCommit.revision);
  assert.ok(secondCommit.sequence > firstCommit.sequence);

  // Stale expectedRevision is still rejected!
  await assert.rejects(
    authority.mutations.writeModelProfileScope(
      capture,
      { ...selectPayload, expectedRevision: 'sha256:stale' },
      false,
      effective
    ),
    /其他窗口/
  );

  // 2. selectConversationWorkflow / selectConversationWorkEnvironment / setToolPolicy same-value saves: 0 writes.
  dataWrites = 0;
  await authority.mutations.selectConversationWorkflow({
    conversationId: convId,
    scopeKind: 'workflow',
    workflowId: workflow.id
  });
  await authority.mutations.selectConversationWorkEnvironment(convId, env.id);
  await authority.mutations.setToolPolicy({
    scopeKind: 'conversation',
    scopeId: convId,
    allowedTools: ['read']
  });
  assert.equal(dataWrites, 0, '工作流、工作环境与工具策略语义同值重复保存必须零落盘');

  // 3. Duplicate active workflow selections must still be cleaned up even if the latest matches.
  const existingSelections = await recordStore.loadRecordStore(
    paths.conversationWorkflowSelectionsRootUri,
    paths.conversationWorkflowSelectionsIndexUri,
    'selection'
  );
  const dup = {
    ...existingSelections[0],
    id: `conversation-workflow:dup:${convId}`,
    updatedAt: existingSelections[0].updatedAt - 1000
  };
  await recordStore.saveRecordStore(
    paths.conversationWorkflowSelectionsRootUri,
    paths.conversationWorkflowSelectionsIndexUri,
    [...existingSelections, dup],
    'selection',
    (r) => r.id,
    { pruneMissing: true }
  );
  dataWrites = 0;
  await authority.mutations.selectConversationWorkflow({
    conversationId: convId,
    scopeKind: 'workflow',
    workflowId: workflow.id
  });
  assert.ok(dataWrites > 0, '存在重复 active 记录时不得跳过清理写入');
  const cleanedSelections = await recordStore.loadRecordStore(
    paths.conversationWorkflowSelectionsRootUri,
    paths.conversationWorkflowSelectionsIndexUri,
    'selection'
  );
  assert.equal(
    cleanedSelections.filter((r) => r.conversationId === convId && r.role === 'active').length,
    1,
    '重复 active 工作流记录必须被清理为单条'
  );
});

test('Stage B1 (c2): recordStore 纯更新跳过 readdir，增删改名/显式 forcePrune 仍清理 orphan', async (t) => {
  const dir = await makeTempRoot('pure-update-readdir');
  const root = FileUri.file(dir);
  const index = FileUri.joinPath(root, 'index.json');
  const initial = [
    { id: 'rec-a', name: 'Alpha', value: 1 },
    { id: 'rec-b', name: 'Beta', value: 2 }
  ];
  await recordStore.saveRecordStore(root, index, initial, 'record', (r) => r.name, { pruneMissing: true });

  const origReaddir = fsp.readdir;
  let readdirCalls = 0;
  fsp.readdir = async (target, ...args) => {
    if (String(target).startsWith(dir)) readdirCalls += 1;
    return origReaddir(target, ...args);
  };
  t.after(() => { fsp.readdir = origReaddir; });

  // Pure update of existing record IDs -> 0 readdir calls.
  readdirCalls = 0;
  await recordStore.saveRecordStore(
    root,
    index,
    [
      { id: 'rec-a', name: 'Alpha', value: 10 },
      { id: 'rec-b', name: 'Beta', value: 2 }
    ],
    'record',
    (r) => r.name,
    { pruneMissing: true }
  );
  assert.equal(readdirCalls, 0, '无成员增删和文件名变化的纯更新不应枚举 records 目录');

  // Drop an orphan file, then verify membership change (delete) still enumerates and prunes both removed & orphan.
  const orphanPath = path.join(dir, 'records', 'stale-orphan.json');
  await fsp.writeFile(orphanPath, JSON.stringify({ schemaVersion: 1, savedAt: new Date().toISOString(), record: { id: 'orphan' } }));
  readdirCalls = 0;
  await recordStore.saveRecordStore(
    root,
    index,
    [{ id: 'rec-a', name: 'Alpha', value: 10 }],
    'record',
    (r) => r.name,
    { pruneMissing: true }
  );
  assert.equal(readdirCalls, 1, '存在成员删除时必须枚举并清理旧文件与 orphan');
  assert.equal(fs.existsSync(orphanPath), false, 'orphan 文件已被清理');

  // Explicit forcePrune: true on pure update still enumerates and prunes orphans.
  await fsp.writeFile(orphanPath, JSON.stringify({ schemaVersion: 1, savedAt: new Date().toISOString(), record: { id: 'orphan2' } }));
  readdirCalls = 0;
  await recordStore.saveRecordStore(
    root,
    index,
    [{ id: 'rec-a', name: 'Alpha', value: 11 }],
    'record',
    (r) => r.name,
    { pruneMissing: true, forcePrune: true }
  );
  assert.equal(readdirCalls, 1, '显式 forcePrune: true 时必须执行目录扫描清理');
  assert.equal(fs.existsSync(orphanPath), false, '显式 forcePrune 后 orphan 文件被清理');
});

test('Stage B1 (c3): loadRequestGenerationAndCompressionSettings 共享单次 Provider 配置读取且输出一致', async (t) => {
  const dir = await makeTempRoot('shared-provider-read');
  const paths = pathsMod.createVscodeStoragePaths(FileUri.file(dir));
  const authority = new authorityMod.VscodeConfigurationAuthority(() => paths);

  const providersSnap = await authority.loadGlobalSettings('llmProviderConfigs');
  const provider = {
    ...providersSnap.settings.configs[0],
    id: 'provider-shared',
    name: 'Shared Provider',
    provider: 'openai-responses',
    model: 'o4-mini',
    models: [{ id: 'o4-mini', name: 'o4-mini' }]
  };
  await authority.saveGlobalSettings('llmProviderConfigs', { configs: [provider] }, providersSnap.revision);
  const model = { providerConfigId: provider.id, provider: provider.provider, model: provider.model };
  const convId = 'conv-shared-read';
  await authority.mutations.setModelProfile({
    scopeKind: 'conversation',
    scopeId: convId,
    ...model,
    thinkingOverride: { kind: 'openai-effort', value: 'high' }
  });

  const expectedGen = await authority.loadRequestGenerationSettings(model, convId);
  const expectedComp = await authority.loadRequestCompressionSettings(model, expectedGen.generationConfig);

  let providerLoadCount = 0;
  const origLoadProviders = llmProviderConfigsMod.loadLlmProviderConfigs;
  llmProviderConfigsMod.loadLlmProviderConfigs = async (...args) => {
    providerLoadCount += 1;
    return origLoadProviders(...args);
  };
  t.after(() => { llmProviderConfigsMod.loadLlmProviderConfigs = origLoadProviders; });

  const combined = await authority.loadRequestGenerationAndCompressionSettings(model, convId);
  assert.equal(providerLoadCount, 1, '合并入口只应读取一次 llmProviderConfigs');
  assert.deepEqual(combined.generation, expectedGen, 'generation 结果与单独调用完全一致');
  assert.deepEqual(combined.compression, expectedComp, 'compression 结果与单独调用完全一致');
});

test('Stage B1 (d): compactReadFileToolArguments 与 pdf-lib 解耦且 7 个关键 Worker 打包干净无 pdf-lib', () => {
  // Pure shared module matches readFile/index re-export.
  assert.equal(
    readFileIndex.compactReadFileToolArguments,
    compactReadFileShared.compactReadFileToolArguments,
    'readFile/index 应直接复导出 shared/compactReadFileToolArguments'
  );
  assert.deepEqual(
    compactReadFileShared.compactReadFileToolArguments({
      path: '  src\\foo\\bar.ts ',
      attachmentId: '  ',
      pages: ' 1 - 3 ',
      items: [{ path: '   ' }]
    }),
    { path: 'src/foo/bar.ts', pages: '1-3' }
  );

  // All 7 boot-critical workers exist at exact dist/extension paths, with sourcemaps, 0 relative requires, 0 __dirname, 0 pdf-lib.
  for (const outputKey of Object.keys(BOOT_CRITICAL_WORKERS)) {
    const bundlePath = path.join(compiled, `${outputKey}.js`);
    const mapPath = `${bundlePath}.map`;
    assert.equal(fs.existsSync(bundlePath), true, `缺少 Worker bundle: ${outputKey}.js`);
    assert.equal(fs.existsSync(mapPath), true, `缺少 Worker sourcemap: ${outputKey}.js.map`);
    const source = fs.readFileSync(bundlePath, 'utf8');
    assert.equal(source.includes('pdf-lib'), false, `${outputKey}.js 不应包含 pdf-lib`);
    assert.equal(/\b__dirname\b/.test(source), false, `${outputKey}.js 不应包含未登记的 __dirname`);
    const relativeRequires = [...source.matchAll(/require\(["']([^"']+)["']\)/g)]
      .map((match) => match[1])
      .filter((specifier) => specifier.startsWith('.'));
    assert.deepEqual(relativeRequires, [], `${outputKey}.js 应为独立打包产物，不含相对 require`);
  }

  // databaseWorker bundle must be dramatically smaller than the old unbundled ~3MB+ closure.
  const dbWorkerBytes = fs.statSync(path.join(compiled, 'backend/reliableKernel/databaseWorker.js')).size;
  assert.ok(dbWorkerBytes < 1_500_000, `databaseWorker.js 体积 (${dbWorkerBytes}) 应显著小于解耦前 3MB+ 闭包`);
});
