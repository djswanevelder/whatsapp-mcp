import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import fs from "node:fs";

const DATA_DIR = process.env.WHATSAPP_MCP_DATA_DIR
  ? path.join(process.env.WHATSAPP_MCP_DATA_DIR, "data")
  : path.join(import.meta.dirname, "..", "data");

const DB_PATH = path.join(DATA_DIR, "whatsapp.db");

export interface Chat {
  jid: string;
  name?: string | null;
  last_message_time?: Date | null;
  last_message?: string | null;
  last_sender?: string | null;
  last_is_from_me?: boolean | null;
  unread_count?: number | null;
  is_group?: boolean;
}

export interface Message {
  id: string;
  chat_jid: string;
  sender?: string | null;
  sender_name?: string | null;
  content: string;
  timestamp: Date;
  is_from_me: boolean;
  chat_name?: string | null;
}

export interface Contact {
  jid: string;
  lid?: string | null;
  name?: string | null;
  notify?: string | null;
  phone_number?: string | null;
}

let databaseInstance: DatabaseSync | null = null;

function getDatabase(): DatabaseSync {
  if (!databaseInstance) {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    databaseInstance = new DatabaseSync(DB_PATH);
  }
  return databaseInstance;
}

export function initializeDatabase(): DatabaseSync {
  const database = getDatabase();

  database.exec("PRAGMA journal_mode = WAL");

  database.exec(`
    CREATE TABLE IF NOT EXISTS contacts (
      jid TEXT PRIMARY KEY,
      lid TEXT,
      name TEXT,
      notify TEXT,
      phone_number TEXT
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS lid_mapping (
      lid TEXT PRIMARY KEY,
      jid TEXT NOT NULL
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      last_message_time TEXT,
      unread_count INTEGER DEFAULT 0,
      is_group INTEGER DEFAULT 0
    );
  `);

  database.exec(`
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT,
      chat_jid TEXT,
      sender TEXT,
      content TEXT,
      timestamp TEXT,
      is_from_me INTEGER,
      PRIMARY KEY (id, chat_jid),
      FOREIGN KEY (chat_jid) REFERENCES chats(jid) ON DELETE CASCADE
    );
  `);

  database.exec(`CREATE INDEX IF NOT EXISTS idx_messages_timestamp ON messages (timestamp);`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_messages_chat_jid ON messages (chat_jid);`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_messages_sender ON messages (sender);`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_chats_last_message_time ON chats (last_message_time);`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_lid_mapping_jid ON lid_mapping (jid);`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_contacts_lid ON contacts (lid);`);
  database.exec(`CREATE INDEX IF NOT EXISTS idx_contacts_name ON contacts (name);`);

  return database;
}

// LID-to-JID resolution
export function storeLidMapping(lid: string, jid: string): void {
  const database = getDatabase();
  try {
    const statement = database.prepare(`
      INSERT INTO lid_mapping (lid, jid) VALUES (@lid, @jid)
      ON CONFLICT(lid) DO UPDATE SET jid = excluded.jid
    `);
    statement.run({ lid, jid });
  } catch (error) {
    console.error("Error storing LID mapping:", error);
  }
}

export function resolveJidFromLid(lid: string): string | null {
  const database = getDatabase();
  try {
    const statement = database.prepare(`SELECT jid FROM lid_mapping WHERE lid = ?`);
    const row = statement.get(lid) as { jid: string } | undefined;
    return row?.jid ?? null;
  } catch {
    return null;
  }
}

export function resolveIdentifier(identifier: string): string {
  if (identifier.endsWith("@lid")) {
    return resolveJidFromLid(identifier) ?? identifier;
  }
  return identifier;
}

// Contact storage with LID support
export function storeContact(contact: Contact): void {
  const database = getDatabase();
  try {
    const statement = database.prepare(`
      INSERT INTO contacts (jid, lid, name, notify, phone_number)
      VALUES (@jid, @lid, @name, @notify, @phone_number)
      ON CONFLICT(jid) DO UPDATE SET
        lid = COALESCE(excluded.lid, lid),
        name = COALESCE(excluded.name, name),
        notify = COALESCE(excluded.notify, notify),
        phone_number = COALESCE(excluded.phone_number, phone_number)
    `);
    statement.run({
      jid: contact.jid,
      lid: contact.lid ?? null,
      name: contact.name ?? null,
      notify: contact.notify ?? null,
      phone_number: contact.phone_number ?? null,
    });

    if (contact.lid) {
      storeLidMapping(contact.lid, contact.jid);
    }
  } catch (error) {
    console.error("Error storing contact:", error);
  }
}

// Resolve display name for a JID or LID
export function resolveContactName(identifier: string): string | null {
  const database = getDatabase();
  try {
    // Try direct JID lookup
    let statement = database.prepare(`
      SELECT COALESCE(name, notify, phone_number) as display_name
      FROM contacts WHERE jid = ?
    `);
    let row = statement.get(identifier) as { display_name: string | null } | undefined;
    if (row?.display_name) return row.display_name;

    // Try LID lookup
    if (identifier.endsWith("@lid")) {
      const resolvedJid = resolveJidFromLid(identifier);
      if (resolvedJid) {
        statement = database.prepare(`
          SELECT COALESCE(name, notify, phone_number) as display_name
          FROM contacts WHERE jid = ?
        `);
        row = statement.get(resolvedJid) as { display_name: string | null } | undefined;
        if (row?.display_name) return row.display_name;
      }
    }

    // Try LID field in contacts table
    statement = database.prepare(`
      SELECT COALESCE(name, notify, phone_number) as display_name
      FROM contacts WHERE lid = ?
    `);
    row = statement.get(identifier) as { display_name: string | null } | undefined;
    return row?.display_name ?? null;
  } catch {
    return null;
  }
}

// Chat storage with unread count
export function storeChat(chat: Partial<Chat> & { jid: string }): void {
  const database = getDatabase();
  try {
    const isGroup = chat.jid.endsWith("@g.us") ? 1 : 0;
    const statement = database.prepare(`
      INSERT INTO chats (jid, name, last_message_time, unread_count, is_group)
      VALUES (@jid, @name, @last_message_time, @unread_count, @is_group)
      ON CONFLICT(jid) DO UPDATE SET
        name = COALESCE(excluded.name, name),
        last_message_time = COALESCE(excluded.last_message_time, last_message_time),
        unread_count = CASE
          WHEN excluded.unread_count IS NOT NULL THEN excluded.unread_count
          ELSE unread_count
        END,
        is_group = COALESCE(excluded.is_group, is_group)
    `);
    statement.run({
      jid: chat.jid,
      name: chat.name ?? null,
      last_message_time: chat.last_message_time instanceof Date
        ? chat.last_message_time.toISOString()
        : chat.last_message_time === null
          ? null
          : chat.last_message_time ? String(chat.last_message_time) : null,
      unread_count: chat.unread_count ?? null,
      is_group: isGroup,
    });
  } catch (error) {
    console.error("Error storing chat:", error);
  }
}

export function updateUnreadCount(jid: string, unreadCount: number): void {
  const database = getDatabase();
  try {
    const statement = database.prepare(`
      UPDATE chats SET unread_count = ? WHERE jid = ?
    `);
    statement.run(unreadCount, jid);
  } catch (error) {
    console.error("Error updating unread count:", error);
  }
}

export function markChatRead(jid: string): void {
  updateUnreadCount(jid, 0);
}

// Message storage
export function storeMessage(message: Message): void {
  const database = getDatabase();
  try {
    storeChat({ jid: message.chat_jid, last_message_time: message.timestamp });

    const statement = database.prepare(`
      INSERT OR REPLACE INTO messages (id, chat_jid, sender, content, timestamp, is_from_me)
      VALUES (@id, @chat_jid, @sender, @content, @timestamp, @is_from_me)
    `);
    statement.run({
      id: message.id,
      chat_jid: message.chat_jid,
      sender: message.sender ?? null,
      content: message.content,
      timestamp: message.timestamp.toISOString(),
      is_from_me: message.is_from_me ? 1 : 0,
    });

    const updateTimestamp = database.prepare(`
      UPDATE chats
      SET last_message_time = MAX(COALESCE(last_message_time, '1970-01-01T00:00:00.000Z'), @timestamp)
      WHERE jid = @jid
    `);
    updateTimestamp.run({
      timestamp: message.timestamp.toISOString(),
      jid: message.chat_jid,
    });
  } catch (error) {
    console.error("Error storing message:", error);
  }
}

// Query helpers
function parseDateSafe(dateString: string | null | undefined): Date | null {
  if (!dateString) return null;
  try {
    const date = new Date(dateString);
    return isNaN(date.getTime()) ? null : date;
  } catch {
    return null;
  }
}

function rowToMessage(row: Record<string, unknown>): Message {
  return {
    id: row.id as string,
    chat_jid: row.chat_jid as string,
    sender: row.sender as string | null,
    sender_name: row.sender_name as string | null ?? null,
    content: row.content as string,
    timestamp: parseDateSafe(row.timestamp as string)!,
    is_from_me: Boolean(row.is_from_me),
    chat_name: row.chat_name as string | null,
  };
}

function rowToChat(row: Record<string, unknown>): Chat {
  return {
    jid: row.jid as string,
    name: row.name as string | null,
    last_message_time: parseDateSafe(row.last_message_time as string),
    last_message: row.last_message as string | null ?? null,
    last_sender: row.last_sender as string | null ?? null,
    last_is_from_me: row.last_is_from_me !== null && row.last_is_from_me !== undefined
      ? Boolean(row.last_is_from_me) : null,
    unread_count: row.unread_count as number | null ?? 0,
    is_group: Boolean(row.is_group),
  };
}

export function getMessages(chatJid: string, limit: number = 20, page: number = 0): Message[] {
  const database = getDatabase();
  try {
    const offset = page * limit;
    const statement = database.prepare(`
      SELECT m.*,
        COALESCE(c.name, ct.name, ct.notify) as chat_name,
        COALESCE(sender_ct.name, sender_ct.notify, m.sender) as sender_name
      FROM messages m
      JOIN chats c ON m.chat_jid = c.jid
      LEFT JOIN contacts ct ON c.jid = ct.jid
      LEFT JOIN contacts sender_ct ON m.sender = sender_ct.jid
      WHERE m.chat_jid = ?
      ORDER BY m.timestamp DESC
      LIMIT ? OFFSET ?
    `);
    const rows = statement.all(chatJid, limit, offset) as Record<string, unknown>[];
    return rows.map(rowToMessage);
  } catch (error) {
    console.error("Error getting messages:", error);
    return [];
  }
}

export function getChats(
  limit: number = 20,
  page: number = 0,
  sortBy: "last_active" | "name" = "last_active",
  query?: string | null,
  includeLastMessage: boolean = true,
  unreadOnly: boolean = false,
): Chat[] {
  const database = getDatabase();
  try {
    const offset = page * limit;
    let sql = `
      SELECT
        c.jid,
        COALESCE(c.name, ct.name, ct.notify, ct.phone_number) as name,
        c.last_message_time,
        c.unread_count,
        c.is_group
        ${includeLastMessage ? `,
          (SELECT m.content FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_message,
          (SELECT COALESCE(sender_ct.name, sender_ct.notify, m.sender) FROM messages m LEFT JOIN contacts sender_ct ON m.sender = sender_ct.jid WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_sender,
          (SELECT m.is_from_me FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_is_from_me
        ` : ""}
      FROM chats c
      LEFT JOIN contacts ct ON c.jid = ct.jid
    `;

    const conditions: string[] = [];
    const params: (string | number)[] = [];

    // Filter out LID-only chats that have no messages and no name
    conditions.push(`(c.last_message_time IS NOT NULL OR c.name IS NOT NULL OR ct.name IS NOT NULL)`);

    if (query) {
      conditions.push(`(LOWER(COALESCE(c.name, ct.name, ct.notify, ct.phone_number, '')) LIKE LOWER(?) OR c.jid LIKE ?)`);
      params.push(`%${query}%`, `%${query}%`);
    }

    if (unreadOnly) {
      conditions.push(`c.unread_count > 0`);
    }

    if (conditions.length > 0) {
      sql += ` WHERE ${conditions.join(" AND ")}`;
    }

    const orderByClause = sortBy === "last_active"
      ? "c.last_message_time DESC NULLS LAST"
      : "COALESCE(c.name, ct.name, ct.notify, ct.phone_number) ASC";
    sql += ` ORDER BY ${orderByClause}, c.jid ASC`;
    sql += ` LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const statement = database.prepare(sql);
    const rows = statement.all(...params) as Record<string, unknown>[];
    return rows.map(rowToChat);
  } catch (error) {
    console.error("Error getting chats:", error);
    return [];
  }
}

