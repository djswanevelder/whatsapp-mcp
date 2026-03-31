# WhatsApp MCP Server

WhatsApp MCP server for Claude Code with proper contact resolution, unread tracking, and persistent auth.

## Features

- **Contact name resolution** — push names, address book names, phone numbers (not raw LIDs)
- **LID-to-JID mapping** — resolves WhatsApp's new opaque identifiers to phone numbers
- **Unread message tracking** — filter chats by unread count
- **Group message support** — syncs both DMs and group chats
- **Persistent auth** — scan QR once, stays logged in across restarts
- **Sender names in messages** — shows who sent what in group chats
- **Full-text search** — search messages across all chats or within a specific chat

## Requirements

- Node.js v23.10.0+
- WhatsApp account on a phone

## Setup

```bash
npm install
```

### Claude Code MCP config

Add to `~/.claude/.mcp.json`:

```json
{
  "mcpServers": {
    "whatsapp": {
      "type": "stdio",
      "command": "node",
      "args": ["/path/to/whatsapp-mcp/src/main.ts"]
    }
  }
}
```

Or via CLI:

```bash
claude mcp add --transport stdio -s user whatsapp -- node /path/to/whatsapp-mcp/src/main.ts
```

### First-time auth

On first launch, a QR code opens in your browser. Scan it with WhatsApp (Settings → Linked Devices). Credentials persist in `auth_info/`.

## Available Tools

| Tool | Description |
|------|-------------|
| `list_chats` | List chats with unread counts, sorted by activity or name. `unread_only=true` to filter. |
| `list_messages` | Message history for a chat with pagination |
| `search_messages` | Full-text search across all or specific chats |
| `search_contacts` | Find contacts by name or phone number |
| `get_chat` | Get details for a specific chat |
| `get_message_context` | Messages before/after a specific message |
| `send_message` | Send text to individual or group |
| `mark_read` | Mark a chat as read |

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `WHATSAPP_MCP_DATA_DIR` | repo root | Directory for auth, database, and logs |
| `LOG_LEVEL` | `info` | Pino log level |
