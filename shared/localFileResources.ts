export const LOCAL_RESOURCE_MAPPINGS_META_NAME = 'limcode-local-resource-mappings';
export const LOCAL_FILE_LINK_DATA_ATTRIBUTE = 'data-limcode-local-file';

export interface WebviewLocalResourceMapping {
  pathPrefix: string;
  resourceBase: string;
  caseSensitive: boolean;
}

const PASSTHROUGH_SCHEME = /^(https?:|data:|blob:|vscode-resource:|vscode-webview-resource:|vscode-webview:)/i;
const AUTHORITY_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;
const URI_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const WINDOWS_ABSOLUTE = /^[a-zA-Z]:(?:\/(?!\/)|\\)/;
const WINDOWS_ENCODED_ABSOLUTE = /^[a-zA-Z]:(?:\/(?!\/)|\\|%5c)/i;
const WINDOWS_URI_PATH = /^\/[a-zA-Z]:\//;
const ROOT_HOST_PORT = /^[^/\\]+:\d+(?:\/|$)/;
const LINE_FRAGMENT = /^L(\d+)(?:(?:C|:)(\d+))?(?:-L?(\d+)(?:(?:C|:)(\d+))?)?$/i;
const TRAILING_LINE_SUFFIX = /^(.+?):(\d+)(?::(\d+))?$/;

export interface LocalFileLineSelection {
  /** 1-based start line. */
  startLine: number;
  /** 1-based start column, if specified. */
  startColumn?: number;
  /** 1-based end line, if specified. */
  endLine?: number;
  /** 1-based end column, if specified. */
  endColumn?: number;
}

export interface ParsedLocalFileLink {
  kind: 'absolute' | 'relative';
  /** Normalized absolute path or normalized relative path using `/`. */
  path: string;
  selection?: LocalFileLineSelection;
}

/** 把 Markdown 中的本地文件来源规范化成使用 `/` 的绝对文件系统路径。 */
export function normalizeLocalFileSource(source: string): string | undefined {
  const trimmed = source.trim();
  if (!trimmed || PASSTHROUGH_SCHEME.test(trimmed)) return undefined;

  if (/^file:/i.test(trimmed)) return normalizeFileUrl(trimmed);

  const decoded = safeDecode(trimmed);
  if (/^\\\\/.test(decoded)) return normalizePath(`//${decoded.slice(2)}`);
  // markdown-it 会把裸 UNC 的两个开头反斜杠折叠为一个，并编码成 `%5Cserver%5Cshare`。
  if (/^%5c/i.test(trimmed) && /^\\[^\\/]+[\\/][^\\/]+/.test(decoded)) {
    return normalizePath(`//${decoded.slice(1)}`);
  }
  if (WINDOWS_ABSOLUTE.test(decoded)) return normalizePath(decoded);
  if (decoded.startsWith('/') && !decoded.startsWith('//')) return normalizePath(decoded);
  return undefined;
}

/**
 * Parse a Markdown link destination that points to a local file (absolute, `file://`, or relative)
 * and optionally extracts a 1-based line/column selection (`#L10`, `#L10-L20`, `#L10C5-L20C8`, `:10`, `:10:5`).
 * Non-file URLs (external schemes, protocol-relative URLs, pure anchors, query-only strings, and
 * schemeless `host:port` targets such as `localhost:3000`, `foo.io:8080`, `127.0.0.1:8080/path`, or
 * `[::1]:8080`) return `undefined`. Root-level single `:line` targets without a path separator
 * (e.g. `README.md:10`) are intentionally rejected as ambiguous with `host:port`; use `./README.md:10`,
 * `README.md#L10`, or `README.md:10:5` instead.
 */
