import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  randomBytes,
  createHash,
  scrypt as derive,
  timingSafeEqual,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import { promisify } from "node:util";
import type {
  Account,
  MessagePage,
  BrowserHandoff,
  BrowserSession,
  SavedRoom,
  RoomInvitation,
} from "../shared/directory.js";

const scrypt = promisify(derive);
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const random = () => randomBytes(16).toString("hex");
const secret = () => randomBytes(32).toString("hex");
const sessionLifetime = 30 * 86400000;
const anonymousBrowserLifetime = 15 * 60000;
export class DirectoryError extends Error {
  constructor(
    message: string,
    readonly status = 400,
  ) {
    super(message);
  }
}
function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > max)
    throw new DirectoryError("Check the required fields.");
  return value.trim();
}
function credentials(body: Record<string, unknown>) {
  const username = text(body.username, 32).toLowerCase();
  if (!/^[a-z0-9][a-z0-9_.-]{2,31}$/.test(username))
    throw new DirectoryError(
      "Use 3–32 letters, numbers, dots, underscores or hyphens for the username.",
    );
  if (
    typeof body.password !== "string" ||
    Array.from(body.password).length < 3 ||
    body.password.length > 128
  )
    throw new DirectoryError("Use a password of 3–128 characters.");
  return { username, password: body.password };
}
type Row = Record<string, string | number | null | Uint8Array>;
const account = (row: Row): Account => ({
  id: String(row.id),
  username: String(row.username),
  name: String(row.name),
});

