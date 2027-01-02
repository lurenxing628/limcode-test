import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { EXTENSION_BRAND } from '../../shared/extensionIdentity';
import {
  LOCAL_RESOURCE_MAPPINGS_META_NAME,
  localFilePathStartsWith,
  normalizeLocalFileSource,
  parseLocalFileLink,
  type LocalFileLineSelection,
  type WebviewLocalResourceMapping
} from '../../shared/localFileResources';

const WEBVIEW_DEV_SERVER_ENV = 'VSCODE_WEBVIEW_DEV_SERVER';
const WINDOWS_DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

export interface WebviewHtmlOptions {
  htmlFileName?: string;
  devEntry?: string;
  title?: string;
  rootId?: string;
  /** 仅聊天和计划详情等会渲染 Markdown 的页面启用。 */
  enableLocalFileResources?: boolean;
}

export function getWebviewHtml(webview: vscode.Webview, extensionUri: vscode.Uri, options: WebviewHtmlOptions = {}): string {
  const htmlFileName = options.htmlFileName ?? 'index.html';
  const devEntry = options.devEntry ?? '/src/main.ts';
  const title = options.title ?? EXTENSION_BRAND;
  const rootId = options.rootId ?? 'app';
  const webviewDistUri = vscode.Uri.joinPath(extensionUri, 'dist', 'webview');
  const indexUri = vscode.Uri.joinPath(webviewDistUri, htmlFileName);
  const nonce = getNonce();
  const devServerUrl = getWebviewDevServerUrl();
  const csp = createContentSecurityPolicy(webview, nonce, devServerUrl);
  const localResourceMappings = options.enableLocalFileResources
    ? getWebviewLocalResourceMappings(webview, extensionUri)
    : [];

  if (devServerUrl) {
    return getDevServerHtml(devServerUrl, csp, nonce, localResourceMappings, { title, devEntry, rootId });
  }

  if (!fs.existsSync(indexUri.fsPath)) {
    return getMissingBuildHtml(csp);
  }

  let html = fs.readFileSync(indexUri.fsPath, 'utf8');

  html = html.replace(/<script\s/g, `<script nonce="${nonce}" `);
  html = html.replace(/<link\s+([^>]*rel="modulepreload"[^>]*)>/g, `<link nonce="${nonce}" $1>`);
  html = html.replace(/(src|href)="(.+?)"/g, (_, attr: string, source: string) => {
    if (/^(https?:|data:|vscode-resource:|vscode-webview-resource:)/.test(source)) {
      return `${attr}="${source}"`;
    }

    const normalizedSource = source.replace(/^\.\//, '').replace(/^\//, '');
    const resourceUri = webview.asWebviewUri(
      vscode.Uri.joinPath(webviewDistUri, ...normalizedSource.split('/'))
    );

    return `${attr}="${resourceUri}"`;
  });

  html = injectLoadingTransition(html, { title, rootId });

  const headMeta = [
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    createLocalResourceMappingsMeta(localResourceMappings)
  ].filter(Boolean).join('\n    ');

  if (html.includes('http-equiv="Content-Security-Policy"')) {
    return html.replace(/<meta http-equiv="Content-Security-Policy" content=".*?">/, headMeta);
  }

  return html.replace('<head>', `<head>\n    ${headMeta}`);
}

export function getUnavailableWebviewHtml(message: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(EXTENSION_BRAND)} 无法启动</title>
  <style>
    html, body {
      min-height: 100%;
      margin: 0;
      color: var(--vscode-foreground, #d4d4d4);
      background: var(--vscode-editor-background, var(--vscode-sideBar-background, #1e1e1e));
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
    }
    main { box-sizing: border-box; max-width: 720px; margin: 0 auto; padding: 28px 22px; }
    .eyebrow {
      color: var(--vscode-errorForeground, #f48771);
      font-size: 11px;
      font-weight: 650;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }
    h1 { margin: 8px 0 10px; font-size: 19px; line-height: 1.35; }
    p { color: var(--vscode-descriptionForeground, #a0a0a0); line-height: 1.55; }
    pre {
      margin: 18px 0 0;
      padding: 12px;
      overflow-wrap: anywhere;
      white-space: pre-wrap;
      color: var(--vscode-foreground, #d4d4d4);
      background: var(--vscode-textCodeBlock-background, #181818);
      border: 1px solid var(--vscode-panel-border, #454545);
      border-radius: 5px;
      font-family: var(--vscode-editor-font-family, monospace);
      font-size: 12px;
      line-height: 1.5;
    }
  </style>
</head>
<body>
  <main role="alert">
    <div class="eyebrow">${escapeHtml(EXTENSION_BRAND)}</div>
    <h1>运行时无法启动</h1>
    <p>扩展已停止写入。修复下面的问题后重新加载窗口；无需反复等待当前页面。</p>
    <pre>${escapeHtml(message)}</pre>
  </main>
</body>
</html>`;
}

/** Inline-only shell used while the Extension Host opens the reliable Runtime in the background. */
export function getInitializingWebviewHtml(
  title = `正在打开 ${EXTENSION_BRAND}`,
  description = '正在连接本地运行时与数据存储。'
): string {
  return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(EXTENSION_BRAND)}</title>
${createLoadingTransitionStyle()}
</head>
<body>
  ${createLoadingTransitionMarkup({ title, description })}
</body>
</html>`;
}

function createContentSecurityPolicy(
  webview: vscode.Webview,
  nonce: string,
  devServerUrl?: string
): string {
  const devHttpSources = devServerUrl ? getLoopbackHttpOrigins(devServerUrl) : [];
  const devConnectSources = [...devHttpSources, ...devHttpSources.map(toWebSocketOrigin)];
  const devHttpSourceList = devHttpSources.length > 0 ? ` ${devHttpSources.join(' ')}` : '';
  const devConnectSourceList = devConnectSources.join(' ');

  return [
    `default-src 'none';`,
    `img-src ${webview.cspSource} https: data:${devHttpSourceList};`,
    `media-src ${webview.cspSource} data:${devHttpSourceList};`,
    `object-src ${webview.cspSource} data:;`,
    `font-src ${webview.cspSource} data:${devHttpSourceList};`,
    `style-src ${webview.cspSource}${devHttpSourceList} 'unsafe-inline';`,
    `script-src 'nonce-${nonce}' ${webview.cspSource}${devHttpSourceList};`,
    devConnectSourceList ? `connect-src ${webview.cspSource} ${devConnectSourceList};` : ''
  ]
    .filter(Boolean)
    .join(' ');
}

/** settings/sidebar 等页面只需要扩展自己的构建产物。 */
export function getWebviewStaticResourceRoots(extensionUri: vscode.Uri): vscode.Uri[] {
  return [vscode.Uri.joinPath(extensionUri, 'dist', 'webview')];
}

/** 聊天 Markdown 可引用扩展主机文件系统中的绝对路径。 */
export function getWebviewLocalResourceRoots(extensionUri: vscode.Uri): vscode.Uri[] {
  return dedupeUris([
    ...getWebviewStaticResourceRoots(extensionUri),
    ...getLocalResourceRootDescriptors(extensionUri).map((descriptor) => descriptor.rootUri)
  ]);
}

export interface ResolvedLocalFileTarget {
  uri: vscode.Uri;
  selection?: LocalFileLineSelection;
}

export interface ResolveLocalFileTargetOptions {
  /** Candidate base directory URIs in priority order for relative links. */
  baseUris?: readonly vscode.Uri[];
  /** Lazy base directory provider, invoked only when the link is relative. */
  getBaseUris?: () => Promise<readonly vscode.Uri[]> | readonly vscode.Uri[];
  /** Existence probe used to pick the first existing candidate across multiple base directories. */
  exists?: (uri: vscode.Uri) => Promise<boolean>;
}

/**
 * Resolve a Markdown local file link (absolute, `file://`, or workspace-relative) into a target
 * URI and optional 1-based line/column selection. When multiple candidate base directories exist
 * for a relative link, the first existing non-directory file in priority order wins, falling back
 * to the highest-priority candidate so `vscode.open` reports a clear missing-file error.
 */
export async function resolveLocalFileLinkTarget(
  source: string,
  extensionUri: vscode.Uri,
  options: ResolveLocalFileTargetOptions = {}
): Promise<ResolvedLocalFileTarget | undefined> {
  const parsed = parseLocalFileLink(source);
  if (!parsed) return undefined;

  if (parsed.kind === 'absolute') {
    const uri = resolveNormalizedAbsoluteLocalFileUri(parsed.path, extensionUri);
    if (!uri) return undefined;
    return parsed.selection ? { uri, selection: parsed.selection } : { uri };
  }

  const baseUris = options.baseUris ?? (options.getBaseUris ? await options.getBaseUris() : undefined);
  const candidates = relativeLocalFileCandidateUris(parsed.path, baseUris);
  if (candidates.length === 0) return undefined;

  let uri = candidates[0];
  if (candidates.length > 1) {
    const exists = options.exists ?? defaultUriExists;
    for (const candidate of candidates) {
      if (await exists(candidate)) {
        uri = candidate;
        break;
      }
    }
  }
  return parsed.selection ? { uri, selection: parsed.selection } : { uri };
}

function resolveNormalizedAbsoluteLocalFileUri(
  normalizedPath: string,
  extensionUri: vscode.Uri
): vscode.Uri | undefined {
  const descriptor = getLocalResourceRootDescriptors(extensionUri)
    .sort((left, right) => right.pathPrefix.length - left.pathPrefix.length)
    .find((candidate) => localFilePathStartsWith(normalizedPath, candidate));
  if (!descriptor) return undefined;
  const relative = normalizedPath.slice(descriptor.pathPrefix.length).replace(/^\/+/, '');
  return relative
    ? vscode.Uri.joinPath(descriptor.rootUri, ...relative.split('/'))
    : descriptor.rootUri;
}

function relativeLocalFileCandidateUris(
  normalizedRelativePath: string,
  baseUris?: readonly vscode.Uri[]
): vscode.Uri[] {
  const bases = dedupeBaseUris(
    (baseUris ?? (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri))
      .filter((uri) => Boolean(uri.path))
  );
  if (bases.length === 0) return [];
  const segments = normalizedRelativePath.split('/');
  const candidates: vscode.Uri[] = [];
  for (const baseUri of bases) {
    const joined = joinRelativeUri(baseUri, segments);
    if (joined) candidates.push(joined);
  }
  return candidates;
}

function joinRelativeUri(baseUri: vscode.Uri, segments: readonly string[]): vscode.Uri | undefined {
  try {
    const remoteWinDrive = baseUri.scheme !== 'file'
      ? /^\/([a-zA-Z]:)(?:\/(.*))?$/.exec(baseUri.path)
      : null;
    if (remoteWinDrive) {
      const drive = remoteWinDrive[1];
      const resolved = (remoteWinDrive[2] ?? '').split('/').filter(Boolean);
      for (const segment of segments) {
        if (!segment || segment === '.') continue;
        if (segment === '..') {
          resolved.pop();
          continue;
        }
        resolved.push(segment);
      }
      const nextPath = resolved.length > 0 ? `/${drive}/${resolved.join('/')}` : `/${drive}/`;
      return baseUri.with({ path: nextPath });
    }
    return vscode.Uri.joinPath(baseUri, ...segments);
  } catch {
    return undefined;
  }
}

function dedupeBaseUris(uris: readonly vscode.Uri[]): vscode.Uri[] {
  const seen = new Set<string>();
  const result: vscode.Uri[] = [];
  for (const uri of uris) {
    const key = baseUriDedupeKey(uri);
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(uri);
  }
  return result;
}

function baseUriDedupeKey(uri: vscode.Uri): string {
  const slashed = (uri.path || '').replace(/\\/g, '/');
  const trimmed = slashed.length > 1 && !/^\/[a-zA-Z]:\/$/.test(slashed)
    ? slashed.replace(/\/+$/, '')
    : slashed;
  const caseInsensitive = uri.scheme === 'file'
    && (process.platform === 'win32' || /^\/[a-zA-Z]:(?:\/|$)/.test(trimmed));
  const normalizedPath = caseInsensitive ? trimmed.toLowerCase() : trimmed;
  return `${uri.scheme.toLowerCase()}\u0000${uri.authority.toLowerCase()}\u0000${normalizedPath}`;
}

async function defaultUriExists(uri: vscode.Uri): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    return (stat.type & vscode.FileType.Directory) === 0;
  } catch {
    return false;
  }
}

interface LocalResourceRootDescriptor {
  rootUri: vscode.Uri;
  pathPrefix: string;
  caseSensitive: boolean;
}

function getWebviewLocalResourceMappings(
  webview: vscode.Webview,
  extensionUri: vscode.Uri
): WebviewLocalResourceMapping[] {
  return getLocalResourceRootDescriptors(extensionUri).map((descriptor) => ({
    pathPrefix: descriptor.pathPrefix,
    caseSensitive: descriptor.caseSensitive,
    resourceBase: webview.asWebviewUri(descriptor.rootUri).toString()
  }));
}

function getLocalResourceRootDescriptors(extensionUri: vscode.Uri): LocalResourceRootDescriptor[] {
  const primary = primaryFileSystemUri(extensionUri);
  const windowsFileSystem = isWindowsFileSystem(primary);
  const descriptors: LocalResourceRootDescriptor[] = [];
  if (windowsFileSystem) {
    for (const letter of WINDOWS_DRIVE_LETTERS) {
      descriptors.push({
        rootUri: primary.scheme === 'file'
          ? vscode.Uri.file(`${letter}:/`)
          : vscode.Uri.from({ scheme: primary.scheme, authority: primary.authority, path: `/${letter}:/` }),
        pathPrefix: `${letter}:/`,
        caseSensitive: false
      });
    }
  } else {
    descriptors.push({
      rootUri: primary.scheme === 'file'
        ? vscode.Uri.file('/')
        : vscode.Uri.from({ scheme: primary.scheme, authority: primary.authority, path: '/' }),
      pathPrefix: '/',
      caseSensitive: true
    });
  }

  // Windows 盘符根不能覆盖 UNC authority；已打开的 UNC workspace 单独加入映射。
  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    if (folder.uri.scheme !== 'file' || !folder.uri.authority) continue;
    const pathPrefix = normalizeLocalFileSource(`file://${folder.uri.authority}${folder.uri.path}`);
    if (!pathPrefix) continue;
    descriptors.push({ rootUri: folder.uri, pathPrefix, caseSensitive: false });
  }
  return dedupeDescriptors(descriptors);
}

function primaryFileSystemUri(extensionUri: vscode.Uri): vscode.Uri {
  const remoteWorkspace = (vscode.workspace.workspaceFolders ?? [])
    .map((folder) => folder.uri)
    .find((uri) => uri.scheme === 'vscode-remote');
  if (remoteWorkspace) return remoteWorkspace;
  if (extensionUri.scheme === 'vscode-remote') return extensionUri;
  return vscode.Uri.file(process.platform === 'win32' ? 'C:/' : '/');
}

function isWindowsFileSystem(primary: vscode.Uri): boolean {
  if (primary.scheme === 'vscode-remote') {
    const matchingWorkspace = (vscode.workspace.workspaceFolders ?? [])
      .map((folder) => folder.uri)
      .find((uri) => uri.scheme === primary.scheme && uri.authority === primary.authority);
    if (matchingWorkspace) return /^\/[a-zA-Z]:\//.test(matchingWorkspace.path);
  }
  return process.platform === 'win32';
}

function dedupeDescriptors(descriptors: readonly LocalResourceRootDescriptor[]): LocalResourceRootDescriptor[] {
  const seen = new Set<string>();
  return descriptors.filter((descriptor) => {
    const key = `${descriptor.rootUri.toString()}\u0000${descriptor.pathPrefix.toLowerCase()}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function dedupeUris(uris: readonly vscode.Uri[]): vscode.Uri[] {
  const seen = new Set<string>();
  return uris.filter((uri) => {
    const key = uri.toString();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function createLocalResourceMappingsMeta(mappings: readonly WebviewLocalResourceMapping[]): string {
  if (mappings.length === 0) return '';
  return `<meta name="${LOCAL_RESOURCE_MAPPINGS_META_NAME}" content="${escapeHtml(JSON.stringify(mappings))}">`;
}

function getWebviewDevServerUrl(): string | undefined {
  const rawUrl = process.env[WEBVIEW_DEV_SERVER_ENV]?.trim();

  if (!rawUrl) {
    return undefined;
  }

  try {
    return new URL(rawUrl).origin;
  } catch {
    console.warn(`Invalid ${WEBVIEW_DEV_SERVER_ENV}: ${rawUrl}`);
    return undefined;
  }
}

function getLoopbackHttpOrigins(origin: string): string[] {
  const url = new URL(origin);
  const origins = new Set<string>([url.origin]);

  if (isLoopbackHost(url.hostname)) {
    const port = url.port ? `:${url.port}` : '';
    origins.add(`${url.protocol}//localhost${port}`);
    origins.add(`${url.protocol}//127.0.0.1${port}`);
  }

  return [...origins];
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

function toWebSocketOrigin(httpOrigin: string): string {
  const url = new URL(httpOrigin);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';

  return url.origin;
}

function getDevServerHtml(
  devServerUrl: string,
  csp: string,
  nonce: string,
  localResourceMappings: readonly WebviewLocalResourceMapping[],
  options: { title: string; devEntry: string; rootId: string }
): string {
  const devEntry = options.devEntry.startsWith('/') ? options.devEntry : `/${options.devEntry}`;
  const loadingCopy = getLoadingCopy(options);
  return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  ${createLocalResourceMappingsMeta(localResourceMappings)}
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(options.title)}</title>
${createLoadingTransitionStyle()}
</head>
<body>
  <div id="${escapeHtml(options.rootId)}">${createLoadingTransitionMarkup(loadingCopy)}</div>
  <script type="module" nonce="${nonce}" src="${devServerUrl}/@vite/client"></script>
  <script type="module" nonce="${nonce}" src="${devServerUrl}${devEntry}"></script>
</body>
</html>`;
}

function getMissingBuildHtml(csp: string): string {
  return /* html */ `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta http-equiv="Content-Security-Policy" content="${csp}">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(EXTENSION_BRAND)}</title>
  <style>
    body { font-family: var(--vscode-font-family); padding: 24px; color: var(--vscode-foreground); }
    code { background: var(--vscode-textCodeBlock-background); padding: 2px 6px; border-radius: 4px; }
  </style>
</head>
<body>
  <h2>Webview 资源还没有构建</h2>
  <p>请先在扩展项目根目录执行：</p>
  <p><code>npm install</code></p>
  <p><code>npm run build</code></p>
  <p>然后重新运行扩展或再次打开面板。</p>
</body>
</html>`;
}

interface LoadingTransitionOptions {
  title: string;
  rootId: string;
}

interface LoadingCopy {
  title: string;
  description: string;
}

function injectLoadingTransition(html: string, options: LoadingTransitionOptions): string {
  const rootPattern = new RegExp(`<div\\s+id=["']${escapeRegExp(options.rootId)}["']\\s*>\\s*</div>`, 'i');
  if (!rootPattern.test(html)) return html;

  const loadingCopy = getLoadingCopy(options);
  const withStyle = html.includes('limcode-loading-shell')
    ? html
    : html.replace('</head>', `${createLoadingTransitionStyle()}\n</head>`);
  return withStyle.replace(
    rootPattern,
    `<div id="${escapeHtml(options.rootId)}">${createLoadingTransitionMarkup(loadingCopy)}</div>`
  );
}

function getLoadingCopy(options: LoadingTransitionOptions): LoadingCopy {
  if (options.rootId === 'sidebar-app') {
    return {
      title: '正在打开对话侧边栏',
      description: '正在同步对话历史、项目范围和打开状态。'
    };
  }

  if (options.title.includes('设置')) {
    return {
      title: `正在打开 ${EXTENSION_BRAND} 设置`,
      description: '正在读取 LLM、工具和数据目录配置。'
    };
  }

  return {
    title: '正在打开对话标签页',
    description: '正在准备消息列表、对话状态和运行记录。'
  };
}

function createLoadingTransitionMarkup(copy: LoadingCopy): string {
  return /* html */ `
    <main class="limcode-loading-shell" role="status" aria-live="polite">
      <section class="limcode-loading-card" aria-label="${escapeHtml(copy.title)}">
        <div class="limcode-loading-mark" aria-hidden="true">
          <span></span>
          <span></span>
          <span></span>
        </div>
        <div class="limcode-loading-copy">
          <div class="limcode-loading-eyebrow">${escapeHtml(EXTENSION_BRAND)}</div>
          <h1>${escapeHtml(copy.title)}</h1>
          <p>${escapeHtml(copy.description)}</p>
          <div class="limcode-loading-progress" aria-hidden="true"><span></span></div>
        </div>
      </section>
    </main>`;
}

function createLoadingTransitionStyle(): string {
  return /* html */ `  <style>
    html,
    body {
      min-height: 100%;
      color: var(--vscode-foreground, #d4d4d4);
      background: var(--vscode-editor-background, var(--vscode-sideBar-background, #1e1e1e));
      font-family: var(--vscode-font-family, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
    }

    .limcode-loading-shell {
      min-height: calc(100vh - 16px);
      display: grid;
      place-items: center;
      padding: 20px;
      box-sizing: border-box;
      color: var(--vscode-foreground, #d4d4d4);
      background:
        linear-gradient(180deg, color-mix(in srgb, var(--vscode-foreground, #d4d4d4) 4%, transparent), transparent 42%),
        var(--vscode-editor-background, var(--vscode-sideBar-background, #1e1e1e));
    }

    .limcode-loading-card {
      width: min(360px, 100%);
      display: grid;
      grid-template-columns: 34px minmax(0, 1fr);
      align-items: center;
      gap: 12px;
      opacity: 0;
      transform: translateY(5px);
      animation: limcode-loading-card-in 0.22s ease-out forwards;
    }

    .limcode-loading-mark {
      width: 30px;
      height: 30px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 3px;
      border: 1px solid var(--vscode-panel-border, rgba(128, 128, 128, 0.32));
      border-radius: 6px;
      color: var(--vscode-foreground, #d4d4d4);
      background: color-mix(in srgb, var(--vscode-foreground, #d4d4d4) 6%, transparent);
    }

    .limcode-loading-mark span {
      width: 3px;
      height: 10px;
      border-radius: 2px;
      background: currentColor;
      opacity: 0.38;
      animation: limcode-loading-bar 0.86s ease-in-out infinite;
    }

    .limcode-loading-mark span:nth-child(2) { animation-delay: 0.12s; }
    .limcode-loading-mark span:nth-child(3) { animation-delay: 0.24s; }

    .limcode-loading-copy {
      min-width: 0;
    }

    .limcode-loading-eyebrow {
      margin-bottom: 2px;
      color: var(--vscode-descriptionForeground, currentColor);
      font-size: 10px;
      letter-spacing: 0.08em;
      text-transform: uppercase;
    }

    .limcode-loading-copy h1 {
      margin: 0;
      font-size: 14px;
      line-height: 1.35;
      font-weight: 650;
    }

    .limcode-loading-copy p {
      margin: 4px 0 0;
      color: var(--vscode-descriptionForeground, currentColor);
      font-size: 12px;
      line-height: 1.45;
    }

    .limcode-loading-progress {
      position: relative;
      height: 2px;
      margin-top: 12px;
      overflow: hidden;
      background: color-mix(in srgb, var(--vscode-foreground, #d4d4d4) 12%, transparent);
    }

    .limcode-loading-progress span {
      position: absolute;
      inset: 0 auto 0 0;
      width: 38%;
      background: color-mix(in srgb, var(--vscode-foreground, #d4d4d4) 64%, transparent);
      animation: limcode-loading-progress 1.16s cubic-bezier(0.4, 0, 0.2, 1) infinite;
    }

    #sidebar-app .limcode-loading-shell {
      min-height: calc(100vh - 16px);
      place-items: start stretch;
      padding: 16px 12px;
      background: var(--vscode-sideBar-background, var(--vscode-editor-background, #1e1e1e));
    }

    #sidebar-app .limcode-loading-card {
      width: 100%;
      grid-template-columns: 30px minmax(0, 1fr);
      gap: 10px;
    }

    @keyframes limcode-loading-card-in {
      to { opacity: 1; transform: translateY(0); }
    }

    @keyframes limcode-loading-bar {
      0%, 100% { transform: scaleY(0.55); opacity: 0.34; }
      50% { transform: scaleY(1.45); opacity: 0.9; }
    }

    @keyframes limcode-loading-progress {
      0% { transform: translateX(-110%); }
      100% { transform: translateX(270%); }
    }

    @media (prefers-reduced-motion: reduce) {
      .limcode-loading-card,
      .limcode-loading-mark span,
      .limcode-loading-progress span {
        animation: none;
      }
      .limcode-loading-card { opacity: 1; transform: none; }
    }
  </style>`;
}

function getNonce(): string {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let nonce = '';

  for (let i = 0; i < 32; i += 1) {
    nonce += chars.charAt(Math.floor(Math.random() * chars.length));
  }

  return nonce;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