export function parseLocalFileLink(source: string): ParsedLocalFileLink | undefined {
  const trimmed = source.trim();
  if (!trimmed || /[\u0000-\u001f]/.test(trimmed) || trimmed.startsWith('//')) return undefined;

  const hashIndex = trimmed.indexOf('#');
  const beforeHash = hashIndex >= 0 ? trimmed.slice(0, hashIndex) : trimmed;
  const fragment = hashIndex >= 0 ? trimmed.slice(hashIndex + 1) : undefined;
  if (!beforeHash) return undefined;

  const queryIndex = beforeHash.indexOf('?');
  const rawPath = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  if (!rawPath) return undefined;

  const decodedRawPath = safeDecode(rawPath);
  if (!decodedRawPath || /[\u0000-\u001f]/.test(decodedRawPath)) return undefined;

  const isFileUrl = /^file:/i.test(rawPath);
  if (!isFileUrl && (AUTHORITY_SCHEME.test(rawPath) || AUTHORITY_SCHEME.test(decodedRawPath))) {
    return undefined;
  }

  const isWindowsDrive = WINDOWS_ENCODED_ABSOLUTE.test(rawPath) || WINDOWS_ABSOLUTE.test(decodedRawPath);
  const isRootLineCol = hashIndex < 0 && queryIndex < 0 && isRootFileWithLineColumn(decodedRawPath);
  if (!isFileUrl && !isWindowsDrive && !isRootLineCol) {
    if (ROOT_HOST_PORT.test(decodedRawPath) || URI_SCHEME.test(rawPath) || URI_SCHEME.test(decodedRawPath)) {
      return undefined;
    }
  }

  let pathCandidate = rawPath;
  let selection = fragment !== undefined ? parseLineFragment(fragment) : undefined;
  if (!selection && hashIndex < 0 && queryIndex < 0) {
    const stripped = stripTrailingLineSuffix(pathCandidate);
    if (stripped) {
      pathCandidate = stripped.path;
      selection = stripped.selection;
    }
  }

  const absolute = normalizeLocalFileSource(pathCandidate);
  if (absolute) {
    return selection
      ? { kind: 'absolute', path: absolute, selection }
      : { kind: 'absolute', path: absolute };
  }
  if (isFileUrl) return undefined;

  const decoded = safeDecode(pathCandidate);
  if (!decoded || /[\u0000-\u001f]/.test(decoded) || decoded.startsWith('//') || decoded.startsWith('/')) {
    return undefined;
  }

  const normalizedRelative = normalizeRelativePath(decoded);
  if (!normalizedRelative) return undefined;
  return selection
    ? { kind: 'relative', path: normalizedRelative, selection }
    : { kind: 'relative', path: normalizedRelative };
}

export function isLocalFileLinkSource(source: string): boolean {
  return parseLocalFileLink(source) !== undefined;
}

export function toMappedWebviewResourceUri(
  source: string,
  mappings: readonly WebviewLocalResourceMapping[]
): string | undefined {
  const normalized = normalizeLocalFileSource(source);
  if (!normalized) return undefined;

  const mapping = [...mappings]
    .sort((left, right) => right.pathPrefix.length - left.pathPrefix.length)
    .find((candidate) => localFilePathStartsWith(normalized, candidate));
  if (!mapping) return undefined;

  const relative = normalized.slice(mapping.pathPrefix.length).replace(/^\/+/, '');
  const base = mapping.resourceBase.replace(/\/+$/, '');
  const encoded = encodeRelativeFilePath(relative);
  return encoded ? `${base}/${encoded}` : base;
}

export function encodeRelativeFilePath(relativePath: string): string {
  return relativePath
    .replace(/\\/g, '/')
    .split('/')
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function normalizeFileUrl(source: string): string | undefined {
  try {
    const parsed = new URL(source);
    if (parsed.protocol.toLowerCase() !== 'file:') return undefined;
    const pathname = safeDecode(parsed.pathname).replace(/\\/g, '/');
    if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
      return normalizePath(`//${safeDecode(parsed.hostname)}${pathname.startsWith('/') ? pathname : `/${pathname}`}`);
    }
    return normalizePath(WINDOWS_URI_PATH.test(pathname) ? pathname.slice(1) : pathname || '/');
  } catch {
    const withoutScheme = safeDecode(source.replace(/^file:\/{0,3}/i, ''));
    if (WINDOWS_ABSOLUTE.test(withoutScheme)) return normalizePath(withoutScheme);
    return withoutScheme ? normalizePath(`/${withoutScheme.replace(/^\/+/, '')}`) : undefined;
  }
}

