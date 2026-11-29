import { useEffect, useRef, useState } from "react";
import { MusicalNoteIcon, SpeakerWaveIcon, SpeakerXMarkIcon } from "@heroicons/react/24/outline";
import { Button } from "../components/ui/index.js";
import { meterFraction, monitorGain, monitorLabel } from "../audio/monitor.js";

import type { Participant } from "../../shared/presence.js";

const bridge = window.shareStreamDesktop!;

export function ParticipantMusic({
  account,
  code,
  person,
  playback,
  self,
  output = "",
}: {
  account: string;
  code: string;
  person: Participant;
  playback: boolean;
  self: boolean;
  output?: string;
}) {
  const oldKey = `sharestream:music:${account || "guest"}`;
  const key = `${oldKey}:${code}:source:${person.id}`;
  const stored = (suffix: string) =>
    localStorage.getItem(key + suffix) ??
    (!self || suffix
      ? (localStorage.getItem(oldKey + suffix) ??
        localStorage.getItem(oldKey + ":" + code + suffix))
      : null);
  const [enabled, setEnabled] = useState(() => stored("") === "on");
  const [db, setDb] = useState(() => Math.min(6, Math.max(-60, Number(stored(":db")) || 0)));
  const [livePeak, setLivePeak] = useState<number | null>(null);
  const sourceId = person.streamId;
  // The separate Participants window controls the main window's player.
  useEffect(() => {
    const changed = (e: StorageEvent) => {
      if (e.key === key) setEnabled(e.newValue === "on");
      if (e.key === key + ":db") setDb(Math.min(6, Math.max(-60, Number(e.newValue) || 0)));
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [key]);
  const [status, setStatus] = useState("");
  const context = useRef<AudioContext | null>(null);
  const gain = useRef<GainNode | null>(null);
  const initialDb = useRef(db);
  initialDb.current = db;
  useEffect(() => {
    if (!enabled || !playback) return;
    let live = true;
    let session = "";
    const audio = new AudioContext({ latencyHint: "interactive", sampleRate: 48000 });
    context.current = audio;
    const volume = audio.createGain();
    volume.gain.value = monitorGain(initialDb.current);
    volume.connect(audio.destination);
    gain.current = volume;
    setStatus("Waiting for music");
    setLivePeak(null);
    async function play() {
      await audio.resume();
      if (!live) return;
      session = await bridge.listenMusic(account, code, sourceId);
      if (!live) {
        bridge.stopMusic(session);
        return;
      }
      let next = 0;
      let receiving = false;
      let peak = 0,
        meterAt = 0;
      while (live) {
        const bytes = await bridge.readMusic(session);
        if (!live) return;
        if (!bytes || bytes.byteLength !== 961 * 4) throw new Error("Music connection closed.");
        const data = new Float32Array(bytes.buffer, bytes.byteOffset, 961);
        if (receiving !== Boolean(data[0])) {
          receiving = Boolean(data[0]);
          setStatus(receiving ? "Playing DAW music" : "Waiting for music");
        }
        for (let i = 1; i < data.length; ++i) peak = Math.max(peak, Math.abs(data[i]));
        if (performance.now() - meterAt >= 80) {
          setLivePeak(receiving ? peak : null);
          meterAt = performance.now();
          peak = 0;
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
        setStatus("Could not play this stream. Unmute to retry.");
        localStorage.setItem(key, "off");
        setEnabled(false);
      }
    });
    return () => {
      live = false;
      if (session) bridge.stopMusic(session);
      volume.disconnect();
      gain.current = null;
      context.current = null;
      void audio.close().catch(() => {});
    };
  }, [enabled, playback, sourceId, account, code, key]);
  useEffect(() => {
    if (!context.current || !("setSinkId" in context.current)) return;
    const audio = context.current as AudioContext & { setSinkId: (id: string) => Promise<void> };
    void audio.setSinkId(output).catch(() => {
      if (context.current === audio && output) void audio.setSinkId("").catch(() => {});
    });
  }, [output, enabled, playback, sourceId, code]);
  useEffect(() => {
    if (gain.current && context.current)
      gain.current.gain.setTargetAtTime(monitorGain(db), context.current.currentTime, 0.01);
  }, [db]);
  const peak = (enabled && playback ? livePeak : null) ?? person.musicPeak ?? 0;
  const fraction = meterFraction(peak);
  const action = enabled ? "Mute" : "Unmute";
  const label = `${action} DAW audio from ${person.name}`;
  return (
    <div className="participant-music" role="group" aria-label={`DAW stream from ${person.name}`}>
      <span className="daw-host">
        <MusicalNoteIcon />
        {person.daw || "DAW"}
      </span>
      <span
        className="voice-meter daw-meter"
        role="meter"
        aria-label={`DAW level for ${person.name}`}
        aria-valuemin={-60}
        aria-valuemax={0}
        aria-valuenow={Math.round(fraction * 60 - 60)}
        aria-valuetext={peak > 0 ? `${(20 * Math.log10(peak)).toFixed(1)} dBFS` : "Silence"}
      >
        {Array.from({ length: 12 }, (_, i) => (
          <i key={i} data-lit={i < Math.ceil(12 * fraction)} />
        ))}
      </span>
      <Button
        variant="ghost"
        className="daw-mute"
        aria-label={label}
        title={label}
        onClick={() => {
          localStorage.setItem(key, enabled ? "off" : "on");
          setStatus("");
          setEnabled(!enabled);
        }}
      >
        {enabled ? <SpeakerWaveIcon /> : <SpeakerXMarkIcon />} {action}
      </Button>
      {enabled && (
        <label className="daw-gain">
          <input
            type="range"
            aria-label={`DAW volume for ${person.name}`}
            min={-60}
            max={6}
            step={0.1}
            value={db}
            onChange={(e) => {
              const value = Number(e.target.value);
              localStorage.setItem(key + ":db", String(value));
              setDb(value);
            }}
          />
          <output>{monitorLabel(db)}</output>
        </label>
      )}
      {playback && status && (enabled || status.startsWith("Could not")) && (
        <small role="status">{status}</small>
      )}
    </div>
  );
}
