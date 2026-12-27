# SyncBus MCP Server (`syncbus-mcp`)

> **Bridge AI agents (Claude Desktop, Cursor, Windsurf, Cline, VS Code) directly to your phone, tablet, or any browser — zero accounts, zero cloud storage, end-to-end encrypted WebRTC P2P.**

Powered by **[SyncBus (syncbus.net)](https://syncbus.net)** — the browser-based cross-device file, text, link, and clipboard transfer platform.

[![Website](https://img.shields.io/badge/Website-syncbus.net-10b981?style=flat-square)](https://syncbus.net)
[![MCP Docs](https://img.shields.io/badge/MCP%20Guide-syncbus.net%2Fmcp-0ea5e9?style=flat-square)](https://syncbus.net/mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-slate?style=flat-square)](https://syncbus.net/terms)

---

## Why SyncBus MCP?

- **Send build outputs & files straight to your phone**: *"Send `./dist/app-release.apk` or this generated PDF to my iPhone."*
- **Pull photos & screenshots from your phone into your AI coding session**: Open **[syncbus.net](https://syncbus.net)** in your phone browser, send a photo or bug screenshot, and let your AI agent receive it directly into your workspace.
- **Instant cross-device clipboard & links**: Push commands, preview URLs, or text snippets between your AI agent and any browser.
- **No app install, no login, no cloud middleman**: All payloads travel directly over DTLS-encrypted `RTCDataChannel` with SHA-256 integrity verification. Signaling only coordinates discovery and WebRTC handshakes.

---

## Quick Start

### Claude Desktop / Cursor / Windsurf / Cline

Add `syncbus-mcp` to your MCP client configuration (`claude_desktop_config.json`, `.cursor/mcp.json`, or `mcp_config.json`):

```json
{
  "mcpServers": {
    "syncbus": {
      "command": "npx",
      "args": ["-y", "syncbus-mcp"]
    }
  }
}
```

### VS Code (`.vscode/mcp.json`)

```json
{
  "servers": {
    "syncbus": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "syncbus-mcp"]
    }
  }
}
```

### Optional Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `SYNCBUS_DEVICE_NAME` | `AI Agent (<hostname>)` | Display name shown on other devices |
| `SYNCBUS_DOWNLOAD_DIR` | `~/Downloads/SyncBus` | Default directory for accepted incoming files |
| `SYNCBUS_SIGNALING_URL` | `wss://ws.syncbus.net` | Signaling WebSocket endpoint (supports self-hosted SyncBus) |
| `SYNCBUS_WEB_URL` | `https://syncbus.net` | Base web URL used for pairing links and QR codes |
| `SYNCBUS_DEBUG` | `0` | Set to `1` to print debug logs to `stderr` |

---

## Available Tools

| Tool | Description |
| :--- | :--- |
| `syncbus_status` | Show signaling status, device identity, nearby peer count, active pairing code, and inbox counters |
| `syncbus_list_peers` | List visible devices on the same network (`https://syncbus.net`) and remotely paired devices |
| `syncbus_create_pairing_code` | Generate an 8-character one-time pairing code, clickable `https://syncbus.net/?code=XXXX-XXXX` URL, and scannable Unicode QR code |
| `syncbus_join_pairing_code` | Join a pairing code displayed on another device (`https://syncbus.net/remote`) |
| `syncbus_send_text` | Send plain text, a safe `http(s)` link, or a clipboard snippet to a connected peer |
| `syncbus_send_file` | Send a local file over E2EE WebRTC with explicit receiver confirmation and SHA-256 verification |
| `syncbus_inbox` | Read incoming text/links/clipboard messages and pending file offers (supports waiting for new arrivals) |
| `syncbus_accept_file` | Accept a pending incoming file offer, stream it to disk, and verify its SHA-256 digest |
| `syncbus_reject_file` | Decline a pending incoming file offer |

---

## Example Prompts

- *"Generate a SyncBus pairing QR code so I can connect my phone."*
- *"List nearby SyncBus devices and send `./report.pdf` to my iPhone."*
- *"Push `https://preview.example.com` as a link to my tablet."*
- *"Check my SyncBus inbox and save the screenshot I just sent from my phone into `./tmp/`."*

---

## Security & Privacy

- **End-to-end encrypted data plane**: Files, text, links, and clipboard contents flow directly peer-to-peer over WebRTC DTLS (`RTCDataChannel`) — never stored on SyncBus servers.
- **Explicit receiver consent**: Incoming file offers are never written to disk automatically; you (or your agent calling `syncbus_accept_file`) must explicitly accept each transfer.
- **SHA-256 verification**: Every file transfer is verified end-to-end with SHA-256.

Learn more at **[syncbus.net/how-it-works](https://syncbus.net/how-it-works)** and **[syncbus.net/privacy](https://syncbus.net/privacy)**.

---

## Listed on Glama

[![syncbus/syncbus-mcp MCP server](https://glama.ai/mcp/servers/syncbus/syncbus-mcp/badges/score.svg)](https://glama.ai/mcp/servers/syncbus/syncbus-mcp)

This server is listed on [Glama](https://glama.ai/mcp/servers/syncbus/syncbus-mcp).

[![Listed on mcpservers.org](https://mcpservers.org/badge.svg)](https://mcpservers.org/servers/syncbus/syncbus-mcp)
