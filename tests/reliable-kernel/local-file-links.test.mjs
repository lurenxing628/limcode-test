import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import path from 'node:path';
import { createRequire } from 'node:module';
import { createWebviewSsrServer } from './webview-ssr-server.mjs';

const require = createRequire(import.meta.url);
const Module = require('node:module');
const originalLoad = Module._load;

class EventEmitter {
  listeners = new Set();
  event = (listener, receiver, disposables) => {
    const bound = receiver ? listener.bind(receiver) : listener;
    this.listeners.add(bound);
    const disposable = { dispose: () => this.listeners.delete(bound) };
    disposables?.push(disposable);
    return disposable;
  };
  fire(value) {
    for (const listener of [...this.listeners]) listener(value);
  }
  dispose() {
    this.listeners.clear();
  }
}

class Range {
  constructor(startLine, startCharacter, endLine, endCharacter) {
    this.start = { line: startLine, character: startCharacter };
    this.end = { line: endLine, character: endCharacter };
  }
}

const FileType = {
  Unknown: 0,
  File: 1,
  Directory: 2,
  SymbolicLink: 64
};

class MockUri {
  constructor({ scheme, authority = '', path: uriPath }) {
    this.scheme = scheme;
    this.authority = authority;
    this.path = uriPath;
  }

