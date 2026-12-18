import { IconFileDescription } from '@tabler/icons-vue';
import type { ToolDisplayContext, ToolDisplayResolver, ToolDisplaySection } from './types';
import { normalizeDisplayPath } from '@shared/displayPath';
import { isEmptyToolArgument } from '@shared/toolArgumentUtils';
import { readTextEnvelope, UNWRAPPED_READ_REASON } from '@shared/readToolEnvelope';

type ReadFileMode = 'text' | 'attachment';

interface ReadFileItem {
  path?: string;
  startLine?: number;
  endLine?: number;
}

interface ReadFileArgs extends ReadFileItem {
  attachmentId?: string;
  attachmentRef?: string;
  pages?: string;
  mode?: ReadFileMode;
  invalidMode?: boolean;
  items?: ReadFileItem[];
  ignoredFields?: string[];
  warning?: string;
}

interface ReadFileLineRecord {
  line?: number;
  text?: string;
}

interface ReadFileOutputRecord {
  path?: string;
  attachmentId?: string;
  name?: string;
  startLine?: number;
  endLine?: number;
  totalLines?: number;
  lines?: unknown;
  content?: unknown;
  contentTruncated?: unknown;
  omittedChars?: unknown;
  requestedPages?: unknown;
  returnedPages?: unknown;
  totalPages?: unknown;
  hasMore?: unknown;
  nextPages?: unknown;
  mimeType?: unknown;
  sizeBytes?: unknown;
  files?: unknown;
  ignoredFields?: unknown;
  warning?: unknown;
}

export const readFileToolDisplay: ToolDisplayResolver = (context) => {
  const corrected = context.toolCall?.schedulingReason?.startsWith(UNWRAPPED_READ_REASON);
  let value = context.args;
  if (corrected) {
    try { value = readTextEnvelope(value) ?? value; } catch { /* Partial details can arrive before the full argument body. */ }
  }
  const args = readFileArgs(value);
  const inputSections = readFileInputSections(args);
  if (corrected) inputSections.push({ kind: 'input', title: '参数修正', text: '已自动移除多余的 arguments 包装' });
  const inputMetadata = readMetadataSection('input', args, '读取说明');
  if (inputMetadata) inputSections.push(inputMetadata, {
    kind: 'input', title: '原始参数', text: context.stringifyValue(context.args)
  });
  else if (args.invalidMode) inputSections.push({ kind: 'input', title: '原始参数', text: context.stringifyValue(context.args) });
  if (inputSections.length === 0) inputSections.push({
    kind: 'input', title: '读取参数', text: context.stringifyValue(context.args)
  });
  const outputSections = readFileOutputSections(args, context);

  return {
    headerIcon: IconFileDescription,
    inputSections,
    outputSections: outputSections ?? []
  };
};

function readFileInputSections(args: ReadFileArgs): ToolDisplaySection[] {
  if (args.items?.length && !normalizeDisplayPath(args.path) && !args.attachmentId && !args.attachmentRef) {
    return args.items.flatMap((item) => {
      const section = readFileInputSection(item, `读取参数 · ${normalizeDisplayPath(item.path)}`);
      return section ? [section] : [];
    });
  }
  const section = readFileInputSection(args);
  return section ? [section] : [];
}

function readFileInputSection(args: ReadFileArgs, title = '读取参数'): ToolDisplaySection | undefined {
  const path = normalizeDisplayPath(args.path);
  const attachmentId = normalizedText(args.attachmentId);
  const attachmentRef = normalizedText(args.attachmentRef);
  if (!path && !attachmentId && !attachmentRef) return undefined;

  const rows = parameterRows([
    { label: '路径', value: path || undefined },
    { label: '附件', value: attachmentRef ?? (attachmentId ? '历史附件' : undefined) },
    { label: '页范围', value: args.pages },
    {
      label: '读取方式',
      value: args.invalidMode ? '无效模式' : attachmentId || attachmentRef ? '历史附件（自动识别）' : args.mode === 'attachment' ? '附件' : '文本'
    },
    { label: '行范围', value: !attachmentId && !attachmentRef && args.mode !== 'attachment' ? lineRangeText(args.startLine, args.endLine) : undefined }
  ]);

  return { kind: 'input', title, rows, rowStyle: 'keyValue' };
}

function readFileOutputSections(args: ReadFileArgs, context: ToolDisplayContext): ToolDisplaySection[] | undefined {
  if (context.result === undefined) return undefined;

  const output = toolOutput(context.result);
  const record = outputRecord(output);
  const metadata = readResultMetadata(context.result, output);
  const metadataSection = readMetadataSection('output', metadata, '读取说明');
  const sections: ToolDisplaySection[] = [];
  if (Array.isArray(record?.files)) {
    sections.push(...record.files.flatMap((file, index) => {
      const section = readFileResultSection(args.items?.[index] ?? {}, file);
      return section ? [section] : [];
    }));
  } else {
    const section = readFileResultSection(args, output);
    if (section) sections.push(section);
  }
  if (metadataSection) sections.push(metadataSection);
  return sections.length > 0 ? sections : undefined;
}

