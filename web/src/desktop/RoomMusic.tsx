import { useEffect, useRef, useState } from "react";
import { MusicalNoteIcon } from "@heroicons/react/24/outline";
import { Button } from "../components/ui/index.js";
import { monitorGain, monitorLabel } from "../audio/monitor.js";

const bridge = window.shareStreamDesktop!;
const outputKey = "sharestream:desktop-output";

export function RoomMusic({
  account,
  code,
  roomName,
}: {
  account: string;
  code: string;
  roomName: string;
}) {
  const key = `sharestream:music:${account || "guest"}`;
  const legacyKey = key + ":" + code;
  const [enabled, setEnabled] = useState(
    () => (localStorage.getItem(key) ?? localStorage.getItem(legacyKey)) === "on",
  );
  const [db, setDb] = useState(() =>
    Math.min(
      6,
      Math.max(
        -60,
        Number(localStorage.getItem(key + ":db") ?? localStorage.getItem(legacyKey + ":db")) || 0,
      ),
    ),
  );
  useEffect(() => {
    localStorage.setItem(key, enabled ? "on" : "off");
    localStorage.setItem(key + ":db", String(db));
  }, [key, enabled, db]);
  const [output, setOutput] = useState(() => localStorage.getItem(outputKey) || "");
  const [status, setStatus] = useState("");
  const context = useRef<AudioContext | null>(null);
  const gain = useRef<GainNode | null>(null);
  const initialDb = useRef(db);
  initialDb.current = db;
  useEffect(
    () =>
      bridge.onCommand((name, value) => {
        if (name === "output" && typeof value === "string") {
          localStorage.setItem(outputKey, value);
          setOutput(value);
        }
      }),
    [],
  );
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    let session = "";
    const audio = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
    context.current = audio;
    const volume = audio.createGain();
    volume.gain.value = monitorGain(initialDb.current);
    volume.connect(audio.destination);
    gain.current = volume;
    setStatus("Waiting for music");
    async function play() {
      await audio.resume();
      if (!live) return;
      session = await bridge.listenMusic(account, code);
      if (!live) {
        bridge.stopMusic(session);
        return;
      }
      let next = 0;
      let receiving = false;
      while (live) {
        const bytes = await bridge.readMusic(session);
        if (!live) return;
        if (!bytes || bytes.byteLength !== 961 * 4) throw new Error("Music connection closed.");
        const data = new Float32Array(bytes.buffer, bytes.byteOffset, 961);
        if (receiving !== Boolean(data[0])) {
          receiving = Boolean(data[0]);
          setStatus(receiving ? "Playing DAW music" : "Waiting for music");
        }
        if (!receiving || audio.state !== "running") {
          next = 0;
          continue;
        }
        const now = audio.currentTime;
        if (next > now + 0.08) continue;
        if (next < now) next = now + 0.025;
        const buffer = audio.createBuffer(2, 480, 48000);
        buffer.getChannelData(0).set(data.subarray(1, 481));
        buffer.getChannelData(1).set(data.subarray(481));
        const source = audio.createBufferSource();
        source.buffer = buffer;
        source.connect(volume);
        source.onended = () => source.disconnect();
        source.start(next);
        next += buffer.duration;
      }
    }
    void play().catch(async () => {
      if (!live) return;
      // A room switch can close the old IPC reader before React sees the new model.
      const model = await bridge.model().catch(() => null);
      if (live && (!model || (model.active === account && model.launch?.code === code))) {
        setStatus("Could not play the mix. Try listening again.");
        setEnabled(false);
      }
    });
    return () => {
      live = false;
      if (session) bridge.stopMusic(session);
      gain.current = null;
      context.current = null;
      void audio.close().catch(() => {});
    };
  }, [enabled, account, code, key]);
  useEffect(() => {
    if (!context.current || !("setSinkId" in context.current)) return;
    const audio = context.current as AudioContext & { setSinkId: (id: string) => Promise<void> };
    void audio.setSinkId(output).catch(() => {
      if (context.current === audio && output) setOutput("");
    });
  }, [output, enabled, code]);
  return (
    <section className="room-music" aria-label={`DAW music in ${roomName}`}>
      <Button
        variant="ghost"
        active={enabled}
        aria-pressed={enabled}
        onClick={() => {
          const next = !enabled;
          setEnabled(next);
          setStatus("");
        }}
      >
        <MusicalNoteIcon />
        {enabled ? "Stop listening" : "Listen to mix"}
      </Button>
      {status && <small role="status">{status}</small>}
      {enabled && (
        <label>
          Music volume <output>{monitorLabel(db)}</output>
          <input
            type="range"
            aria-label="Music volume"
            min={-60}
            max={6}
            step={0.1}
            value={db}
            onChange={(e) => {
              const next = Number(e.target.value);
              setDb(next);
              if (gain.current && context.current)
                gain.current.gain.setTargetAtTime(
                  monitorGain(next),
                  context.current.currentTime,
                  0.01,
                );
            }}
          />
        </label>
      )}
    </section>
  );
}