  get fsPath() {
    if (this.scheme === 'file' && this.authority) {
      return `\\\\${this.authority}${this.path.replace(/\//g, '\\')}`;
    }
    if (/^\/[a-zA-Z]:\//.test(this.path)) {
      return this.path.slice(1).replace(/\//g, '\\');
    }
    return this.path;
  }

  with(change) {
    return new MockUri({
      scheme: change.scheme ?? this.scheme,
      authority: change.authority ?? this.authority,
      path: change.path ?? this.path
    });
  }

  static from({ scheme, authority = '', path: uriPath = '/' }) {
    return new MockUri({ scheme, authority, path: uriPath });
  }

  static file(input) {
    const slashed = input.replace(/\\/g, '/');
    if (slashed.startsWith('//')) {
      const rest = slashed.slice(2);
      const slashIndex = rest.indexOf('/');
      const authority = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest;
      const uriPath = slashIndex >= 0 ? rest.slice(slashIndex) : '/';
      return new MockUri({ scheme: 'file', authority, path: uriPath });
    }
    const uriPath = /^[a-zA-Z]:\//.test(slashed) ? `/${slashed}` : slashed.startsWith('/') ? slashed : `/${slashed}`;
    return new MockUri({ scheme: 'file', authority: '', path: uriPath });
  }

  static parse(value, strict = false) {
    const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)([^?#]*)/.exec(value);
    if (!match) {
      if (strict) throw new Error(`Invalid URI: ${value}`);
      return MockUri.file(value);
    }
    return new MockUri({
      scheme: match[1],
      authority: decodeURIComponent(match[2]),
      path: decodeURIComponent(match[3])
    });
  }

  static joinPath(base, ...segments) {
    if (!base.path) {
      throw new Error('Uri.joinPath requires a non-empty base path.');
    }
    const rawParts = [
      ...base.path.split('/').filter(Boolean),
      ...segments.flatMap((segment) => segment.split('/').filter(Boolean))
    ];
    // Match VS Code's Uri.joinPath: only `file:` URIs clamp Windows drive roots; non-`file`
    // schemes use pure POSIX joining where excessive `..` would otherwise strip `/E:`.
    const preserveDrive = base.scheme === 'file' && /^[a-zA-Z]:$/.test(rawParts[0] ?? '');
    const prefix = preserveDrive ? [rawParts.shift()] : [];
    const resolved = [];
    for (const part of rawParts) {
      if (part === '.') continue;
      if (part === '..') {
        resolved.pop();
        continue;
      }
      resolved.push(part);
    }
    return new MockUri({
      scheme: base.scheme,
      authority: base.authority,
      path: `/${[...prefix, ...resolved].join('/')}`
    });
  }

  toString() {
    const encodedPath = this.path
      .split('/')
      .map((segment, index) => (index === 1 && /^[a-zA-Z]:$/.test(segment) ? segment : encodeURIComponent(segment)))
      .join('/');
    return `${this.scheme}://${encodeURIComponent(this.authority)}${encodedPath}`;
  }
}

const statEntries = new Map();
const createdPanels = [];
let pendingCommandWaiter;
let pendingWarningWaiter;

function waitForNextCommand() {
  return new Promise((resolve) => {
    pendingCommandWaiter = resolve;
  });
}

function waitForNextWarning() {
  return new Promise((resolve) => {
    pendingWarningWaiter = resolve;
  });
}

const vscode = {
  Uri: MockUri,
  Range,
  FileType,
  EventEmitter,
  ViewColumn: { One: 1, Two: 2 },
  workspace: {
    workspaceFolders: [],
    fs: {
      async stat(uri) {
        const entry = statEntries.get(uri.toString());
        if (entry) return entry;
        throw new Error(`ENOENT: ${uri.toString()}`);
      }
    }
  },
  window: {
    activeTextEditor: undefined,
    registerWebviewPanelSerializer() {
      return { dispose() {} };
    },
    createWebviewPanel(_viewType, title, viewColumn) {
      const disposed = new EventEmitter();
      const changedView = new EventEmitter();
      const received = new EventEmitter();
      const panel = {
        title,
        visible: true,
        active: true,
        viewColumn,
        reveal() {},
        onDidDispose: disposed.event,
        onDidChangeViewState: changedView.event,
        dispose() {
          disposed.fire();
          disposed.dispose();
          changedView.dispose();
          received.dispose();
        },
        receiveMessage(message) {
          received.fire(message);
        },
        webview: {
          cspSource: 'vscode-webview:',
          asWebviewUri: (uri) => uri,
          onDidReceiveMessage: received.event,
          options: {},
          html: ''
        }
      };
      createdPanels.push(panel);
      return panel;
    },
    showWarningMessage(message) {
      const notify = pendingWarningWaiter;
      pendingWarningWaiter = undefined;
      notify?.(message);
      return Promise.resolve(undefined);
    },
    showInformationMessage() {
      return Promise.resolve(undefined);
    },
    showErrorMessage() {
      return Promise.resolve(undefined);
    }
  },
  commands: {
    async executeCommand(command, ...args) {
      const notify = pendingCommandWaiter;
      pendingCommandWaiter = undefined;
      notify?.({ command, args });
    }
  }
};

Module._load = function load(name, parent, isMain) {
  return name === 'vscode' ? vscode : originalLoad.call(this, name, parent, isMain);
};

const compiledRoot = path.resolve(process.env.LIMCODE_TEST_EXTENSION_ROOT ?? 'dist/extension');
const localFileResources = require(path.join(compiledRoot, 'shared/localFileResources.js'));
const webviewHtml = require(path.join(compiledRoot, 'vscode/webview/getWebviewHtml.js'));
const { MainPanel } = require(path.join(compiledRoot, 'vscode/panels/MainPanel.js'));
const { BridgeMessageType } = require(path.join(compiledRoot, 'shared/protocol.js'));

let ssrServer;
let markdown;

before(async () => {
  ssrServer = await createWebviewSsrServer();
  markdown = await ssrServer.ssrLoadModule('/src/components/content/markdown/markdownRenderer.ts');
});

after(async () => {
  for (const panel of createdPanels.splice(0)) panel.dispose();
  Module._load = originalLoad;
  await ssrServer?.close();
});

test('localFileResources: normalizeLocalFileSource keeps absolute-only contract and rejects scheme:// URLs', () => {
  assert.equal(localFileResources.normalizeLocalFileSource('.build/output/foo.json'), undefined);
  assert.equal(localFileResources.normalizeLocalFileSource('./report.md'), undefined);
  assert.equal(localFileResources.normalizeLocalFileSource('../notes.md'), undefined);
  assert.equal(localFileResources.normalizeLocalFileSource('src/index.ts#L10'), undefined);
  assert.equal(localFileResources.normalizeLocalFileSource('x://example.com/a'), undefined);
  assert.equal(localFileResources.normalizeLocalFileSource('E:/repo/src/index.ts'), 'E:/repo/src/index.ts');
  assert.equal(localFileResources.normalizeLocalFileSource('file:///E:/repo/src/index.ts'), 'E:/repo/src/index.ts');
  assert.equal(localFileResources.normalizeLocalFileSource('/home/dev/index.ts'), '/home/dev/index.ts');
  assert.equal(localFileResources.normalizeLocalFileSource('\\\\server\\share\\file.txt'), '//server/share/file.txt');
  assert.equal(localFileResources.normalizeLocalFileSource('%5Cserver%5Cshare%5Cfile.txt'), '//server/share/file.txt');
});

test('localFileResources: parseLocalFileLink classifies relative, root :line, absolute, and line ranges while rejecting non-file URLs', () => {
  assert.deepEqual(localFileResources.parseLocalFileLink('.build/output/foo.json'), {
    kind: 'relative',
    path: '.build/output/foo.json'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('./report.md'), {
    kind: 'relative',
    path: 'report.md'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('../notes.md'), {
    kind: 'relative',
    path: '../notes.md'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('a/./b/../c.json'), {
    kind: 'relative',
    path: 'a/c.json'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('docs/中文报告.md'), {
    kind: 'relative',
    path: 'docs/中文报告.md'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('docs/%E4%B8%AD%E6%96%87%E6%8A%A5%E5%91%8A.md'), {
    kind: 'relative',
    path: 'docs/中文报告.md'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('docs/my%20file%20(1).md'), {
    kind: 'relative',
    path: 'docs/my file (1).md'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('.%5Cdocs%5Creport.md'), {
    kind: 'relative',
    path: 'docs/report.md'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('C%23/notes.md'), {
    kind: 'relative',
    path: 'C#/notes.md'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('./README.md#installation'), {
    kind: 'relative',
    path: 'README.md'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('docs/guide.md?raw=1#top'), {
    kind: 'relative',
    path: 'docs/guide.md'
  });

  // Unambiguous root-level line targets (`./file:line`, `file#Lline`, `file:line:column`)
  assert.deepEqual(localFileResources.parseLocalFileLink('./README.md:10'), {
    kind: 'relative',
    path: 'README.md',
    selection: { startLine: 10 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('README.md#L10'), {
    kind: 'relative',
    path: 'README.md',
    selection: { startLine: 10 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('README.md:10:5'), {
    kind: 'relative',
    path: 'README.md',
    selection: { startLine: 10, startColumn: 5 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('src.v2/a.ts:10'), {
    kind: 'relative',
    path: 'src.v2/a.ts',
    selection: { startLine: 10 }
  });

  // Line / column fragments and trailing :line(:col) suffixes
  assert.deepEqual(localFileResources.parseLocalFileLink('src/index.ts#L10'), {
    kind: 'relative',
    path: 'src/index.ts',
    selection: { startLine: 10 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('src/index.ts#l10-L20'), {
    kind: 'relative',
    path: 'src/index.ts',
    selection: { startLine: 10, endLine: 20 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('src/index.ts#L10C5-L10'), {
    kind: 'relative',
    path: 'src/index.ts',
    selection: { startLine: 10, startColumn: 5, endLine: 10 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('src/index.ts#L10C5-L20C8'), {
    kind: 'relative',
    path: 'src/index.ts',
    selection: { startLine: 10, startColumn: 5, endLine: 20, endColumn: 8 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('src/index.ts:10'), {
    kind: 'relative',
    path: 'src/index.ts',
    selection: { startLine: 10 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('src/index.ts:10:5'), {
    kind: 'relative',
    path: 'src/index.ts',
    selection: { startLine: 10, startColumn: 5 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('src/a:1/b.ts:10:5'), {
    kind: 'relative',
    path: 'src/a:1/b.ts',
    selection: { startLine: 10, startColumn: 5 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('E:/repo/a.ts#L10-L20'), {
    kind: 'absolute',
    path: 'E:/repo/a.ts',
    selection: { startLine: 10, endLine: 20 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('E:%5Crepo%5Ca.ts:10:5'), {
    kind: 'absolute',
    path: 'E:/repo/a.ts',
    selection: { startLine: 10, startColumn: 5 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('file:///E:/repo/a.ts#L10C2'), {
    kind: 'absolute',
    path: 'E:/repo/a.ts',
    selection: { startLine: 10, startColumn: 2 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('file:///home/dev/a.ts:12:3'), {
    kind: 'absolute',
    path: '/home/dev/a.ts',
    selection: { startLine: 12, startColumn: 3 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('\\\\server\\share\\a.ts#L5'), {
    kind: 'absolute',
    path: '//server/share/a.ts',
    selection: { startLine: 5 }
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('%5Cserver%5Cshare%5Ca.ts#L5'), {
    kind: 'absolute',
    path: '//server/share/a.ts',
    selection: { startLine: 5 }
  });
  // Invalid line numbers strip the fragment cleanly without creating a bad selection
  assert.deepEqual(localFileResources.parseLocalFileLink('src/index.ts#L0'), {
    kind: 'relative',
    path: 'src/index.ts'
  });
  assert.deepEqual(localFileResources.parseLocalFileLink('src/index.ts#L20-L10'), {
    kind: 'relative',
    path: 'src/index.ts'
  });

  // Strict rejection of non-file URLs, schemes, and host:port targets
  for (const rejected of [
    '',
    '   ',
    '#heading',
    '#top',
    '#L10',
    '?foo=bar',
    '?a=1#L10',
    '//example.com/foo',
    '%2F%2Fexample.com/foo',
    'http://example.com',
    'https://example.com/src/index.ts#L10',
    'mailto:user@example.com',
    'tel:123',
    'tel:+1234567890',
    'data:text/plain,hello',
    'blob:https://example.com/123',
    'vscode://file/E:/repo/a.ts',
    'vscode-insiders://file/E:/repo/a.ts',
    'command:workbench.action.openSettings',
    'javascript:alert(1)',
    'vbscript:msgbox(1)',
    'custom.scheme://host/path',
    'x://example.com/a',
    'README.md:10',
    'localhost:3000',
    'localhost:3000/path',
    'example.com:8080',
    'example.com:8080/path',
    'foo.io:8080',
    'foo.dev:8080',
    '123.com:8080',
    '3d.example.com:8080/path',
    'host:8080/path',
    '127.0.0.1:8080',
    '127.0.0.1:8080/path',
    '[::1]:8080',
    '%5B::1%5D:8080',
    '[::1]:8080/path',
    '%5B::1%5D:8080/path',
    '.',
    './'
  ]) {
    assert.equal(localFileResources.parseLocalFileLink(rejected), undefined, `expected reject: ${rejected}`);
    assert.equal(localFileResources.isLocalFileLinkSource(rejected), false, `expected false: ${rejected}`);
  }
});

test('markdownRenderer: marks relative and absolute local file links with data-limcode-local-file only', () => {
  const input = [
    '[最终 JSON](.build/output/foo.json)',
    '[报告](./report.md)',
    '[上级](../notes.md)',
    '[相对行号](./README.md:10)',
    '[井号行号](README.md#L10)',
    '[根目录行列](README.md:10:5)',
    '[中文](docs/中文报告.md)',
    '[源码](src/index.ts#L10-L20)',
    '[行列](src/index.ts:10:5)',
    '[绝对](E:/repo/src/index.ts#L10)',
    '[FileURL](file:///E:/repo/src/index.ts#L10-L20)',
    '[外链](https://example.com/docs)',
    '[自定义协议](x://example.com/a)',
    '[本地端口](127.0.0.1:8080/path)',
    '[IPv6端口]([::1]:8080)',
    '[IPv6路径]([::1]:8080/path)',
    '[域名端口](foo.io:8080)',
    '[歧义根目录行号](README.md:10)',
    '[锚点](#heading)',
    '[协议相对](//example.com/foo)',
    '[查询](?foo=bar)',
    '[邮件](mailto:test@example.com)',
    '[VSCode](vscode://file/E:/repo/a.ts)',
    '[脚本](javascript:alert(1))'
  ].join('\n\n');

  const html = markdown.renderMarkdown(input);
  const partsHtml = markdown.renderMarkdownParts(input)
    .filter((part) => part.kind === 'html')
    .map((part) => part.html)
    .join('\n');

  for (const output of [html, partsHtml]) {
    assert.match(output, /<a href="#" data-limcode-local-file="\.build\/output\/foo\.json">最终 JSON<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="\.\/report\.md">报告<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="\.\.\/notes\.md">上级<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="\.\/README\.md:10">相对行号<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="README\.md#L10">井号行号<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="README\.md:10:5">根目录行列<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="docs\/%E4%B8%AD%E6%96%87%E6%8A%A5%E5%91%8A\.md">中文<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="src\/index\.ts#L10-L20">源码<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="src\/index\.ts:10:5">行列<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="E:\/repo\/src\/index\.ts#L10">绝对<\/a>/);
    assert.match(output, /<a href="#" data-limcode-local-file="file:\/\/\/E:\/repo\/src\/index\.ts#L10-L20">FileURL<\/a>/);

    assert.match(output, /<a href="https:\/\/example\.com\/docs" target="_blank" rel="noreferrer noopener">外链<\/a>/);
    assert.match(output, /<a href="x:\/\/example\.com\/a" target="_blank" rel="noreferrer noopener">自定义协议<\/a>/);
    assert.match(output, /<a href="127\.0\.0\.1:8080\/path" target="_blank" rel="noreferrer noopener">本地端口<\/a>/);
    assert.match(output, /<a href="%5B::1%5D:8080" target="_blank" rel="noreferrer noopener">IPv6端口<\/a>/);
    assert.match(output, /<a href="%5B::1%5D:8080\/path" target="_blank" rel="noreferrer noopener">IPv6路径<\/a>/);
    assert.match(output, /<a href="foo\.io:8080" target="_blank" rel="noreferrer noopener">域名端口<\/a>/);
    assert.match(output, /<a href="README\.md:10" target="_blank" rel="noreferrer noopener">歧义根目录行号<\/a>/);
    assert.match(output, /<a href="#heading" target="_blank" rel="noreferrer noopener">锚点<\/a>/);
    assert.match(output, /<a href="\/\/example\.com\/foo" target="_blank" rel="noreferrer noopener">协议相对<\/a>/);
    assert.match(output, /<a href="\?foo=bar" target="_blank" rel="noreferrer noopener">查询<\/a>/);
    assert.match(output, /<a href="mailto:test@example\.com" target="_blank" rel="noreferrer noopener">邮件<\/a>/);
    assert.match(output, /<a href="vscode:\/\/file\/E:\/repo\/a\.ts" target="_blank" rel="noreferrer noopener">VSCode<\/a>/);
    assert.doesNotMatch(output, /data-limcode-local-file="javascript:/i);
    assert.doesNotMatch(output, /href="javascript:/i);
  }
});

test('getWebviewHtml: resolveLocalFileLinkTarget handles file://, vscode-remote://, Windows remote drive clamping, empty-path fallback, and directory-skipping stat', async () => {
  statEntries.clear();

  const winExtUri = MockUri.file('E:/ext');
  const winBase = MockUri.file('E:/repo/project');
  const posixBase = MockUri.parse('file:///home/dev/project');
  const uncBase = MockUri.file('\\\\fileserver\\team\\project');
  const remotePosixBase = MockUri.parse('vscode-remote://ssh-remote+box/home/dev/project');
  const remoteWinBase = MockUri.parse('vscode-remote://ssh-remote+winbox/E:/repo');

  // Windows relative paths including dot-dir, spaces, Chinese, parent traversal, and line selection
  const winJson = await webviewHtml.resolveLocalFileLinkTarget('.build/output/foo.json', winExtUri, { baseUris: [winBase] });
  assert.equal(winJson.uri.path, '/E:/repo/project/.build/output/foo.json');
  assert.equal(winJson.selection, undefined);

  const winUnicode = await webviewHtml.resolveLocalFileLinkTarget(
    'docs/%E4%B8%AD%E6%96%87%20%E6%8A%A5%E5%91%8A.md#L10-L20',
    winExtUri,
    { baseUris: [winBase] }
  );
  assert.equal(winUnicode.uri.path, '/E:/repo/project/docs/中文 报告.md');
  assert.deepEqual(winUnicode.selection, { startLine: 10, endLine: 20 });

  const winParent = await webviewHtml.resolveLocalFileLinkTarget('../notes.md', winExtUri, { baseUris: [winBase] });
  assert.equal(winParent.uri.path, '/E:/repo/notes.md');

  // POSIX relative path
  const posixTarget = await webviewHtml.resolveLocalFileLinkTarget('./src/app.ts:15:3', winExtUri, { baseUris: [posixBase] });
  assert.equal(posixTarget.uri.scheme, 'file');
  assert.equal(posixTarget.uri.path, '/home/dev/project/src/app.ts');
  assert.deepEqual(posixTarget.selection, { startLine: 15, startColumn: 3 });

  // UNC relative path
  const uncTarget = await webviewHtml.resolveLocalFileLinkTarget('.build/out.json', winExtUri, { baseUris: [uncBase] });
  assert.equal(uncTarget.uri.scheme, 'file');
  assert.equal(uncTarget.uri.authority, 'fileserver');
  assert.equal(uncTarget.uri.path, '/team/project/.build/out.json');

  // Remote POSIX relative path without double-encoding
  const remoteTarget = await webviewHtml.resolveLocalFileLinkTarget(
    'docs/%E4%B8%AD%E6%96%87%E6%8A%A5%E5%91%8A.md#L4',
    MockUri.parse('vscode-remote://ssh-remote+box/home/dev/.vscode-server/ext'),
    { baseUris: [remotePosixBase] }
  );
  assert.equal(remoteTarget.uri.scheme, 'vscode-remote');
  assert.equal(remoteTarget.uri.authority, 'ssh-remote+box');
  assert.equal(remoteTarget.uri.path, '/home/dev/project/docs/中文报告.md');
  assert.deepEqual(remoteTarget.selection, { startLine: 4 });

  // Remote Windows drive root must be preserved even under excessive `../` traversal
  const remoteWinEscaped = await webviewHtml.resolveLocalFileLinkTarget(
    '../../outside.md',
    MockUri.parse('vscode-remote://ssh-remote+winbox/E:/ext'),
    { baseUris: [remoteWinBase] }
  );
  assert.equal(remoteWinEscaped.uri.scheme, 'vscode-remote');
  assert.equal(remoteWinEscaped.uri.authority, 'ssh-remote+winbox');
  assert.equal(remoteWinEscaped.uri.path, '/E:/outside.md');

  // Empty-path base URI (e.g. malformed stored projectFolderUri) is skipped instead of aborting fallback
  const emptyPathRemote = MockUri.parse('vscode-remote://ssh-remote+box');
  assert.equal(emptyPathRemote.path, '');
  const recoveredFallback = await webviewHtml.resolveLocalFileLinkTarget('.build/output/foo.json', winExtUri, {
    baseUris: [emptyPathRemote, winBase]
  });
  assert.equal(recoveredFallback.uri.path, '/E:/repo/project/.build/output/foo.json');

  // Default stat probe skips directories (and symlinked directories) in favor of actual files
  const baseA = MockUri.file('E:/repo-a');
  const baseB = MockUri.file('E:/repo-b');
  const dirInA = MockUri.joinPath(baseA, 'report');
  const fileInB = MockUri.joinPath(baseB, 'report');
  statEntries.set(dirInA.toString(), { type: FileType.Directory, size: 0 });
  statEntries.set(fileInB.toString(), { type: FileType.File, size: 10 });
  const preferredFile = await webviewHtml.resolveLocalFileLinkTarget('report', winExtUri, {
    baseUris: [baseA, baseB]
  });
  assert.equal(preferredFile.uri.path, '/E:/repo-b/report');

  // Symlink to directory is skipped; symlink to file is accepted
  const symDirInA = MockUri.joinPath(baseA, 'linked');
  const symFileInB = MockUri.joinPath(baseB, 'linked');
  statEntries.set(symDirInA.toString(), { type: FileType.SymbolicLink | FileType.Directory, size: 0 });
  statEntries.set(symFileInB.toString(), { type: FileType.SymbolicLink | FileType.File, size: 10 });
  const preferredSymFile = await webviewHtml.resolveLocalFileLinkTarget('linked', winExtUri, {
    baseUris: [baseA, baseB]
  });
  assert.equal(preferredSymFile.uri.path, '/E:/repo-b/linked');

  // Missing everywhere falls back to highest-priority candidate
  const fallbackA = await webviewHtml.resolveLocalFileLinkTarget('missing.json', winExtUri, {
    baseUris: [baseA, baseB]
  });
  assert.equal(fallbackA.uri.path, '/E:/repo-a/missing.json');

  // Deduplication avoids unnecessary stat calls when conversation project equals workspace folder
  let probeCount = 0;
  const deduped = await webviewHtml.resolveLocalFileLinkTarget('.build/out.json', winExtUri, {
    baseUris: [MockUri.file('E:/repo-a/'), MockUri.file('e:/repo-a')],
    exists: async () => {
      probeCount += 1;
      return true;
    }
  });
  assert.equal(deduped.uri.path, '/E:/repo-a/.build/out.json');
  assert.equal(probeCount, 0);

  // Lazy getBaseUris is NOT called for absolute links
  let getBaseUrisCalled = 0;
  const absWithoutBase = await webviewHtml.resolveLocalFileLinkTarget(
    process.platform === 'win32' ? 'E:/repo-a/a.ts#L7' : '/tmp/a.ts#L7',
    winExtUri,
    {
      getBaseUris: () => {
        getBaseUrisCalled += 1;
        return [];
      }
    }
  );
  assert.ok(absWithoutBase);
  assert.equal(getBaseUrisCalled, 0);
  assert.deepEqual(absWithoutBase.selection, { startLine: 7 });

  // Zero base folders -> undefined for relative link
  const noBase = await webviewHtml.resolveLocalFileLinkTarget('.build/out.json', winExtUri, { baseUris: [] });
  assert.equal(noBase, undefined);
});

test('MainPanel: opens relative markdown links with project priority, inclusive line ranges, and safe error handling', async () => {
  statEntries.clear();

  const projectA = MockUri.file('E:/project-a');
  const projectB = MockUri.file('E:/project-b');
  vscode.workspace.workspaceFolders = [
    { uri: projectA, name: 'project-a', index: 0 },
    { uri: projectB, name: 'project-b', index: 1 }
  ];

  // Conversation belongs to project-b even though workspace folder 0 is project-a
  const fileInB = MockUri.joinPath(projectB, '.build', 'output', 'foo.json');
  const fileInA = MockUri.joinPath(projectA, 'src', 'only-a.ts');
  statEntries.set(fileInB.toString(), { type: FileType.File, size: 1 });
  statEntries.set(fileInA.toString(), { type: FileType.File, size: 1 });

  let clientSeq = 0;
  const facade = {
    waitUntilHydrated: async () => {},
    conversationExists: async () => true,
    getConversationDisplayTitle: () => 'Test Chat',
    getConversationProjectFolderUri: async (id) => {
      if (id === 'conv-b') return projectB.toString();
      if (id === 'conv-empty-path') return 'vscode-remote://ssh-remote+box';
      return undefined;
    },
    getConversationHistoryEntries: () => [],
    createConversation: async () => 'conv-new',
    recoverConversation: async () => ({ status: 'checked' }),
    attachWebview: () => `client-${++clientSeq}`,
    setWebviewVisible: () => {},
    detachWebview: () => {},
    handleWebviewMessage: () => {}
  };

  await MainPanel.createOrShow(MockUri.file('E:/ext'), facade, { conversationId: 'conv-b' });
  const chatPanel = createdPanels.at(-1);

  // 1) Relative JSON link without line selection -> resolves in conversation's project-b without options arg
  let nextCmd = waitForNextCommand();
  chatPanel.receiveMessage({
    type: BridgeMessageType.LocalFileOpen,
    payload: { source: '.build/output/foo.json' }
  });
  let cmd = await nextCmd;
  assert.equal(cmd.command, 'vscode.open');
  assert.equal(cmd.args.length, 1);
  assert.equal(cmd.args[0].path, '/E:/project-b/.build/output/foo.json');

  // 2) Inclusive line-only range (#L10-L20) -> end column is MAX_SAFE_INTEGER so full line 20 is highlighted
  nextCmd = waitForNextCommand();
  chatPanel.receiveMessage({
    type: BridgeMessageType.LocalFileOpen,
    payload: { source: 'src/only-a.ts#L10-L20' }
  });
  cmd = await nextCmd;
  assert.equal(cmd.args[0].path, '/E:/project-a/src/only-a.ts');
  assert.deepEqual(cmd.args[1], { selection: new Range(9, 0, 19, Number.MAX_SAFE_INTEGER) });

  // 3) Same-line startColumn + endLine (#L10C5-L10) -> non-reversed range to end of line 10
  nextCmd = waitForNextCommand();
  chatPanel.receiveMessage({
    type: BridgeMessageType.LocalFileOpen,
    payload: { source: 'src/only-a.ts#L10C5-L10' }
  });
  cmd = await nextCmd;
  assert.deepEqual(cmd.args[1], { selection: new Range(9, 4, 9, Number.MAX_SAFE_INTEGER) });

  // 4) Single-line (#L10) and explicit column range (#L10C5-L20C8) keep exact endpoints
  nextCmd = waitForNextCommand();
  chatPanel.receiveMessage({
    type: BridgeMessageType.LocalFileOpen,
    payload: { source: 'src/only-a.ts#L10' }
  });
  cmd = await nextCmd;
  assert.deepEqual(cmd.args[1], { selection: new Range(9, 0, 9, 0) });

  nextCmd = waitForNextCommand();
  chatPanel.receiveMessage({
    type: BridgeMessageType.LocalFileOpen,
    payload: { source: 'src/only-a.ts#L10C5-L20C8' }
  });
  cmd = await nextCmd;
  assert.deepEqual(cmd.args[1], { selection: new Range(9, 4, 19, 7) });

  // 5) Plan detail panel also opens relative :line:column links
  await MainPanel.createOrShow(MockUri.file('E:/ext'), facade, {
    kind: 'planDetail',
    conversationId: 'conv-b',
    planProposalId: 'plan-1'
  });
  const planPanel = createdPanels.at(-1);
  nextCmd = waitForNextCommand();
  planPanel.receiveMessage({
    type: BridgeMessageType.LocalFileOpen,
    payload: { source: '.build/output/foo.json:3:5' }
  });
  cmd = await nextCmd;
  assert.equal(cmd.args[0].path, '/E:/project-b/.build/output/foo.json');
  assert.deepEqual(cmd.args[1], { selection: new Range(2, 4, 2, 4) });

  // 6) Unusable empty-path projectFolderUri falls back cleanly to workspaceFolders
  await MainPanel.createOrShow(MockUri.file('E:/ext'), facade, { conversationId: 'conv-empty-path' });
  const emptyPathPanel = createdPanels.at(-1);
  nextCmd = waitForNextCommand();
  emptyPathPanel.receiveMessage({
    type: BridgeMessageType.LocalFileOpen,
    payload: { source: 'src/only-a.ts' }
  });
  cmd = await nextCmd;
  assert.equal(cmd.args[0].path, '/E:/project-a/src/only-a.ts');

  // 7) Unbound conversation with no workspace folders shows a clear warning
  vscode.workspace.workspaceFolders = [];
  await MainPanel.createOrShow(MockUri.file('E:/ext'), facade, { conversationId: 'conv-unbound' });
  const unboundPanel = createdPanels.at(-1);
  const nextWarn = waitForNextWarning();
  unboundPanel.receiveMessage({
    type: BridgeMessageType.LocalFileOpen,
    payload: { source: '.build/output/foo.json' }
  });
  const warning = await nextWarn;
  assert.match(warning, /无法解析本地文件路径：\.build\/output\/foo\.json/);
});
