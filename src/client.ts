import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import WebSocket from 'ws';
import {
  RTCPeerConnection,
  type RTCDataChannel,
  type RTCIceServer,
} from 'werift';
import {
  decodeChunkFrame,
  encodeChunkFrame,
  formatPairingCode,
  guessMimeType,
  parseSafeHttpUrl,
  sanitizeFileName,
  type ClientSignalingMessage,
  type DataChannelControlMessage,
  type IceServerConfig,
  type PeerInfo,
  type RemoteSessionInfo,
  type RTCIceCandidateInitLike,
  type ServerSignalingMessage,
} from './protocol.js';

export interface SyncBusClientOptions {
  signalingUrl?: string;
  webBaseUrl?: string;
  deviceName?: string;
  downloadDir?: string;
  visible?: boolean;
  /** Optional debug logger; NEVER write to stdout when running over MCP stdio. */
  log?: (message: string) => void;
}

export interface InboxMessage {
  id: string;
  peerId: string;
  peerName: string;
  kind: 'text' | 'link' | 'clipboard';
  content: string;
  url?: string;
  hostname?: string;
  title?: string;
  receivedAt: number;
}

export interface IncomingFileOffer {
  transferId: string;
  peerId: string;
  peerName: string;
  fileName: string;
  fileSize: number;
  mimeType: string;
  totalChunks: number;
  chunkSize: number;
  relativePath?: string;
  receivedAt: number;
  status: 'offered' | 'accepted' | 'receiving' | 'verified' | 'hash_mismatch' | 'rejected' | 'cancelled' | 'failed';
  savedPath?: string;
  sha256?: string;
  error?: string;
}

export interface SendFileResult {
  transferId: string;
  peerId: string;
  peerName: string;
  fileName: string;
  fileSize: number;
  sha256: string;
  verified: boolean;
  durationMs: number;
}

export interface AcceptFileResult {
  transferId: string;
  peerId: string;
  peerName: string;
  fileName: string;
  fileSize: number;
  savedPath: string;
  sha256: string;
  verified: boolean;
  durationMs: number;
}

interface ActivePeerConn {
  peerId: string;
  pc: RTCPeerConnection;
  dc: RTCDataChannel | null;
  remoteDescriptionSet: boolean;
  pendingCandidates: RTCIceCandidateInitLike[];
  makingOffer: boolean;
  aborted: boolean;
  remoteAuth?: { roomId: string; sessionToken: string };
  openWaiters: Array<{
    resolve: (dc: RTCDataChannel) => void;
    reject: (err: Error) => void;
  }>;
}

interface OutgoingFileState {
  transferId: string;
  peerId: string;
  filePath: string;
  fileName: string;
  fileSize: number;
  chunkSize: number;
  totalChunks: number;
  startedAt: number;
  onAccepted?: (resumeFromChunk: number) => void;
  onRejected?: (reason: string) => void;
  onVerified?: (verified: boolean, computedHash: string) => void;
  onCancelled?: (reason: string) => void;
}

interface ActiveIncomingFile {
  offer: IncomingFileOffer;
  savePath: string;
  writeStream: fs.WriteStream;
  hasher: crypto.Hash;
  receivedChunks: number;
  receivedBytes: number;
  startedAt: number;
  resolve: (res: AcceptFileResult) => void;
  reject: (err: Error) => void;
  timeoutHandle: ReturnType<typeof setTimeout>;
}

const DEFAULT_SIGNALING_URL = 'wss://ws.syncbus.net';
const DEFAULT_WEB_BASE_URL = 'https://syncbus.net';
const CHUNK_SIZE = 32 * 1024;
const BUFFER_HIGH_WATERMARK = 512 * 1024;
const BUFFER_LOW_THRESHOLD = 128 * 1024;
const MAX_INBOX_ITEMS = 200;

function flattenIceServers(servers: IceServerConfig[]): RTCIceServer[] {
  const out: RTCIceServer[] = [];
  for (const s of servers) {
    const urls = Array.isArray(s.urls) ? s.urls : [s.urls];
    for (const url of urls) {
      if (!url) continue;
      out.push({
        urls: url,
        ...(s.username ? { username: s.username } : {}),
        ...(s.credential ? { credential: s.credential } : {}),
      });
    }
  }
  return out;
}

function detectOsLabel(): string {
  switch (process.platform) {
    case 'darwin':
      return 'macOS';
    case 'win32':
      return 'Windows';
    case 'linux':
      return 'Linux';
    default:
      return process.platform;
  }
}

export class SyncBusNodeClient {
  readonly signalingUrl: string;
  readonly webBaseUrl: string;
  readonly downloadDir: string;
  readonly deviceName: string;
  private readonly visible: boolean;
  private readonly clientKey: string;
  private readonly log: (msg: string) => void;

  private ws: WebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private manualClose = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;

  private selfInfo: PeerInfo | null = null;
  private groupHash: string | null = null;
  private iceServers: IceServerConfig[] = [];
  private peers = new Map<string, PeerInfo>();
  private knownPeerNames = new Map<string, string>();
  private remoteSessionsByPeer = new Map<string, RemoteSessionInfo>();
  private remoteSessionsByRoom = new Map<string, RemoteSessionInfo>();
  private connections = new Map<string, ActivePeerConn>();