export function getChat(jid: string, includeLastMessage: boolean = true): Chat | null {
  const database = getDatabase();
  try {
    let sql = `
      SELECT
        c.jid,
        COALESCE(c.name, ct.name, ct.notify, ct.phone_number) as name,
        c.last_message_time,
        c.unread_count,
        c.is_group
        ${includeLastMessage ? `,
          (SELECT m.content FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_message,
          (SELECT COALESCE(sender_ct.name, sender_ct.notify, m.sender) FROM messages m LEFT JOIN contacts sender_ct ON m.sender = sender_ct.jid WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_sender,
          (SELECT m.is_from_me FROM messages m WHERE m.chat_jid = c.jid ORDER BY m.timestamp DESC LIMIT 1) as last_is_from_me
        ` : ""}
      FROM chats c
      LEFT JOIN contacts ct ON c.jid = ct.jid
      WHERE c.jid = ?
    `;
    const statement = database.prepare(sql);
    const row = statement.get(jid) as Record<string, unknown> | undefined;
    return row ? rowToChat(row) : null;
  } catch (error) {
    console.error("Error getting chat:", error);
    return null;
  }
}

export function getMessagesAround(
  messageId: string,
  before: number = 5,
  after: number = 5,
): { before: Message[]; target: Message | null; after: Message[] } {
  const database = getDatabase();
  const result: { before: Message[]; target: Message | null; after: Message[] } = {
    before: [], target: null, after: [],
  };

  try {
    const targetStatement = database.prepare(`
      SELECT m.*,
        COALESCE(c.name, ct.name, ct.notify) as chat_name,
        COALESCE(sender_ct.name, sender_ct.notify, m.sender) as sender_name
      FROM messages m
      JOIN chats c ON m.chat_jid = c.jid
      LEFT JOIN contacts ct ON c.jid = ct.jid
      LEFT JOIN contacts sender_ct ON m.sender = sender_ct.jid
      WHERE m.id = ?
    `);
    const targetRow = targetStatement.get(messageId) as Record<string, unknown> | undefined;
    if (!targetRow) return result;

    result.target = rowToMessage(targetRow);
    const targetTimestamp = result.target.timestamp.toISOString();
    const chatJid = result.target.chat_jid;

    const beforeStatement = database.prepare(`
      SELECT m.*,
        COALESCE(c.name, ct.name, ct.notify) as chat_name,
        COALESCE(sender_ct.name, sender_ct.notify, m.sender) as sender_name
      FROM messages m
      JOIN chats c ON m.chat_jid = c.jid
      LEFT JOIN contacts ct ON c.jid = ct.jid
      LEFT JOIN contacts sender_ct ON m.sender = sender_ct.jid
      WHERE m.chat_jid = ? AND m.timestamp < ?
      ORDER BY m.timestamp DESC LIMIT ?
    `);
    const beforeRows = beforeStatement.all(chatJid, targetTimestamp, before) as Record<string, unknown>[];
    result.before = beforeRows.map(rowToMessage).reverse();

    const afterStatement = database.prepare(`
      SELECT m.*,
        COALESCE(c.name, ct.name, ct.notify) as chat_name,
        COALESCE(sender_ct.name, sender_ct.notify, m.sender) as sender_name
      FROM messages m
      JOIN chats c ON m.chat_jid = c.jid
      LEFT JOIN contacts ct ON c.jid = ct.jid
      LEFT JOIN contacts sender_ct ON m.sender = sender_ct.jid
      WHERE m.chat_jid = ? AND m.timestamp > ?
      ORDER BY m.timestamp ASC LIMIT ?
    `);
    const afterRows = afterStatement.all(chatJid, targetTimestamp, after) as Record<string, unknown>[];
    result.after = afterRows.map(rowToMessage);

    return result;
  } catch (error) {
    console.error("Error getting messages around:", error);
    return result;
  }
}

export function searchContacts(query: string, limit: number = 20): { jid: string; name: string | null }[] {
  const database = getDatabase();
  try {
    const pattern = `%${query}%`;
    const statement = database.prepare(`
      SELECT jid, COALESCE(name, notify, phone_number, jid) AS display_name
      FROM contacts
      WHERE LOWER(COALESCE(name, notify, phone_number, jid)) LIKE LOWER(?)
         OR LOWER(COALESCE(notify, '')) LIKE LOWER(?)
         OR jid LIKE ?
      LIMIT ?
    `);
    const rows = statement.all(pattern, pattern, pattern, limit) as { jid: string; display_name: string | null }[];
    return rows.map((row) => ({ jid: row.jid, name: row.display_name }));
  } catch (error) {
    console.error("Error searching contacts:", error);
    return [];
  }
}

export function searchMessages(
  searchQuery: string,
  chatJid?: string | null,
  limit: number = 10,
  page: number = 0,
): Message[] {
  const database = getDatabase();
  try {
    const offset = page * limit;
    const searchPattern = `%${searchQuery}%`;
    let sql = `
      SELECT m.*,
        COALESCE(c.name, ct.name, ct.notify, ct.phone_number) as chat_name,
        COALESCE(sender_ct.name, sender_ct.notify, m.sender) as sender_name
      FROM messages m
      JOIN chats c ON m.chat_jid = c.jid
      LEFT JOIN contacts ct ON c.jid = ct.jid
      LEFT JOIN contacts sender_ct ON m.sender = sender_ct.jid
      WHERE LOWER(m.content) LIKE LOWER(?)
    `;
    const params: (string | number | null)[] = [searchPattern];

    if (chatJid) {
      sql += ` AND m.chat_jid = ?`;
      params.push(chatJid);
    }

    sql += ` ORDER BY m.timestamp DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);

    const statement = database.prepare(sql);
    const rows = statement.all(...params) as Record<string, unknown>[];
    return rows.map(rowToMessage);
  } catch (error) {
    console.error("Error searching messages:", error);
    return [];
  }
}

export function closeDatabase(): void {
  if (databaseInstance) {
    try {
      databaseInstance.close();
      databaseInstance = null;
    } catch (error) {
      console.error("Error closing database:", error);
    }
  }
}
