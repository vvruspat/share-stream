import { useCallback, useEffect, useRef, useState } from "react";
import { randomId, roomKeys } from "./crypto.js";
import { invitationParameters } from "./invitation.js";
import type { Participant, PresenceUpdate } from "../../shared/presence.js";

const emptyRoster: Participant[] = [];

export function participantToken(room: string | null): string {
  const supplied = room ? invitationParameters(location.hash).get("participant") : null;
  const key = `sharestream:participant:${room}`;
  let saved: string | null = null,
    previous: string | null = null;
  try {
    saved = localStorage.getItem(key);
  } catch {
    /* Private browsing. */
  }
  try {
    previous = sessionStorage.getItem(key);
  } catch {
    /* Fall back to this page's identity if both stores are unavailable. */
  }
  const token =
    supplied && /^[a-f0-9]{32}$/.test(supplied)
      ? supplied
      : saved && /^[a-f0-9]{32}$/.test(saved)
        ? saved
        : previous && /^[a-f0-9]{32}$/.test(previous)
          ? previous
          : randomId();
  try {
    localStorage.setItem(key, token);
  } catch {
    /* The tab's session store can still preserve the binding on reload. */
  }
  try {
    sessionStorage.setItem(key, token);
  } catch {
    /* Keep this page's identity. */
  }
  return token;
}

export function useParticipants(
  code: string | null,
  token: string,
  active: boolean,
  mic: boolean,
  speaking: boolean,
) {
  const [roster, setRoster] = useState<{ code: string; people: Participant[] } | null>(null);
  const [id, setId] = useState("");
  const [unavailable, setUnavailable] = useState(false);
  const packets = useRef(new Map<string, { stream: string; at: number }>());
  const onPackets = useCallback((id: string, stream: string) => {
    packets.current.set(id, { stream, at: performance.now() });
  }, []);
  const pendingName = useRef<string | undefined>(undefined);
  const latest = useRef({ mic, speaking });
  latest.current = { mic, speaking };
  const rename = useCallback((name: string) => {
    pendingName.current = name;
  }, []);
  useEffect(() => {
    if (!crypto.subtle) return;
    let live = true;
    void crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)).then((hash) => {
      if (live)
        setId(
          Array.from(new Uint8Array(hash), (x) => x.toString(16).padStart(2, "0"))
            .join("")
            .slice(0, 32),
        );
    });
    return () => {
      live = false;
    };
  }, [token]);
  useEffect(() => {
    packets.current.clear();
    setRoster(null);
    setUnavailable(false);
    if (!code || !active) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const abort = new AbortController();
    let room = "";
    let lastUpdate = 0;
    let previous: Participant[] = [];
    function applyRoster(incoming: Participant[]) {
      const now = performance.now();
      const people = [...incoming];
      for (const old of previous) {
        const heard = packets.current.get(old.id);
        if (!heard) continue;
        if (now - heard.at > 1500 || heard.stream !== old.streamId) {
          packets.current.delete(old.id);
          continue;
        }
        const index = people.findIndex((person) => person.id === old.id);
        const fresh = people[index];
        if (fresh?.streamId) continue;
        // A live UDP sender can outlast its HTTP presence. Keep the same player mounted.
        const playing: Participant = {
          ...(fresh ?? { ...old, browser: false, mic: false, speaking: false }),
          streamId: heard.stream,
          daw: old.daw,
          bufferMs: old.bufferMs,
          music: "sending",
        };
        if (index < 0) people.push(playing);
        else people[index] = playing;
      }
      previous = people;
      setRoster({ code: code!, people });
    }
    const update = async () => {
      try {
        room ||= (await roomKeys(code)).room;
        if (disposed) return;
        const name = pendingName.current;
        const payload: PresenceUpdate = {
          room,
          token,
          source: "browser",
          connected: true,
          ...latest.current,
          ...(name !== undefined ? { name } : {}),
        };
        const response = window.shareStreamDesktop
          ? null
          : await fetch("/api/presence", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(payload),
              signal: AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]),
            });
        if (response && !response.ok) throw new Error("Presence unavailable");
        const data = window.shareStreamDesktop
          ? { participants: await window.shareStreamDesktop.updatePresence(payload) }
          : ((await response!.json()) as { participants: Participant[] });
        if (!disposed) {
          lastUpdate = Date.now();
          applyRoster(data.participants);
          setUnavailable(false);
          if (pendingName.current === name) pendingName.current = undefined;
        }
      } catch {
        if (!disposed) {
          setUnavailable(true);
          if (Date.now() - lastUpdate > 8000) applyRoster([]);
        }
      } finally {
        if (!disposed) timer = setTimeout(() => void update(), 1000);
      }
    };
    void update();
    const leave = () => {
      if (room && window.shareStreamDesktop) {
        window.shareStreamDesktop.leavePresence(room, token);
        return;
      }
      if (room)
        navigator.sendBeacon(
          "/api/presence",
          new Blob([JSON.stringify({ room, token, source: "browser", connected: false })], {
            type: "application/json",
          }),
        );
    };
    window.addEventListener("pagehide", leave);
    return () => {
      disposed = true;
      clearTimeout(timer);
      abort.abort();
      leave();
      window.removeEventListener("pagehide", leave);
    };
  }, [code, token, active]);
  return {
    participants: active && roster && roster.code === code ? roster.people : emptyRoster,
    id,
    rename,
    onPackets,
    unavailable,
  };
}
