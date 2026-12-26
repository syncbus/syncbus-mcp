import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { SyncBusNodeClient, type SyncBusClientOptions } from './client.js';
import { renderQrUnicode } from './qr.js';

export const MCP_SERVER_NAME = 'syncbus-mcp';
export const MCP_SERVER_VERSION = '0.1.0';

function textResult(text: string, isError = false) {
  return {
    content: [{ type: 'text' as const, text }],
    ...(isError ? { isError: true } : {}),
  };
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function createSyncBusMcpServer(options: SyncBusClientOptions = {}): {
  server: McpServer;
  client: SyncBusNodeClient;
} {
  const client = new SyncBusNodeClient(options);

  const server = new McpServer({
    name: MCP_SERVER_NAME,
    version: MCP_SERVER_VERSION,
  });

  server.tool(
    'syncbus_status',
    'Get current SyncBus connection status, device identity, nearby peer count, active remote pairing session, and pending inbox items.',
    {},
    async () => {
      try {
        await client.ensureConnected();
        const status = client.getStatus();
        return textResult(JSON.stringify(status, null, 2));
      } catch (err) {
        return textResult(`Failed to connect to SyncBus: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  server.tool(
    'syncbus_list_peers',
    'List all available SyncBus devices (nearby devices on the same network and remotely paired devices). Open https://syncbus.net on your phone or browser to appear here automatically.',
    {},
    async () => {
      try {
        await client.ensureConnected();
        const peers = client.listPeers();
        if (peers.length === 0) {
          return textResult(
            `No peers currently visible.\n\nTo connect a phone or another computer:\n1. Same network: open ${client.webBaseUrl} on the other device.\n2. Different network: call syncbus_create_pairing_code to generate a one-time pairing code & QR code.`
          );
        }
        return textResult(JSON.stringify({ count: peers.length, peers }, null, 2));
      } catch (err) {
        return textResult(`Error listing peers: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  server.tool(
    'syncbus_create_pairing_code',
    'Generate a one-time 8-character SyncBus Remote Mode pairing code, direct URL (https://syncbus.net/?code=XXXX-XXXX), and scannable QR code to connect a phone or browser on any network.',
    {
      waitForPairSeconds: z
        .number()
        .int()
        .min(0)
        .max(120)
        .optional()
        .describe('Optional: wait up to N seconds for the remote device to scan/enter the code before returning (default 0: return immediately).'),
      includeQr: z
        .boolean()
        .optional()
        .describe('Include a compact Unicode QR code in the response (default true).'),
    },
    async ({ waitForPairSeconds = 0, includeQr = true }) => {
      try {
        const created = await client.createPairingCode();
        const expiresInSec = Math.max(0, Math.round((created.expiresAt - Date.now()) / 1000));

        if (waitForPairSeconds > 0) {
          const session = await client.waitForRemotePair(waitForPairSeconds * 1000);
          return textResult(
            `Paired successfully with "${session.peer.name}" (${session.peer.os} / ${session.peer.browser}).\n` +
              `Peer ID: ${session.peer.id}\n` +
              `Room ID: ${session.roomId}`
          );
        }

        const lines = [
          `Pairing code: ${created.formattedCode} (expires in ~${expiresInSec}s)`,
          `Open on your phone/browser: ${created.pairingUrl}`,
          `Or go to ${client.webBaseUrl}/remote and enter ${created.formattedCode}.`,
        ];

        if (includeQr) {
          try {
            const qr = renderQrUnicode(created.pairingUrl);
            lines.push('', '```', qr, '```');
          } catch {
            // Skip QR if URL exceeds version 6 byte capacity
          }
        }

        return textResult(lines.join('\n'));
      } catch (err) {
        return textResult(`Failed to create pairing code: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  server.tool(
    'syncbus_join_pairing_code',
    'Join a SyncBus Remote Mode pairing code (e.g. ABCD-EFGH) or pairing URL displayed on another device.',
    {
      code: z
        .string()
        .min(4)
        .describe('8-character pairing code (e.g. ABCD-EFGH) or full https://syncbus.net/?code=... URL.'),
    },
    async ({ code }) => {
      try {
        const session = await client.joinPairingCode(code);
        return textResult(
          `Paired with "${session.peer.name}" (${session.peer.os} / ${session.peer.browser}).\n` +
            `Peer ID: ${session.peer.id}\n` +
            `DataChannel open: ${client.isDataChannelOpen(session.peer.id)}`
        );
      } catch (err) {
        return textResult(`Failed to join pairing code: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  server.tool(
    'syncbus_send_text',
    'Send text, a URL link, or clipboard content to a connected SyncBus device over an end-to-end encrypted WebRTC DataChannel.',
    {
      content: z.string().min(1).describe('Text, clipboard content, or http(s) URL to send.'),
      kind: z
        .enum(['text', 'clipboard', 'link'])
        .optional()
        .describe('Message type: "text" (default), "clipboard", or "link".'),
      title: z
        .string()
        .optional()
        .describe('Optional display title when kind is "link".'),
      peer: z
        .string()
        .optional()
        .describe('Target peer ID, ID prefix, or device name. Optional when only one peer is available.'),
    },
    async ({ content, kind = 'text', title, peer }) => {
      try {
        const result = await client.sendText(peer, content, kind, title);
        return textResult(
          `Sent ${result.kind} to "${result.peerName}" (${result.peerId.slice(0, 8)}). Message ID: ${result.id}`
        );
      } catch (err) {
        return textResult(`Failed to send ${kind}: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  server.tool(
    'syncbus_send_file',
    'Send a local file to a SyncBus device over an end-to-end encrypted WebRTC DataChannel with SHA-256 integrity verification. The receiver must accept the file offer on their device.',
    {
      filePath: z.string().min(1).describe('Absolute or relative path to the local file to send.'),
      peer: z
        .string()
        .optional()
        .describe('Target peer ID, ID prefix, or device name. Optional when only one peer is available.'),
      acceptTimeoutSeconds: z
        .number()
        .int()
        .min(5)
        .max(300)
        .optional()
        .describe('Seconds to wait for the receiver to click Accept (default 90).'),
    },
    async ({ filePath, peer, acceptTimeoutSeconds = 90 }) => {
      try {
        const result = await client.sendFile(peer, filePath, {
          acceptTimeoutMs: acceptTimeoutSeconds * 1000,
        });
        return textResult(
          `Delivered "${result.fileName}" (${formatBytes(result.fileSize)}) to "${result.peerName}" in ${(result.durationMs / 1000).toFixed(2)}s.\n` +
            `SHA-256: ${result.sha256}\n` +
            `Integrity verified: ${result.verified}`
        );
      } catch (err) {
        return textResult(`Failed to send file: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  server.tool(
    'syncbus_inbox',
    'Read text, links, clipboard items, and pending incoming file offers received from other SyncBus devices. Optionally wait for new incoming items.',
    {
      waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(60)
        .optional()
        .describe('Optional: wait up to N seconds for a new message or file offer if nothing is pending yet (default 0).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe('Maximum number of recent text/link/clipboard messages to return (default 20).'),
    },
    async ({ waitSeconds = 0, limit = 20 }) => {
      try {
        await client.ensureConnected();
        if (waitSeconds > 0) {
          const beforeCount = client.getInboxMessages(200).length + client.getFileOffers().length;
          await client.waitForInboxActivity(waitSeconds * 1000);
          void beforeCount;
        }
        const messages = client.getInboxMessages(limit);
        const fileOffers = client.getFileOffers();
        return textResult(
          JSON.stringify(
            {
              messagesCount: messages.length,
              messages,
              fileOffersCount: fileOffers.length,
              fileOffers,
            },
            null,
            2
          )
        );
      } catch (err) {
        return textResult(`Failed to read inbox: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  server.tool(
    'syncbus_accept_file',
    'Accept a pending incoming file offer from another SyncBus device, stream it over WebRTC, verify its SHA-256 hash, and save it to disk.',
    {
      transferId: z.string().min(1).describe('The transferId from syncbus_inbox fileOffers.'),
      savePath: z
        .string()
        .optional()
        .describe('Optional target file path or directory. Defaults to SYNCBUS_DOWNLOAD_DIR (~/Downloads/SyncBus).'),
    },
    async ({ transferId, savePath }) => {
      try {
        const res = await client.acceptFile(transferId, savePath);
        return textResult(
          `Received "${res.fileName}" (${formatBytes(res.fileSize)}) from "${res.peerName}" in ${(res.durationMs / 1000).toFixed(2)}s.\n` +
            `Saved to: ${res.savedPath}\n` +
            `SHA-256: ${res.sha256}\n` +
            `Integrity verified: ${res.verified}`
        );
      } catch (err) {
        return textResult(`Failed to receive file: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  server.tool(
    'syncbus_reject_file',
    'Reject a pending incoming file offer.',
    {
      transferId: z.string().min(1).describe('The transferId from syncbus_inbox fileOffers.'),
      reason: z.string().optional().describe('Optional rejection reason.'),
    },
    async ({ transferId, reason }) => {
      try {
        client.rejectFile(transferId, reason);
        return textResult(`Rejected file offer ${transferId}.`);
      } catch (err) {
        return textResult(`Failed to reject file offer: ${err instanceof Error ? err.message : String(err)}`, true);
      }
    }
  );

  return { server, client };
}
