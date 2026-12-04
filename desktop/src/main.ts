import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  net,
  Notification,
  protocol,
  session,
} from "electron";
import type { IpcMainInvokeEvent, IpcMainEvent } from "electron";
import { spawn } from "node:child_process";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MusicReceiver, type MusicRoute } from "./musicReceiver.js";
import { announceDesktop } from "./musicPresence.js";
import { DesktopDirectory, serverOrigin } from "./directory.js";
import type { DesktopWindow } from "../../web/shared/desktop.js" with {
  "resolution-mode": "import",
};

const origin = serverOrigin(
  process.env.SHARE_STREAM_DIRECTORY_URL || "https://stream.whitesquirrel.digital",
);
const appOrigin = "sharestream-desktop://app";
const development = !app.isPackaged ? process.env.SHARE_STREAM_DESKTOP_RENDERER_URL : undefined;
if (development && !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(development))
  throw new Error("The development renderer must use loopback.");
const rendererOrigin = development || appOrigin;
const project = resolve(__dirname, "../../../..");
if (process.env.SHARE_STREAM_DESKTOP_USER_DATA)
  app.setPath("userData", process.env.SHARE_STREAM_DESKTOP_USER_DATA);
app.setName("Share Stream Chat");
protocol.registerSchemesAsPrivileged([
  {
    scheme: "sharestream-desktop",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);
const windows = new Map<string, BrowserWindow>();
const snapshots = new Map<string, unknown>();
const panels = new Set<DesktopWindow>([
  "rooms",
  "account",
  "create",
  "join",
  "rename",
  "invite",
  "notifications",
  "settings",
  "participants",
]);
let directory: DesktopDirectory;
let timer: ReturnType<typeof setInterval>;
let quitting = false;
let endMusicPresence: (() => void) | undefined;

const receivers = new Map<string, MusicReceiver>();
function helperBinary() {
  if (app.isPackaged) return join(process.resourcesPath, "bin", "session_helper");
  return process.env.SHARE_STREAM_SESSION_HELPER || join(project, "build", "session_helper");
}
function helper(command?: Record<string, unknown>, timeoutMs = 5000): Promise<any> {
  return new Promise((accept, reject) => {
    const child = spawn(helperBinary(), command ? [] : ["--paths"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    const timeout = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (data) => {
      output += String(data);
      if (output.length > 1048576) child.kill();
    });
    child.on("error", () => {
      clearTimeout(timeout);
      reject(new Error("The shared session helper is unavailable. Reinstall Share Stream Chat."));
    });
    child.stdin.on("error", () =>
      reject(new Error("The shared session helper could not receive the change.")),
    );
    child.on("close", (code) => {
      clearTimeout(timeout);
      try {
        const response = JSON.parse(output);
        if (code !== 0) throw new Error(response.error || "Could not update the shared session.");
        accept(response);
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.end(command ? JSON.stringify(command) + "\n" : undefined);
  });
}
let checkingUpdates = false;
async function checkUpdates(automatic = false): Promise<string> {
  if (checkingUpdates) return "An update check is in progress.";
  checkingUpdates = true;
  try {
    const update = await helper({ operation: automatic ? "startupUpdate" : "checkUpdate" }, 30000);
    if (!update.available || quitting) return update.message;
    const choice = await dialog.showMessageBox(show("main"), {
      type: "info",
      message: update.message,
      detail: "Save your DAW session before updating Share Stream Chat and the plug-in.",
      buttons: ["Later", "Download and install"],
      defaultId: 0,
      cancelId: 0,
    });
    if (choice.response !== 1) return update.message;
    const installed = await helper(
      { operation: "installUpdate", expected: update.message },
      600000,
    );
    if (installed.launched) app.quit();
    return installed.message;
  } finally {
    checkingUpdates = false;
  }
}
function trusted(event: IpcMainInvokeEvent | IpcMainEvent) {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (
    !window ||
    event.senderFrame !== event.sender.mainFrame ||
    !event.senderFrame.url.startsWith(rendererOrigin + "/") ||
    ![...windows.values()].includes(window)
  )
    throw new Error("Untrusted application frame.");
  return window;
}
function sender(event: IpcMainEvent) {
  try {
    return trusted(event);
  } catch {
    return null;
  }
}
let stageFullscreen = false;
let ownsFullscreen = false;
function setStageFullscreen(window: BrowserWindow, active: boolean) {
  if (active === stageFullscreen) return active;
  stageFullscreen = active;
  if (active) {
    ownsFullscreen =
      !window.isFullScreen() && !(process.platform === "darwin" && window.isSimpleFullScreen());
  }
  if (ownsFullscreen) {
    if (process.platform === "darwin") window.setSimpleFullScreen(active);
    else window.setFullScreen(active);
  }
  if (!active) ownsFullscreen = false;
  if (!window.webContents.isDestroyed() && !window.webContents.isCrashed())
    window.webContents.send("sharestream:command", "stage-fullscreen", active);
  return active;
}
function show(kind: "main" | DesktopWindow): BrowserWindow {
  const existing = windows.get(kind);
  if (existing && !existing.isDestroyed()) {
    if (!process.env.SHARE_STREAM_DESKTOP_TEST) {
      existing.show();
      existing.focus();
    }
    return existing;
  }
  const window = new BrowserWindow({
    title: kind === "main" ? "Share Stream Chat" : `Share Stream / ${kind}`,
    width: kind === "main" ? 1180 : 560,
    height: kind === "main" ? 820 : 650,
    minWidth: kind === "main" ? 640 : 420,
    minHeight: 420,
    backgroundColor: "#171d25",
    show: !process.env.SHARE_STREAM_DESKTOP_TEST,
    parent: kind === "main" ? undefined : windows.get("main"),
    webPreferences: {
      preload: join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      backgroundThrottling: false,
      additionalArguments: [
        `--sharestream-server=${encodeURIComponent(origin)}`,
        `--sharestream-window=${kind}`,
      ],
    },
  });
  windows.set(kind, window);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event, target) => {
    if (!target.startsWith(rendererOrigin + "/")) event.preventDefault();
  });
  if (kind === "main") {
    window.on("leave-full-screen", () => {
      ownsFullscreen = false;
      setStageFullscreen(window, false);
    });
    window.webContents.on("before-input-event", (event, input) => {
      if (stageFullscreen && input.type === "keyDown" && input.key === "Escape") {
        event.preventDefault();
        setStageFullscreen(window, false);
      }
    });
    window.webContents.on("render-process-gone", () => {
      if (!window.isDestroyed() && stageFullscreen) setStageFullscreen(window, false);
    });
  }
  window.on("closed", () => {
    windows.delete(kind);
    if (kind === "main") {
      stageFullscreen = ownsFullscreen = false;
      stopMusic();
      for (const child of windows.values()) child.close();
    }
  });
  void window.loadURL(`${rendererOrigin}/${development ? "" : "index.html"}?window=${kind}`);
  return window;
}
function musicRoute(): MusicRoute | undefined {
  const model = directory.model;
  const room = model.launch;
  if (room) return { account: model.active, code: room.code, host: room.host, port: room.port };
}
function stopMusic(id?: string) {
  for (const [key, receiver] of receivers) {
    if (id && id !== key) continue;
    receiver.stop();
    receivers.delete(key);
  }
}
function notifyModels() {
  const route = musicRoute();
  for (const receiver of receivers.values()) if (!receiver.matches(route)) stopMusic(receiver.id);
  for (const window of windows.values())
    if (!window.isDestroyed() && !window.webContents.isDestroyed())
      window.webContents.send("sharestream:model", directory.model);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    show("main");
    void directory?.poll(true);
  });
  app.on("activate", () => {
    if (app.isReady()) show("main");
  });
  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", () => {
    quitting = true;
    stopMusic();
    clearInterval(timer);
    endMusicPresence?.();
    endMusicPresence = undefined;
  });
  void app
    .whenReady()
    .then(async () => {
      const paths = await helper();
      directory = new DesktopDirectory(origin, paths.accounts, helper);
      const notified = new Set<string>();
      directory.on("model", () => {
        notifyModels();
        for (const invitation of directory.model.invitations)
          if (!notified.has(invitation.id)) {
            notified.add(invitation.id);
            if (Notification.isSupported() && !process.env.SHARE_STREAM_DESKTOP_TEST) {
              const notification = new Notification({
                title: `Invitation to ${invitation.room.name}`,
                body: `${invitation.from.name} invites you. Open to accept or decline.`,
              });
              notification.on("click", () => {
                show("main");
                show("notifications");
              });
              notification.show();
            }
          }
        if (process.platform === "darwin")
          app.dock?.setBadge(
            directory.model.invitations.length ? String(directory.model.invitations.length) : "",
          );
      });
      directory.on("launch", (panel?: string) => {
        if (!quitting) {
          const main = show("main");
          main.webContents.send("sharestream:command", "join", directory.model.launch?.code);
          if (panels.has(panel as DesktopWindow)) show(panel as DesktopWindow);
        }
      });
      protocol.handle("sharestream-desktop", async (request) => {
        const url = new URL(request.url);
        if (url.host !== "app") return new Response(null, { status: 403 });
        if (url.pathname === "/api/presence" && request.method === "POST") {
          const body = await request.text();
          if (body.length > 2048) return new Response(null, { status: 413 });
          return fetch(origin + "/api/presence", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body,
            signal: AbortSignal.timeout(5000),
            redirect: "error",
          });
        }
        if (
          request.method !== "GET" ||
          !(url.pathname === "/index.html" || /^\/assets\/[a-zA-Z0-9_.-]+$/.test(url.pathname))
        )
          return new Response(null, { status: 404 });
        const client = app.isPackaged
          ? join(process.resourcesPath, "client")
          : join(project, "web", "dist", "client");
        const response = await net.fetch(
          pathToFileURL(join(client, url.pathname.slice(1))).toString(),
        );
        const headers = new Headers(response.headers);
        headers.set(
          "Content-Security-Policy",
          `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${origin} ${origin.replace(/^http/, "ws")}; media-src 'self' blob:; img-src 'self' data:; object-src 'none'; base-uri 'none'`,
        );
        return new Response(response.body, { status: response.status, headers });
      });
      const isMain = (contents: Electron.WebContents) =>
        contents === windows.get("main")?.webContents;
      session.defaultSession.setPermissionCheckHandler(
        (contents, permission, requestingOrigin) =>
          !!contents &&
          isMain(contents) &&
          requestingOrigin === rendererOrigin &&
          ["media", "display-capture"].includes(permission),
      );
      session.defaultSession.setPermissionRequestHandler(
        (contents, permission, callback, details) =>
          callback(
            isMain(contents) &&
              contents.getURL().startsWith(rendererOrigin + "/") &&
              (permission === "display-capture" ||
                (permission === "media" &&
                  !("mediaTypes" in details && details.mediaTypes?.includes("video")))),
          ),
      );
      session.defaultSession.setDisplayMediaRequestHandler(
        async (request, callback) => {
          if (request.frame !== windows.get("main")?.webContents.mainFrame) {
            callback({});
            return;
          }
          try {
            const sources = await desktopCapturer.getSources({ types: ["screen", "window"] });
            const selection = await dialog.showMessageBox(show("main"), {
              title: "Share screen",
              message: "Choose the screen or window to share",
              buttons: ["Cancel", ...sources.slice(0, 20).map((source) => source.name)],
              cancelId: 0,
              defaultId: 0,
            });
            const source = sources[selection.response - 1];
            if (selection.response > 0 && source) callback({ video: source });
            else callback({});
          } catch {
            callback({});
          }
        },
        { useSystemPicker: true },
      );
      ipcMain.handle("sharestream:model", async (event) => {
        trusted(event);
        await directory.refreshLocal();
        return directory.model;
      });
      ipcMain.handle("sharestream:request", async (event, path, method, body) => {
        trusted(event);
        return directory.request(path, method, body);
      });
      ipcMain.handle("sharestream:messages", (event, account, room, direction, cursor) => {
        trusted(event);
        return directory.messages(account, room, direction, cursor);
      });
      ipcMain.handle("sharestream:post-message", (event, account, room, clientId, text) => {
        trusted(event);
        return directory.postMessage(account, room, clientId, text);
      });
      ipcMain.handle("sharestream:account", async (event, id) => {
        trusted(event);
        await directory.selectAccount(id);
      });
      ipcMain.handle("sharestream:check-updates", (event) => {
        if (trusted(event) !== windows.get("settings")) throw new Error("Open Settings.");
        return checkUpdates();
      });
      ipcMain.handle("sharestream:stage-fullscreen", (event, active) => {
        const window = trusted(event);
        if (window !== windows.get("main") || typeof active !== "boolean")
          throw new Error("Open the main window.");
        return setStageFullscreen(window, active);
      });
      ipcMain.handle(
        "sharestream:listen",
        (event, account, code, source?: string, bufferMs = 40) => {
          if (trusted(event) !== windows.get("main")) throw new Error("Open the main window.");
          const route = musicRoute();
          if (!route || route.account !== account || route.code !== code)
            throw new Error("Select a music room first.");
          if (
            source !== undefined &&
            (typeof source !== "string" || !/^[a-f0-9]{32}$/.test(source))
          )
            throw new Error("Invalid DAW stream.");
          if (!Number.isInteger(bufferMs) || bufferMs < 5 || bufferMs > 100)
            throw new Error("Invalid playback buffer.");
          for (const r of receivers.values()) if (r.sender === source) stopMusic(r.id);
          if (receivers.size >= 8) throw new Error("Too many DAW streams.");
          const receiver = new MusicReceiver(helperBinary(), route, source, bufferMs);
          receivers.set(receiver.id, receiver);
          return receiver.id;
        },
      );
      ipcMain.handle("sharestream:music-block", (event, id) => {
        if (trusted(event) !== windows.get("main")) return null;
        return receivers.get(id)?.read() ?? null;
      });
      ipcMain.on("sharestream:stop-music", (event, id) => {
        if (sender(event) === windows.get("main") && typeof id === "string" && receivers.has(id))
          stopMusic(id);
      });
      ipcMain.handle("sharestream:room", async (event, account, code) => {
        trusted(event);
        if (typeof code !== "string") throw new Error("Choose a room from your account.");
        const sameRoom = directory.model.launch?.code === code;
        await directory.chooseRoom(account, code);
        if (sameRoom && directory.model.launch?.code === code)
          windows.get("main")?.webContents.send("sharestream:command", "join", code);
      });
      ipcMain.handle("sharestream:window", (event, kind) => {
        trusted(event);
        if (!panels.has(kind)) throw new Error("Unknown application window.");
        show(kind);
      });
      ipcMain.on("sharestream:close", (event) => {
        sender(event)?.close();
      });
      ipcMain.handle("sharestream:copy-invite", (event, link) => {
        trusted(event);
        const room = directory.model.launch;
        if (!room) throw new Error("Choose a room first.");
        clipboard.writeText(
          link
            ? `${origin}/#${new URLSearchParams({ room: room.code, relay: room.host, port: String(room.port), join: "1" })}`
            : room.code,
        );
      });
      const presenceWrites = new Map<string, Promise<unknown>>();
      const writePresence = (payload: {
        room: string;
        token: string;
        connected: boolean;
        [key: string]: unknown;
      }) => {
        if (
          !/^[a-f0-9]{64}$/.test(payload.room) ||
          !/^[a-f0-9]{32}$/.test(payload.token) ||
          JSON.stringify(payload).length > 2048
        )
          throw new Error("Invalid presence.");
        const key = payload.room + payload.token;
        const result = (presenceWrites.get(key) || Promise.resolve())
          .catch(() => {})
          .then(async () => {
            const response = await fetch(origin + "/api/presence", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ...payload, source: "browser" }),
              signal: AbortSignal.timeout(4000),
            });
            if (!response.ok) throw new Error("Participant service unavailable.");
            return ((await response.json()) as { participants: unknown }).participants;
          });
        presenceWrites.set(key, result);
        void result
          .finally(() => {
            if (presenceWrites.get(key) === result) presenceWrites.delete(key);
          })
          .catch(() => {});
        return result;
      };
      ipcMain.handle("sharestream:presence", (event, payload) => {
        trusted(event);
        return writePresence(payload);
      });
      ipcMain.on("sharestream:leave-presence", (event, room, token) => {
        try {
          trusted(event);
        } catch {
          return;
        }
        if (!/^[a-f0-9]{64}$/.test(room) || !/^[a-f0-9]{32}$/.test(token)) return;
        void writePresence({ room, token, connected: false }).catch(() => {});
      });
      ipcMain.on("sharestream:publish", (event, name, value) => {
        if (sender(event) !== windows.get("main") || !["settings", "participants"].includes(name))
          return;
        snapshots.set(name, value);
        for (const window of windows.values())
          if (window !== windows.get("main"))
            window.webContents.send("sharestream:publish", name, value);
      });
      ipcMain.handle("sharestream:snapshot", (event, name) => {
        trusted(event);
        return snapshots.get(name);
      });
      ipcMain.on("sharestream:command", (event, name, value) => {
        if (sender(event) && ["volumeDb", "voiceMode", "input", "output", "name"].includes(name))
          windows.get("main")?.webContents.send("sharestream:command", name, value);
      });
      show("main");
      if (app.isPackaged && !process.env.SHARE_STREAM_DESKTOP_TEST)
        void checkUpdates(true).catch(() => {});
      await directory.poll(true);
      if (quitting) return;
      endMusicPresence = announceDesktop(paths.accounts);
      timer = setInterval(() => void directory.refreshLocal().then(() => directory.poll()), 500);
    })
    .catch(() => {
      process.stderr.write("Share Stream Chat could not start. Check the installation.\n");
      app.exit(1);
    });
}
