import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ChatBubbleLeftIcon,
  EllipsisHorizontalIcon,
  LockClosedIcon,
  PaperAirplaneIcon,
} from "@heroicons/react/24/outline";
import type { RoomMessage, SavedRoom } from "../../shared/directory.js";
import { randomId } from "../call/crypto.js";
import { initials } from "../call/profile.js";
import { Button, Menu, MenuItem } from "../components/ui/index.js";

const bridge = window.shareStreamDesktop!;
const readable = (error: unknown) =>
  error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': Error: /, "")
    : "Chat unavailable.";

export function RoomChat({
  account,
  room,
  activeCall,
}: {
  account: string;
  room: SavedRoom;
  activeCall: boolean;
}) {
  const [messages, setMessages] = useState<RoomMessage[]>([]);
  const [older, setOlder] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [paging, setPaging] = useState(false);
  const [readError, setReadError] = useState("");
  const [sendError, setSendError] = useState("");
  const retry = useRef({ text: "", id: "" });
  const refresh = useRef<() => void>(() => {});
  const list = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const anchor = useRef<{ id: number; top: number } | null>(null);
  useLayoutEffect(() => {
    if (!list.current) return;
    if (anchor.current) {
      const row = list.current.querySelector<HTMLElement>(`[data-message="${anchor.current.id}"]`);
      if (row) list.current.scrollTop += row.getBoundingClientRect().top - anchor.current.top;
      anchor.current = null;
    } else if (follow.current) list.current.scrollTop = list.current.scrollHeight;
  }, [messages]);
  useEffect(() => {
    let cancelled = false,
      busy = false,
      again = false,
      newest = 0;
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      clearTimeout(timer);
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      try {
        const page = newest
          ? await bridge.messages(account, room.id, "after", newest)
          : await bridge.messages(account, room.id);
        if (cancelled) return;
        if (!newest) setOlder(page.more);
        else if (page.more) again = true;
        if (page.messages.length) {
          newest = page.messages[page.messages.length - 1].id;
          setMessages((previous) => [...previous, ...page.messages]);
        }
        setLoaded(true);
        setReadError("");
      } catch (error) {
        if (!cancelled) setReadError(readable(error));
      } finally {
        busy = false;
        if (!cancelled) timer = setTimeout(() => void read(), again ? 0 : 2000);
        again = false;
      }
    }
    refresh.current = () => void read();
    void read();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      refresh.current = () => {};
    };
  }, [account, room.id]);
  async function previousPage() {
    if (paging || !messages.length) return;
    setPaging(true);
    try {
      const first = messages[0].id;
      const page = await bridge.messages(account, room.id, "before", first);
      const row = list.current?.querySelector<HTMLElement>(`[data-message="${first}"]`);
      if (row) anchor.current = { id: first, top: row.getBoundingClientRect().top };
      setMessages((previous) => [...page.messages, ...previous]);
      setOlder(page.more);
    } catch (error) {
      setReadError(readable(error));
    } finally {
      setPaging(false);
    }
  }
  async function send() {
    const text = draft.trim();
    if (!text || sending) return;
    if (retry.current.text !== text) retry.current = { text, id: randomId() };
    setSending(true);
    setSendError("");
    try {
      await bridge.postMessage(account, room.id, retry.current.id, text);
      retry.current = { text: "", id: "" };
      setDraft("");
      follow.current = true;
      refresh.current();
    } catch (error) {
      setSendError(readable(error));
    } finally {
      setSending(false);
    }
  }
  return (
    <section className="conversation" aria-label="Room chat">
      <header className="conversation-heading">
        <ChatBubbleLeftIcon />
        <div>
          {activeCall ? (
            <h2>Room chat</h2>
          ) : (
            <>
              <h1>{room.name}</h1>
              <small>Room chat</small>
            </>
          )}
        </div>
        <Menu
          label="Chat options"
          trigger={
            <Button variant="ghost" aria-label="Chat options">
              <EllipsisHorizontalIcon />
            </Button>
          }
        >
          <MenuItem onSelect={() => void bridge.openWindow("rooms")}>Manage rooms</MenuItem>
          <MenuItem onSelect={() => void bridge.openWindow("notifications")}>Invitations</MenuItem>
        </Menu>
      </header>
      {readError && (
        <p role="alert" className="chat-error">
          {readError}
        </p>
      )}
      <div
        className="conversation-history"
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
        }}
      >
        {older && (
          <Button disabled={paging} onClick={() => void previousPage()}>
            Load earlier messages
          </Button>
        )}
        {!loaded && !readError && <p className="small">Loading messages…</p>}
        {loaded && !messages.length && (
          <div className="chat-empty">
            <ChatBubbleLeftIcon />
            <h2>Start the conversation</h2>
            <p>Messages are shared with members of this room.</p>
          </div>
        )}
        <ol aria-label="Messages">
          {messages.map((message) => (
            <li key={message.id} data-message={message.id}>
              <span className="chat-avatar" aria-hidden="true">
                {initials(message.author.name)}
              </span>
              <div>
                <strong>{message.author.name}</strong>{" "}
                <time dateTime={new Date(message.createdAt).toISOString()}>
                  {new Date(message.createdAt).toLocaleString(undefined, {
                    month: "short",
                    day: "numeric",
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </time>
                <p>{message.text}</p>
              </div>
            </li>
          ))}
        </ol>
      </div>
      {sendError && (
        <p role="alert" className="chat-error">
          {sendError}
        </p>
      )}
      <form
        className="chat-compose"
        onSubmit={(e) => {
          e.preventDefault();
          void send();
        }}
      >
        <textarea
          aria-label="Message"
          placeholder={`Message #${room.name}`}
          rows={1}
          maxLength={2000}
          readOnly={sending}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void send();
            }
          }}
        />
        <Button type="submit" aria-label="Send message" disabled={!draft.trim() || sending}>
          <PaperAirplaneIcon />
        </Button>
      </form>
      <footer className="chat-privacy">
        <span>
          <LockClosedIcon /> Private room · No recording
        </span>
      </footer>
    </section>
  );
}
