import * as net from 'node:net';
import { serialize, deserialize } from 'node:v8';
import type { AttachmentProjectionChanges, RuntimeChange, RuntimeCommitResult } from './contracts';

export interface ClientCommitPeer {
  hostBootId: string;
  livenessId: string;
  clientCommitPort?: number;
  retired?: boolean;
}

export interface ExternalClientCommitsStartOptions {
  hostBootId?: string;
  onWakeup?: () => void;
  wakeupMinIntervalMs?: number;
}

interface CommitPage {
  cursor: number;
  complete: boolean;
  changes: RuntimeChange[];
  attachmentProjectionChanges: AttachmentProjectionChanges[];
}

interface WakeupAck {
  ok: true;
}

const MAX_CLIENT_COMMIT_REQUEST_BYTES = 1024;
const MAX_CLIENT_COMMIT_RESPONSE_BYTES = 1024 * 1024;
const MAX_WAKEUP_ACK_BYTES = 256;
const CLIENT_COMMIT_QUERY_TIMEOUT_MS = 250;
const CLIENT_COMMIT_WAKEUP_TIMEOUT_MS = 200;
const DEFAULT_WAKEUP_MIN_INTERVAL_MS = 20;

/** Process-local notifications, not a durable ledger. A missing/overrun peer requires a snapshot. */
export class ExternalClientCommits {
  private readonly retained: Array<{ cursor: number; body: Buffer }> = [];
  private readonly peers = new Map<string, number>();
  private readonly sockets = new Set<net.Socket>();
  private readonly outboundWakeupSockets = new Set<net.Socket>();
  private readonly wakeupInFlight = new Set<string>();
  private readonly wakeupDirtyPeers = new Map<string, ClientCommitPeer>();
  private server?: net.Server;
  private wakeupCoalesceTimer?: NodeJS.Timeout;
  private wakeupPending = false;
  private lastWakeupAt = 0;
  private closed = false;
  private cursor = 0;
  private floor = 0;
  private bytes = 0;
  public port?: number;

