import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { createHmac, timingSafeEqual, randomBytes } from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { PresenceRegistry, participantId } from "./presence.js";
import { Directory, DirectoryError } from "./directory.js";
import {
  WEB_VERSION,
  MAX_PARTICIPANTS,
  SIGNAL_VERSION,
  type IceServer,
  type JoinFrame,
  type EncryptedSignal,
  type ServerFrame,
} from "../shared/protocol.js";

export function iceServers(
  secret: string,
  host: string,
  peer: string,
  now = Date.now(),
): IceServer[] {
  const username = `${Math.floor(now / 1000) + 3600}:${peer}:${randomBytes(8).toString("hex")}`;
  return [
    { urls: `stun:${host}:3478` },
    ...(secret
      ? [
          {
            urls: [`turn:${host}:3478?transport=udp`, `turn:${host}:3478?transport=tcp`],
            username,
            credential: createHmac("sha1", secret).update(username).digest("base64"),
          },
        ]
      : []),
  ];
}
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
function isJoin(m: unknown): m is JoinFrame {
  return (
    record(m) &&
    m.type === "join" &&
    m.version === SIGNAL_VERSION &&
    typeof m.room === "string" &&
    /^[a-f0-9]{64}$/.test(m.room) &&
    typeof m.id === "string" &&
    /^[a-f0-9]{32}$/.test(m.id) &&
    typeof m.resume === "string" &&
    /^[a-f0-9]{32}$/.test(m.resume)
  );
}
function isSignal(m: unknown): m is EncryptedSignal {
  return (
    record(m) &&
    m.type === "signal" &&
    typeof m.channel === "string" &&
    ["voice", "screen", "control"].includes(m.channel) &&
    typeof m.seq === "number" &&
    Number.isSafeInteger(m.seq) &&
    m.seq >= 1 &&
    typeof m.to === "string" &&
    /^[a-f0-9]{32}$/.test(m.to) &&
    typeof m.nonce === "string" &&
    /^[A-Za-z0-9+/]{16}$/.test(m.nonce) &&
    typeof m.data === "string" &&
    m.data.length >= 24 &&
    m.data.length <= 58000 &&
    /^[A-Za-z0-9+/]+=*$/.test(m.data)
  );
}
interface ServiceOptions {
  dataDir?: string;
  origin?: string | readonly string[];
  turnHost?: string;
  turnSecret?: string;
  maxRooms?: number;
  clientDir?: string;
}
interface Member {
  ws: WebSocket;
  resume: string;
}
export function createService({
  dataDir,
  origin = "http://localhost:48101",
  turnHost = "stream.whitesquirrel.digital",
  turnSecret = "",
  maxRooms = 64,
  clientDir = resolve("dist/client"),
}: ServiceOptions = {}) {
  const directory = new Directory(dataDir);
  const allowedOrigins = typeof origin === "string" ? [origin] : origin;
  // Only explicit loopback development origins may use a non-Secure cookie.
  // Never infer this from forwarded headers supplied with a request.
  const secureBrowserCookies = !allowedOrigins.every((value) => {
    const url = new URL(value);
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  });
  const browserCookieName = secureBrowserCookies
    ? "__Host-sharestream-browser"
    : "sharestream-browser";
  const browserCookie = (token: string) =>
    `${browserCookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000${secureBrowserCookies ? "; Secure" : ""}`;
  const directoryRates = new Map<string, { start: number; count: number }>();
  const rooms = new Map<string, Map<string, Member>>(),
    joins = new Map<string, { start: number; count: number }>();
  const presence = new PresenceRegistry(Date.now, maxRooms);
  const presenceRates = new Map<string, { start: number; count: number }>();
  const headers = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Permissions-Policy": "camera=(), microphone=(self), display-capture=(self)",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  };
  const server = createServer(async (req, res) => {
    if (
      req.url?.startsWith("/api/accounts/") ||
      req.url?.startsWith("/api/browser/") ||
      req.url?.startsWith("/api/rooms") ||
      req.url?.startsWith("/api/invitations")
    ) {
      const reply = (status: number, body: unknown, cookie?: string) =>
        res
          .writeHead(status, {
            ...headers,
            "Content-Type": "application/json",
            ...(cookie ? { "Set-Cookie": cookie } : {}),
          })
          .end(JSON.stringify(body));
      const browserReply = (result: { cookieToken?: string }) => {
        const { cookieToken, ...body } = result;
        reply(200, body, cookieToken ? browserCookie(cookieToken) : undefined);
      };
      try {
        if (req.headers.origin && !allowedOrigins.includes(req.headers.origin))
          throw new DirectoryError("Origin not allowed.", 403);
        const auth = [
          "/api/accounts/register",
          "/api/accounts/login",
          "/api/browser/register",
          "/api/browser/login",
        ].includes(req.url);
        const ip = req.socket.remoteAddress || "unknown";
        // Eight native clients and their browser companions can share one NAT.
        // Session polling has its own budget alongside the existing room poll.
        const chat =
          /^\/api\/rooms\/([a-f0-9]{64})\/messages(?:\?(before|after)=([1-9]\d{0,15}))?$/.exec(
            req.url,
          );
        const key = `${chat ? (req.method === "GET" ? "chat-read" : "chat-write") : auth ? "auth" : req.url.startsWith("/api/browser/") ? "browser" : "rooms"}:${ip}`;
        const previous = directoryRates.get(key),
          now = Date.now();
        const rate =
          !previous || now - previous.start >= 60000 ? { start: now, count: 0 } : previous;
        directoryRates.set(key, rate);
        if (++rate.count > (auth ? 20 : chat && req.method === "GET" ? 1200 : 240))
          throw new DirectoryError("Too many requests. Try again shortly.", 429);
        let body: Record<string, unknown> = {};
        if (req.method === "POST" || req.method === "PATCH") {
          if (!req.headers["content-type"]?.startsWith("application/json"))
            throw new DirectoryError("Expected JSON.", 415);
          req.setEncoding("utf8");
          let raw = "";
          for await (const chunk of req) {
            raw += String(chunk);
            if (raw.length > (chat ? 16384 : 4096))
              throw new DirectoryError("Request too large.", 413);
          }
          const value: unknown = JSON.parse(raw);
          if (!record(value) || Array.isArray(value)) throw new DirectoryError("Invalid request.");
          body = value;
        }
        const field = (name: string) => (typeof body[name] === "string" ? body[name] : "");
        const cookies = (req.headers.cookie || "")
          .split(";")
          .map((part) => part.trim())
          .filter((part) => part.startsWith(`${browserCookieName}=`));
        const browserToken =
          cookies.length === 1 ? cookies[0].slice(browserCookieName.length + 1) : "";
        const token = req.headers.authorization?.replace(/^Bearer /, "") || "";
        const accountId = String(req.headers["x-sharestream-account"] || "");
        const checkBrowserMutation = () => {
          if (!allowedOrigins.includes(req.headers.origin || ""))
            throw new DirectoryError("Origin not allowed.", 403);
          directory.checkBrowserCsrf(browserToken, String(req.headers["x-csrf-token"] || ""));
        };
        if (req.url.startsWith("/api/browser/")) {
          if (
            (req.url === "/api/browser/session" && req.method === "GET") ||
            (req.url === "/api/browser/reset" && req.method === "POST")
          ) {
            const reset = req.method === "POST";
            if (reset && !allowedOrigins.includes(req.headers.origin || ""))
              throw new DirectoryError("Origin not allowed.", 403);
            const session = directory.startBrowser(browserToken, reset);
            reply(
              200,
              { accounts: session.accounts, csrf: session.csrf },
              session.created ? browserCookie(session.token) : undefined,
            );
            return;
          }
          if (req.method !== "POST") throw new DirectoryError("Not found.", 404);
          checkBrowserMutation();
          if (req.url === "/api/browser/login" || req.url === "/api/browser/register")
            browserReply(
              await directory.authenticateBrowser(
                browserToken,
                body,
                req.url === "/api/browser/register",
              ),
            );
          else if (req.url === "/api/browser/import")
            browserReply(directory.importBrowser(browserToken, token));
          else if (req.url === "/api/browser/logout")
            reply(200, directory.logoutBrowser(browserToken, field("accountId")));
          else if (req.url === "/api/browser/handoffs/prepare")
            reply(
              200,
              directory.prepareBrowserHandoff(browserToken, field("ticket"), field("accountId")),
            );
          else if (req.url === "/api/browser/handoffs/confirm")
            browserReply(directory.confirmBrowserHandoff(browserToken, field("handoffId")));
          else throw new DirectoryError("Not found.", 404);
          return;
        }
        if (auth && req.method === "POST") {
          reply(200, await directory.authenticate(body, req.url === "/api/accounts/register"));
          return;
        }
        if (req.url === "/api/accounts/browser-handoffs" && req.method === "POST") {
          reply(200, directory.createBrowserHandoff(token, field("roomId")));
          return;
        }
        if (req.url.startsWith("/api/accounts/") && !token)
          throw new DirectoryError("Sign in to your account.", 401);
        if (!token && req.method !== "GET") checkBrowserMutation();
        const user = token ? directory.user(token) : directory.browserUser(browserToken, accountId);
        if (chat) {
          const [, room, direction, value] = chat;
          if (req.method === "POST" && !direction) {
            directory.postMessage(user, room, body);
            reply(200, { ok: true });
          } else if (req.method === "GET") {
            const cursor = value ? Number(value) : undefined;
            if (cursor !== undefined && !Number.isSafeInteger(cursor))
              throw new DirectoryError("Invalid message cursor.");
            reply(
              200,
              directory.messages(user, room, direction === "after" ? "after" : "before", cursor),
            );
          } else throw new DirectoryError("Not found.", 404);
          return;
        }
        let selected: string | undefined;
        if (req.url === "/api/accounts/logout" && req.method === "POST") directory.logout(token);
        else if (
          (req.url === "/api/rooms" || req.url === "/api/invitations") &&
          req.method === "GET"
        ) {
          /* List below. */
        } else if (
          (req.url === "/api/rooms" || req.url === "/api/rooms/accept") &&
          req.method === "POST"
        )
          selected = directory.save(user, body, req.url === "/api/rooms");
        else if (
          /^\/api\/invitations\/[a-f0-9]{32}\/(accept|decline)$/.test(req.url) &&
          req.method === "POST"
        ) {
          const [, , , id, action] = req.url.split("/");
          selected = directory.respondToInvitation(user, id, action === "accept");
        } else if (req.method === "POST" && /^\/api\/rooms\/[a-f0-9]{64}\/leave$/.test(req.url)) {
          directory.leaveRoom(user, req.url.split("/")[3]);
        } else if (req.method === "DELETE" && /^\/api\/rooms\/[a-f0-9]{64}$/.test(req.url)) {
          const room = req.url.split("/")[3];
          directory.deleteRoom(user, room);
          for (const member of rooms.get(room)?.values() ?? []) {
            send(member.ws, { type: "error", message: "This room was deleted." });
            member.ws.close(1008, "Room deleted");
          }
        } else {
          const match = /^\/api\/rooms\/([a-f0-9]{64})(\/invitations)?$/.exec(req.url);
          if (!match || (match[2] ? req.method !== "POST" : req.method !== "PATCH"))
            throw new DirectoryError("Not found.", 404);
          directory.manage(user, match[1], body, !!match[2]);
        }
        reply(200, {
          user,
          rooms: directory.rooms(user),
          invitations: directory.invitations(user),
          selected,
        });
      } catch (error) {
        reply(
          error instanceof DirectoryError ? error.status : error instanceof SyntaxError ? 400 : 500,
          {
            error:
              error instanceof DirectoryError ? error.message : "Could not complete the request.",
          },
        );
      }
      return;
    }
    if (req.url === "/api/presence" && req.method === "POST") {
      const allowed = typeof origin === "string" ? [origin] : origin;
      if (req.headers.origin && !allowed.includes(req.headers.origin)) {
        res.writeHead(403, headers).end();
        return;
      }
      const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress)
        .split(",")[0]
        .trim();
      const now = Date.now(),
        previous = presenceRates.get(ip);
      const rate = !previous || now - previous.start > 10000 ? { start: now, count: 0 } : previous;
      presenceRates.set(ip, rate);
      if (++rate.count > 240) {
        res.writeHead(429, headers).end();
        return;
      }
      try {
        req.setEncoding("utf8");
        let body = "";
        for await (const chunk of req) {
          body += String(chunk);
          if (body.length > 2048) throw new Error("Request too large");
        }
        const participants = presence.update(JSON.parse(body));
        res
          .writeHead(200, { ...headers, "Content-Type": "application/json" })
          .end(JSON.stringify({ participants }));
      } catch {
        res.writeHead(400, headers).end("Participant information unavailable");
      }
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, headers).end();
      return;
    }
    if (req.url === "/api/health") {
      res.writeHead(200, { ...headers, "Content-Type": "application/json" }).end(
        JSON.stringify({
          ok: true,
          version: WEB_VERSION,
          ...(process.env.SHARE_STREAM_REVISION
            ? { revision: process.env.SHARE_STREAM_REVISION }
            : {}),
        }),
      );
      return;
    }
    // Only built frontend assets are public. Source, configuration, credentials,
    // and arbitrary filesystem paths never fall through to the SPA document.
    const path = req.url?.split("?")[0] || "/";
    const isAsset = /^\/assets\/[A-Za-z0-9_.-]+\.(js|css|svg|woff2?)$/.test(path);
    if (path !== "/" && path !== "/connect" && !isAsset) {
      res.writeHead(404, headers).end("Not found");
      return;
    }
    const filename = path === "/" || path === "/connect" ? "index.html" : path.slice(1);
    const contentType = filename.endsWith(".js")
      ? "text/javascript"
      : filename.endsWith(".css")
        ? "text/css"
        : filename.endsWith(".svg")
          ? "image/svg+xml"
          : filename.endsWith(".woff2")
            ? "font/woff2"
            : "text/html; charset=utf-8";
    try {
      const data = await readFile(join(clientDir, filename));
      res.writeHead(200, {
        ...headers,
        "Content-Type": contentType,
        ...(isAsset ? { "Cache-Control": "public, max-age=31536000, immutable" } : {}),
      });
      res.end(req.method === "HEAD" ? undefined : data);
    } catch {
      res.writeHead(404, headers).end("Not found");
    }
  });
  const wss = new WebSocketServer({ noServer: true, maxPayload: 65536, perMessageDeflate: false });
  const alive = new WeakSet<WebSocket>();
  const send = (ws: WebSocket, data: ServerFrame) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(data));
  };
  server.on("upgrade", (req, socket, head) => {
    if (
      req.url !== "/signal" ||
      ![...allowedOrigins, "sharestream-desktop://app"].includes(req.headers.origin || "") ||
      wss.clients.size >= 512
    ) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const ip = String(req.headers["x-forwarded-for"] || req.socket.remoteAddress)
      .split(",")[0]
      .trim();
    const now = Date.now(),
      rate = joins.get(ip);
    if (rate && now - rate.start < 60000 && rate.count >= 120) {
      socket.destroy();
      return;
    }
    joins.set(
      ip,
      !rate || now - rate.start >= 60000
        ? { start: now, count: 1 }
        : { ...rate, count: rate.count + 1 },
    );
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws));
  });
  wss.on("connection", (ws: WebSocket) => {
    alive.add(ws);
    ws.on("pong", () => {
      alive.add(ws);
    });
    const deadline = setTimeout(() => ws.close(1008, "Join required"), 10000);
    let room: string | undefined,
      id: string | undefined,
      windowStart = Date.now(),
      count = 0;
    ws.on("message", (raw) => {
      try {
        if (Date.now() - windowStart > 1000) {
          windowStart = Date.now();
          count = 0;
        }
        if (++count > 400) throw new Error("Rate limit");
        const m: unknown = JSON.parse(
          (Buffer.isBuffer(raw)
            ? raw
            : Array.isArray(raw)
              ? Buffer.concat(raw)
              : Buffer.from(raw)
          ).toString("utf8"),
        );
        if (!room) {
          if (record(m) && m.type === "join" && m.version !== SIGNAL_VERSION) {
            send(ws, {
              type: "error",
              message: "Chat has been updated. Reload this page to reconnect.",
            });
            ws.close(1008, "Chat update required");
            return;
          }
          if (!isJoin(m)) throw new Error("Invalid join");
          if (directory.roomDeleted(m.room)) {
            send(ws, { type: "error", message: "This room was deleted." });
            ws.close(1008, "Room deleted");
            return;
          }
          let members = rooms.get(m.room);
          if (!members && rooms.size >= maxRooms) {
            send(ws, { type: "error", message: "Service busy. Try again shortly." });
            ws.close(1013);
            return;
          }
          const sameCredential = (entry: Member) =>
            timingSafeEqual(Buffer.from(entry.resume), Buffer.from(m.resume));
          if (members?.has(m.id) && !sameCredential(members.get(m.id)!))
            throw new Error("Invalid session");
          // A fresh tab has a fresh signaling ID (and encryption sequence), but
          // authenticates with the same private participant credential. Replace
          // its old transport rather than consuming the partner's room slot.
          const previous = members && [...members].find(([, entry]) => sameCredential(entry));
          if (!previous && members && members.size >= MAX_PARTICIPANTS) {
            send(ws, { type: "error", message: `This room is full (${MAX_PARTICIPANTS} people).` });
            ws.close(4003);
            return;
          }
          room = m.room;
          id = m.id;
          if (!members) {
            members = new Map();
            rooms.set(room, members);
          }
          if (previous) {
            const [previousId, entry] = previous;
            for (const [other, entry] of members)
              if (other !== previousId) send(entry.ws, { type: "left", id: previousId });
            members.delete(previousId);
            entry.ws.close(4001, "Session resumed");
          }
          members.set(id, { ws, resume: m.resume });
          clearTimeout(deadline);
          send(ws, {
            type: "welcome",
            participants: Object.fromEntries(
              [...members]
                .filter(([peer]) => peer !== id)
                .map(([peer, entry]) => [peer, participantId(entry.resume)]),
            ),
            peers: [...members.keys()].filter((p) => p !== id),
            iceServers: iceServers(turnSecret, turnHost, id),
          });
          for (const [other, entry] of members)
            if (other !== id)
              send(entry.ws, { type: "peer", id, participant: participantId(m.resume) });
          return;
        }
        if (!id || rooms.get(room)?.get(id)?.ws !== ws) return;
        if (record(m) && m.type === "refresh") {
          send(ws, { type: "ice", iceServers: iceServers(turnSecret, turnHost, id) });
          return;
        }
        if (!isSignal(m)) throw new Error("Invalid signal");
        const target = rooms.get(room)?.get(m.to);
        if (target && m.to !== id)
          send(target.ws, {
            type: "signal",
            from: id,
            to: m.to,
            channel: m.channel,
            seq: m.seq,
            nonce: m.nonce,
            data: m.data,
          });
      } catch {
        ws.close(1008, "Invalid message");
      }
    });
    ws.on("close", () => {
      clearTimeout(deadline);
      if (!room || !id) return;
      const members = rooms.get(room);
      if (members?.get(id)?.ws !== ws) return;
      members.delete(id);
      for (const entry of members.values()) send(entry.ws, { type: "left", id });
      if (!members.size) rooms.delete(room);
    });
    ws.on("error", () => {});
  });
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.has(ws)) ws.terminate();
      else {
        alive.delete(ws);
        ws.ping();
      }
    }
    for (const [ip, rate] of joins) if (Date.now() - rate.start > 60000) joins.delete(ip);
    for (const [ip, rate] of presenceRates)
      if (Date.now() - rate.start > 10000) presenceRates.delete(ip);
    for (const [key, rate] of directoryRates)
      if (Date.now() - rate.start > 60000) directoryRates.delete(key);
    presence.prune();
  }, 15000);
  return {
    server,
    rooms,
    async close() {
      clearInterval(heartbeat);
      for (const ws of wss.clients) ws.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
      directory.close();
    },
  };
}