  private activePairingCode: { code: string; expiresAt: number } | null = null;
  private pendingCodeCreateWaiters: Array<{
    resolve: (data: { code: string; expiresAt: number }) => void;
    reject: (err: Error) => void;
  }> = [];
  private pendingPairWaiters: Array<{
    resolve: (session: RemoteSessionInfo) => void;
    reject: (err: Error) => void;
  }> = [];

  private inboxMessages: InboxMessage[] = [];
  private incomingOffers = new Map<string, IncomingFileOffer>();
  private outgoingTransfers = new Map<string, OutgoingFileState>();
  private activeIncomingTransfers = new Map<string, ActiveIncomingFile>();
  private inboxWaiters: Array<() => void> = [];

  constructor(options: SyncBusClientOptions = {}) {
    this.signalingUrl = options.signalingUrl || process.env.SYNCBUS_SIGNALING_URL || DEFAULT_SIGNALING_URL;
    this.webBaseUrl = (options.webBaseUrl || process.env.SYNCBUS_WEB_URL || DEFAULT_WEB_BASE_URL).replace(/\/+$/, '');
    this.deviceName =
      options.deviceName ||
      process.env.SYNCBUS_DEVICE_NAME ||
      `AI Agent (${os.hostname()})`;
    this.downloadDir =
      options.downloadDir ||
      process.env.SYNCBUS_DOWNLOAD_DIR ||
      path.join(os.homedir(), 'Downloads', 'SyncBus');
    this.visible = options.visible ?? true;
    this.clientKey = crypto.randomUUID();
    this.log = options.log ?? (() => {});
  }

  getStatus() {
    const connectedPeerIds = Array.from(this.connections.entries())
      .filter(([, conn]) => conn.dc?.readyState === 'open')
      .map(([id]) => id);

    return {
      connectedToSignaling: this.ws?.readyState === WebSocket.OPEN && this.selfInfo !== null,
      signalingUrl: this.signalingUrl,
      self: this.selfInfo,
      groupHash: this.groupHash,
      nearbyPeersCount: this.peers.size,
      remoteSessionsCount: this.remoteSessionsByPeer.size,
      openDataChannels: connectedPeerIds,
      activePairingCode: this.activePairingCode,
      inboxMessagesCount: this.inboxMessages.length,
      pendingFileOffersCount: Array.from(this.incomingOffers.values()).filter(
        (o) => o.status === 'offered'
      ).length,
      downloadDir: this.downloadDir,
    };
  }

  listPeers(): Array<PeerInfo & { source: 'nearby' | 'remote'; dataChannelOpen: boolean }> {
    const byId = new Map<string, PeerInfo & { source: 'nearby' | 'remote'; dataChannelOpen: boolean }>();
    for (const peer of this.peers.values()) {
      byId.set(peer.id, {
        ...peer,
        source: 'nearby',
        dataChannelOpen: this.isDataChannelOpen(peer.id),
      });
    }
    for (const session of this.remoteSessionsByPeer.values()) {
      byId.set(session.peer.id, {
        ...session.peer,
        source: 'remote',
        dataChannelOpen: this.isDataChannelOpen(session.peer.id),
      });
    }
    return Array.from(byId.values());
  }

  getInboxMessages(limit = 50): InboxMessage[] {
    return this.inboxMessages.slice(-Math.max(1, Math.min(limit, MAX_INBOX_ITEMS)));
  }

  getFileOffers(): IncomingFileOffer[] {
    return Array.from(this.incomingOffers.values()).sort((a, b) => b.receivedAt - a.receivedAt);
  }

  isDataChannelOpen(peerId: string): boolean {
    const conn = this.connections.get(peerId);
    return conn?.dc?.readyState === 'open';
  }

