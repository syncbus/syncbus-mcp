export type DeviceType = 'desktop' | 'mobile' | 'tablet' | 'unknown';

export type ConnectionPathType =
  | 'nearby'
  | 'connecting'
  | 'lan_connected'
  | 'remote_p2p'
  | 'relayed'
  | 'offline';

export interface PeerInfo {
  id: string;
  clientKey?: string;
  name: string;
  deviceType: DeviceType;
  browser: string;
  os: string;
  connectedAt: number;
}

export interface IceServerConfig {
  urls: string | string[];
  username?: string;
  credential?: string;
}

export interface RTCIceCandidateInitLike {
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}

export interface RemoteSessionInfo {
  roomId: string;
  sessionToken: string;
  peer: PeerInfo;
  role: 'initiator' | 'responder';
  expiresAt: number;
}

export type ClientSignalingMessage =
  | {
      type: 'hello';
      clientKey?: string;
      name: string;
      deviceType: DeviceType;
      browser: string;
      os: string;
      visible?: boolean;
    }
  | { type: 'set_visibility'; visible: boolean }
  | { type: 'update_name'; name: string }
  | { type: 'remote_create_code' }
  | { type: 'remote_cancel_code' }
  | { type: 'remote_join_code'; code: string }
  | { type: 'remote_leave'; roomId: string; sessionToken: string }
  | { type: 'remote_resume'; roomId: string; sessionToken: string }
  | {
      type: 'rtc_offer';
      targetId: string;
      sdp: string;
      allowTurn?: boolean;
      roomId?: string;
      sessionToken?: string;
    }
  | {
      type: 'rtc_answer';
      targetId: string;
      sdp: string;
      roomId?: string;
      sessionToken?: string;
    }
  | {
      type: 'rtc_ice';
      targetId: string;
      candidate: RTCIceCandidateInitLike;
      roomId?: string;
      sessionToken?: string;
    }
  | {
      type: 'rtc_hangup';
      targetId: string;
      roomId?: string;
      sessionToken?: string;
    }
  | { type: 'refresh_ice_servers' }
  | { type: 'ping'; ts: number };

export type ServerSignalingMessage =
  | {
      type: 'welcome';
      self: PeerInfo;
      peers: PeerInfo[];
      iceServers: IceServerConfig[];
      iceExpiresAt?: number;
      groupHash: string;
    }
  | {
      type: 'ice_servers_updated';
      iceServers: IceServerConfig[];
      iceExpiresAt?: number;
    }
  | { type: 'peer_joined'; peer: PeerInfo }
  | { type: 'peer_left'; peerId: string }
  | { type: 'peer_updated'; peer: PeerInfo }
  | { type: 'remote_code_created'; code: string; expiresAt: number }
  | { type: 'remote_code_cancelled' }
  | { type: 'remote_paired'; session: RemoteSessionInfo }
  | { type: 'remote_session_ended'; roomId: string; reason: string }
  | {
      type: 'rtc_offer';
      fromId: string;
      sdp: string;
      allowTurn?: boolean;
      roomId?: string;
    }
  | { type: 'rtc_answer'; fromId: string; sdp: string; roomId?: string }
  | {
      type: 'rtc_ice';
      fromId: string;
      candidate: RTCIceCandidateInitLike;
      roomId?: string;
    }
  | { type: 'rtc_hangup'; fromId: string; roomId?: string }
  | { type: 'pong'; ts: number; serverTs: number }
  | { type: 'error'; code: string; message: string; retryable?: boolean };

export type TransferStatus =
  | 'offered'
  | 'accepted'
  | 'rejected'
  | 'transferring'
  | 'completed'
  | 'verified'
  | 'hash_mismatch'
  | 'cancelled'
  | 'failed';

