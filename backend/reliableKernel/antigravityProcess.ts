import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  ANTIGRAVITY_RUNNER_FILE,
  defaultAntigravityLogDirectory,
  encodeAntigravityRunnerRequest,
  ensurePrivateAntigravityDirectory,
  type AntigravityRunnerRequest
} from './antigravityRunner';

/**
 * Writes the runner request JSON to a private file keyed by toolCallId so the shell command stays
 * tiny (avoiding Linux's 128 KiB MAX_ARG_STRLEN E2BIG limit and keeping large prompts out of
 * EffectIntent rows in SQLite) while remaining deterministic across crash/replay.
 */
export function writeAntigravityRequestFile(
  request: AntigravityRunnerRequest,
  options: { toolCallId?: string; logDirectory?: string } = {}
): string {
  const directory = options.logDirectory ?? request.logDirectory ?? defaultAntigravityLogDirectory();
  ensurePrivateAntigravityDirectory(directory);
  const safeId = options.toolCallId
    ? options.toolCallId.replace(/[^A-Za-z0-9._-]/g, '_')
    : `${Date.now()}-${process.pid}`;
  const requestFile = path.join(directory, `${safeId}-request.json`);
  fs.writeFileSync(requestFile, JSON.stringify(request), { encoding: 'utf8', mode: 0o600 });
  return requestFile;
}

/**
 * The background-process command for one antigravity turn: the extension's own Node runtime runs the
 * shipped runner. When `requestFile` is given, the runner reads its JSON request from that file so
 * the command line stays constant-size regardless of prompt length; otherwise the payload rides on
 * stdin as base64 without shell-quoting model-written text.
 */
export function antigravityProcessCommand(
  request: AntigravityRunnerRequest,
  options: { platform?: NodeJS.Platform; nodeExecutable?: string; runnerFile?: string; requestFile?: string } = {}
): string {
  const platform = options.platform ?? process.platform;
  const nodeExecutable = options.nodeExecutable ?? process.execPath;
  const runnerFile = options.runnerFile ?? ANTIGRAVITY_RUNNER_FILE;
  if (options.requestFile) {
    if (platform === 'win32') {
      const quote = (value: string) => `'${value.split("'").join("''")}'`;
      return `$env:ELECTRON_RUN_AS_NODE = '1'; & ${quote(nodeExecutable)} ${quote(runnerFile)} --request-file ${quote(options.requestFile)}`;
    }
    const quote = (value: string) => `'${value.split("'").join("'\\''")}'`;
    return `ELECTRON_RUN_AS_NODE=1 ${quote(nodeExecutable)} ${quote(runnerFile)} --request-file ${quote(options.requestFile)}`;
  }
  const payload = encodeAntigravityRunnerRequest(request);
  if (platform === 'win32') {
    const quote = (value: string) => `'${value.split("'").join("''")}'`;
    return `$env:ELECTRON_RUN_AS_NODE = '1'; '${payload}' | & ${quote(nodeExecutable)} ${quote(runnerFile)}`;
  }
  const quote = (value: string) => `'${value.split("'").join("'\\''")}'`;
  return `printf %s '${payload}' | ELECTRON_RUN_AS_NODE=1 ${quote(nodeExecutable)} ${quote(runnerFile)}`;
}