function readFileResultSection(args: ReadFileArgs, output: unknown): ToolDisplaySection | undefined {
  const record = outputRecord(output);
  const path = normalizeDisplayPath(record?.path) || normalizeDisplayPath(args.path);
  const attachmentId = normalizedText(record?.attachmentId) || normalizedText(args.attachmentId);
  const displaySource = path || normalizedText(record?.name) || attachmentId;
  const mode: ReadFileMode = attachmentOutput(record) ? 'attachment' : args.mode ?? 'text';
  const modeSuffix = `[${mode}]`;
  const pagesSuffix = normalizedText(record?.returnedPages) || args.pages
    ? `[pages ${normalizedText(record?.returnedPages) ?? args.pages}]`
    : '';
  const hasNoReturnedLines = record?.startLine !== undefined && record.endLine !== undefined
    && record.endLine < record.startLine;
  const rangeSuffix = mode === 'attachment' || attachmentId || hasNoReturnedLines
    ? ''
    : lineRangeSuffix(record?.startLine ?? args.startLine, record?.endLine ?? args.endLine);
  const title = displaySource
    ? `读取结果 · ${displaySource}${modeSuffix}${pagesSuffix}${rangeSuffix}`
    : '读取结果';

  return readFileOutputSection(title, output);
}

function readFileArgs(value: unknown): ReadFileArgs {
  const record = asRecord(value);
  if (!record) return {};
  const parsed: ReadFileArgs = {
    ...readFileItem(record),
    attachmentId: normalizedText(record.attachmentId),
    attachmentRef: normalizedText(record.attachmentRef),
    pages: normalizedText(record.pages),
    mode: readFileMode(record.mode),
    items: Array.isArray(record.items) ? record.items.map(readFileItem) : undefined
  };
  // Match the public execution precedence while keeping the original parameters available below.
  if (hasReadArgument(record.path)) {
    const path = normalizeDisplayPath(parsed.path);
    const mode = parsed.mode ?? (/\.(?:png|jpe?g|webp|pdf)$/i.test(path) ? 'attachment' : 'text');
    const ignoredFields = ignoredReadFields(record, ['attachmentId', 'attachmentRef', 'items', 'pages',
      ...(mode === 'attachment' ? ['startLine', 'endLine'] : [])]);
    return { ...readFileItem(record), mode, invalidMode: hasReadArgument(record.mode) && parsed.mode === undefined,
      ...readArgumentMetadata('path', ignoredFields) };
  }
  if (hasReadArgument(record.attachmentId) || hasReadArgument(record.attachmentRef)) {
    const ignoredFields = ignoredReadFields(record, ['items', 'mode', 'startLine', 'endLine']);
    return { attachmentId: parsed.attachmentId, attachmentRef: parsed.attachmentRef, pages: parsed.pages,
      ...readArgumentMetadata('attachmentRef', ignoredFields) };
  }
  if (hasReadArgument(record.items)) {
    return { items: parsed.items, mode: 'text',
      ...readArgumentMetadata('items', ignoredReadFields(record, ['mode', 'pages', 'startLine', 'endLine'])) };
  }
  return {};
}

function readFileItem(value: unknown): ReadFileItem {
  const record = asRecord(value);
  return {
    path: stringValue(record?.path),
    startLine: numberValue(record?.startLine),
    endLine: numberValue(record?.endLine)
  };
}

function toolOutput(result: unknown): unknown {
  const record = asRecord(result);
  const value = record && 'detail' in record ? record.detail : result;
  const envelope = asRecord(value);
  return envelope && 'output' in envelope ? envelope.output : value;
}

function hasReadArgument(value: unknown): boolean {
  return !isEmptyToolArgument(value) && !(typeof value === 'string' && !value.trim());
}

function ignoredReadFields(record: Record<string, unknown>, keys: string[]): string[] {
  return [...new Set(keys.filter((key) => hasReadArgument(record[key]))
    .map((key) => key === 'attachmentId' ? 'attachmentRef' : key))];
}

function readArgumentMetadata(source: string, ignoredFields: string[]): Pick<ReadFileArgs, 'ignoredFields' | 'warning'> {
  return ignoredFields.length > 0 ? {
    ignoredFields, warning: `已选择 ${source}；未使用参数：${ignoredFields.join('、')}。`
  } : {};
}

function readResultMetadata(result: unknown, output: unknown): Pick<ReadFileArgs, 'ignoredFields' | 'warning'> {
  const root = asRecord(result);
  const detail = asRecord(root?.detail);
  const record = { ...root, ...detail, ...asRecord(output) };
  return {
    ignoredFields: Array.isArray(record.ignoredFields)
      ? record.ignoredFields.filter((field): field is string => typeof field === 'string') : undefined,
    warning: normalizedText(record.warning)
  };
}

