import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { jidNormalizedUser } from "@whiskeysockets/baileys";
import type P from "pino";

import {
  type Message as DatabaseMessage,
  type Chat as DatabaseChat,
  getMessages,
  getChats,
  getChat,
  getMessagesAround,
  searchContacts,
  searchMessages,
  resolveContactName,
  markChatRead,
} from "./database.ts";

import { sendWhatsAppMessage, getCurrentSocket } from "./whatsapp.ts";

function formatMessageForOutput(message: DatabaseMessage) {
  const senderDisplay = message.is_from_me
    ? "Me"
    : message.sender_name
      ?? (message.sender ? message.sender.split("@")[0] : "Unknown");

  return {
    id: message.id,
    chat_jid: message.chat_jid,
    chat_name: message.chat_name ?? "Unknown Chat",
    sender_jid: message.sender ?? null,
    sender_name: senderDisplay,
    content: message.content,
    timestamp: message.timestamp.toISOString(),
    is_from_me: message.is_from_me,
  };
}

function formatChatForOutput(chat: DatabaseChat) {
  const lastSenderDisplay = chat.last_is_from_me
    ? "Me"
    : chat.last_sender
      ? resolveContactName(chat.last_sender) ?? chat.last_sender.split("@")[0]
      : null;

  return {
    jid: chat.jid,
    name: chat.name ?? chat.jid.split("@")[0] ?? "Unknown Chat",
    is_group: chat.is_group ?? chat.jid.endsWith("@g.us"),
    unread_count: chat.unread_count ?? 0,
    last_message_time: chat.last_message_time?.toISOString() ?? null,
    last_message_preview: chat.last_message ?? null,
    last_sender_name: lastSenderDisplay,
    last_is_from_me: chat.last_is_from_me ?? null,
  };
}

