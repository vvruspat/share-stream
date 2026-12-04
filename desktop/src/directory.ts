import { readFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import type {
  Account,
  MessagePage,
  SavedAccount,
  SavedRoom,
  RoomInvitation,
} from "../../web/shared/directory.js" with { "resolution-mode": "import" };
import type { DesktopModel, DesktopLaunch } from "../../web/shared/desktop.js" with {
  "resolution-mode": "import",
};

export type NativeState = {
  accounts: SavedAccount[];
  active?: string;
  room?: DesktopLaunch;
  musicRoom?: DesktopLaunch | null;
  launch?: DesktopLaunch & { id: string; panel?: string };
};
export type Helper = (command: Record<string, unknown>) => Promise<unknown>;
export function serverOrigin(value: string): string {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  )
    throw new Error("The account server must use HTTPS.");
  return url.origin;
}
export function permittedRequest(path: string, method: string): boolean {
  return (
    (method === "GET" && ["/api/rooms", "/api/invitations"].includes(path)) ||
    (method === "POST" && /^\/api\/accounts\/(login|register|logout)$/.test(path)) ||
    (method === "POST" && ["/api/rooms", "/api/rooms/accept"].includes(path)) ||
    (["PATCH", "DELETE"].includes(method) && /^\/api\/rooms\/[a-f0-9]{64}$/.test(path)) ||
    (method === "POST" && /^\/api\/rooms\/[a-f0-9]{64}\/(invitations|leave)$/.test(path)) ||
    (method === "POST" && /^\/api\/invitations\/[a-f0-9]{32}\/(accept|decline)$/.test(path))
  );
}
export class DesktopDirectory extends EventEmitter {
  model: DesktopModel = {
    accounts: [],
    active: "",
    rooms: [],
    invitations: [],
    launch: null,
    error: "",
  };
  private state: NativeState = { accounts: [] };
  private snapshot = "";
  private lastLaunch = "";
  private refreshed = 0;
  private polling = false;
  private roomWrites: Promise<unknown> = Promise.resolve();
  constructor(
    readonly origin: string,
    private readonly file: string,
    private readonly helper: Helper,
  ) {
    super();
  }
  private changed() {
    this.emit("model", this.model);
  }
  private async api(path: string, method = "GET", body?: unknown, credential = this.credential()) {
    const response = await fetch(this.origin + path, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(credential ? { Authorization: `Bearer ${credential}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(10000),
      redirect: "error",
    });
    const data = (await response.json()) as {
      messages?: MessagePage["messages"];
      more?: boolean;
      error?: string;
      user?: Account;
      token?: string;
      rooms?: SavedRoom[];
      invitations?: RoomInvitation[];
      selected?: string;
    };
    if (!response.ok) {
      if (response.status === 401 && credential) {
        const expired = this.state.accounts.find((a) => a.token === credential);
        if (expired) {
          await this.helper({ operation: "remove", id: expired.user.id, token: credential });
          await this.syncLocal();
        }
      }
      throw new Error(data.error || "Account service unavailable.");
    }
    return data;
  }
  private credential() {
    return this.state.accounts.find((a) => a.user.id === this.model.active)?.token || "";
  }
  async refreshLocal() {
    try {
      await this.syncLocal();
    } catch (error) {
      this.model = { ...this.model, error: (error as Error).message };
      this.changed();
    }
  }
  private async syncLocal(): Promise<NativeState> {
    let state: NativeState = { accounts: [] };
    try {
      const bytes = await readFile(this.file, "utf8");
      if (bytes.length > 262144) throw new Error("Account store is too large.");
      state = JSON.parse(bytes) as NativeState;
      if (!Array.isArray(state.accounts)) throw new Error("Invalid account store.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const snapshot = JSON.stringify([state.accounts, state.active]);
    const changed = this.model.active !== (state.active || "");
    this.state = state;
    if (snapshot !== this.snapshot) {
      this.snapshot = snapshot;
      this.refreshed = 0;
      this.model = {
        ...this.model,
        accounts: state.accounts.map((a) => ({
          id: a.user.id,
          username: a.user.username,
          name: a.user.name,
        })),
        active: state.active || "",
        error: "",
        ...(changed ? { rooms: [], invitations: [], launch: null } : {}),
      };
      this.changed();
    }
    return state;
  }
  async poll(force = false) {
    if (this.polling) return;
    this.polling = true;
    try {
      let state = await this.syncLocal();
      let roomsRefreshed = false;
      if (this.credential() && (force || Date.now() - this.refreshed > 5000)) {
        this.refreshed = Date.now();
        const active = this.model.active,
          previousRooms = this.model.rooms,
          data = await this.api("/api/rooms");
        if (active === this.model.active && this.model.rooms === previousRooms) {
          this.model = {
            ...this.model,
            rooms: data.rooms || [],
            invitations: data.invitations || [],
            error: "",
          };
          roomsRefreshed = true;
          state = await this.syncLocal();
        }
      }
      if (
        state.launch?.id &&
        state.launch.id !== this.lastLaunch &&
        (!state.room ||
          (state.launch.code === state.room.code &&
            state.launch.host === state.room.host &&
            state.launch.port === state.room.port)) &&
        (!state.launch.accountId || state.launch.accountId === this.model.active)
      ) {
        this.lastLaunch = state.launch.id;
        // In 0.8.0 browsing could leave the last call and the selected sidebar room different.
        if (this.model.launch || !state.musicRoom || state.musicRoom.code === state.launch.code) {
          await this.openRoom(state.launch);
          this.emit("launch", state.launch.panel);
        } else if (roomsRefreshed) await this.chooseRoom(this.model.active);
      } else if (roomsRefreshed) {
        await this.chooseRoom(this.model.active);
      } else if (
        !this.model.active &&
        !this.model.launch &&
        state.room &&
        (!state.room.accountId || state.room.accountId === this.model.active)
      ) {
        await this.openRoom(state.room);
      }
    } catch (error) {
      this.model = { ...this.model, error: (error as Error).message };
      this.changed();
    } finally {
      this.polling = false;
    }
  }
  async request(path: string, method = "GET", body?: unknown): Promise<DesktopModel> {
    if (!permittedRequest(path, method) || JSON.stringify(body ?? {}).length > 4096)
      throw new Error("This account operation is not available.");
    if (/^\/api\/accounts\/(login|register)$/.test(path)) {
      const data = await this.api(path, method, body, "");
      await this.helper({ operation: "put", user: data.user, token: data.token });
      await this.syncLocal();
      await this.poll(true);
    } else if (path === "/api/accounts/logout") {
      const id = this.model.active,
        token = this.credential();
      try {
        await this.api(path, method, {});
      } finally {
        await this.helper({ operation: "remove", id, token });
        await this.syncLocal();
        await this.poll(true);
      }
    } else {
      if (!this.credential()) throw new Error("Sign in to your account.");
      const actingAccount = this.model.active;
      const data = await this.api(path, method, body);
      await this.syncLocal();
      if (actingAccount !== this.model.active)
        throw new Error("The active account changed. Try again.");
      this.model = {
        ...this.model,
        rooms: data.rooms || [],
        invitations: data.invitations || [],
        error: "",
      };
      const room = this.model.rooms.find((r) => r.id === data.selected);
      const leftRoomId = path.endsWith("/leave") ? path.split("/")[3] : undefined;
      await this.chooseRoom(actingAccount, room?.code, !!room, leftRoomId);
    }
    return this.model;
  }
  private async chatCredential(account: string, room: string) {
    await this.syncLocal();
    if (
      !this.credential() ||
      account !== this.model.active ||
      !/^[a-f0-9]{64}$/.test(room) ||
      !this.model.rooms.some((saved) => saved.id === room)
    )
      throw new Error("Select a room from your account.");
    return this.credential();
  }
  async messages(
    account: string,
    room: string,
    direction?: string,
    cursor?: number,
  ): Promise<MessagePage> {
    const token = await this.chatCredential(account, room);
    let query = "";
    if (direction !== undefined || cursor !== undefined) {
      if (
        (direction !== "before" && direction !== "after") ||
        !Number.isSafeInteger(cursor) ||
        !cursor ||
        cursor < 1
      )
        throw new Error("Invalid message cursor.");
      query = `?${direction}=${cursor}`;
    }
    const data = await this.api(`/api/rooms/${room}/messages${query}`, "GET", undefined, token);
    if (this.model.active !== account || !Array.isArray(data.messages))
      throw new Error("Could not read room messages.");
    return { messages: data.messages, more: !!data.more };
  }
  async postMessage(account: string, room: string, clientId: string, text: string) {
    const token = await this.chatCredential(account, room);
    if (
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 2000 ||
      typeof clientId !== "string" ||
      !/^[a-f0-9]{32}$/.test(clientId)
    )
      throw new Error("Enter a message of up to 2,000 characters.");
    await this.api(`/api/rooms/${room}/messages`, "POST", { text, clientId }, token);
  }
  async selectAccount(id: string) {
    if (id === this.model.active) return;
    await this.helper({ operation: "select", id });
    await this.syncLocal();
    await this.poll(true);
  }
  chooseRoom(
    account: string,
    code?: string,
    carryCapture = code !== undefined,
    leftRoomId?: string,
  ): Promise<void> {
    const write = this.roomWrites.then(async () => {
      const state = await this.syncLocal();
      if (!account || account !== this.model.active || !this.credential())
        throw new Error("Select a room from your account.");
      // Prefer the last visible sidebar selection when migrating split-room sessions.
      const previous = state.musicRoom === undefined ? state.room : state.musicRoom;
      const roomCode = code ?? (previous?.accountId === account ? previous.code : undefined);
      const selected = this.model.rooms.find((r) => r.code === roomCode && r.id !== leftRoomId);
      if (typeof code === "string" && !selected)
        throw new Error("Choose a room from your account.");
      const route = selected
        ? {
            accountId: account,
            code: selected.code,
            participant: selected.participant,
            roomName: selected.name,
            host: selected.host,
            port: selected.port,
          }
        : null;
      if (route) {
        const matches = (saved?: DesktopLaunch | null) =>
          saved &&
          Object.entries(route).every(
            ([key, value]) => saved[key as keyof DesktopLaunch] === value,
          );
        if (!matches(state.room) || !matches(state.musicRoom))
          await this.helper({ operation: "selectRoom", room: route });
      } else if (state.musicRoom || state.room?.accountId === account) {
        await this.helper({ operation: "clearRoom", accountId: account });
      }
      if (this.model.active !== account) return;
      this.model = {
        ...this.model,
        // A background restore or a native invitation does not move a live screen or mic.
        callSession:
          !carryCapture && route?.code !== this.model.launch?.code
            ? (this.model.callSession ?? 0) + 1
            : this.model.callSession,
        launch: route && {
          ...route,
          name: this.model.accounts.find((a) => a.id === account)?.name,
        },
        error: "",
      };
      this.changed();
    });
    this.roomWrites = write.catch(() => {});
    return write;
  }
  private async openRoom(launch: DesktopLaunch) {
    const actingAccount = this.model.active;
    if (launch.accountId && launch.accountId !== actingAccount)
      throw new Error("The active account changed. Open the room again.");
    if (
      !/^[a-f0-9]{32}$/.test(launch.code) ||
      !/^[a-f0-9]{32}$/.test(launch.participant || "") ||
      !/^[a-z\d.-]{1,253}$/i.test(launch.host) ||
      !Number.isInteger(launch.port) ||
      launch.port < 1 ||
      launch.port > 65535
    )
      throw new Error("The application received an invalid room.");
    let saved = this.model.rooms.find((r) => r.code === launch.code);
    if (this.credential() && !saved) {
      const data = await this.api("/api/rooms/accept", "POST", {
        code: launch.code,
        host: launch.host,
        port: launch.port,
      });
      await this.syncLocal();
      if (actingAccount !== this.model.active)
        throw new Error("The active account changed. Open the room again.");
      this.model.rooms = data.rooms || [];
      saved = this.model.rooms.find((r) => r.code === launch.code);
    }
    if (actingAccount) {
      if (!saved) throw new Error("Choose a room from your account.");
      return this.chooseRoom(actingAccount, saved.code, false);
    }
    await this.syncLocal();
    if (actingAccount !== this.model.active)
      throw new Error("The active account changed. Open the room again.");
    this.model = {
      ...this.model,
      launch: {
        code: launch.code,
        host: launch.host,
        port: launch.port,
        participant: launch.participant,
        roomName: launch.roomName,
        accountId: this.model.active,
        name: this.model.accounts.find((a) => a.id === this.model.active)?.name,
      },
      error: "",
    };
    this.changed();
  }
}
