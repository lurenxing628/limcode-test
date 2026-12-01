import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createBrowserFixtureServer } from './reliable-kernel/browser-fixture-server.mjs';

const fixtureHtml = `<!doctype html><html><head><link rel="icon" href="data:,"></head><body>
<div id="app" style="width:720px"></div>
<div id="activity" style="width:720px"></div>
<script>
  window.acquireVsCodeApi = () => ({ postMessage() {}, getState() {}, setState() {} });
</script>
<script type="module">
  import '/src/theme/tokens.css';
  import '/src/theme/base.css';
  import '/src/theme/motion/collapse.css';
  import '/src/theme/motion/content.css';
  import { createApp } from 'vue';
  import { createPinia, setActivePinia } from 'pinia';
  import MessageItem from '/src/components/conversation/MessageItem.vue';
  import TimelineActivityRow from '/src/components/conversation/TimelineActivityRow.vue';
  import { useReliableKernelClientFeedStore } from '/src/stores/useReliableKernelClientFeedStore.ts';
  import { useGlobalSettingsStore } from '/src/stores/useGlobalSettingsStore.ts';
  const query = new URLSearchParams(window.location.search);
  const pinia = createPinia();
  setActivePinia(pinia);
  useGlobalSettingsStore().appearance.conciseMode = query.has('concise');
  const feed = useReliableKernelClientFeedStore();
  feed.requestDetail = () => {};
  const calls = [
    { id: 'provider-write', functionCall: { name: 'write', args: { path: 'src/helper.txt', content: 'x' } } },
    { id: 'provider-read', functionCall: { name: 'read', args: { path: 'docs/main.md' } } }
  ];
  if (query.has('cmd')) calls.push({ id: 'provider-cmd', functionCall: { name: 'bash', args: { command: query.get('cmd') } } });
  if (query.has('many')) calls.push(
    { id: 'provider-read-2', functionCall: { name: 'read', args: { path: 'docs/a.md' } } },
    { id: 'provider-read-3', functionCall: { name: 'read', args: { path: 'docs/main.md' } } },
    { id: 'provider-read-4', functionCall: { name: 'read', args: { path: 'docs/b.md' } } },
    { id: 'provider-bash', functionCall: { name: 'bash', args: { command: 'npm test' } } },
    { id: 'provider-shell', functionCall: { name: 'shell', args: { command: "$f = 'e:\维护\a.md'; Test-Path $f" } } },
    { id: 'provider-mcp', functionCall: { name: 'mcp_lookup', args: {} } },
    { id: 'provider-mcp-2', functionCall: { name: 'mcp_lookup', args: {} } }
  );
  const parts = query.has('code') ? [{ text: '\u0060\u0060\u0060ts\\nconst answer = 42;\\n\u0060\u0060\u0060' }]
    : query.has('waiting') ? []
    : query.has('thinking') ? [{ text: '先写再读', thought: true }]
    : [{ text: '先写再读', thought: true, thoughtDurationMs: 1200 }, ...calls];
  if (query.has('text')) parts.push({ text: '全部完成。' });
  const streaming = query.has('waiting') || query.has('thinking');
  const session = { sessionId: 'concise-session', hostBootId: 'concise-host' };
  feed.observe({ type: 'reliable-kernel.snapshot', ...session, messageSeq: '1', snapshotCommitSeq: '1',
    projections: { activeConversationWindow: {
      conversationId: 'conversation',
      turns: [{ id: 'turn', conversation_id: 'conversation', status: 'active' }],
      messages: [{ id: 'message', conversation_id: 'conversation', role: 'model', message_seq: '1',
        revision_id: 'revision', created_at: '2026-10-25T10:00:00.000Z' }],
      messageTurnLinks: [{ id: 'link', message_id: 'message', turn_id: 'turn', role: 'model' }],
      toolCalls: calls.map((part, index) => ({ id: 'call-' + index, turn_id: 'turn', call_seq: String(index + 1),
        tool_name: part.functionCall.name, status: query.has('pending') && index === 1 ? 'pending' : 'terminal' })),
      toolCallSourceLinks: calls.map((part, index) => ({ id: 'source-' + index, tool_call_id: 'call-' + index,
        model_request_id: 'request', message_id: 'message', provider_call_id: part.id, provider_ordinal: index })),
      toolOutcomes: calls.flatMap((part, index) => query.has('pending') && index === 1 ? []
        : [{ id: 'outcome-' + index, tool_call_id: 'call-' + index, status: 'succeeded' }]),
      // 第二个调用挂着一条待处理的执行审批。
      interactionRequests: query.has('pending') ? [{ id: 'approval', request_kind: 'exec_approval', status: 'pending',
        created_at: '2026-10-25T10:00:01.000Z', updated_at: '2026-10-25T10:00:01.000Z' }] : [],
      interactionToolCallLinks: query.has('pending') ? [{ id: 'approval-link', request_id: 'approval', tool_call_id: 'call-1' }] : []
    } }
  });
  const message = { id: 'message', conversationId: 'conversation', role: 'model', model: 'fast-model',
    status: streaming ? 'streaming' : 'final', content: { role: 'model', parts }, createdAt: 1, requestStartedAt: 1, completedAt: 2000,
    ...(query.has('code') ? { usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 200, totalTokenCount: 1200 } } : {}) };
  createApp(MessageItem, { message, floorNumber: 64 }).use(pinia).mount('#app');
  const settings = useGlobalSettingsStore();
  createApp(TimelineActivityRow, { activityKind: 'preparing', label: query.get('activity') || settings.appearance.streamingTextWaiting,
    modelLabel: 'fast-model', concise: settings.appearance.conciseMode }).use(pinia).mount('#activity');
</script></body></html>`;