  public async start(
    token: string,
    barrier: () => Promise<unknown>,
    options: ExternalClientCommitsStartOptions = {}
  ): Promise<void> {
    this.closed = false;
    const wakeupMinIntervalMs = options.wakeupMinIntervalMs ?? DEFAULT_WAKEUP_MIN_INTERVAL_MS;
    if (!Number.isSafeInteger(wakeupMinIntervalMs) || wakeupMinIntervalMs < 0) {
      throw new RangeError('Client commit wakeup minimum interval must be a non-negative integer.');
    }
    const server = net.createServer(socket => {
      socket.on('error', () => socket.destroy());
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
      receive(socket, MAX_CLIENT_COMMIT_REQUEST_BYTES, CLIENT_COMMIT_QUERY_TIMEOUT_MS).then(async request => {
        if (!request || typeof request !== 'object' || Array.isArray(request)) {
          throw new Error('Malformed client commit request.');
        }
        const input = request as { kind?: unknown; token?: unknown; hostBootId?: unknown; after?: unknown };
        if (typeof input.token !== 'string' || input.token !== token) {
          throw new Error('Retired client commit endpoint.');
        }
        if (input.kind === 'wakeup') {
          if (options.hostBootId !== undefined && input.hostBootId !== options.hostBootId) {
            throw new Error('Mismatched client commit wakeup hostBootId.');
          }
          // Pure wakeup bell only: never trust any payload fields as domain truth.
          this.handleIncomingWakeup(options.onWakeup, wakeupMinIntervalMs);
          send(socket, { ok: true } satisfies WakeupAck);
          socket.end();
          return;
        }
        if (input.kind !== undefined && input.kind !== 'poll') {
          throw new Error('Unsupported client commit request kind.');
        }
        if (input.after !== undefined && (typeof input.after !== 'number' || !Number.isSafeInteger(input.after) || input.after < 0)) {
          throw new Error('Invalid client commit cursor.');
        }
        // Commit messages precede this worker barrier, including a transaction already in flight.
        await barrier();
        const after = input.after;
        const complete = after === undefined || after >= this.floor && after <= this.cursor;
        const commits = complete && after !== undefined
          ? this.retained.filter(item => item.cursor > after).map(item => deserialize(item.body) as Pick<RuntimeCommitResult, 'changes' | 'attachmentProjectionChanges'>)
          : [];
        send(socket, { cursor: this.cursor, complete, changes: commits.flatMap(commit => commit.changes),
          attachmentProjectionChanges: commits.flatMap(commit => commit.attachmentProjectionChanges ? [commit.attachmentProjectionChanges] : []) } satisfies CommitPage);
      }).catch(() => socket.destroy());
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    server.on('error', () => this.close());
    server.unref();
    this.port = (server.address() as net.AddressInfo).port;
  }

  /**
   * Fire-and-forget, coalesced loopback wakeup bell to live peers. Silently ignores connection
   * errors and timeouts so it never stalls or fails local commits.
   */
  public notifyPeers(peers: readonly ClientCommitPeer[]): void {
    if (this.closed) return;
    for (const peer of peers) {
      if (peer.retired || !isValidLoopbackPort(peer.clientCommitPort)) continue;
      const id = peer.hostBootId + ':' + peer.livenessId;
      if (this.wakeupInFlight.has(id)) {
        this.wakeupDirtyPeers.set(id, peer);
        continue;
      }
      this.dispatchPeerWakeup(id, peer);
    }
  }

  private dispatchPeerWakeup(id: string, peer: ClientCommitPeer): void {
    this.wakeupInFlight.add(id);
    void sendWakeup(peer, CLIENT_COMMIT_WAKEUP_TIMEOUT_MS, this.outboundWakeupSockets)
      .catch(() => false)
      .finally(() => {
        this.wakeupInFlight.delete(id);
        const pending = this.wakeupDirtyPeers.get(id);
        if (pending) {
          this.wakeupDirtyPeers.delete(id);
          if (!this.closed) this.dispatchPeerWakeup(id, pending);
        }
      });
  }

  private handleIncomingWakeup(onWakeup: (() => void) | undefined, minIntervalMs: number): void {
    if (!onWakeup || this.closed || !this.server) return;
    const now = Date.now();
    const elapsed = now - this.lastWakeupAt;
    if (minIntervalMs === 0 || elapsed >= minIntervalMs) {
      this.lastWakeupAt = now;
      this.wakeupPending = false;
      if (this.wakeupCoalesceTimer) {
        clearTimeout(this.wakeupCoalesceTimer);
        this.wakeupCoalesceTimer = undefined;
      }
      try { onWakeup(); } catch { /* isolate wakeup callback failures */ }
      return;
    }
    this.wakeupPending = true;
    if (this.wakeupCoalesceTimer) return;
    const delayMs = Math.max(1, minIntervalMs - elapsed);
    this.wakeupCoalesceTimer = setTimeout(() => {
      this.wakeupCoalesceTimer = undefined;
      if (!this.wakeupPending || this.closed || !this.server) return;
      this.wakeupPending = false;
      this.lastWakeupAt = Date.now();
      try { onWakeup(); } catch { /* isolate wakeup callback failures */ }
    }, delayMs);
    this.wakeupCoalesceTimer.unref();
  }

  public record(commit: RuntimeCommitResult): void {
    const cursor = ++this.cursor;
    if (commit.changes.length === 0 && !commit.attachmentProjectionChanges) return;
    const body = commit.changes.length <= 128
      ? serialize({ changes: commit.changes, attachmentProjectionChanges: commit.attachmentProjectionChanges }) : undefined;
    if (!body || body.length > 512 * 1024) {
      this.floor = cursor;
      this.retained.length = 0;
      this.bytes = 0;
      return;
    }
    this.retained.push({ cursor, body });
    this.bytes += body.length;
    while (this.bytes > 512 * 1024 || this.retained.length > 64) {
      const discarded = this.retained.shift()!;
      this.bytes -= discarded.body.length;
      this.floor = discarded.cursor;
    }
  }

  /** Called before the initial snapshot and only on SQLite external changes thereafter. */
  public async poll(peers: ClientCommitPeer[], baseline = false): Promise<RuntimeChange[] | null> {
    return (await this.pollPage(peers, baseline))?.changes ?? null;
  }

  public async pollAttachmentProjectionChanges(peers: ClientCommitPeer[], baseline = false): Promise<AttachmentProjectionChanges[] | null> {
    return (await this.pollPage(peers, baseline))?.attachmentProjectionChanges ?? null;
  }

  private async pollPage(peers: ClientCommitPeer[], baseline: boolean): Promise<Pick<CommitPage, 'changes' | 'attachmentProjectionChanges'> | null> {
    const key = (peer: ClientCommitPeer) => peer.hostBootId + ':' + peer.livenessId;
    const live = new Set(peers.map(key));
    let complete = true;
    let advanced = false;
    const changes: RuntimeChange[] = [];
    const attachmentProjectionChanges: AttachmentProjectionChanges[] = [];
    for (const id of this.peers.keys()) {
      if (!live.has(id)) { this.peers.delete(id); complete = false; }
    }
    await Promise.all(peers.map(async peer => {
      const id = key(peer);
      const after = this.peers.get(id);
      if (peer.retired || after === -1) {
        if (after !== -1 && !baseline) complete = false;
        this.peers.set(id, -1);
        return;
      }
      if (!peer.clientCommitPort) { this.peers.set(id, -2); complete = false; return; }
      try {
        const page = await query(peer, after);
        this.peers.set(id, page.cursor);
        if (after === undefined && !baseline || !page.complete) complete = false;
        if (after !== undefined && page.cursor > after) advanced = true;
        changes.push(...page.changes);
        attachmentProjectionChanges.push(...page.attachmentProjectionChanges);
      } catch { complete = false; }
    }));
    // A data_version change not explained by registered writers is an ordinary coarse refresh,
    // e.g. offline tooling or a writer whose process exited before its notification was retained.
    return baseline || complete && advanced ? { changes, attachmentProjectionChanges } : null;
  }

  public reset(): void { this.peers.clear(); }

  public close(): void {
    this.closed = true;
    this.wakeupPending = false;
    if (this.wakeupCoalesceTimer) {
      clearTimeout(this.wakeupCoalesceTimer);
      this.wakeupCoalesceTimer = undefined;
    }
    this.wakeupDirtyPeers.clear();
    for (const socket of this.outboundWakeupSockets) socket.destroy();
    this.outboundWakeupSockets.clear();
    for (const socket of this.sockets) socket.destroy();
    const server = this.server;
    this.server = undefined;
    server?.close();
    this.port = undefined;
    this.retained.length = 0;
    this.bytes = 0;
    this.peers.clear();
  }
}

/** Sends a single bounded, authenticated loopback wakeup bell; never throws on unreachable peers. */
export function sendExternalCommitWakeup(
  peer: ClientCommitPeer,
  timeoutMs = CLIENT_COMMIT_WAKEUP_TIMEOUT_MS
): Promise<boolean> {
  return sendWakeup(peer, timeoutMs);
}

function isValidLoopbackPort(port: number | undefined): port is number {
  return typeof port === 'number' && Number.isSafeInteger(port) && port > 0 && port <= 65535;
}

async function query(peer: ClientCommitPeer, after: number | undefined): Promise<CommitPage> {
  const socket = net.createConnection({ host: '127.0.0.1', port: peer.clientCommitPort! });
  socket.on('error', () => socket.destroy());
  const response = receive(socket, MAX_CLIENT_COMMIT_RESPONSE_BYTES, CLIENT_COMMIT_QUERY_TIMEOUT_MS);
  socket.once('connect', () => send(socket, { token: peer.livenessId, ...(after === undefined ? {} : { after }) }));
  try { return await response as CommitPage; }
  finally { socket.destroy(); }
}

async function sendWakeup(
  peer: ClientCommitPeer,
  timeoutMs: number,
  trackedSockets?: Set<net.Socket>
): Promise<boolean> {
  if (peer.retired || !isValidLoopbackPort(peer.clientCommitPort)) return false;
  const socket = net.createConnection({ host: '127.0.0.1', port: peer.clientCommitPort });
  socket.unref();
  socket.on('error', () => socket.destroy());
  trackedSockets?.add(socket);
  socket.once('close', () => trackedSockets?.delete(socket));
  const response = receive(socket, MAX_WAKEUP_ACK_BYTES, timeoutMs);
  socket.once('connect', () => {
    send(socket, { kind: 'wakeup', token: peer.livenessId, hostBootId: peer.hostBootId });
  });
  try {
    const ack = await response as { ok?: unknown };
    return ack?.ok === true;
  } catch {
    return false;
  } finally {
    socket.destroy();
  }
}

function send(socket: net.Socket, value: unknown): void {
  const body = serialize(value), header = Buffer.allocUnsafe(4);
  header.writeUInt32BE(body.length);
  socket.write(header);
  socket.write(body);
}

function receive(
  socket: net.Socket,
  maxBytes = MAX_CLIENT_COMMIT_RESPONSE_BYTES,
  timeoutMs = CLIENT_COMMIT_QUERY_TIMEOUT_MS
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let bytes = Buffer.alloc(0);
    const finish = (error?: Error, value?: unknown) => {
      socket.off('data', data); socket.off('error', failed); socket.off('close', closed);
      socket.setTimeout(0);
      if (error) reject(error); else resolve(value);
    };
    const failed = (error: Error) => finish(error);
    const closed = () => finish(new Error('Client commit peer closed.'));
    const data = (chunk: Buffer) => {
      bytes = Buffer.concat([bytes, chunk]);
      if (bytes.length > 4 + maxBytes) {
        finish(new Error('Client commit frame exceeded its bound.'));
        socket.destroy();
        return;
      }
      if (bytes.length < 4) return;
      const length = bytes.readUInt32BE();
      if (length > maxBytes) {
        finish(new Error('Client commit frame exceeded its bound.'));
        socket.destroy();
        return;
      }
      if (bytes.length < 4 + length) return;
      try { finish(undefined, deserialize(bytes.subarray(4, 4 + length))); }
      catch (error) { finish(error as Error); }
    };
    socket.on('data', data); socket.once('error', failed); socket.once('close', closed);
    socket.setTimeout(timeoutMs, () => { finish(new Error('Client commit peer is busy.')); socket.destroy(); });
  });
}