function readMetadataSection(
  kind: 'input' | 'output',
  metadata: Pick<ReadFileArgs, 'ignoredFields' | 'warning'>,
  title: string
): ToolDisplaySection | undefined {
  const rows = parameterRows([
    { label: '未使用参数', value: metadata.ignoredFields?.length ? metadata.ignoredFields.join('、') : undefined },
    { label: '说明', value: metadata.warning }
  ]);
  return rows.length > 0 ? { kind, title, rows, rowStyle: 'keyValue' } : undefined;
}

function readFileOutputSection(title: string, output: unknown): ToolDisplaySection | undefined {
  if (typeof output === 'string') return output ? { kind: 'output', title, text: output } : undefined;

  const record = outputRecord(output);
  if (!record) return undefined;

  const lines = lineRecords(record.lines);
  if (lines.length > 0) return { kind: 'output', title, rows: readLineRows(lines), rowStyle: 'lineNumber' };

  if (attachmentOutput(record)) {
    const rows = parameterRows([
      { label: '文件类型', value: stringValue(record.mimeType) },
      { label: '大小', value: attachmentSizeText(record.sizeBytes) },
      { label: '请求页范围', value: normalizedText(record.requestedPages) },
      { label: '实际页范围', value: normalizedText(record.returnedPages) },
      { label: '总页数', value: integerText(record.totalPages) },
      { label: '下一范围', value: normalizedText(record.nextPages) }
    ]);
    return rows.length > 0 ? { kind: 'output', title, rows, rowStyle: 'keyValue' } : undefined;
  }

  if (typeof record.content === 'string') {
    const omittedChars = numberValue(record.omittedChars);
    const pageSummary = normalizedText(record.returnedPages)
      ? `\n\n[实际页范围 ${normalizedText(record.returnedPages)} / 共 ${integerText(record.totalPages) ?? '?'} 页${normalizedText(record.nextPages) ? `；下一范围 ${normalizedText(record.nextPages)}` : ''}]`
      : '';
    const truncationSummary = record.contentTruncated === true
      ? `\n\n[内容已截断${omittedChars !== undefined ? `，省略 ${omittedChars} 个字符` : ''}]`
      : '';
    return { kind: 'output', title, text: `${record.content}${pageSummary}${truncationSummary}` };
  }
  return undefined;
}

function outputRecord(value: unknown): ReadFileOutputRecord | undefined {
  const record = asRecord(value);
  return record ? record as ReadFileOutputRecord : undefined;
}

function lineRecords(value: unknown): ReadFileLineRecord[] {
  if (!Array.isArray(value)) return [];
  const lines: ReadFileLineRecord[] = [];
  for (const item of value) {
    const record = asRecord(item);
    const line = numberValue(record?.line);
    if (line === undefined) continue;
    const text = typeof record?.text === 'string' ? record.text : '';
    lines.push({ line, text });
  }
  return lines;
}

function parameterRows(items: Array<{ label: string; value: string | undefined }>): Array<{ label: string; value: string }> {
  return items.filter((item): item is { label: string; value: string } => Boolean(item.value));
}

function readLineRows(lines: ReadFileLineRecord[]): Array<{ label: string; value: string }> {
  return lines
    .filter((line): line is { line: number; text?: string } => typeof line.line === 'number')
    .map((line) => ({ label: String(line.line), value: line.text ?? '' }));
}

function lineRangeText(startLine: number | undefined, endLine: number | undefined): string | undefined {
  const suffix = lineRangeSuffix(startLine, endLine);
  return suffix ? suffix.slice(1, -1) : undefined;
}

function lineRangeSuffix(startLine: number | undefined, endLine: number | undefined): string {
  const start = normalizeLineNumber(startLine);
  const end = normalizeLineNumber(endLine);
  if (start !== undefined && end !== undefined) return `[L${start}-${end}]`;
  if (start !== undefined) return `[L${start}-]`;
  if (end !== undefined) return `[L1-${end}]`;
  return '';
}

function normalizeLineNumber(value: number | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined;
  const line = Math.floor(value);
  return line > 0 ? line : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function normalizedText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function readFileMode(value: unknown): ReadFileMode | undefined {
  const mode = typeof value === 'string' ? value.trim() : value;
  return mode === 'text' || mode === 'attachment' ? mode : undefined;
}

function attachmentOutput(record: ReadFileOutputRecord | undefined): boolean {
  return typeof record?.mimeType === 'string'
    && typeof record?.sizeBytes === 'number'
    && typeof record?.content !== 'string';
}

function attachmentSizeText(value: unknown): string | undefined {
  const size = numberValue(value);
  return size === undefined ? undefined : `${size} bytes`;
}

function integerText(value: unknown): string | undefined {
  const number = numberValue(value);
  return number === undefined ? undefined : String(Math.floor(number));
}

function numberValue(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