// Transport sessions remain ephemeral. Accounts and room membership have their
// own lifetime and survive an empty room, process restart and container rebuild.
export class Directory {
  private db: DatabaseSync;
  private key: Buffer;
  private hashing = 0;
  constructor(
    directory?: string,
    private readonly now = Date.now,
  ) {
    if (directory) {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const keyPath = join(directory, "rooms.key");
      if (!existsSync(keyPath)) {
        if (existsSync(join(directory, "directory.sqlite")))
          throw new Error(
            "Room encryption key is missing. Restore rooms.key from the same backup as directory.sqlite.",
          );
        try {
          writeFileSync(keyPath, randomBytes(32), { flag: "wx", mode: 0o600 });
        } catch (error) {
          if (!existsSync(keyPath)) throw error;
        }
      }
      this.key = readFileSync(keyPath);
    } else this.key = randomBytes(32);
    if (this.key.length !== 32) throw new Error("Invalid room encryption key");
    this.db = new DatabaseSync(directory ? join(directory, "directory.sqlite") : ":memory:");
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT NOT NULL, salt TEXT NOT NULL, password TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS saved_rooms (id TEXT PRIMARY KEY, name TEXT NOT NULL, secret TEXT NOT NULL, host TEXT NOT NULL, port INTEGER NOT NULL, owner_id TEXT NOT NULL REFERENCES users(id));
      CREATE TABLE IF NOT EXISTS deleted_rooms (id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS members (room_id TEXT NOT NULL REFERENCES saved_rooms(id), user_id TEXT NOT NULL REFERENCES users(id), participant TEXT NOT NULL, PRIMARY KEY(room_id, user_id));
      CREATE TABLE IF NOT EXISTS room_invitations (id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES saved_rooms(id), user_id TEXT NOT NULL REFERENCES users(id), inviter_id TEXT NOT NULL REFERENCES users(id), created INTEGER NOT NULL, UNIQUE(room_id, user_id));
      CREATE TABLE IF NOT EXISTS room_messages (
        id INTEGER PRIMARY KEY, room_id TEXT NOT NULL REFERENCES saved_rooms(id),
        author_id TEXT NOT NULL REFERENCES users(id), client_id TEXT NOT NULL,
        body TEXT NOT NULL, created INTEGER NOT NULL, UNIQUE(room_id, author_id, client_id)
      );
      CREATE INDEX IF NOT EXISTS room_messages_history ON room_messages(room_id, id);
      CREATE TABLE IF NOT EXISTS browser_sessions (id TEXT PRIMARY KEY, csrf TEXT NOT NULL, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_grants (browser_id TEXT NOT NULL REFERENCES browser_sessions(id) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL, PRIMARY KEY(browser_id, user_id));
      CREATE TABLE IF NOT EXISTS browser_tickets (id TEXT PRIMARY KEY, source_session TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id), room_id TEXT NOT NULL REFERENCES saved_rooms(id), expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS browser_handoffs (id TEXT PRIMARY KEY, browser_id TEXT NOT NULL REFERENCES browser_sessions(id) ON DELETE CASCADE, source_session TEXT NOT NULL REFERENCES sessions(token) ON DELETE CASCADE, user_id TEXT NOT NULL REFERENCES users(id), room_id TEXT NOT NULL REFERENCES saved_rooms(id), expires INTEGER NOT NULL);
    `);
  }
  private seal(code: string) {
    const nonce = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", this.key, nonce);
    const data = Buffer.concat([cipher.update(code, "utf8"), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString("base64");
  }
  private open(secret: string) {
    const bytes = Buffer.from(secret, "base64"),
      decipher = createDecipheriv("aes-256-gcm", this.key, bytes.subarray(0, 12));
    decipher.setAuthTag(bytes.subarray(12, 28));
    return Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8");
  }
  private async verifyCredentials(body: Record<string, unknown>, register: boolean) {
    const { username, password } = credentials(body);
    if (this.hashing >= 4) throw new DirectoryError("Sign-in is busy. Try again shortly.", 429);
    const row = this.db.prepare("SELECT * FROM users WHERE username = ?").get(username) as
      | Row
      | undefined;
    const salt = register ? random() : String(row?.salt || "missing-account");
    this.hashing++;
    let derived: Buffer;
    try {
      derived = (await scrypt(password, salt, 64)) as Buffer;
    } finally {
      this.hashing--;
    }
    let user: Account;
    if (register) {
      if (row) throw new DirectoryError("That username is already registered.", 409);
      if (Number(this.db.prepare("SELECT count(*) AS n FROM users").get()!.n) >= 10000)
        throw new DirectoryError("Account registration is full.", 503);
      user = { id: random(), username, name: text(body.name || username, 60) };
      try {
        this.db
          .prepare("INSERT INTO users VALUES (?, ?, ?, ?, ?)")
          .run(user.id, username, user.name, salt, derived.toString("hex"));
      } catch (error) {
        if (this.db.prepare("SELECT id FROM users WHERE username = ?").get(username))
          throw new DirectoryError("That username is already registered.", 409);
        throw error;
      }
    } else {
      if (!row || !timingSafeEqual(derived, Buffer.from(String(row.password), "hex")))
        throw new DirectoryError("Incorrect username or password.", 401);
      user = account(row);
    }
    return user;
  }
  async authenticate(body: Record<string, unknown>, register: boolean) {
    const user = await this.verifyCredentials(body, register);
    this.cleanup();
    const token = secret();
    this.db
      .prepare("INSERT INTO sessions VALUES (?, ?, ?)")
      .run(hash(token), user.id, this.now() + sessionLifetime);
    return { user, token };
  }
  user(token: string): Account {
    if (!/^[a-f0-9]{64}$/.test(token)) throw new DirectoryError("Sign in to your account.", 401);
    const row = this.db
      .prepare(
        "SELECT u.* FROM users u JOIN sessions s ON s.user_id = u.id WHERE s.token = ? AND s.expires > ?",
      )
      .get(hash(token), this.now()) as Row | undefined;
    if (!row) throw new DirectoryError("Your session has expired. Sign in again.", 401);
    return account(row);
  }
  logout(token: string) {
    this.db.prepare("DELETE FROM sessions WHERE token = ?").run(hash(token));
  }
  private cleanup() {
    for (const table of [
      "browser_handoffs",
      "browser_tickets",
      "browser_grants",
      "browser_sessions",
      "sessions",
    ])
      this.db.prepare(`DELETE FROM ${table} WHERE expires <= ?`).run(this.now());
  }
  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  private browser(token: string): Row {
    const row = /^[a-f0-9]{64}$/.test(token)
      ? (this.db
          .prepare("SELECT * FROM browser_sessions WHERE id = ? AND expires > ?")
          .get(hash(token), this.now()) as Row | undefined)
      : undefined;
    if (!row) throw new DirectoryError("Your browser session has expired. Reload this page.", 401);
    return row;
  }
  browserSession(token: string): BrowserSession {
    const browser = this.browser(token);
    const accounts = this.db
      .prepare(
        "SELECT u.* FROM users u JOIN browser_grants g ON g.user_id = u.id WHERE g.browser_id = ? AND g.expires > ? ORDER BY u.username",
      )
      .all(browser.id, this.now()) as Row[];
    return { accounts: accounts.map(account), csrf: String(browser.csrf) };
  }
  startBrowser(token = "", resetExpired = false) {
    this.cleanup();
    try {
      return { token, created: false, ...this.browserSession(token) };
    } catch (error) {
      if (!(error instanceof DirectoryError) || error.status !== 401) throw error;
      // A stale in-flight request must not replace another tab's rotated cookie.
      if (token && !resetExpired) throw error;
    }
    if (Number(this.db.prepare("SELECT count(*) AS n FROM browser_sessions").get()!.n) >= 10000) {
      // Anonymous page visits must not reserve every sign-in slot. Keep sessions
      // with an account or an unfinished native handoff until their own expiry.
      const disposable = this.db
        .prepare(
          `SELECT s.id FROM browser_sessions s
           WHERE NOT EXISTS (SELECT 1 FROM browser_grants g WHERE g.browser_id = s.id)
             AND NOT EXISTS (SELECT 1 FROM browser_handoffs h WHERE h.browser_id = s.id)
           ORDER BY s.expires, s.id LIMIT 1`,
        )
        .get();
      if (!disposable)
        throw new DirectoryError("The sign-in service is busy. Try again shortly.", 503);
      this.db.prepare("DELETE FROM browser_sessions WHERE id = ?").run(disposable.id);
    }
    const next = secret();
    this.db
      .prepare("INSERT INTO browser_sessions VALUES (?, ?, ?)")
      .run(hash(next), secret(), this.now() + anonymousBrowserLifetime);
    return { token: next, created: true, ...this.browserSession(next) };
  }
  checkBrowserCsrf(token: string, csrf: string) {
    const browser = this.browser(token);
    if (
      !/^[a-f0-9]{64}$/.test(csrf) ||
      !timingSafeEqual(Buffer.from(csrf), Buffer.from(String(browser.csrf)))
    )
      throw new DirectoryError("Reload this page before trying again.", 403);
  }
  browserUser(token: string, userId: string): Account {
    const user = this.browserSession(token).accounts.find((entry) => entry.id === userId);
    if (!user) throw new DirectoryError("Select a signed-in account.", 401);
    return user;
  }
  private grantBrowser(token: string, user: Account, renew = false) {
    const browser = this.browser(token);
    const session = this.browserSession(token);
    if (!session.accounts.some((entry) => entry.id === user.id) && session.accounts.length >= 16)
      throw new DirectoryError("Sign out of an account before adding another.", 409);
    if (!renew && session.accounts.some((entry) => entry.id === user.id))
      return { ...this.browserSession(token), user, cookieToken: undefined };
    const expires = this.now() + sessionLifetime;
    this.db
      .prepare(
        "INSERT INTO browser_grants VALUES (?, ?, ?) ON CONFLICT(browser_id, user_id) DO UPDATE SET expires = excluded.expires",
      )
      .run(browser.id, user.id, expires);
    // The pre-authentication cookie never becomes an authenticated credential.
    // Preserve CSRF and grants so other tabs keep working with the new cookie.
    const cookieToken = secret(),
      next = hash(cookieToken);
    this.db
      .prepare("INSERT INTO browser_sessions VALUES (?, ?, ?)")
      .run(next, browser.csrf, expires);
    this.db
      .prepare("UPDATE browser_grants SET browser_id = ? WHERE browser_id = ?")
      .run(next, browser.id);
    this.db
      .prepare("UPDATE browser_handoffs SET browser_id = ? WHERE browser_id = ?")
      .run(next, browser.id);
    this.db.prepare("DELETE FROM browser_sessions WHERE id = ?").run(browser.id);
    return { ...this.browserSession(cookieToken), user, cookieToken };
  }
  async authenticateBrowser(token: string, body: Record<string, unknown>, register: boolean) {
    this.browser(token);
    const user = await this.verifyCredentials(body, register);
    return this.transaction(() => this.grantBrowser(token, user, true));
  }
  importBrowser(token: string, bearer: string) {
    return this.transaction(() => this.grantBrowser(token, this.user(bearer), true));
  }
  logoutBrowser(token: string, userId: string) {
    const browser = this.browser(token);
    this.db
      .prepare("DELETE FROM browser_grants WHERE browser_id = ? AND user_id = ?")
      .run(browser.id, userId);
    this.db
      .prepare("DELETE FROM browser_handoffs WHERE browser_id = ? AND user_id = ?")
      .run(browser.id, userId);
    return this.browserSession(token);
  }
  private handoffRoom(userId: string, roomId: string): Pick<SavedRoom, "id" | "name"> {
    const room = this.db
      .prepare(
        "SELECT r.id, r.name FROM saved_rooms r JOIN members m ON m.room_id = r.id WHERE r.id = ? AND m.user_id = ?",
      )
      .get(roomId, userId);
    if (!room) throw new DirectoryError("This account cannot open that saved room.", 403);
    return { id: String(room.id), name: String(room.name) };
  }
  messages(
    user: Account,
    room: string,
    direction: "before" | "after",
    cursor?: number,
  ): MessagePage {
    this.handoffRoom(user.id, room);
    const forward = direction === "after";
    const rows = this.db
      .prepare(`SELECT m.id AS sequence, u.id, u.username, u.name, m.body, m.created
      FROM room_messages m JOIN users u ON u.id = m.author_id
      WHERE m.room_id = ? AND m.id ${forward ? ">" : "<"} ?
      ORDER BY m.id ${forward ? "ASC" : "DESC"} LIMIT 51`)
      .all(room, cursor ?? (forward ? 0 : Number.MAX_SAFE_INTEGER)) as Row[];
    const page = rows.slice(0, 50);
    return {
      more: rows.length > page.length,
      messages: (forward ? page : page.reverse()).map((row) => ({
        id: Number(row.sequence),
        author: account(row),
        createdAt: Number(row.created),
        text: this.open(String(row.body)),
      })),
    };
  }
  postMessage(user: Account, room: string, body: Record<string, unknown>) {
    this.handoffRoom(user.id, room);
    const message = text(body.text, 2000);
    if (typeof body.clientId !== "string" || !/^[a-f0-9]{32}$/.test(body.clientId))
      throw new DirectoryError("Invalid message identifier.");
    const insertion = this.db
      .prepare(`INSERT INTO room_messages(room_id, author_id, client_id, body, created)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(room_id, author_id, client_id) DO NOTHING`)
      .run(room, user.id, body.clientId, this.seal(message), this.now());
    if (!insertion.changes) {
      const existing = this.db
        .prepare("SELECT body FROM room_messages WHERE room_id=? AND author_id=? AND client_id=?")
        .get(room, user.id, body.clientId)!;
      if (this.open(String(existing.body)) !== message)
        throw new DirectoryError("Message identifier already used.", 409);
    }
  }
  createBrowserHandoff(bearer: string, roomId: string) {
    const user = this.user(bearer);
    this.handoffRoom(user.id, roomId);
    this.cleanup();
    if (
      Number(
        this.db
          .prepare(
            "SELECT (SELECT count(*) FROM browser_tickets) + (SELECT count(*) FROM browser_handoffs) AS n",
          )
          .get()!.n,
      ) >= 10000
    )
      throw new DirectoryError("The browser sign-in service is busy. Try again shortly.", 503);
    const source = hash(bearer);
    const count = Number(
      this.db
        .prepare(
          "SELECT (SELECT count(*) FROM browser_tickets WHERE source_session = ?) + (SELECT count(*) FROM browser_handoffs WHERE source_session = ?) AS n",
        )
        .get(source, source)!.n,
    );
    if (count >= 8)
      throw new DirectoryError("Too many pending browser opens. Try again in a minute.", 429);
    const ticket = secret();
    this.db
      .prepare("INSERT INTO browser_tickets VALUES (?, ?, ?, ?, ?)")
      .run(hash(ticket), source, user.id, roomId, this.now() + 60000);
    return { ticket, expiresIn: 60 };
  }
  private handoffSource(row: Row) {
    const user = this.db
      .prepare(
        "SELECT u.* FROM users u JOIN sessions s ON s.user_id = u.id WHERE s.token = ? AND u.id = ? AND s.expires > ?",
      )
      .get(row.source_session, row.user_id, this.now()) as Row | undefined;
    if (!user) throw new DirectoryError("Open this room again from the application.", 401);
    const result = account(user);
    return { user: result, room: this.handoffRoom(result.id, String(row.room_id)) };
  }
  prepareBrowserHandoff(token: string, ticket: string, activeAccount: string): BrowserHandoff {
    const browser = this.browser(token);
    if (!/^[a-f0-9]{64}$/.test(ticket))
      throw new DirectoryError(
        "This browser link is invalid. Open the room again from the application.",
        400,
      );
    return this.transaction(() => {
      const row = this.db
        .prepare("DELETE FROM browser_tickets WHERE id = ? AND expires > ? RETURNING *")
        .get(hash(ticket), this.now()) as Row | undefined;
      if (!row)
        throw new DirectoryError(
          "This browser link expired or was already used. Open the room again from the application.",
          410,
        );
      const { user, room } = this.handoffSource(row);
      const handoffId = secret();
      this.db
        .prepare("INSERT INTO browser_handoffs VALUES (?, ?, ?, ?, ?, ?)")
        .run(hash(handoffId), browser.id, row.source_session, user.id, room.id, row.expires);
      return {
        handoffId,
        user,
        room,
        confirmationRequired:
          activeAccount !== user.id ||
          !this.browserSession(token).accounts.some((entry) => entry.id === user.id),
      };
    });
  }
  confirmBrowserHandoff(token: string, handoffId: string) {
    const browser = this.browser(token);
    if (!/^[a-f0-9]{64}$/.test(handoffId)) throw new DirectoryError("Invalid browser sign-in.");
    return this.transaction(() => {
      const row = this.db
        .prepare(
          "DELETE FROM browser_handoffs WHERE id = ? AND browser_id = ? AND expires > ? RETURNING *",
        )
        .get(hash(handoffId), browser.id, this.now()) as Row | undefined;
      if (!row)
        throw new DirectoryError(
          "This browser sign-in expired or was already completed. Open the room again from the application.",
          410,
        );
      const { user, room } = this.handoffSource(row);
      return { ...this.grantBrowser(token, user), rooms: this.rooms(user), selected: room.id };
    });
  }
  rooms(user: Account): SavedRoom[] {
    const rows = this.db
      .prepare(
        "SELECT r.*, m.participant FROM saved_rooms r JOIN members m ON m.room_id = r.id WHERE m.user_id = ? ORDER BY r.name COLLATE NOCASE, r.id",
      )
      .all(user.id) as Row[];
    return rows.map((row) => ({
      id: String(row.id),
      name: String(row.name),
      code: this.open(String(row.secret)),
      host: String(row.host),
      port: Number(row.port),
      owner: row.owner_id === user.id,
      participant: String(row.participant),
      members: (
        this.db
          .prepare(
            "SELECT u.id, u.username, u.name FROM users u JOIN members m ON m.user_id = u.id WHERE m.room_id = ? ORDER BY u.username",
          )
          .all(row.id) as Row[]
      ).map(account),
    }));
  }
  save(user: Account, body: Record<string, unknown>, create: boolean) {
    const code = text(body.code, 32).toLowerCase();
    if (!/^[a-f0-9]{32}$/.test(code)) throw new DirectoryError("Invalid room invitation.");
    const id = hash(`ShareStream-call-room-v1:${code}`);
    if (this.roomDeleted(id)) throw new DirectoryError("This room was deleted.", 410);
    const existing = this.db.prepare("SELECT id FROM saved_rooms WHERE id = ?").get(id);
    if (existing && create)
      throw new DirectoryError("This room already exists. Save its invitation instead.", 409);
    if (!existing) {
      if (Number(this.db.prepare("SELECT count(*) AS n FROM saved_rooms").get()!.n) >= 10000)
        throw new DirectoryError("The saved room service is full.", 503);
      this.checkUserLimit(user.id);
      const host = text(body.host || "stream.whitesquirrel.digital", 253);
      const port = Number(body.port ?? 48100);
      if (!/^[a-z\d.-]{1,253}$/i.test(host) || !Number.isInteger(port) || port < 1 || port > 65535)
        throw new DirectoryError("Invalid relay address.");
      this.db
        .prepare("INSERT INTO saved_rooms VALUES (?, ?, ?, ?, ?, ?)")
        .run(id, text(body.name || "Music room", 60), this.seal(code), host, port, user.id);
    }
    this.addMember(id, user.id);
    return id;
  }
  roomDeleted(room: string) {
    return !!this.db.prepare("SELECT 1 FROM deleted_rooms WHERE id = ?").get(room);
  }
  leaveRoom(user: Account, room: string) {
    this.transaction(() => {
      this.handoffRoom(user.id, room);
      const owner = this.db.prepare("SELECT owner_id FROM saved_rooms WHERE id = ?").get(room);
      // The creator can disconnect and return to manage the room later.
      if (owner?.owner_id === user.id) return;
      this.db
        .prepare("DELETE FROM browser_handoffs WHERE user_id = ? AND room_id = ?")
        .run(user.id, room);
      this.db
        .prepare("DELETE FROM browser_tickets WHERE user_id = ? AND room_id = ?")
        .run(user.id, room);
      this.db.prepare("DELETE FROM members WHERE user_id = ? AND room_id = ?").run(user.id, room);
    });
  }
  deleteRoom(user: Account, room: string) {
    this.transaction(() => {
      const row = this.db.prepare("SELECT owner_id FROM saved_rooms WHERE id = ?").get(room);
      if (row?.owner_id !== user.id)
        throw new DirectoryError("Only the room creator can delete this room.", 403);
      for (const table of [
        "browser_handoffs",
        "browser_tickets",
        "room_invitations",
        "room_messages",
        "members",
      ])
        this.db.prepare(`DELETE FROM ${table} WHERE room_id = ?`).run(room);
      this.db.prepare("DELETE FROM saved_rooms WHERE id = ?").run(room);
      this.db.prepare("INSERT INTO deleted_rooms VALUES (?)").run(room);
    });
  }
  private addMember(room: string, user: string) {
    const existing = this.db
      .prepare("SELECT 1 FROM members WHERE room_id = ? AND user_id = ?")
      .get(room, user);
    if (existing) return;
    this.checkUserLimit(user);
    const size = this.db.prepare("SELECT count(*) AS n FROM members WHERE room_id = ?").get(room)!;
    if (Number(size.n) >= 64)
      throw new DirectoryError("This room has reached its saved member limit.", 409);
    this.db.prepare("INSERT INTO members VALUES (?, ?, ?)").run(room, user, random());
  }
  private checkUserLimit(user: string) {
    if (
      Number(this.db.prepare("SELECT count(*) AS n FROM members WHERE user_id = ?").get(user)!.n) >=
      100
    )
      throw new DirectoryError("This account has reached its limit of 100 saved rooms.", 409);
  }
  manage(user: Account, room: string, body: Record<string, unknown>, invite: boolean) {
    const row = this.db.prepare("SELECT owner_id FROM saved_rooms WHERE id = ?").get(room);
    if (!row || row.owner_id !== user.id)
      throw new DirectoryError("Only the room creator can manage this room.", 403);
    if (invite) {
      const target = this.db
        .prepare("SELECT id FROM users WHERE username = ?")
        .get(text(body.username, 32).toLowerCase());
      if (!target) throw new DirectoryError("No account has that username.", 404);
      const targetId = String(target.id);
      if (
        this.db
          .prepare("SELECT 1 FROM members WHERE room_id = ? AND user_id = ?")
          .get(room, targetId)
      )
        throw new DirectoryError("This person has already joined the room.", 409);
      if (
        Number(
          this.db
            .prepare("SELECT count(*) AS n FROM room_invitations WHERE user_id = ?")
            .get(targetId)!.n,
        ) >= 100
      )
        throw new DirectoryError("This person has too many pending invitations.", 409);
      this.db
        .prepare(
          "INSERT INTO room_invitations VALUES (?, ?, ?, ?, ?) ON CONFLICT(room_id, user_id) DO NOTHING",
        )
        .run(random(), room, targetId, user.id, this.now());
    } else
      this.db
        .prepare("UPDATE saved_rooms SET name = ? WHERE id = ?")
        .run(text(body.name, 60), room);
  }
  invitations(user: Account): RoomInvitation[] {
    return (
      this.db
        .prepare(`SELECT i.id, i.created, r.id AS room_id, r.name AS room_name,
      u.id AS inviter_id, u.username, u.name FROM room_invitations i
      JOIN saved_rooms r ON r.id = i.room_id JOIN users u ON u.id = i.inviter_id
      WHERE i.user_id = ? ORDER BY i.created DESC`)
        .all(user.id) as Row[]
    ).map((row) => ({
      id: String(row.id),
      room: { id: String(row.room_id), name: String(row.room_name) },
      from: { id: String(row.inviter_id), username: String(row.username), name: String(row.name) },
      createdAt: Number(row.created),
    }));
  }
  respondToInvitation(user: Account, id: string, accept: boolean): string | undefined {
    return this.transaction(() => {
      const invitation = this.db
        .prepare("SELECT room_id FROM room_invitations WHERE id = ? AND user_id = ?")
        .get(id, user.id);
      if (!invitation) throw new DirectoryError("This invitation is no longer available.", 404);
      const room = String(invitation.room_id);
      if (accept) this.addMember(room, user.id);
      this.db.prepare("DELETE FROM room_invitations WHERE id = ? AND user_id = ?").run(id, user.id);
      return accept ? room : undefined;
    });
  }
  close() {
    this.db.close();
  }
}
