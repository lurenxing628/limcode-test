import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { createWebviewSsrServer } from './webview-ssr-server.mjs';

let server, markdown, preview;
before(async () => {
  server = await createWebviewSsrServer();
  markdown = await server.ssrLoadModule('/src/components/content/markdown/markdownRenderer.ts');
  preview = await server.ssrLoadModule('/src/components/content/markdown/mermaidPreview.ts');
});
after(async () => { await server?.close(); });

const blocks = parts => parts.filter(part => part.kind === 'code');

test('Markdown：流式围栏真正闭合才预览，追加正文和读取历史保留多图与原始代码', () => {
  const stream = markdown.createStreamingMarkdownPartsRenderer();
  const flow = 'flowchart LR\n  A[开始] --> B[结束]\n';
  const prefix = '说明\n\n````Mermaid title\n' + flow;
  for (const tail of ['', '```', '```\n', '````not-a-close\n']) {
    assert.equal(blocks(stream.render(prefix + tail, { streaming: true }))[0].mermaid, undefined);
  }
  const first = prefix + '````';
  assert.equal(blocks(stream.render(first, { streaming: true }))[0].mermaid, true);
  const full = first + '\n\n```ts\nconst x = 42;\n```\n\n~~~mermaid\nsequenceDiagram\nA->>B: Hi\n~~~';
  const live = blocks(stream.render(full, { streaming: true }));
  assert.deepEqual(live.map(p => p.mermaid), [true, undefined, true]);
  assert.equal(live[0].code, flow);
  assert.deepEqual(live[1], { kind: 'code', code: 'const x = 42;\n', language: 'ts', info: 'ts' });
  assert.deepEqual(blocks(stream.render(full)), live);
  assert.deepEqual(blocks(markdown.renderMarkdownParts(full)), live);
  assert.equal(blocks(markdown.renderMarkdownParts(prefix.trimEnd()))[0].mermaid, undefined);
  assert.deepEqual(blocks(markdown.renderMarkdownParts('`mermaid`')), []);
});

test('Markdown：不允许图表接管配置、加载资源或绑定动作，拒绝后队列仍响应取消', async () => {
  const flow = 'graph LR\nA --> B';
  assert.ok(preview.canPreviewMermaid('%% 普通注释\n' + flow));
  for (const source of [
    '  ---\nconfig:\n  securityLevel: loose\n---\n' + flow,
    flow + '\n%%{init: {"themeCSS":"body {display:none}"}}%%',
    flow + '\nclick A callback', flow + '\nA@{ img: "relative.png" }',
    'sequenceDiagram\nparticipant A\nproperties A: {"icon":"icon.svg"}',
    flow + '\nstyle A fill:url(//outside.example/icon)',
    flow + '\nB["<img src=x onerror=alert(1)>"]', ' '.repeat(3), 'x'.repeat(32_001)
  ]) assert.equal(preview.canPreviewMermaid(source), false);
  const controller = new AbortController();
  await assert.rejects(preview.renderMermaidPreview('%%{init: {}}%%', false, controller.signal), /Unsupported/);
  const pending = preview.renderMermaidPreview(flow, false, controller.signal);
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
});
