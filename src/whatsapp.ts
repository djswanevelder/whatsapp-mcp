import {
  makeWASocket,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  DisconnectReason,
  type WAMessage,
  type proto,
  isJidGroup,
  jidNormalizedUser,
} from "@whiskeysockets/baileys";
import type P from "pino";
import path from "node:path";
import open from "open";

import {
  initializeDatabase,
  storeMessage,
  storeChat,
  storeContact,
  storeLidMapping,
  updateUnreadCount,
  type Message as DatabaseMessage,
} from "./database.ts";

const AUTH_DIR = process.env.WHATSAPP_MCP_DATA_DIR
  ? path.join(process.env.WHATSAPP_MCP_DATA_DIR, "auth_info")
  : path.join(import.meta.dirname, "..", "auth_info");

export type WhatsAppSocket = ReturnType<typeof makeWASocket>;

// Shared mutable reference so MCP server always sees the latest socket
let currentSocket: WhatsAppSocket | null = null;
export function getCurrentSocket(): WhatsAppSocket | null {
  return currentSocket;
}

function parseMessageForDatabase(message: WAMessage): DatabaseMessage | null {
  if (!message.message || !message.key || !message.key.remoteJid) {
    return null;
  }

  let content: string | null = null;

  if (message.message.conversation) {
    content = message.message.conversation;
  } else if (message.message.extendedTextMessage?.text) {
    content = message.message.extendedTextMessage.text;
  } else if (message.message.imageMessage?.caption) {
    content = `[Image] ${message.message.imageMessage.caption}`;
  } else if (message.message.imageMessage) {
    content = `[Image]`;
  } else if (message.message.videoMessage?.caption) {
    content = `[Video] ${message.message.videoMessage.caption}`;
  } else if (message.message.videoMessage) {
    content = `[Video]`;
  } else if (message.message.documentMessage) {
    content = `[Document] ${message.message.documentMessage.caption || message.message.documentMessage.fileName || ""}`;
  } else if (message.message.audioMessage) {
    content = `[Audio]`;
  } else if (message.message.stickerMessage) {
    content = `[Sticker]`;
  } else if (message.message.locationMessage?.address) {
    content = `[Location] ${message.message.locationMessage.address}`;
  } else if (message.message.contactMessage?.displayName) {
    content = `[Contact] ${message.message.contactMessage.displayName}`;
  } else if (message.message.pollCreationMessage?.name) {
    content = `[Poll] ${message.message.pollCreationMessage.name}`;
  } else if (message.message.reactionMessage?.text) {
    content = `[Reaction] ${message.message.reactionMessage.text}`;
  }

  if (!content) return null;

  let timestampSeconds: number;
  if (message.messageTimestamp != null) {
    timestampSeconds = Number(message.messageTimestamp);
  } else {
    timestampSeconds = Date.now() / 1000;
  }
  const timestamp = new Date(timestampSeconds * 1000);

  let senderJid: string | null | undefined = message.key.participant;
  if (!message.key.fromMe && !senderJid && !isJidGroup(message.key.remoteJid)) {
    senderJid = message.key.remoteJid;
  }
  if (message.key.fromMe && !isJidGroup(message.key.remoteJid)) {
    senderJid = null;
  }

  // Store push name as contact if available
  if (message.pushName && senderJid) {
    const normalizedSender = jidNormalizedUser(senderJid);
    storeContact({
      jid: normalizedSender,
      notify: message.pushName,
    });
  }

  return {
    id: message.key.id!,
    chat_jid: message.key.remoteJid,
    sender: senderJid ? jidNormalizedUser(senderJid) : null,
    content,
    timestamp,
    is_from_me: message.key.fromMe ?? false,
  };
}

