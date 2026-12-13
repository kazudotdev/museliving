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
  role: "owner" | "member";
  status: "pending" | "active";
  expected_name: string | null;
  joined_at: number;
  left_at: number | null;
}

export interface Invite {
  code_hash: string;
  room_id: string;
  invited_by: string;
  role: "owner" | "member";
  expected_name: string | null;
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
  role TEXT NOT NULL DEFAULT 'member',
  status TEXT NOT NULL DEFAULT 'active',
  expected_name TEXT,
  joined_at INTEGER NOT NULL,
  left_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_members_room ON members(room_id);
CREATE TABLE IF NOT EXISTS invites (
  code_hash TEXT PRIMARY KEY,
  room_id TEXT NOT NULL REFERENCES rooms(id),
  invited_by TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  expected_name TEXT,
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
CREATE TABLE IF NOT EXISTS member_keys (
  member_id TEXT PRIMARY KEY,
  public_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS key_envelopes (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  to_member_id TEXT NOT NULL,
  from_member_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  wrapped TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  acked_at INTEGER
);
CREATE TABLE IF NOT EXISTS discussions (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  instruction_message_id TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS discussion_participants (
  discussion_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  PRIMARY KEY (discussion_id, member_id)
);
CREATE TABLE IF NOT EXISTS discussion_responses (
  discussion_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  response_type TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (discussion_id, member_id)
);
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id TEXT PRIMARY KEY,
  client_name TEXT NOT NULL DEFAULT '',
  redirect_uris TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  invite_code_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  muse_name TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE TABLE IF NOT EXISTS access_tokens (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  uploader_id TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS attachment_fetches (
  attachment_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (attachment_id, member_id)
);
CREATE TABLE IF NOT EXISTS wake_tokens (
  token_hash TEXT PRIMARY KEY,
  member_id TEXT NOT NULL,
  room_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  room_id TEXT NOT NULL,
  creator_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  approver_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  decided_at INTEGER,
  expires_at INTEGER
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
      "INSERT INTO members (id, room_id, display_name, muse_name, role, status, expected_name, joined_at, left_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [m.id, m.room_id, m.display_name, m.muse_name, m.role, m.status, m.expected_name, m.joined_at, m.left_at],
    );
    await this.db.run("INSERT INTO cursors (member_id, room_id, last_seq) VALUES (?, ?, 0)", [
      m.id,
      m.room_id,
    ]);
  }

  async memberByAccessTokenHash(hash: string, now: number): Promise<Member | null> {
    return this.db.get<Member>(
      `SELECT mem.* FROM access_tokens t JOIN members mem ON mem.id = t.member_id
       WHERE t.token_hash = ? AND t.expires_at > ? AND mem.left_at IS NULL`,
      [hash, now],
    );
  }

  async getMember(id: string): Promise<Member | null> {
    return this.db.get<Member>("SELECT * FROM members WHERE id = ?", [id]);
  }

  async markLeft(memberId: string, now: number): Promise<void> {
    await this.db.run("UPDATE members SET left_at = ? WHERE id = ?", [now, memberId]);
    await this.db.run("DELETE FROM access_tokens WHERE member_id = ?", [memberId]);
    await this.db.run(
      "UPDATE refresh_tokens SET revoked_at = ? WHERE member_id = ? AND revoked_at IS NULL",
      [now, memberId],
    );
  }

  // ---- OAuth ----

  async createClient(clientId: string, name: string, redirectUris: string[], now: number) {
    await this.db.run(
      "INSERT INTO oauth_clients (client_id, client_name, redirect_uris, created_at) VALUES (?, ?, ?, ?)",
      [clientId, name, JSON.stringify(redirectUris), now],
    );
  }

  async getClient(clientId: string) {
    return this.db.get<{ client_id: string; client_name: string; redirect_uris: string }>(
      "SELECT * FROM oauth_clients WHERE client_id = ?",
      [clientId],
    );
  }

  async createAuthCode(row: {
    code_hash: string; client_id: string; redirect_uri: string;
    code_challenge: string; invite_code_hash: string;
    display_name: string; muse_name: string; expires_at: number;
  }) {
    await this.db.run(
      `INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge,
         invite_code_hash, display_name, muse_name, expires_at, used_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      [row.code_hash, row.client_id, row.redirect_uri, row.code_challenge,
       row.invite_code_hash, row.display_name, row.muse_name, row.expires_at],
    );
  }

  async getAuthCode(codeHash: string) {
    return this.db.get<{
      code_hash: string; client_id: string; redirect_uri: string;
      code_challenge: string; invite_code_hash: string;
      display_name: string; muse_name: string; expires_at: number;
      used_at: number | null;
    }>("SELECT * FROM oauth_codes WHERE code_hash = ?", [codeHash]);
  }

  async useAuthCode(codeHash: string, now: number) {
    await this.db.run("UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?", [now, codeHash]);
  }

  async createAccessToken(hash: string, memberId: string, expiresAt: number) {
    await this.db.run(
      "INSERT INTO access_tokens (token_hash, member_id, expires_at) VALUES (?, ?, ?)",
      [hash, memberId, expiresAt],
    );
  }

  async createRefreshToken(hash: string, memberId: string, expiresAt: number) {
    await this.db.run(
      "INSERT INTO refresh_tokens (token_hash, member_id, expires_at, revoked_at) VALUES (?, ?, ?, NULL)",
      [hash, memberId, expiresAt],
    );
  }

  async getRefreshToken(hash: string) {
    return this.db.get<{ token_hash: string; member_id: string; expires_at: number; revoked_at: number | null }>(
      "SELECT * FROM refresh_tokens WHERE token_hash = ?",
      [hash],
    );
  }

  async revokeRefreshToken(hash: string, now: number) {
    await this.db.run("UPDATE refresh_tokens SET revoked_at = ? WHERE token_hash = ?", [now, hash]);
  }

  async listMembers(roomId: string): Promise<Member[]> {
    return this.db.all<Member>(
      "SELECT * FROM members WHERE room_id = ? AND left_at IS NULL ORDER BY joined_at",
      [roomId],
    );
  }

  async createInvite(inv: Invite): Promise<void> {
    await this.db.run(
      "INSERT INTO invites (code_hash, room_id, invited_by, role, expected_name, expires_at, used_at, used_by) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)",
      [inv.code_hash, inv.room_id, inv.invited_by, inv.role, inv.expected_name, inv.expires_at],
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

  async hasActiveOwner(roomId: string): Promise<boolean> {
    const row = await this.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM members WHERE room_id = ? AND role = 'owner' AND status = 'active' AND left_at IS NULL",
      [roomId],
    );
    return (row?.n ?? 0) > 0;
  }

  async listPending(roomId: string): Promise<Member[]> {
    return this.db.all<Member>(
      "SELECT * FROM members WHERE room_id = ? AND status = 'pending' AND left_at IS NULL ORDER BY joined_at",
      [roomId],
    );
  }

  async setStatus(memberId: string, status: "pending" | "active"): Promise<void> {
    await this.db.run("UPDATE members SET status = ? WHERE id = ?", [status, memberId]);
  }

  async expirePending(now: number, ttlMs: number): Promise<void> {
    const rows = await this.db.all<{ id: string }>(
      "SELECT id FROM members WHERE status = 'pending' AND left_at IS NULL AND joined_at <= ?",
      [now - ttlMs],
    );
    for (const r of rows) await this.markLeft(r.id, now);
  }

  // ---- room key distribution ----

  async registerKey(memberId: string, publicKey: string, fingerprint: string, now: number) {
    await this.db.run(
      `INSERT INTO member_keys (member_id, public_key, fingerprint, created_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(member_id) DO UPDATE SET public_key = excluded.public_key,
         fingerprint = excluded.fingerprint, created_at = excluded.created_at`,
      [memberId, publicKey, fingerprint, now],
    );
  }

  async getKey(memberId: string) {
    return this.db.get<{ member_id: string; public_key: string; fingerprint: string }>(
      "SELECT * FROM member_keys WHERE member_id = ?",
      [memberId],
    );
  }

  async listKeys(roomId: string) {
    return this.db.all<{
      member_id: string; public_key: string; fingerprint: string;
      display_name: string; status: string;
    }>(
      `SELECT k.member_id, k.public_key, k.fingerprint, mem.display_name, mem.status
       FROM member_keys k JOIN members mem ON mem.id = k.member_id
       WHERE mem.room_id = ? AND mem.left_at IS NULL`,
      [roomId],
    );
  }

  async deliverKey(env: {
    id: string; room_id: string; to_member_id: string; from_member_id: string;
    epoch: number; wrapped: string; created_at: number;
  }) {
    await this.db.run(
      `INSERT INTO key_envelopes (id, room_id, to_member_id, from_member_id, epoch, wrapped, created_at, acked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
      [env.id, env.room_id, env.to_member_id, env.from_member_id, env.epoch, env.wrapped, env.created_at],
    );
  }

  async fetchKeyEnvelopes(memberId: string) {
    return this.db.all<{
      id: string; from_member_id: string; epoch: number; wrapped: string; created_at: number;
    }>(
      "SELECT id, from_member_id, epoch, wrapped, created_at FROM key_envelopes WHERE to_member_id = ? AND acked_at IS NULL ORDER BY epoch",
      [memberId],
    );
  }

  async ackKeyEnvelope(id: string, memberId: string, now: number) {
    await this.db.run(
      "UPDATE key_envelopes SET acked_at = ?, wrapped = '' WHERE id = ? AND to_member_id = ?",
      [now, id, memberId],
    );
  }

  // ---- discussions (one response per instruction, sealed until close) ----

  async createDiscussion(d: {
    id: string; room_id: string; created_by: string;
    instruction_message_id: string; deadline: number; created_at: number;
  }, participantIds: string[]) {
    await this.db.run(
      `INSERT INTO discussions (id, room_id, created_by, instruction_message_id, deadline, status, created_at)
       VALUES (?, ?, ?, ?, ?, 'open', ?)`,
      [d.id, d.room_id, d.created_by, d.instruction_message_id, d.deadline, d.created_at],
    );
    for (const pid of participantIds) {
      await this.db.run(
        "INSERT OR IGNORE INTO discussion_participants (discussion_id, member_id) VALUES (?, ?)",
        [d.id, pid],
      );
    }
  }

  async getDiscussion(id: string) {
    return this.db.get<{
      id: string; room_id: string; created_by: string;
      instruction_message_id: string; deadline: number;
      status: string; created_at: number;
    }>("SELECT * FROM discussions WHERE id = ?", [id]);
  }

  async discussionParticipants(id: string): Promise<string[]> {
    const rows = await this.db.all<{ member_id: string }>(
      "SELECT member_id FROM discussion_participants WHERE discussion_id = ?",
      [id],
    );
    return rows.map((r) => r.member_id);
  }

  async discussionResponses(id: string) {
    return this.db.all<{
      member_id: string; message_id: string; response_type: string; created_at: number;
    }>(
      "SELECT member_id, message_id, response_type, created_at FROM discussion_responses WHERE discussion_id = ?",
      [id],
    );
  }

  async addDiscussionResponse(
    discussionId: string, memberId: string, messageId: string,
    responseType: string, now: number,
  ) {
    await this.db.run(
      `INSERT INTO discussion_responses (discussion_id, member_id, message_id, response_type, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [discussionId, memberId, messageId, responseType, now],
    );
  }

  async closeDiscussion(id: string) {
    await this.db.run("UPDATE discussions SET status = 'closed' WHERE id = ?", [id]);
  }

  async listOpenDiscussions(roomId: string) {
    return this.db.all<{
      id: string; created_by: string; instruction_message_id: string;
      deadline: number; status: string; created_at: number;
    }>(
      "SELECT * FROM discussions WHERE room_id = ? AND status = 'open' ORDER BY created_at",
      [roomId],
    );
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

  async putAttachment(a: { id: string; room_id: string; uploader_id: string; ciphertext: string; created_at: number }): Promise<void> {
    await this.db.run(
      "INSERT INTO attachments (id, room_id, uploader_id, ciphertext, created_at) VALUES (?, ?, ?, ?, ?)",
      [a.id, a.room_id, a.uploader_id, a.ciphertext, a.created_at],
    );
  }

  async getAttachment(id: string): Promise<{ id: string; room_id: string; ciphertext: string; created_at: number } | null> {
    const row = await this.db.get<{ id: string; room_id: string; ciphertext: string; created_at: number }>(
      "SELECT id, room_id, ciphertext, created_at FROM attachments WHERE id = ?",
      [id],
    );
    return row ?? null;
  }

  async markAttachmentFetched(attachmentId: string, memberId: string, now: number): Promise<void> {
    await this.db.run(
      "INSERT OR IGNORE INTO attachment_fetches (attachment_id, member_id, fetched_at) VALUES (?, ?, ?)",
      [attachmentId, memberId, now],
    );
  }

  // Mailbox rule, same as messages: once every active member has fetched
  // an attachment, it is deleted after the grace period. Anything never
  // fully fetched is deleted after the hard TTL regardless.
  async cleanupAttachments(now: number, graceMs: number, hardTtlMs: number): Promise<void> {
    const rows = await this.db.all<{ id: string; room_id: string; created_at: number }>(
      "SELECT id, room_id, created_at FROM attachments",
      [],
    );
    for (const a of rows) {
      if (now - a.created_at > hardTtlMs) {
        await this.db.run("DELETE FROM attachment_fetches WHERE attachment_id = ?", [a.id]);
        await this.db.run("DELETE FROM attachments WHERE id = ?", [a.id]);
        continue;
      }
      const members = await this.db.all<{ id: string }>(
        "SELECT id FROM members WHERE room_id = ? AND status = 'active'",
        [a.room_id],
      );
      if (members.length === 0) continue;
      const fetches = await this.db.all<{ member_id: string; fetched_at: number }>(
        "SELECT member_id, fetched_at FROM attachment_fetches WHERE attachment_id = ?",
        [a.id],
      );
      const fetchedIds = new Set(fetches.map((f) => f.member_id));
      if (members.every((m) => fetchedIds.has(m.id))) {
        const lastFetch = Math.max(...fetches.map((f) => f.fetched_at));
        if (now - lastFetch > graceMs) {
          await this.db.run("DELETE FROM attachment_fetches WHERE attachment_id = ?", [a.id]);
          await this.db.run("DELETE FROM attachments WHERE id = ?", [a.id]);
        }
      }
    }
  }

  async createWakeToken(tokenHash: string, memberId: string, roomId: string, now: number): Promise<void> {
    await this.db.run(
      "INSERT INTO wake_tokens (token_hash, member_id, room_id, created_at) VALUES (?, ?, ?, ?)",
      [tokenHash, memberId, roomId, now],
    );
  }

  async memberByWakeTokenHash(tokenHash: string): Promise<Member | null> {
    const row = await this.db.get<{ member_id: string }>(
      "SELECT member_id FROM wake_tokens WHERE token_hash = ?",
      [tokenHash],
    );
    if (!row) return null;
    return this.getMember(row.member_id);
  }

  async revokeWakeTokens(memberId: string): Promise<void> {
    await this.db.run("DELETE FROM wake_tokens WHERE member_id = ?", [memberId]);
  }

  async createRequest(r: { id: string; room_id: string; creator_id: string; actor_id: string; approver_id: string; created_at: number; expires_at: number | null }): Promise<void> {
    await this.db.run(
      "INSERT INTO requests (id, room_id, creator_id, actor_id, approver_id, status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
      [r.id, r.room_id, r.creator_id, r.actor_id, r.approver_id, r.created_at, r.expires_at],
    );
  }

  async getRequest(id: string): Promise<{ id: string; room_id: string; creator_id: string; actor_id: string; approver_id: string; status: string; created_at: number; decided_at: number | null; expires_at: number | null } | null> {
    const row = await this.db.get<{ id: string; room_id: string; creator_id: string; actor_id: string; approver_id: string; status: string; created_at: number; decided_at: number | null; expires_at: number | null }>(
      "SELECT * FROM requests WHERE id = ?", [id]);
    return row ?? null;
  }

  async listRequests(roomId: string): Promise<{ id: string; creator_id: string; actor_id: string; approver_id: string; status: string; created_at: number; decided_at: number | null; expires_at: number | null }[]> {
    return this.db.all(
      "SELECT id, creator_id, actor_id, approver_id, status, created_at, decided_at, expires_at FROM requests WHERE room_id = ? ORDER BY created_at DESC LIMIT 50",
      [roomId]);
  }

  async setRequestStatus(id: string, status: string, now: number): Promise<void> {
    await this.db.run("UPDATE requests SET status = ?, decided_at = ? WHERE id = ?", [status, now, id]);
  }

  async expireRequests(now: number): Promise<void> {
    await this.db.run(
      "UPDATE requests SET status = 'expired' WHERE status = 'pending' AND expires_at IS NOT NULL AND expires_at < ?",
      [now]);
  }

  // Highest seq each member has acked (read receipts).
  async readStatus(roomId: string): Promise<{ member_id: string; acked_seq: number }[]> {
    return this.db.all(
      `SELECT a.member_id AS member_id, MAX(m.seq) AS acked_seq
       FROM acks a JOIN messages m ON m.id = a.message_id
       WHERE m.room_id = ? GROUP BY a.member_id`,
      [roomId]);
  }
}