  async ensureConnected(timeoutMs = 12_000): Promise<void> {
    if (this.ws?.readyState === WebSocket.OPEN && this.selfInfo) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.manualClose = false;
    this.connectPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.connectPromise = null;
          try {
            this.ws?.close();
          } catch {
            // ignore
          }
          reject(new Error(`Timed out connecting to SyncBus signaling (${this.signalingUrl})`));
        }
      }, timeoutMs);

      const finishOk = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectPromise = null;
          resolve();
        }
      };

      const finishErr = (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          this.connectPromise = null;
          reject(err);
        }
      };

      const ws = new WebSocket(this.signalingUrl);
      this.ws = ws;

      ws.on('open', () => {
        this.log(`Signaling connected: ${this.signalingUrl}`);
        this.sendSignaling({
          type: 'hello',
          clientKey: this.clientKey,
          name: this.deviceName,
          deviceType: 'desktop',
          browser: 'SyncBus MCP',
          os: detectOsLabel(),
          visible: this.visible,
        });
        this.startHeartbeat();
      });

      ws.on('message', (raw) => {
        let msg: ServerSignalingMessage;
        try {
          msg = JSON.parse(raw.toString()) as ServerSignalingMessage;
        } catch {
          return;
        }
        if (msg.type === 'welcome') {
          this.handleSignalingMessage(msg);
          finishOk();
          return;
        }
        if (msg.type === 'error' && !this.selfInfo) {
          finishErr(new Error(`Signaling error (${msg.code}): ${msg.message}`));
          return;
        }
        this.handleSignalingMessage(msg);
      });

      ws.on('error', (err) => {
        this.log(`Signaling socket error: ${err.message}`);
        finishErr(new Error(`Signaling connection failed: ${err.message}`));
      });

      ws.on('close', () => {
        this.stopHeartbeat();
        this.ws = null;
        if (!settled) {
          finishErr(new Error('Signaling connection closed before welcome'));
        }
        if (!this.manualClose) {
          this.scheduleReconnect();
        }
      });
    });

    return this.connectPromise;
  }

  async close(): Promise<void> {
    this.manualClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.stopHeartbeat();
    for (const peerId of Array.from(this.connections.keys())) {
      await this.closePeerConnection(peerId, false);
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.selfInfo = null;
  }

  resolvePeerId(peerQuery?: string): PeerInfo {
    const all = this.listPeers();
    if (!peerQuery || peerQuery.trim() === '') {
      if (all.length === 1) {
        return all[0]!;
      }
      const openPeers = all.filter((p) => p.dataChannelOpen);
      if (openPeers.length === 1) {
        return openPeers[0]!;
      }
      if (all.length === 0) {
        throw new Error(
          `No SyncBus peers found. Open ${this.webBaseUrl} on your other device (same network) or call syncbus_create_pairing_code to pair remotely.`
        );
      }
      throw new Error(
        `Multiple peers are available (${all.map((p) => `${p.name} [${p.id.slice(0, 8)}]`).join(', ')}). Specify peerId or device name.`
      );
    }

    const q = peerQuery.trim().toLowerCase();
    const exact = all.find((p) => p.id.toLowerCase() === q);
    if (exact) return exact;
    const prefix = all.find((p) => p.id.toLowerCase().startsWith(q));
    if (prefix) return prefix;
    const byName = all.find((p) => p.name.toLowerCase().includes(q));
    if (byName) return byName;

    throw new Error(
      `Peer "${peerQuery}" not found. Available peers: ${all.length ? all.map((p) => `${p.name} (${p.id.slice(0, 8)})`).join(', ') : 'none'}`
    );
  }

  async createPairingCode(timeoutMs = 10_000): Promise<{
    code: string;
    formattedCode: string;
    expiresAt: number;
    pairingUrl: string;
  }> {
    await this.ensureConnected();
    const result = await new Promise<{ code: string; expiresAt: number }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingCodeCreateWaiters = this.pendingCodeCreateWaiters.filter((w) => w.resolve !== resolve);
        reject(new Error('Timed out waiting for pairing code from signaling server'));
      }, timeoutMs);

      this.pendingCodeCreateWaiters.push({
        resolve: (data) => {
          clearTimeout(timer);
          resolve(data);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      this.sendSignaling({ type: 'remote_create_code' });
    });

    const formattedCode = formatPairingCode(result.code);
    return {
      code: result.code,
      formattedCode,
      expiresAt: result.expiresAt,
      pairingUrl: `${this.webBaseUrl}/?code=${encodeURIComponent(formattedCode)}`,
    };
  }

  async waitForRemotePair(timeoutMs = 60_000): Promise<RemoteSessionInfo> {
    await this.ensureConnected();
    return new Promise<RemoteSessionInfo>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingPairWaiters = this.pendingPairWaiters.filter((w) => w.resolve !== resolve);
        reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for remote device to pair`));
      }, timeoutMs);

      this.pendingPairWaiters.push({
        resolve: (session) => {
          clearTimeout(timer);
          resolve(session);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });
  }

  async joinPairingCode(rawCode: string, timeoutMs = 20_000): Promise<RemoteSessionInfo> {
    await this.ensureConnected();
    const cleaned = rawCode.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (cleaned.length !== 8) {
      throw new Error('Pairing code must be 8 alphanumeric characters (e.g. ABCD-EFGH)');
    }
    const pairPromise = this.waitForRemotePair(timeoutMs);
    this.sendSignaling({ type: 'remote_join_code', code: cleaned });
    const session = await pairPromise;
    // Wait briefly for WebRTC DataChannel to come up
    try {
      await this.ensureDataChannel(session.peer.id, 15_000);
    } catch {
      // Session is paired; channel can be established on first send
    }
    return session;
  }

  async ensureDataChannel(peerId: string, timeoutMs = 20_000): Promise<RTCDataChannel> {
    await this.ensureConnected();
    const existing = this.connections.get(peerId);
    if (existing && !existing.aborted && existing.dc?.readyState === 'open') {
      return existing.dc;
    }

    const remoteSession = this.remoteSessionsByPeer.get(peerId);
    const remoteAuth = remoteSession
      ? { roomId: remoteSession.roomId, sessionToken: remoteSession.sessionToken }
      : undefined;

    if (existing && !existing.aborted && existing.pc.connectionState !== 'failed' && existing.pc.connectionState !== 'closed') {
      return this.waitForDataChannelOpen(existing, timeoutMs);
    }

    const conn = this.createPeerConnection(peerId, remoteAuth);
    const dc = conn.pc.createDataChannel('syncbus-data', { ordered: true });
    this.attachDataChannel(conn, dc);

    const openPromise = this.waitForDataChannelOpen(conn, timeoutMs);

    try {
      conn.makingOffer = true;
      const offer = await conn.pc.createOffer();
      if (conn.aborted) throw new Error('Peer connection aborted');
      await conn.pc.setLocalDescription(offer);
      const sdp = conn.pc.localDescription?.sdp ?? offer.sdp;
      this.sendSignaling({
        type: 'rtc_offer',
        targetId: peerId,
        sdp,
        allowTurn: true,
        ...(remoteAuth ? { roomId: remoteAuth.roomId, sessionToken: remoteAuth.sessionToken } : {}),
      });
    } finally {
      conn.makingOffer = false;
    }

    return openPromise;
  }

  async sendText(
    peerQuery: string | undefined,
    content: string,
    kind: 'text' | 'clipboard' | 'link' = 'text',
    title?: string
  ): Promise<{ peerId: string; peerName: string; id: string; kind: string }> {
    await this.ensureConnected();
    const peer = this.resolvePeerId(peerQuery);
    const dc = await this.ensureDataChannel(peer.id);
    const id = crypto.randomUUID();
    const sentAt = Date.now();

    let payload: DataChannelControlMessage;
    if (kind === 'link') {
      const parsed = parseSafeHttpUrl(content);
      if (!parsed) {
        throw new Error('Link content must be a valid http:// or https:// URL');
      }
      payload = {
        kind: 'link',
        id,
        url: parsed.url,
        hostname: parsed.hostname,
        ...(title ? { title } : {}),
        sentAt,
      };
    } else if (kind === 'clipboard') {
      payload = { kind: 'clipboard', id, content, sentAt };
    } else {
      payload = { kind: 'text', id, content, sentAt };
    }

    dc.send(JSON.stringify(payload));
    return { peerId: peer.id, peerName: peer.name, id, kind };
  }

  async sendFile(
    peerQuery: string | undefined,
    filePath: string,
    options: { acceptTimeoutMs?: number; verifyTimeoutMs?: number } = {}
  ): Promise<SendFileResult> {
    await this.ensureConnected();
    const resolvedPath = path.resolve(filePath);
    const stat = await fsp.stat(resolvedPath);
    if (!stat.isFile()) {
      throw new Error(`Not a regular file: ${resolvedPath}`);
    }

    const peer = this.resolvePeerId(peerQuery);
    const dc = await this.ensureDataChannel(peer.id);
    const fileName = path.basename(resolvedPath);
    const fileSize = stat.size;
    const mimeType = guessMimeType(fileName);
    const totalChunks = Math.max(1, Math.ceil(fileSize / CHUNK_SIZE));
    const transferId = crypto.randomUUID();
    const startedAt = Date.now();

    const state: OutgoingFileState = {
      transferId,
      peerId: peer.id,
      filePath: resolvedPath,
      fileName,
      fileSize,
      chunkSize: CHUNK_SIZE,
      totalChunks,
      startedAt,
    };
    this.outgoingTransfers.set(transferId, state);

    const acceptTimeoutMs = options.acceptTimeoutMs ?? 90_000;
    const verifyTimeoutMs = options.verifyTimeoutMs ?? 30_000;

    try {
      // 1. Send file_offer and wait for receiver acceptance
      const resumeFromChunk = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(
              `Timed out waiting for ${peer.name} to accept "${fileName}". Make sure the receiver clicks Accept in SyncBus.`
            )
          );
        }, acceptTimeoutMs);

        state.onAccepted = (chunk) => {
          clearTimeout(timer);
          resolve(chunk);
        };
        state.onRejected = (reason) => {
          clearTimeout(timer);
          reject(new Error(`Receiver rejected "${fileName}": ${reason}`));
        };
        state.onCancelled = (reason) => {
          clearTimeout(timer);
          reject(new Error(`Transfer cancelled: ${reason}`));
        };

        const offerMsg: DataChannelControlMessage = {
          kind: 'file_offer',
          transfer_id: transferId,
          file_name: fileName,
          file_size: fileSize,
          mime_type: mimeType,
          total_chunks: totalChunks,
          chunk_size: CHUNK_SIZE,
          resume_key: `${fileName}:${fileSize}:${Math.floor(stat.mtimeMs)}`,
          transfer_status: 'offered',
        };
        dc.send(JSON.stringify(offerMsg));
      });

      // 2. Stream chunks with incremental SHA-256 + backpressure
      const hasher = crypto.createHash('sha256');
      const handle = await fsp.open(resolvedPath, 'r');
      const readBuf = Buffer.allocUnsafe(CHUNK_SIZE);

      try {
        if (fileSize === 0) {
          const frame = encodeChunkFrame(transferId, 0, 1, new Uint8Array(0));
          dc.send(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength));
        } else {
          for (let chunkIdx = 0; chunkIdx < totalChunks; chunkIdx++) {
            const offset = chunkIdx * CHUNK_SIZE;
            const length = Math.min(CHUNK_SIZE, fileSize - offset);
            const { bytesRead } = await handle.read(readBuf, 0, length, offset);
            const slice = readBuf.subarray(0, bytesRead);
            hasher.update(slice);

            if (chunkIdx < resumeFromChunk) {
              continue;
            }

            if (dc.readyState !== 'open') {
              throw new Error('DataChannel closed during file transfer');
            }

            if (dc.bufferedAmount > BUFFER_HIGH_WATERMARK) {
              await this.waitForBufferedAmountLow(dc);
            }

            const frame = encodeChunkFrame(transferId, chunkIdx, totalChunks, slice);
            dc.send(Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength));
          }
        }
      } finally {
        await handle.close();
      }

      const fileHash = hasher.digest('hex');

      // 3. Send file_complete and wait for file_verified
      const verification = await new Promise<{ verified: boolean; computedHash: string }>(
        (resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error('Timed out waiting for receiver SHA-256 verification'));
          }, verifyTimeoutMs);

          state.onVerified = (verified, computedHash) => {
            clearTimeout(timer);
            resolve({ verified, computedHash });
          };
          state.onCancelled = (reason) => {
            clearTimeout(timer);
            reject(new Error(`Transfer cancelled during verification: ${reason}`));
          };

          const completeMsg: DataChannelControlMessage = {
            kind: 'file_complete',
            transfer_id: transferId,
            file_hash: fileHash,
            total_chunks: totalChunks,
            transfer_status: 'completed',
          };
          dc.send(JSON.stringify(completeMsg));
        }
      );

      return {
        transferId,
        peerId: peer.id,
        peerName: peer.name,
        fileName,
        fileSize,
        sha256: fileHash,
        verified: verification.verified,
        durationMs: Date.now() - startedAt,
      };
    } finally {
      this.outgoingTransfers.delete(transferId);
    }
  }

  async waitForInboxActivity(timeoutMs = 15_000): Promise<void> {
    if (timeoutMs <= 0) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.inboxWaiters = this.inboxWaiters.filter((fn) => fn !== wake);
        resolve();
      }, timeoutMs);
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      this.inboxWaiters.push(wake);
    });
  }

  async acceptFile(
    transferId: string,
    targetPath?: string,
    timeoutMs = 120_000
  ): Promise<AcceptFileResult> {
    const offer = this.incomingOffers.get(transferId);
    if (!offer) {
      throw new Error(`No incoming file offer found with transferId "${transferId}"`);
    }
    if (offer.status !== 'offered') {
      throw new Error(`File offer "${transferId}" is already in state "${offer.status}"`);
    }

    const conn = this.connections.get(offer.peerId);
    if (!conn?.dc || conn.dc.readyState !== 'open') {
      throw new Error(`DataChannel to ${offer.peerName} is not open`);
    }

    const savePath = await this.resolveSavePath(offer.fileName, targetPath);
    await fsp.mkdir(path.dirname(savePath), { recursive: true });
    const writeStream = fs.createWriteStream(savePath);

    offer.status = 'accepted';
    offer.savedPath = savePath;

    return new Promise<AcceptFileResult>((resolve, reject) => {
      const timeoutHandle = setTimeout(() => {
        const active = this.activeIncomingTransfers.get(transferId);
        if (active) {
          this.activeIncomingTransfers.delete(transferId);
          active.writeStream.destroy();
          offer.status = 'failed';
          offer.error = 'Receive timeout';
          reject(new Error(`Timed out receiving "${offer.fileName}"`));
        }
      }, timeoutMs);

      const active: ActiveIncomingFile = {
        offer,
        savePath,
        writeStream,
        hasher: crypto.createHash('sha256'),
        receivedChunks: 0,
        receivedBytes: 0,
        startedAt: Date.now(),
        resolve,
        reject,
        timeoutHandle,
      };
      this.activeIncomingTransfers.set(transferId, active);

      const acceptMsg: DataChannelControlMessage = {
        kind: 'file_accept',
        transfer_id: transferId,
        resume_from_chunk: 0,
        transfer_status: 'accepted',
      };
      conn.dc!.send(JSON.stringify(acceptMsg));
    });
  }

  rejectFile(transferId: string, reason = 'Declined by user'): void {
    const offer = this.incomingOffers.get(transferId);
    if (!offer) {
      throw new Error(`No incoming file offer found with transferId "${transferId}"`);
    }
    offer.status = 'rejected';
    const conn = this.connections.get(offer.peerId);
    if (conn?.dc && conn.dc.readyState === 'open') {
      const rejectMsg: DataChannelControlMessage = {
        kind: 'file_reject',
        transfer_id: transferId,
        transfer_status: 'rejected',
        reason,
      };
      conn.dc.send(JSON.stringify(rejectMsg));
    }
  }

  private async resolveSavePath(fileName: string, targetPath?: string): Promise<string> {
    const safeName = sanitizeFileName(fileName);
    if (targetPath && targetPath.trim()) {
      const resolved = path.resolve(targetPath.trim());
      try {
        const stat = await fsp.stat(resolved);
        if (stat.isDirectory()) {
          return this.dedupeFilePath(path.join(resolved, safeName));
        }
      } catch {
        // Path does not exist yet — treat as file path unless ending with separator
        if (targetPath.endsWith('/') || targetPath.endsWith('\\')) {
          return this.dedupeFilePath(path.join(resolved, safeName));
        }
      }
      return resolved;
    }
    return this.dedupeFilePath(path.join(this.downloadDir, safeName));
  }

  private async dedupeFilePath(candidate: string): Promise<string> {
    const dir = path.dirname(candidate);
    const ext = path.extname(candidate);
    const stem = path.basename(candidate, ext);
    let current = candidate;
    let counter = 1;
    while (true) {
      try {
        await fsp.access(current);
        current = path.join(dir, `${stem} (${counter})${ext}`);
        counter += 1;
      } catch {
        return current;
      }
    }
  }

  private notifyInboxWaiters(): void {
    const waiters = this.inboxWaiters.splice(0);
    for (const fn of waiters) fn();
  }

  private createPeerConnection(
    peerId: string,
    remoteAuth?: { roomId: string; sessionToken: string }
  ): ActivePeerConn {
    const pc = new RTCPeerConnection({
      iceServers: flattenIceServers(this.iceServers),
      iceTransportPolicy: 'all',
    });

    const conn: ActivePeerConn = {
      peerId,
      pc,
      dc: null,
      remoteDescriptionSet: false,
      pendingCandidates: [],
      makingOffer: false,
      aborted: false,
      remoteAuth,
      openWaiters: [],
    };
    this.connections.set(peerId, conn);

    pc.onIceCandidate.subscribe((candidate) => {
      if (conn.aborted || !candidate) return;
      this.sendSignaling({
        type: 'rtc_ice',
        targetId: peerId,
        candidate: {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid ?? null,
          sdpMLineIndex: candidate.sdpMLineIndex ?? null,
        },
        ...(conn.remoteAuth
          ? { roomId: conn.remoteAuth.roomId, sessionToken: conn.remoteAuth.sessionToken }
          : {}),
      });
    });

    pc.onDataChannel.subscribe((dc) => {
      if (conn.aborted) return;
      this.attachDataChannel(conn, dc);
    });

    pc.connectionStateChange.subscribe((state) => {
      this.log(`Peer ${peerId.slice(0, 8)} connectionState=${state}`);
      if (state === 'failed' || state === 'closed') {
        const waiters = conn.openWaiters.splice(0);
        for (const w of waiters) {
          w.reject(new Error(`WebRTC connection ${state}`));
        }
      }
    });

    return conn;
  }

  private attachDataChannel(conn: ActivePeerConn, dc: RTCDataChannel): void {
    conn.dc = dc;
    dc.bufferedAmountLowThreshold = BUFFER_LOW_THRESHOLD;

    const onOpen = () => {
      this.log(`DataChannel open with ${conn.peerId.slice(0, 8)}`);
      const waiters = conn.openWaiters.splice(0);
      for (const w of waiters) w.resolve(dc);
    };

    if (dc.readyState === 'open') {
      onOpen();
    }

    dc.stateChanged.subscribe((state) => {
      if (state === 'open') {
        onOpen();
      } else if (state === 'closed') {
        const waiters = conn.openWaiters.splice(0);
        for (const w of waiters) w.reject(new Error('DataChannel closed'));
      }
    });

    dc.onMessage.subscribe((raw) => {
      if (typeof raw === 'string') {
        this.handleDataChannelControl(conn.peerId, raw);
      } else {
        this.handleDataChannelBinary(conn.peerId, raw);
      }
    });
  }

  private waitForDataChannelOpen(conn: ActivePeerConn, timeoutMs: number): Promise<RTCDataChannel> {
    if (conn.dc?.readyState === 'open') {
      return Promise.resolve(conn.dc);
    }
    return new Promise<RTCDataChannel>((resolve, reject) => {
      const timer = setTimeout(() => {
        conn.openWaiters = conn.openWaiters.filter((w) => w.resolve !== wrappedResolve);
        reject(new Error(`Timed out establishing WebRTC P2P channel with ${conn.peerId.slice(0, 8)}`));
      }, timeoutMs);

      const wrappedResolve = (dc: RTCDataChannel) => {
        clearTimeout(timer);
        resolve(dc);
      };
      const wrappedReject = (err: Error) => {
        clearTimeout(timer);
        reject(err);
      };
      conn.openWaiters.push({ resolve: wrappedResolve, reject: wrappedReject });
    });
  }

  private waitForBufferedAmountLow(dc: RTCDataChannel): Promise<void> {
    if (dc.bufferedAmount <= BUFFER_LOW_THRESHOLD) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearInterval(poll);
        resolve();
      };
      const sub = dc.bufferedAmountLow.subscribe(() => {
        sub.unSubscribe();
        finish();
      });
      // Safety fallback poll in case bufferedAmountLow already fired
      const poll = setInterval(() => {
        if (dc.bufferedAmount <= BUFFER_LOW_THRESHOLD || dc.readyState !== 'open') {
          sub.unSubscribe();
          finish();
        }
      }, 25);
    });
  }

  private async closePeerConnection(peerId: string, sendHangup: boolean): Promise<void> {
    const conn = this.connections.get(peerId);
    if (!conn) return;
    conn.aborted = true;
    this.connections.delete(peerId);
    if (sendHangup) {
      this.sendSignaling({
        type: 'rtc_hangup',
        targetId: peerId,
        ...(conn.remoteAuth
          ? { roomId: conn.remoteAuth.roomId, sessionToken: conn.remoteAuth.sessionToken }
          : {}),
      });
    }
    for (const w of conn.openWaiters.splice(0)) {
      w.reject(new Error('Peer connection closed'));
    }
    try {
      conn.dc?.close();
    } catch {
      // ignore
    }
    try {
      await conn.pc.close();
    } catch {
      // ignore
    }
  }

  private getPeerName(peerId: string): string {
    return (
      this.peers.get(peerId)?.name ??
      this.remoteSessionsByPeer.get(peerId)?.peer.name ??
      this.knownPeerNames.get(peerId) ??
      `Peer ${peerId.slice(0, 6)}`
    );
  }

  private handleDataChannelControl(peerId: string, raw: string): void {
    let msg: DataChannelControlMessage;
    try {
      msg = JSON.parse(raw) as DataChannelControlMessage;
    } catch {
      return;
    }

    const peerName = this.getPeerName(peerId);

    switch (msg.kind) {
      case 'text':
      case 'clipboard': {
        this.inboxMessages.push({
          id: msg.id,
          peerId,
          peerName,
          kind: msg.kind,
          content: msg.content,
          receivedAt: Date.now(),
        });
        if (this.inboxMessages.length > MAX_INBOX_ITEMS) {
          this.inboxMessages.shift();
        }
        this.notifyInboxWaiters();
        break;
      }

      case 'link': {
        this.inboxMessages.push({
          id: msg.id,
          peerId,
          peerName,
          kind: 'link',
          content: msg.url,
          url: msg.url,
          hostname: msg.hostname,
          title: msg.title,
          receivedAt: Date.now(),
        });
        if (this.inboxMessages.length > MAX_INBOX_ITEMS) {
          this.inboxMessages.shift();
        }
        this.notifyInboxWaiters();
        break;
      }

      case 'file_offer': {
        const offer: IncomingFileOffer = {
          transferId: msg.transfer_id,
          peerId,
          peerName,
          fileName: msg.file_name,
          fileSize: msg.file_size,
          mimeType: msg.mime_type,
          totalChunks: msg.total_chunks,
          chunkSize: msg.chunk_size,
          relativePath: msg.relative_path,
          receivedAt: Date.now(),
          status: 'offered',
        };
        this.incomingOffers.set(msg.transfer_id, offer);
        this.notifyInboxWaiters();
        break;
      }

      case 'file_accept': {
        const tx = this.outgoingTransfers.get(msg.transfer_id);
        tx?.onAccepted?.(msg.resume_from_chunk ?? 0);
        break;
      }

      case 'file_reject': {
        const tx = this.outgoingTransfers.get(msg.transfer_id);
        tx?.onRejected?.(msg.reason ?? 'Rejected');
        break;
      }

      case 'file_cancel': {
        const out = this.outgoingTransfers.get(msg.transfer_id);
        out?.onCancelled?.(msg.reason ?? 'Cancelled');
        const activeIn = this.activeIncomingTransfers.get(msg.transfer_id);
        if (activeIn) {
          clearTimeout(activeIn.timeoutHandle);
          this.activeIncomingTransfers.delete(msg.transfer_id);
          activeIn.writeStream.destroy();
          activeIn.offer.status = 'cancelled';
          activeIn.reject(new Error(`Sender cancelled transfer: ${msg.reason ?? 'cancelled'}`));
        }
        break;
      }

      case 'file_complete': {
        const activeIn = this.activeIncomingTransfers.get(msg.transfer_id);
        if (!activeIn) break;
        clearTimeout(activeIn.timeoutHandle);
        this.activeIncomingTransfers.delete(msg.transfer_id);

        activeIn.writeStream.end(() => {
          const computedHash = activeIn.hasher.digest('hex');
          const verified = computedHash.toLowerCase() === msg.file_hash.toLowerCase();
          activeIn.offer.sha256 = computedHash;
          activeIn.offer.status = verified ? 'verified' : 'hash_mismatch';

          const conn = this.connections.get(peerId);
          if (conn?.dc && conn.dc.readyState === 'open') {
            const verifyMsg: DataChannelControlMessage = {
              kind: 'file_verified',
              transfer_id: msg.transfer_id,
              transfer_status: verified ? 'verified' : 'hash_mismatch',
              computed_hash: computedHash,
            };
            conn.dc.send(JSON.stringify(verifyMsg));
          }

          activeIn.resolve({
            transferId: msg.transfer_id,
            peerId,
            peerName,
            fileName: activeIn.offer.fileName,
            fileSize: activeIn.receivedBytes,
            savedPath: activeIn.savePath,
            sha256: computedHash,
            verified,
            durationMs: Date.now() - activeIn.startedAt,
          });
        });
        break;
      }

      case 'file_verified': {
        const tx = this.outgoingTransfers.get(msg.transfer_id);
        tx?.onVerified?.(msg.transfer_status === 'verified', msg.computed_hash);
        break;
      }
    }
  }

  private handleDataChannelBinary(_peerId: string, raw: Buffer): void {
    let frame;
    try {
      frame = decodeChunkFrame(raw);
    } catch {
      return;
    }

    const activeIn = this.activeIncomingTransfers.get(frame.transfer_id);
    if (!activeIn) return;

    activeIn.offer.status = 'receiving';
    if (frame.payload.byteLength > 0) {
      activeIn.hasher.update(frame.payload);
      activeIn.writeStream.write(frame.payload);
      activeIn.receivedBytes += frame.payload.byteLength;
    }
    activeIn.receivedChunks += 1;
  }

  private handleSignalingMessage(msg: ServerSignalingMessage): void {
    switch (msg.type) {
      case 'welcome': {
        this.selfInfo = msg.self;
        this.groupHash = msg.groupHash;
        this.iceServers = msg.iceServers;
        this.peers.clear();
        for (const p of msg.peers) {
          this.peers.set(p.id, p);
          this.knownPeerNames.set(p.id, p.name);
        }
        break;
      }

      case 'ice_servers_updated': {
        this.iceServers = msg.iceServers;
        break;
      }

      case 'peer_joined': {
        this.peers.set(msg.peer.id, msg.peer);
        this.knownPeerNames.set(msg.peer.id, msg.peer.name);
        break;
      }

      case 'peer_left': {
        this.peers.delete(msg.peerId);
        break;
      }

      case 'peer_updated': {
        this.peers.set(msg.peer.id, msg.peer);
        this.knownPeerNames.set(msg.peer.id, msg.peer.name);
        break;
      }

      case 'remote_code_created': {
        this.activePairingCode = { code: msg.code, expiresAt: msg.expiresAt };
        const waiters = this.pendingCodeCreateWaiters.splice(0);
        for (const w of waiters) w.resolve(this.activePairingCode);
        break;
      }

      case 'remote_code_cancelled': {
        this.activePairingCode = null;
        break;
      }

      case 'remote_paired': {
        this.activePairingCode = null;
        const { session } = msg;
        this.knownPeerNames.set(session.peer.id, session.peer.name);
        this.remoteSessionsByPeer.set(session.peer.id, session);
        this.remoteSessionsByRoom.set(session.roomId, session);

        const waiters = this.pendingPairWaiters.splice(0);
        for (const w of waiters) w.resolve(session);

        if (session.role === 'initiator') {
          void this.ensureDataChannel(session.peer.id).catch((err) => {
            this.log(`Auto-connect after remote_paired failed: ${String(err)}`);
          });
        }
        break;
      }

      case 'remote_session_ended': {
        const session = this.remoteSessionsByRoom.get(msg.roomId);
        if (session) {
          this.remoteSessionsByRoom.delete(msg.roomId);
          this.remoteSessionsByPeer.delete(session.peer.id);
          void this.closePeerConnection(session.peer.id, false);
        }
        break;
      }

      case 'rtc_offer': {
        void this.handleIncomingOffer(msg);
        break;
      }

      case 'rtc_answer': {
        void this.handleIncomingAnswer(msg);
        break;
      }

      case 'rtc_ice': {
        void this.handleIncomingIce(msg);
        break;
      }

      case 'rtc_hangup': {
        void this.closePeerConnection(msg.fromId, false);
        break;
      }

      case 'error': {
        this.log(`Signaling error [${msg.code}]: ${msg.message}`);
        const codeWaiters = this.pendingCodeCreateWaiters.splice(0);
        for (const w of codeWaiters) w.reject(new Error(`${msg.code}: ${msg.message}`));
        const pairWaiters = this.pendingPairWaiters.splice(0);
        for (const w of pairWaiters) w.reject(new Error(`${msg.code}: ${msg.message}`));
        break;
      }
    }
  }

  private async handleIncomingOffer(msg: {
    fromId: string;
    sdp: string;
    roomId?: string;
  }): Promise<void> {
    const remoteSession = this.remoteSessionsByPeer.get(msg.fromId);
    const remoteAuth =
      msg.roomId && remoteSession
        ? { roomId: remoteSession.roomId, sessionToken: remoteSession.sessionToken }
        : undefined;

    const existing = this.connections.get(msg.fromId);
    if (existing && !existing.aborted) {
      const collision = existing.makingOffer || existing.pc.signalingState !== 'stable';
      const isPolite = (this.selfInfo?.id ?? '') < msg.fromId;
      if (collision && !isPolite) {
        return;
      }
      await this.closePeerConnection(msg.fromId, false);
    }

    const conn = this.createPeerConnection(msg.fromId, remoteAuth);
    try {
      await conn.pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      if (conn.aborted) return;
      conn.remoteDescriptionSet = true;
      await this.flushPendingCandidates(conn);

      const answer = await conn.pc.createAnswer();
      if (conn.aborted) return;
      await conn.pc.setLocalDescription(answer);
      const localSdp = conn.pc.localDescription?.sdp ?? answer.sdp;
      this.sendSignaling({
        type: 'rtc_answer',
        targetId: msg.fromId,
        sdp: localSdp,
        ...(remoteAuth ? { roomId: remoteAuth.roomId, sessionToken: remoteAuth.sessionToken } : {}),
      });
    } catch (err) {
      this.log(`Failed to handle rtc_offer: ${String(err)}`);
    }
  }

  private async handleIncomingAnswer(msg: { fromId: string; sdp: string }): Promise<void> {
    const conn = this.connections.get(msg.fromId);
    if (!conn || conn.aborted || conn.pc.signalingState !== 'have-local-offer') return;
    try {
      await conn.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      if (conn.aborted) return;
      conn.remoteDescriptionSet = true;
      await this.flushPendingCandidates(conn);
    } catch (err) {
      this.log(`Failed to handle rtc_answer: ${String(err)}`);
    }
  }

  private async handleIncomingIce(msg: {
    fromId: string;
    candidate: RTCIceCandidateInitLike;
  }): Promise<void> {
    const conn = this.connections.get(msg.fromId);
    if (!conn || conn.aborted) return;
    if (!conn.remoteDescriptionSet) {
      conn.pendingCandidates.push(msg.candidate);
      return;
    }
    try {
      await conn.pc.addIceCandidate({
        candidate: msg.candidate.candidate ?? '',
        sdpMid: msg.candidate.sdpMid ?? undefined,
        sdpMLineIndex: msg.candidate.sdpMLineIndex ?? undefined,
      });
    } catch {
      // Ignore late/stale ICE candidates
    }
  }

  private async flushPendingCandidates(conn: ActivePeerConn): Promise<void> {
    const queued = conn.pendingCandidates.splice(0);
    for (const c of queued) {
      try {
        await conn.pc.addIceCandidate({
          candidate: c.candidate ?? '',
          sdpMid: c.sdpMid ?? undefined,
          sdpMLineIndex: c.sdpMLineIndex ?? undefined,
        });
      } catch {
        // ignore
      }
    }
  }

  private sendSignaling(msg: ClientSignalingMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(msg));
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.pingTimer = setInterval(() => {
      this.sendSignaling({ type: 'ping', ts: Date.now() });
    }, 25_000);
    this.pingTimer.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.manualClose) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.ensureConnected().catch(() => {
        this.scheduleReconnect();
      });
    }, 3_000);
    this.reconnectTimer.unref?.();
  }
}
