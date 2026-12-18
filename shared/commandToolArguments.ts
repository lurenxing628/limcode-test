import { isEmptyToolArgument, normalizeToolInteger, ToolArgumentError, toolArgumentRecord } from './toolArgumentUtils';

export type CommandToolMode = 'execute' | 'output' | 'kill';
export const UNWRAPPED_COMMAND_REASON = 'unwrapped_execute:';
export const COMMAND_EXAMPLE = '{"command":"git status","explanation":"Check working tree changes"}';
const EXECUTE_FIELDS = new Set(['command', 'explanation', 'mode', 'cwd', 'foregroundWaitMs',
  'executionTimeoutMs', 'maxOutputBytes', 'readonly', 'wait', 'scheduling']);

/** Only the redundant outer call envelope. Never merge fields, unwrap twice or admit process handles. */
export function commandEnvelope(toolName: string, value: unknown): Record<string, unknown> | undefined {
  if (toolName !== 'shell' && toolName !== 'bash') return undefined;
  const outer = toolArgumentRecord(value, 'command arguments');
  if (!Object.prototype.hasOwnProperty.call(outer, 'arguments')) return undefined;
  const invalid = () => new ToolArgumentError(
    'Unexpected or ambiguous arguments wrapper. Pass command and explanation at the top level without function or arguments.');
  if (Object.keys(outer).some(key => key !== 'arguments' && key !== 'function')
    || ('function' in outer && outer.function !== toolName)) throw invalid();
  const encoded = outer.arguments;
  let inner: unknown = encoded;
  if (typeof encoded === 'string') {
    try { inner = JSON.parse(encoded); } catch { throw invalid(); }
  }
  if (!inner || typeof inner !== 'object' || Array.isArray(inner)) throw invalid();
  const fields = inner as Record<string, unknown>;
  const keys = Object.keys(fields);
  if (keys.some(key => !EXECUTE_FIELDS.has(key))
    || (fields.mode !== undefined && fields.mode !== 'execute')
    || (fields.scheduling !== undefined && fields.scheduling !== 'parallel' && fields.scheduling !== 'serial')
    || (fields.wait !== undefined && fields.wait !== 'true' && fields.wait !== 'false')
    || (fields.readonly !== undefined && typeof fields.readonly !== 'boolean'
      && fields.readonly !== 'true' && fields.readonly !== 'false')
    || keys.some(key => !['string', 'number', 'boolean'].includes(typeof fields[key]))) throw invalid();
  // A flat JSON object has one colon per field outside string literals. JSON.parse alone
  // silently keeps the last duplicate (including escaped spellings of the same key).
  if (typeof encoded === 'string'
    && encoded.replace(/"(?:[^"\\]|\\.)*"/g, '').split(':').length !== keys.length + 1) throw invalid();
  return fields;
}

export interface CommandToolArguments extends Record<string, unknown> {
  mode: CommandToolMode;
  command?: string;
  explanation?: string;
  processId?: string;
  outputHandle?: string;
  cwd?: string;
  foregroundWaitMs?: number;
  executionTimeoutMs?: number;
  maxOutputBytes?: number;
}

export function commandToolMode(value: unknown): CommandToolMode {
  const args = toolArgumentRecord(value, 'command arguments');
  const mode = typeof args.mode === 'string' ? args.mode.trim().toLowerCase() : args.mode;
  if (mode === undefined || mode === null || mode === '') {
    if (['processRef', 'processId', 'cursor', 'outputHandle'].some(key => !isEmptyToolArgument(args[key]))) {
      throw new ToolArgumentError('A process target requires mode="output" or mode="kill".');
    }
    return 'execute';
  }
  if (mode === 'execute' || mode === 'output' || mode === 'kill') return mode;
  throw new ToolArgumentError('mode must be "execute", "output", or "kill".');
}