test('concise mode folds a tool-only round into one step summary row', async () => {
  const server = await createBrowserFixtureServer({
    dependencies: ['vue', 'pinia', '@tabler/icons-vue', 'markdown-it', 'markdown-it-texmath', 'katex'],
    plugins: [{
      name: 'concise-steps-browser-fixture',
      configureServer(vite) {
        vite.middlewares.use('/concise-steps-fixture', async (_request, response) => {
          response.setHeader('Content-Type', 'text/html');
          response.end(await vite.transformIndexHtml('/concise-steps-fixture', fixtureHtml));
        });
      }
    }]
  });
  let browser;
  const errors = [];
  try {
    await server.listen();
    browser = await chromium.launch({ headless: true,
      ...(process.env.LIMCODE_TEST_BROWSER_PATH ? { executablePath: process.env.LIMCODE_TEST_BROWSER_PATH } : {}) });
    const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    const open = search => page.goto(`http://127.0.0.1:${server.httpServer.address().port}/concise-steps-fixture${search}`, { waitUntil: 'domcontentloaded' });
    const summary = page.locator('.rich-step-group > .lc-collapsible-header .lc-collapsible-summary');
    const longError = '上游返回 400：' + 'Request contains an invalid argument, field contents[12].parts must not be empty. '.repeat(4) + '末尾标记';

    // 普通模式：头部、思考、两张工具卡和底栏照常显示。
    await open('');
    await page.locator('.tool-call-card').nth(1).waitFor();
    assert.equal(await page.locator('.floor-header').count(), 1);
    assert.equal(await page.locator('.message-footer').count(), 1);
    assert.equal(await page.locator('.rich-step-group').count(), 0);
    // 普通模式的等待行：短文案不给展开。
    assert.equal(await page.locator('.timeline-activity-row .activity-header').count(), 1);
    assert.equal(await page.locator('.activity-expand-toggle').count(), 0);

    // 普通模式下重试报错过长：一行内省略，点"展开"看全文。
    await open('?activity=' + encodeURIComponent(longError + '，3 秒后自动恢复（第 1/5 次）'));
    const expandToggle = page.locator('.timeline-activity-row .activity-expand-toggle');
    await expandToggle.waitFor();
    assert.equal(await expandToggle.innerText(), '展开');
    assert.equal(await page.locator('.timeline-activity-row').evaluate(node => node.scrollWidth <= node.clientWidth), true);
    assert.equal(await page.locator('.activity-detail').count(), 0);
    await expandToggle.click();
    assert.equal(await expandToggle.innerText(), '收起');
    assert.match(await page.locator('.activity-detail').innerText(), /末尾标记，3 秒后自动恢复/);
    await expandToggle.click();
    await page.locator('.activity-detail').waitFor({ state: 'detached' });

    // 简洁模式：整条消息只剩一行步骤摘要，点开才渲染思考和工具卡。
    await open('?concise');
    await summary.waitFor();
    assert.equal(await page.locator('.rich-step-group-label').innerText(), '修改 helper.txt · 读取 main.md');
    assert.equal(await page.locator('.rich-step-group-label.lc-shimmer-text').count(), 0);
    assert.equal(await summary.getAttribute('aria-expanded'), 'false');
    assert.equal(await page.locator('.floor-header').count(), 0);
    assert.equal(await page.locator('.message-footer').count(), 0);
    assert.equal(await page.locator('.tool-call-card').count(), 0);
    await summary.click();
    await page.locator('.tool-call-card').nth(1).waitFor();
    assert.equal(await page.locator('.rich-step-group .lc-collapsible-block').filter({ hasText: '已思考' }).count(), 1);
    await summary.click();
    await page.locator('.tool-call-card').first().waitFor({ state: 'detached' });

    // 按动作归类计数：同一文件只算一次，单个目标直接写出，认不出的工具写工具名和次数。
    await open('?concise&many');
    await summary.waitFor();
    assert.equal(await page.locator('.rich-step-group-label').innerText(),
      '修改 helper.txt · 读取 3 个文件 · 运行 2 条命令 · 调用 mcp_lookup ×2');

    // 单条命令只写程序名；以变量开头的 PowerShell 看不出在做什么，只写条数。
    await open('?concise&cmd=' + encodeURIComponent('npm run build -- --watch'));
    await summary.waitFor();
    assert.equal(await page.locator('.rich-step-group-label').innerText(), '修改 helper.txt · 读取 main.md · 运行 npm');
    await open('?concise&cmd=' + encodeURIComponent("$f = 'e:/维护/a.md'; Test-Path $f"));
    await summary.waitFor();
    assert.equal(await page.locator('.rich-step-group-label').innerText(), '修改 helper.txt · 读取 main.md · 运行 1 条命令');

    // 有正文的消息也不显示头部，模型名挪到底栏；步骤照样折叠。
    await open('?concise&text');
    await summary.waitFor();
    assert.equal(await page.locator('.floor-header').count(), 0);
    assert.match(await page.locator('.message-footer').innerText(), /fast-model/);
    await page.getByText('全部完成。').waitFor();

    // 流式中：等待首个内容块和思考中都显示同一行步骤卡，不出现头部和独立的编写中尾行。
    await open('?concise&waiting');
    await page.locator('.rich-step-group').waitFor();
    assert.equal(await page.locator('.floor-header').count(), 0);
    assert.match(await page.locator('.rich-step-group').innerText(), /少女等待中/);
    // 每轮开始前列表里那行等待提示，换成这条消息时高度和文字都不变。
    const heights = await page.evaluate(() => [document.querySelector('.message-floor').getBoundingClientRect().height,
      document.querySelector('.timeline-activity-row').getBoundingClientRect().height]);
    assert.equal(heights[0], heights[1]);
    assert.equal(await page.locator('.timeline-activity-row').innerText(), await page.locator('.rich-step-group').innerText());
    assert.equal(await page.locator('.timeline-activity-row .activity-header').count(), 0);
    assert.equal(await page.locator('.activity-concise-label.lc-shimmer-text').count(), 1);
    // 这行插入时淡入，不硬跳。
    assert.match(await page.locator('.timeline-activity-row').evaluate(node => getComputedStyle(node).animationName), /lc-concise-row-enter/);
    assert.equal(await page.locator('.rich-step-group-label.lc-shimmer-text').count(), 1);
    // 短文案一行放得下，不给展开。
    const activitySummary = page.locator('.timeline-activity-row .lc-collapsible-summary');
    assert.equal(await page.locator('.timeline-activity-row .lc-collapsible-block.is-empty').count(), 1);

    // 自动重试时上游报错拼在这行里，一行放不下就能点开看全文。
    await open('?concise&waiting&activity=' + encodeURIComponent(longError + '，3 秒后自动恢复（第 1/5 次）'));
    await activitySummary.waitFor();
    await page.locator('.timeline-activity-row .lc-collapsible-block:not(.is-empty)').waitFor();
    assert.equal(await page.locator('.activity-concise-detail').count(), 0);
    await activitySummary.click();
    assert.equal(await activitySummary.getAttribute('aria-expanded'), 'true');
    await page.locator('.activity-concise-detail').waitFor();
    assert.match(await page.locator('.activity-concise-detail').innerText(), /末尾标记，3 秒后自动恢复/);
    const detailBox = await page.locator('.activity-concise-detail').boundingBox();
    assert.ok(detailBox.width <= 720 && detailBox.height > 40, JSON.stringify(detailBox));
    await activitySummary.click();
    await page.locator('.activity-concise-detail').waitFor({ state: 'detached' });
    await open('?concise&thinking');
    await summary.waitFor();
    assert.match(await summary.innerText(), /少女思考中/);
    assert.equal(await page.locator('.floor-header').count(), 0);
    assert.equal(await page.locator('.rich-streaming-tail-row').count(), 0);

    // 等待审批的调用不能藏起来：摘要自动展开。
    await open('?concise&pending');
    await summary.waitFor();
    assert.equal(await summary.getAttribute('aria-expanded'), 'true');
    assert.match(await summary.innerText(), /进行中/);
    // 进行中的摘要文字带扫光动画。
    assert.equal(await page.locator('.rich-step-group-label.lc-shimmer-text').count(), 1);
    await page.locator('.tool-call-card').nth(1).waitFor();

    // 简洁模式与普通模式下，消息以代码块开头时悬停浮出的消息操作条不得遮挡代码块的复制/换行按钮或底栏 Token 指标。
    const rectsOverlap = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
    for (const search of ['?concise&code', '?code']) {
      await open(search);
      const codeCopy = page.locator('.lc-code-block-action[aria-label="复制代码"]');
      await codeCopy.waitFor();
      await codeCopy.hover();
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.message-floor .message-actions')).opacity === '1');
      const geometry = await page.evaluate(() => {
        const box = (selector) => {
          const rect = document.querySelector(selector)?.getBoundingClientRect();
          return rect ? { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom } : null;
        };
        const copyButton = document.querySelector('.lc-code-block-action[aria-label="复制代码"]');
        const copyRect = copyButton.getBoundingClientRect();
        const topElement = document.elementFromPoint(copyRect.left + copyRect.width / 2, copyRect.top + copyRect.height / 2);
        return {
          codeHeader: box('.lc-code-block-header'),
          actions: box('.message-floor .message-actions'),
          tokens: box('.token-usage-row'),
          actionsInFooter: !!document.querySelector('.message-footer .message-actions'),
          actionCount: document.querySelectorAll('.message-floor .message-actions').length,
          copyButtonHit: copyButton.contains(topElement)
        };
      });
      assert.equal(geometry.actionCount, 1, search);
      assert.equal(geometry.actionsInFooter, search.includes('concise'), search);
      assert.equal(rectsOverlap(geometry.actions, geometry.codeHeader), false, `${search}: actions overlap code header: ${JSON.stringify(geometry)}`);
      assert.equal(rectsOverlap(geometry.actions, geometry.tokens), false, `${search}: actions overlap token usage: ${JSON.stringify(geometry)}`);
      assert.equal(geometry.copyButtonHit, true, `${search}: code copy button was occluded on hover`);
    }

    assert.deepEqual(errors, []);
    await page.close();
  } finally {
    await browser?.close();
    await server.close();
  }
});