function normalizePath(value: string): string {
  const slashed = value.replace(/\\/g, '/');
  const unc = slashed.startsWith('//');
  const drive = /^[a-zA-Z]:\//.test(slashed) ? `${slashed[0].toUpperCase()}:` : undefined;
  const prefix = unc ? '//' : drive ? `${drive}/` : '/';
  const body = unc
    ? slashed.slice(2)
    : drive
      ? slashed.slice(3)
      : slashed.replace(/^\/+/, '');
  const segments: string[] = [];
  for (const segment of body.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return `${prefix}${segments.join('/')}`;
}

export function localFilePathStartsWith(
  path: string,
  mapping: Pick<WebviewLocalResourceMapping, 'pathPrefix' | 'caseSensitive'>
): boolean {
  const left = mapping.caseSensitive ? path : path.toLowerCase();
  const right = mapping.caseSensitive ? mapping.pathPrefix : mapping.pathPrefix.toLowerCase();
  if (!left.startsWith(right)) return false;
  if (right.endsWith('/')) return true;
  return left.length === right.length || left[right.length] === '/';
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function parseLineFragment(fragment: string): LocalFileLineSelection | undefined {
  const match = fragment.trim().match(LINE_FRAGMENT);
  if (!match) return undefined;
  const startLine = parsePositiveInt(match[1]);
  if (!startLine) return undefined;
  const startColumn = match[2] !== undefined ? parsePositiveInt(match[2]) : undefined;
  if (match[2] !== undefined && !startColumn) return undefined;
  const endLine = match[3] !== undefined ? parsePositiveInt(match[3]) : undefined;
  if (match[3] !== undefined && !endLine) return undefined;
  const endColumn = match[4] !== undefined ? parsePositiveInt(match[4]) : undefined;
  if (match[4] !== undefined && !endColumn) return undefined;
  if (endLine !== undefined && endLine < startLine) return undefined;
  if (endLine === startLine && startColumn !== undefined && endColumn !== undefined && endColumn < startColumn) {
    return undefined;
  }
  return {
    startLine,
    ...(startColumn !== undefined ? { startColumn } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endColumn !== undefined ? { endColumn } : {})
  };
}

function stripTrailingLineSuffix(value: string): { path: string; selection: LocalFileLineSelection } | undefined {
  const match = value.match(TRAILING_LINE_SUFFIX);
  if (!match) return undefined;
  const prefix = match[1];
  if (!prefix || prefix.endsWith('/') || prefix.endsWith('\\')) return undefined;
  const startLine = parsePositiveInt(match[2]);
  if (!startLine) return undefined;
  const startColumn = match[3] !== undefined ? parsePositiveInt(match[3]) : undefined;
  if (match[3] !== undefined && !startColumn) return undefined;
  return {
    path: prefix,
    selection: startColumn !== undefined ? { startLine, startColumn } : { startLine }
  };
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value >= 1 ? value : undefined;
}

function isRootFileWithLineColumn(value: string): boolean {
  const match = /^([^/\\:]+\.[^/\\:]+):(\d+):(\d+)$/.exec(value);
  return Boolean(match && parsePositiveInt(match[2]) && parsePositiveInt(match[3]));
}

function normalizeRelativePath(value: string): string | undefined {
  const slashed = value.replace(/\\/g, '/');
  const segments: string[] = [];
  for (const segment of slashed.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') {
        segments.pop();
      } else {
        segments.push('..');
      }
      continue;
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join('/') : undefined;
}