/** Derived execution copy; harmless extras never select another operation. */
export function validateCommandToolArguments(value: unknown): CommandToolArguments {
  const source = toolArgumentRecord(value, 'command arguments');
  const args: CommandToolArguments = { ...source, mode: commandToolMode(source) };
  for (const key of ['cwd', 'foregroundWaitMs', 'executionTimeoutMs', 'maxOutputBytes', 'readonly', 'wait', 'scheduling', 'processId', 'processRef', 'outputHandle', 'cursor']) {
    if (isEmptyToolArgument(args[key])) delete args[key];
  }
  if (args.mode === 'execute') {
    args.command = requiredText(args.command, 'command');
    args.explanation = requiredText(args.explanation, 'explanation');
    for (const key of ['processId', 'processRef', 'outputHandle', 'cursor']) delete args[key];
    if (args.cwd !== undefined && typeof args.cwd !== 'string') throw new ToolArgumentError('cwd must be a string.');
    for (const [key, minimum, maximum] of COMMAND_BUDGETS) {
      if (args[key] !== undefined) args[key] = normalizeToolInteger(args[key], key, minimum, minimum, maximum);
    }
  } else {
    requiredText(args.processId ?? args.processRef, `mode=${args.mode}: processRef/processId`);
    if (args.mode === 'kill') {
      delete args.outputHandle;
      delete args.cursor;
    } else {
      if (args.outputHandle !== undefined) requiredText(args.outputHandle, 'cursor');
      if (args.cursor !== undefined) requiredText(args.cursor, 'cursor');
    }
    for (const key of ['command', 'cwd', 'foregroundWaitMs', 'executionTimeoutMs', 'maxOutputBytes', 'readonly']) delete args[key];
  }
  return args;
}

export function commandToolArgumentMetadata(value: unknown): Record<string, unknown> {
  const source = toolArgumentRecord(value, 'command arguments');
  const mode = commandToolMode(source);
  const ignoredFields = (mode === 'execute'
    ? ['processId', 'processRef', 'outputHandle', 'cursor']
    : ['command', 'cwd', 'foregroundWaitMs', 'executionTimeoutMs', 'maxOutputBytes', 'readonly', ...(mode === 'kill' ? ['outputHandle', 'cursor'] : [])])
    .filter(key => !isEmptyToolArgument(source[key]))
    .map(key => key === 'processId' ? 'processRef' : key === 'outputHandle' ? 'cursor' : key);
  const adjustedArguments: Record<string, number> = {};
  if (mode === 'execute') {
    for (const [key, minimum, maximum] of COMMAND_BUDGETS) {
      if (isEmptyToolArgument(source[key])) continue;
      try {
        const normalized = normalizeToolInteger(source[key], key, minimum, minimum, maximum);
        if (source[key] !== normalized) adjustedArguments[key] = normalized;
      } catch { /* Presentation must not reinterpret old execution facts. */ }
    }
  }
  const warnings = [
    ...(ignoredFields.length ? [`已选择 mode=${mode}；未使用参数：${[...new Set(ignoredFields)].join('、')}。`] : []),
    ...(Object.keys(adjustedArguments).length ? [`参数已调整为：${Object.entries(adjustedArguments).map(([key, adjusted]) => `${key}=${adjusted}`).join('、')}。`] : [])
  ];
  return { mode,
    ...(isEmptyToolArgument(source.mode) ? { inferredMode: true } : {}),
    ...(ignoredFields.length ? { ignoredFields: [...new Set(ignoredFields)] } : {}),
    ...(Object.keys(adjustedArguments).length ? { adjustedArguments } : {}),
    ...(warnings.length ? { warning: warnings.join(' ') } : {})
  };
}

function requiredText(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    const hint = name === 'command' || name === 'explanation'
      ? ' Pass command and explanation at the top level without function or arguments.' : '';
    throw new ToolArgumentError(`${name} must be a non-empty string.${hint}`);
  }
  return value;
}

const COMMAND_BUDGETS = [
  ['foregroundWaitMs', 0, 60_000],
  ['executionTimeoutMs', 1_000, 600_000],
  ['maxOutputBytes', 1_024, 1_073_741_824]
] as const;