export type DataChannelControlMessage =
  | { kind: 'text'; id: string; content: string; sentAt: number }
  | {
      kind: 'link';
      id: string;
      url: string;
      hostname: string;
      title?: string;
      sentAt: number;
    }
  | { kind: 'clipboard'; id: string; content: string; sentAt: number }
  | {
      kind: 'file_offer';
      transfer_id: string;
      file_name: string;
      file_size: number;
      mime_type: string;
      total_chunks: number;
      chunk_size: number;
      resume_key?: string;
      relative_path?: string;
      folder_id?: string;
      folder_name?: string;
      folder_total_files?: number;
      folder_total_size?: number;
      transfer_status: 'offered';
    }
  | {
      kind: 'file_accept';
      transfer_id: string;
      resume_from_chunk?: number;
      transfer_status: 'accepted';
    }
  | {
      kind: 'file_reject';
      transfer_id: string;
      transfer_status: 'rejected';
      reason?: string;
    }
  | {
      kind: 'file_complete';
      transfer_id: string;
      file_hash: string;
      total_chunks: number;
      transfer_status: 'completed';
    }
  | {
      kind: 'file_verified';
      transfer_id: string;
      transfer_status: 'verified' | 'hash_mismatch';
      computed_hash: string;
    }
  | {
      kind: 'file_cancel';
      transfer_id: string;
      transfer_status: 'cancelled';
      reason?: string;
    };

export interface DecodedChunkFrame {
  transfer_id: string;
  chunk_index: number;
  total_chunks: number;
  payload: Uint8Array;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeChunkFrame(
  transferId: string,
  chunkIndex: number,
  totalChunks: number,
  payload: Uint8Array
): Uint8Array {
  const idBytes = textEncoder.encode(transferId);
  if (idBytes.length === 0 || idBytes.length > 255) {
    throw new Error(`Invalid transfer_id byte length: ${idBytes.length}`);
  }
  const frame = new Uint8Array(1 + idBytes.length + 8 + payload.byteLength);
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  frame[0] = idBytes.length;
  frame.set(idBytes, 1);
  view.setUint32(1 + idBytes.length, chunkIndex, false);
  view.setUint32(1 + idBytes.length + 4, totalChunks, false);
  frame.set(payload, 1 + idBytes.length + 8);
  return frame;
}

export function decodeChunkFrame(buffer: ArrayBuffer | Uint8Array): DecodedChunkFrame {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 10) {
    throw new Error('Chunk frame too short');
  }
  const idLen = bytes[0]!;
  if (idLen === 0 || bytes.byteLength < 1 + idLen + 8) {
    throw new Error('Malformed chunk frame header');
  }
  const transfer_id = textDecoder.decode(bytes.subarray(1, 1 + idLen));
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunk_index = view.getUint32(1 + idLen, false);
  const total_chunks = view.getUint32(1 + idLen + 4, false);
  const payload = bytes.subarray(1 + idLen + 8);
  return { transfer_id, chunk_index, total_chunks, payload };
}

export function formatPairingCode(raw: string): string {
  const codeParamMatch = /[?&]code=([A-Za-z0-9-]+)/i.exec(raw);
  const source = codeParamMatch ? codeParamMatch[1]! : raw;
  const cleaned = source.replace(/[^A-Za-z0-9]/g, '').toUpperCase().slice(0, 8);
  if (cleaned.length > 4) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
}

export function sanitizeFileName(raw: string): string {
  const base = raw.replace(/\\/g, '/').split('/').pop()?.trim() ?? '';
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/^\.+$/, '');
  return cleaned.length > 0 ? cleaned : 'syncbus-file';
}

export function parseSafeHttpUrl(raw: string): { url: string; hostname: string } | null {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    return { url: parsed.toString(), hostname: parsed.hostname };
  } catch {
    return null;
  }
}

export function guessMimeType(fileName: string): string {
  const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
  const map: Record<string, string> = {
    txt: 'text/plain',
    md: 'text/markdown',
    json: 'application/json',
    csv: 'text/csv',
    html: 'text/html',
    css: 'text/css',
    js: 'application/javascript',
    ts: 'text/typescript',
    pdf: 'application/pdf',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    gif: 'image/gif',
    webp: 'image/webp',
    svg: 'image/svg+xml',
    mp4: 'video/mp4',
    webm: 'video/webm',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    zip: 'application/zip',
    tar: 'application/x-tar',
    gz: 'application/gzip',
    apk: 'application/vnd.android.package-archive',
    ipa: 'application/octet-stream',
  };
  return map[ext] ?? 'application/octet-stream';
}