export async function startWhatsAppConnection(
  logger: P.Logger,
): Promise<WhatsAppSocket> {
  initializeDatabase();

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version, isLatest } = await fetchLatestBaileysVersion();
  logger.info(`Using WA v${version.join(".")}, isLatest: ${isLatest}`);

  const socket = makeWASocket({
    version,
    logger,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    generateHighQualityLinkPreview: true,
    syncFullHistory: true,
    fireInitQueries: true,
    markOnlineOnConnect: false,
    historySyncTimeout: 120,
  });

  // Update shared reference so MCP always uses the latest socket
  currentSocket = socket;

  socket.ev.process(async (events) => {
    if (events["connection.update"]) {
      const update = events["connection.update"];
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        logger.info(
          { qrCodeData: qr },
          "QR Code received. Scan with WhatsApp → Settings → Linked Devices.",
        );
        await open(`https://quickchart.io/qr?text=${encodeURIComponent(qr)}`);
      }

      if (connection === "close") {
        const statusCode = (lastDisconnect?.error as any)?.output?.statusCode;
        logger.warn(
          `Connection closed. Reason: ${DisconnectReason[statusCode as number] || "Unknown"}`,
          lastDisconnect?.error,
        );
        if (statusCode !== DisconnectReason.loggedOut) {
          logger.info("Reconnecting...");
          startWhatsAppConnection(logger);
        } else {
          logger.error("Logged out. Delete auth_info/ and restart to re-authenticate.");
          process.exit(1);
        }
      } else if (connection === "open") {
        logger.info(`Connected as ${socket.user?.name ?? socket.user?.id ?? "unknown"}`);

        // Trigger app state resync to pull contacts and chat metadata
        try {
          logger.info("Requesting app state resync for contacts and chats...");
          await socket.resyncAppState(["critical_unblock_low", "regular_high", "regular_low", "critical_block", "regular"], false);
          logger.info("App state resync requested.");
        } catch (resyncError: any) {
          logger.warn(`App state resync failed (non-fatal): ${resyncError.message}`);
        }

        try {
          await socket.cleanDirtyBits("account_sync");
          await socket.cleanDirtyBits("groups");
          logger.info("Dirty bits cleaned for account_sync and groups.");
        } catch (cleanError: any) {
          logger.warn(`Clean dirty bits failed (non-fatal): ${cleanError.message}`);
        }
      }
    }

    if (events["creds.update"]) {
      await saveCreds();
      logger.info("Credentials saved.");
    }

    // History sync — contacts, chats, messages
    if (events["messaging-history.set"]) {
      const { chats, contacts, messages } = events["messaging-history.set"];

      if (contacts.length > 0) {
        logger.info(`Syncing ${contacts.length} contacts from history...`);
        for (const contact of contacts) {
          storeContact({
            jid: contact.id,
            lid: (contact as any).lid ?? null,
            name: contact.name ?? null,
            notify: contact.notify ?? null,
            phone_number: (contact as any).phoneNumber ?? null,
          });

          // Store LID mapping if available
          if ((contact as any).lid) {
            storeLidMapping((contact as any).lid, contact.id);
          }
        }
      }

      if (chats.length > 0) {
        logger.info(`Syncing ${chats.length} chats from history...`);
        for (const chat of chats) {
          storeChat({
            jid: chat.id,
            name: chat.name,
            last_message_time: chat.conversationTimestamp
              ? new Date(Number(chat.conversationTimestamp) * 1000)
              : undefined,
            unread_count: chat.unreadCount ?? 0,
          });
        }
      }

      let storedCount = 0;
      for (const message of messages) {
        const parsed = parseMessageForDatabase(message);
        if (parsed) {
          storeMessage(parsed);
          storedCount++;
        }
      }
      logger.info(`Synced ${storedCount} messages from history.`);
    }

    // Real-time incoming messages
    if (events["messages.upsert"]) {
      const { messages, type } = events["messages.upsert"];
      logger.info({ type, count: messages.length }, "Received messages");

      if (type === "notify" || type === "append") {
        for (const message of messages) {
          const parsed = parseMessageForDatabase(message);
          if (parsed) {
            logger.info(
              { messageId: parsed.id, chatId: parsed.chat_jid, fromMe: parsed.is_from_me },
              `Storing: ${parsed.content.substring(0, 50)}...`,
            );
            storeMessage(parsed);
          }
        }
      }
    }

    // Chat updates — unread counts, name changes
    if (events["chats.update"]) {
      for (const chatUpdate of events["chats.update"]) {
        storeChat({
          jid: chatUpdate.id!,
          name: chatUpdate.name,
          last_message_time: chatUpdate.conversationTimestamp
            ? new Date(Number(chatUpdate.conversationTimestamp) * 1000)
            : undefined,
        });

        if (chatUpdate.unreadCount !== undefined && chatUpdate.unreadCount !== null) {
          updateUnreadCount(chatUpdate.id!, chatUpdate.unreadCount);
        }
      }
    }

    // Chat upserts (new chats appearing)
    if (events["chats.upsert"]) {
      for (const chat of events["chats.upsert"]) {
        storeChat({
          jid: chat.id,
          name: chat.name,
          last_message_time: chat.conversationTimestamp
            ? new Date(Number(chat.conversationTimestamp) * 1000)
            : undefined,
          unread_count: chat.unreadCount ?? 0,
        });
      }
    }

    // Contact updates — push names, address book changes
    if (events["contacts.update"]) {
      for (const contact of events["contacts.update"]) {
        if (contact.id) {
          storeContact({
            jid: contact.id,
            lid: (contact as any).lid ?? null,
            name: contact.name ?? null,
            notify: contact.notify ?? null,
          });
          if ((contact as any).lid) {
            storeLidMapping((contact as any).lid, contact.id);
          }
        }
      }
    }

    if (events["contacts.upsert"]) {
      for (const contact of events["contacts.upsert"]) {
        storeContact({
          jid: contact.id,
          lid: (contact as any).lid ?? null,
          name: contact.name ?? null,
          notify: contact.notify ?? null,
          phone_number: (contact as any).phoneNumber ?? null,
        });
        if ((contact as any).lid) {
          storeLidMapping((contact as any).lid, contact.id);
        }
      }
    }

    // Group metadata updates
    if (events["groups.update"]) {
      for (const group of events["groups.update"]) {
        if (group.id) {
          storeChat({
            jid: group.id,
            name: group.subject ?? undefined,
          });
        }
      }
    }
  });

  return socket;
}

export async function sendWhatsAppMessage(
  logger: P.Logger,
  socket: WhatsAppSocket | null,
  recipientJid: string,
  text: string,
): Promise<proto.WebMessageInfo | void> {
  if (!socket || !socket.user) {
    logger.error("Cannot send: WhatsApp not connected.");
    return;
  }
  if (!recipientJid || !text) {
    logger.error("Cannot send: missing recipient or text.");
    return;
  }

  try {
    logger.info(`Sending to ${recipientJid}: ${text.substring(0, 50)}...`);
    const normalizedJid = jidNormalizedUser(recipientJid);
    const result = await socket.sendMessage(normalizedJid, { text });
    logger.info({ messageId: result?.key.id }, "Message sent");
    return result;
  } catch (error) {
    logger.error({ error, recipientJid }, "Failed to send message");
    return;
  }
}
