import { normalizeDisplayPath } from './displayPath';
import { isEmptyToolArgument, toolArgumentRecord } from './toolArgumentUtils';

const READ_MAX_PAGES_PER_CALL = 4;

/** An execution-only copy. Provider facts must retain the original arguments. */
export function compactReadFileToolArguments(value: unknown): Record<string, unknown> {
  const source = toolArgumentRecord(value, 'read arguments');
  const result = { ...source };
  for (const key of ['path', 'attachmentId', 'attachmentRef', 'mode', 'startLine', 'endLine', 'pages']) {
    const field = result[key];
    if (isEmptyToolArgument(field) || typeof field === 'string' && !field.trim()) delete result[key];
  }
  if (typeof result.path === 'string') result.path = normalizeDisplayPath(result.path);
  for (const key of ['attachmentId', 'attachmentRef', 'mode']) {
    if (typeof result[key] === 'string') result[key] = (result[key] as string).trim();
  }
  if (isEmptyToolArgument(result.items) || isSyntheticEmptyReadItems(result.items)) delete result.items;
  if (result.pages !== undefined) result.pages = compactReadPagesArgument(result.pages);
  return result;
}

function compactReadPagesArgument(value: unknown): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' && !value.trim()) return undefined;
  if (typeof value !== 'string') return value;
  const normalized = value.trim();
  const match = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(normalized);
  if (!match) return value;
  const start = Number(match[1]);
  const end = match[2] === undefined ? start : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < 1) return value;
  if (end < start || end - start + 1 > READ_MAX_PAGES_PER_CALL) return value;
  return start === end ? String(start) : `${start}-${end}`;
}

function isSyntheticEmptyReadItems(value: unknown): boolean {
  return Array.isArray(value) && value.every((candidate) => {
    if (isEmptyToolArgument(candidate)) return true;
    if (typeof candidate !== 'object' || Array.isArray(candidate)) return false;
    const item = candidate as Record<string, unknown>;
    return ['path', 'startLine', 'endLine', 'attachmentId', 'attachmentRef', 'mode', 'pages'].every((key) =>
      isEmptyToolArgument(item[key]) || typeof item[key] === 'string' && !(item[key] as string).trim());
  });
}
