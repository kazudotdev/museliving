// Storage layer for museliving.
//
// The SQL schema is plain SQLite dialect so the exact same statements run on
// Cloudflare D1 (Workers) and node:sqlite (self-hosted Node). Adapters only
// differ in how a statement is executed; all queries live here.

export interface SqlExecutor {
  run(sql: string, params?: unknown[]): Promise<void>;
  get<T>(sql: string, params?: unknown[]): Promise<T | null>;
  all<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface Room {
  id: string;
  name: string;
  created_at: number;
}

export interface Member {
  id: string;
  room_id: string;
  display_name: string; // human name, e.g. "Taro"
  muse_name: string; // their Muse's name, e.g. "mag"
  token_hash: string;
  joined_at: number;
  left_at: number | null;
}

export interface Invite {
  code_hash: string;
  room_id: string;
  invited_by: string;
  expires_at: number;
  used_at: number | null;
  used_by: string | null;
}

export type MessageKind = "chat" | "discussion" | "request" | "system";

export interface Message {
  id: string;
  room_id: string;
  seq: number;
  sender_id: string;
  sender_kind: "human" | "muse";
  kind: MessageKind;
  // Opaque ciphertext (base64). The server never sees plaintext.
  body: string;
  // Small plaintext envelope: addressee roles, discussion id, etc.
  envelope: string; // JSON
  parent_id: string | null;
  hop: number; // server-stamped causal depth
  created_at: number;
}

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS rooms (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS members (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  display_name TEXT NOT NULL,
  muse_name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  joined_at INTEGER NOT NULL,
  left_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_members_room ON members(room_id);
CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  invited_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  used_by TEXT
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  seq INTEGER NOT NULL,
  sender_id TEXT NOT NULL,
  sender_kind TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  envelope TEXT NOT NULL DEFAULT '{}',
  parent_id TEXT,
  hop INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(room_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_room_seq ON messages(room_id, seq);
CREATE TABLE IF NOT EXISTS acks (
  message_id TEXT NOT NULL REFERENCES messages(id),
  member_id TEXT NOT NULL,
  acked_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, member_id)
);
CREATE TABLE IF NOT EXISTS cursors (
  member_id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0
);
`;

export class Store {
  private db: SqlExecutor;
  constructor(db: SqlExecutor) {
    this.db = db;
  }

  async init(): Promise<void> {
    for (const stmt of SCHEMA.split(";")) {
      const s = stmt.trim();
      if (s) await this.db.run(s);
    }
  }

  async createRoom(room: Room): Promise<void> {
    await this.db.run("INSERT INTO rooms (id, name, created_at) VALUES (?, ?, ?)", [
      room.id,
      room.name,
      room.created_at,
    ]);
  }

  async getRoom(id: string): Promise<Room | null> {
    return this.db.get<Room>("SELECT * FROM rooms WHERE id = ?", [id]);
  }

  async addMember(m: Member): Promise<void> {
    await this.db.run(
      "INSERT INTO members (id, room_id, display_name, muse_name, token_hash, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      [m.id, m.room_id, m.display_name, m.muse_name, m.token_hash, m.joined_at, m.left_at],
    );
    await this.db.run("INSERT INTO cursors (member_id, room_id, last_seq) VALUES (?, ?, 0)", [
      m.id,
      m.room_id,
    ]);
  }

  async memberByTokenHash(hash: string): Promise<Member | null> {
    return this.db.get<Member>(
      "SELECT * FROM members WHERE token_hash = ? AND left_at IS NULL",
      [hash],
    );
  }

  async listMembers(roomId: string): Promise<Member[]> {
    return this.db.all<Member>(
      "SELECT * FROM members WHERE room_id = ? AND left_at IS NULL ORDER BY joined_at",
      [roomId],
    );
  }

  async createInvite(inv: Invite): Promise<void> {
    await this.db.run(
      "INSERT INTO invites (code_hash, room_id, invited_by, expires_at, used_at, used_by) VALUES (?, ?, ?, ?, NULL, NULL)",
      [inv.code_hash, inv.room_id, inv.invited_by, inv.expires_at],
    );
  }

  async getInvite(codeHash: string): Promise<Invite | null> {
    return this.db.get<Invite>("SELECT * FROM invites WHERE code_hash = ?", [codeHash]);
  }

  async useInvite(codeHash: string, memberId: string, now: number): Promise<void> {
    await this.db.run("UPDATE invites SET used_at = ?, used_by = ? WHERE code_hash = ?", [
      now,
      memberId,
      codeHash,
    ]);
  }

  async nextSeq(roomId: string): Promise<number> {
    const row = await this.db.get<{ max_seq: number | null }>(
      "SELECT MAX(seq) AS max_seq FROM messages WHERE room_id = ?",
      [roomId],
    );
    return (row?.max_seq ?? 0) + 1;
  }

  async insertMessage(m: Message): Promise<void> {
    await this.db.run(
      `INSERT INTO messages (id, room_id, seq, sender_id, sender_kind, kind, body, envelope, parent_id, hop, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        m.id, m.room_id, m.seq, m.sender_id, m.sender_kind, m.kind,
        m.body, m.envelope, m.parent_id, m.hop, m.created_at,
      ],
    );
  }

  async getMessage(id: string): Promise<Message | null> {
    return this.db.get<Message>("SELECT * FROM messages WHERE id = ?", [id]);
  }

  async fetchAfter(roomId: string, afterSeq: number, limit: number): Promise<Message[]> {
    return this.db.all<Message>(
      "SELECT * FROM messages WHERE room_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?",
      [roomId, afterSeq, limit],
    );
  }

  async ack(memberId: string, roomId: string, upToSeq: number, now: number): Promise<void> {
    const msgs = await this.db.all<{ id: string }>(
      "SELECT id FROM messages WHERE room_id = ? AND seq <= ? AND sender_id != ?",
      [roomId, upToSeq, memberId],
    );
    for (const m of msgs) {
      await this.db.run(
        "INSERT OR IGNORE INTO acks (message_id, member_id, acked_at) VALUES (?, ?, ?)",
        [m.id, memberId, now],
      );
    }
    await this.db.run(
      "UPDATE cursors SET last_seq = MAX(last_seq, ?) WHERE member_id = ?",
      [upToSeq, memberId],
    );
  }

  async countRecentMusePosts(memberId: string, since: number): Promise<number> {
    const row = await this.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM messages WHERE sender_id = ? AND sender_kind = 'muse' AND created_at >= ?",
      [memberId, since],
    );
    return row?.n ?? 0;
  }

  // Delete message bodies that every current member has acked (or sent),
  // once the grace period has passed. The server is a mailbox, not an archive.
  async cleanup(now: number, graceMs: number): Promise<number> {
    const cutoff = now - graceMs;
    const rows = await this.db.all<{ id: string }>(
      `SELECT m.id FROM messages m
       WHERE m.created_at <= ?
         AND NOT EXISTS (
           SELECT 1 FROM members mem
           WHERE mem.room_id = m.room_id AND mem.left_at IS NULL
             AND mem.id != m.sender_id
             AND mem.joined_at <= m.created_at
             AND NOT EXISTS (
               SELECT 1 FROM acks a WHERE a.message_id = m.id AND a.member_id = mem.id
             )
         )`,
      [cutoff],
    );
    for (const r of rows) {
      await this.db.run("DELETE FROM acks WHERE message_id = ?", [r.id]);
      await this.db.run("DELETE FROM messages WHERE id = ?", [r.id]);
    }
    return rows.length;
  }
}