export async function startMcpServer(
  mcpLogger: P.Logger,
  waLogger: P.Logger,
): Promise<void> {
  mcpLogger.info("Initializing MCP server...");

  const server = new McpServer({
    name: "whatsapp-mcp",
    version: "1.0.0",
    capabilities: { tools: {}, resources: {} },
  });

  // Search contacts
  server.tool(
    "search_contacts",
    { query: z.string().min(1).describe("Search term for contact name or phone number") },
    async ({ query }) => {
      mcpLogger.info(`search_contacts: "${query}"`);
      try {
        const contacts = searchContacts(query, 20);
        return {
          content: [{ type: "text", text: JSON.stringify(contacts, null, 2) }],
        };
      } catch (error: any) {
        return { isError: true, content: [{ type: "text", text: `Error: ${error.message}` }] };
      }
    },
  );

  // List messages in a chat
  server.tool(
    "list_messages",
    {
      chat_jid: z.string().describe("Chat JID (e.g. '27821234567@s.whatsapp.net' or 'group@g.us')"),
      limit: z.number().int().positive().optional().default(20).describe("Messages per page (default 20)"),
      page: z.number().int().nonnegative().optional().default(0).describe("Page number, 0-indexed"),
    },
    async ({ chat_jid, limit, page }) => {
      mcpLogger.info(`list_messages: chat=${chat_jid}, limit=${limit}, page=${page}`);
      try {
        const messages = getMessages(chat_jid, limit, page);
        if (!messages.length) {
          const label = page === 0 ? "No messages found" : `No more messages on page ${page}`;
          return { content: [{ type: "text", text: `${label} for chat ${chat_jid}.` }] };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(messages.map(formatMessageForOutput), null, 2) }],
        };
      } catch (error: any) {
        return { isError: true, content: [{ type: "text", text: `Error: ${error.message}` }] };
      }
    },
  );

  // List chats (with unread-only filter)
  server.tool(
    "list_chats",
    {
      limit: z.number().int().positive().optional().default(20).describe("Chats per page (default 20)"),
      page: z.number().int().nonnegative().optional().default(0).describe("Page number, 0-indexed"),
      sort_by: z.enum(["last_active", "name"]).optional().default("last_active").describe("Sort order"),
      query: z.string().optional().describe("Filter by chat name or JID"),
      include_last_message: z.boolean().optional().default(true).describe("Include last message preview"),
      unread_only: z.boolean().optional().default(false).describe("Only show chats with unread messages"),
    },
    async ({ limit, page, sort_by, query, include_last_message, unread_only }) => {
      mcpLogger.info(`list_chats: limit=${limit}, page=${page}, sort=${sort_by}, unread_only=${unread_only}`);
      try {
        const chats = getChats(limit, page, sort_by, query ?? null, include_last_message, unread_only);
        if (!chats.length) {
          const label = page === 0 ? "No chats found" : `No more chats on page ${page}`;
          return { content: [{ type: "text", text: `${label}${query ? ` matching "${query}"` : ""}.` }] };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(chats.map(formatChatForOutput), null, 2) }],
        };
      } catch (error: any) {
        return { isError: true, content: [{ type: "text", text: `Error: ${error.message}` }] };
      }
    },
  );

  // Get a single chat
  server.tool(
    "get_chat",
    {
      chat_jid: z.string().describe("Chat JID"),
      include_last_message: z.boolean().optional().default(true).describe("Include last message details"),
    },
    async ({ chat_jid, include_last_message }) => {
      mcpLogger.info(`get_chat: ${chat_jid}`);
      try {
        const chat = getChat(chat_jid, include_last_message);
        if (!chat) {
          return { isError: true, content: [{ type: "text", text: `Chat ${chat_jid} not found.` }] };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(formatChatForOutput(chat), null, 2) }],
        };
      } catch (error: any) {
        return { isError: true, content: [{ type: "text", text: `Error: ${error.message}` }] };
      }
    },
  );

  // Get message context (messages around a specific message)
  server.tool(
    "get_message_context",
    {
      message_id: z.string().describe("Message ID to get context around"),
      before: z.number().int().nonnegative().optional().default(5).describe("Messages before (default 5)"),
      after: z.number().int().nonnegative().optional().default(5).describe("Messages after (default 5)"),
    },
    async ({ message_id, before, after }) => {
      mcpLogger.info(`get_message_context: ${message_id}`);
      try {
        const context = getMessagesAround(message_id, before, after);
        if (!context.target) {
          return { isError: true, content: [{ type: "text", text: `Message ${message_id} not found.` }] };
        }
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              target: formatMessageForOutput(context.target),
              before: context.before.map(formatMessageForOutput),
              after: context.after.map(formatMessageForOutput),
            }, null, 2),
          }],
        };
      } catch (error: any) {
        return { isError: true, content: [{ type: "text", text: `Error: ${error.message}` }] };
      }
    },
  );

  // Search messages across all chats or within a specific chat
  server.tool(
    "search_messages",
    {
      query: z.string().min(1).describe("Text to search for in messages"),
      chat_jid: z.string().optional().describe("Optional: search within a specific chat only"),
      limit: z.number().int().positive().optional().default(10).describe("Results per page (default 10)"),
      page: z.number().int().nonnegative().optional().default(0).describe("Page number, 0-indexed"),
    },
    async ({ query, chat_jid, limit, page }) => {
      const scope = chat_jid ? `chat ${chat_jid}` : "all chats";
      mcpLogger.info(`search_messages: "${query}" in ${scope}`);
      try {
        const messages = searchMessages(query, chat_jid, limit, page);
        if (!messages.length) {
          const label = page === 0 ? "No messages found" : `No more results on page ${page}`;
          return { content: [{ type: "text", text: `${label} for "${query}" in ${scope}.` }] };
        }
        return {
          content: [{ type: "text", text: JSON.stringify(messages.map(formatMessageForOutput), null, 2) }],
        };
      } catch (error: any) {
        return { isError: true, content: [{ type: "text", text: `Error: ${error.message}` }] };
      }
    },
  );

  // Send a message
  server.tool(
    "send_message",
    {
      recipient: z.string().describe("Recipient JID (e.g. '27821234567@s.whatsapp.net' or 'group@g.us')"),
      message: z.string().min(1).describe("Text message to send"),
    },
    async ({ recipient, message }) => {
      mcpLogger.info(`send_message: to ${recipient}`);
      const socket = getCurrentSocket();
      if (!socket) {
        return { isError: true, content: [{ type: "text", text: "WhatsApp not connected." }] };
      }

      let normalizedRecipient: string;
      try {
        normalizedRecipient = jidNormalizedUser(recipient);
        if (!normalizedRecipient.includes("@")) {
          throw new Error('JID must contain "@"');
        }
      } catch (error: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Invalid recipient: "${recipient}". Use format: number@s.whatsapp.net or group@g.us` }],
        };
      }

      try {
        const result = await sendWhatsAppMessage(waLogger, socket, normalizedRecipient, message);
        if (result?.key?.id) {
          return {
            content: [{ type: "text", text: `Message sent to ${normalizedRecipient} (ID: ${result.key.id}).` }],
          };
        }
        return { isError: true, content: [{ type: "text", text: `Failed to send to ${normalizedRecipient}.` }] };
      } catch (error: any) {
        return { isError: true, content: [{ type: "text", text: `Error: ${error.message}` }] };
      }
    },
  );

  // Mark chat as read
  server.tool(
    "mark_read",
    {
      chat_jid: z.string().describe("Chat JID to mark as read"),
    },
    async ({ chat_jid }) => {
      mcpLogger.info(`mark_read: ${chat_jid}`);
      try {
        markChatRead(chat_jid);
        return { content: [{ type: "text", text: `Marked ${chat_jid} as read.` }] };
      } catch (error: any) {
        return { isError: true, content: [{ type: "text", text: `Error: ${error.message}` }] };
      }
    },
  );

  // Request history sync from WhatsApp
  server.tool(
    "sync_history",
    {},
    async () => {
      mcpLogger.info("sync_history: requesting resync");
      const socket = getCurrentSocket();
      if (!socket) {
        return { isError: true, content: [{ type: "text", text: "WhatsApp not connected." }] };
      }

      const results: string[] = [];

      try {
        await socket.resyncAppState(
          ["critical_unblock_low", "regular_high", "regular_low", "critical_block", "regular"],
          true,
        );
        results.push("App state resync requested (contacts, chats, settings).");
      } catch (error: any) {
        results.push(`App state resync failed: ${error.message}`);
      }

      try {
        await socket.cleanDirtyBits("account_sync");
        await socket.cleanDirtyBits("groups");
        results.push("Dirty bits cleaned (account_sync, groups).");
      } catch (error: any) {
        results.push(`Clean dirty bits failed: ${error.message}`);
      }

      return { content: [{ type: "text", text: results.join("\n") }] };
    },
  );

  // DB schema resource
  server.resource("db_schema", "schema://whatsapp/main", async (uri) => {
    return {
      contents: [{
        uri: uri.href,
        text: `
TABLE contacts (jid TEXT PK, lid TEXT, name TEXT, notify TEXT, phone_number TEXT)
TABLE lid_mapping (lid TEXT PK, jid TEXT NOT NULL)
TABLE chats (jid TEXT PK, name TEXT, last_message_time TIMESTAMP, unread_count INTEGER, is_group INTEGER)
TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TIMESTAMP, is_from_me BOOLEAN, PK(id, chat_jid))
        `.trim(),
      }],
    };
  });

  const transport = new StdioServerTransport();
  mcpLogger.info("Connecting MCP stdio transport...");

  try {
    await server.connect(transport);
    mcpLogger.info("MCP server ready.");
  } catch (error: any) {
    mcpLogger.error(`Failed to connect MCP transport: ${error.message}`);
    process.exit(1);
  }
}
