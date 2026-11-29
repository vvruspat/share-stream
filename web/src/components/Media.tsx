import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowsPointingInIcon,
  ArrowsPointingOutIcon,
  PlayIcon,
  ComputerDesktopIcon,
} from "@heroicons/react/24/outline";
import { Button, Tooltip, TooltipContainer } from "./ui/index.js";
import { VoicePlayback } from "../audio/VoicePlayback.js";
import type { StereoPeaks } from "../audio/monitor.js";

export function VoicePlayer({
  id = "voice",
  stream,
  gainDb,
  level = 1,
  output,
  onPeaks,
  onError,
}: {
  id?: string;
  stream: MediaStream | null;
  gainDb: number;
  level?: number;
  output: string;
  onPeaks: (peaks: StereoPeaks) => void;
  onError: (error: unknown) => void;
}) {
  const ref = useRef<HTMLAudioElement | null>(null);
  const sourceRef = useRef<HTMLAudioElement | null>(null);
  const playback = useRef<VoicePlayback | null>(null);
  const latestLevel = useRef(level);
  latestLevel.current = level;
  const latestGain = useRef(gainDb);
  latestGain.current = gainDb;
  const [needsPlay, setNeedsPlay] = useState(false);
  const play = useCallback(async () => {
    const player = playback.current;
    const audio = ref.current;
    const source = sourceRef.current;
    if (!player || !audio || !source) return;
    // Both calls must start inside the user gesture when autoplay is blocked.
    try {
      await Promise.all([player.context.resume(), source.play(), audio.play()]);
    } catch (error) {
      if (playback.current === player) throw error;
      return;
    }
    if (playback.current === player) setNeedsPlay(player.context.state !== "running");
  }, []);
  useEffect(() => {
    const audio = ref.current;
    if (!audio) return;
    onPeaks([0, 0]);
    setNeedsPlay(false);
    if (!stream) return;
    let player: VoicePlayback;
    try {
      player = new VoicePlayback(stream, latestGain.current, latestLevel.current);
    } catch (error) {
      onError(error);
      return;
    }
    let live = true;
    playback.current = player;
    const source = sourceRef.current;
    // Chromium needs an attached media renderer to start decoding remote RTP.
    // This element is always muted; only the processed stream can be heard.
    if (source) {
      source.muted = true;
      source.srcObject = stream;
    }
    audio.volume = 1;
    audio.srcObject = player.output;
    const changed = () => {
      if (live) setNeedsPlay(player.context.state !== "running" || audio.paused);
    };
    player.context.addEventListener("statechange", changed);
    changed();
    void play().catch(() => {
      if (live) setNeedsPlay(true);
    });
    const timer = setInterval(() => onPeaks(player.peaks()), 50);
    return () => {
      live = false;
      clearInterval(timer);
      player.context.removeEventListener("statechange", changed);
      if (playback.current === player) playback.current = null;
      audio.pause();
      audio.srcObject = null;
      if (source) {
        source.pause();
        source.srcObject = null;
      }
      player.close();
      onPeaks([0, 0]);
    };
  }, [stream, onPeaks, onError, play]);
  useEffect(() => {
    playback.current?.setGainDb(gainDb, level);
  }, [gainDb, level]);
  useEffect(() => {
    if (ref.current?.setSinkId) void ref.current.setSinkId(output).catch(onError);
  }, [output, onError]);
  return (
    <>
      <audio id={`${id}-source`} ref={sourceRef} autoPlay muted />
      <audio id={id} ref={ref} autoPlay />
      {needsPlay && (
        <Button
          id={id === "voice" ? "play" : `play-${id}`}
          onClick={() => {
            void play().catch(onError);
          }}
        >
          <PlayIcon />
          Play partner’s voice
        </Button>
      )}
    </>
  );
}

type VoicePeers = { id: string; voice: MediaStream | null }[];
export function RoomVoices({
  peers,
  levelsByPeer,
  onPeerPeaks,
  gainDb,
  output,
  onPeaks,
  onError,
}: {
  peers: VoicePeers;
  levelsByPeer?: Record<string, number>;
  onPeerPeaks?: (id: string, peaks: StereoPeaks) => void;
  gainDb: number;
  output: string;
  onPeaks: (peaks: StereoPeaks) => void;
  onError: (error: unknown) => void;
}) {
  const levels = useRef(new Map<string, StereoPeaks>());
  const report = useCallback(
    (id: string, peaks: StereoPeaks) => {
      onPeerPeaks?.(id, peaks);
      if (peaks[0] || peaks[1]) levels.current.set(id, peaks);
      else levels.current.delete(id);
      const total: [number, number] = [0, 0];
      for (const value of levels.current.values()) {
        total[0] += value[0];
        total[1] += value[1];
      }
      onPeaks(total);
    },
    [onPeaks, onPeerPeaks],
  );
  const voices = peers.filter((p) => p.voice);
  return (
    <>
      <RoomVoice
        key="primary"
        peer={voices[0] || { id: "primary", voice: null }}
        id="voice"
        level={levelsByPeer?.[voices[0]?.id]}
        gainDb={gainDb}
        output={output}
        report={report}
        onError={onError}
      />
      {voices.slice(1).map((peer) => (
        <RoomVoice
          key={peer.id}
          peer={peer}
          id={`voice-${peer.id}`}
          level={levelsByPeer?.[peer.id]}
          gainDb={gainDb}
          output={output}
          report={report}
          onError={onError}
        />
      ))}
    </>
  );
}

function RoomVoice({
  peer,
  level,
  id,
  gainDb,
  output,
  report,
  onError,
}: {
  peer: VoicePeers[number];
  level?: number;
  id: string;
  gainDb: number;
  output: string;
  report: (id: string, peaks: StereoPeaks) => void;
  onError: (error: unknown) => void;
}) {
  const onPeaks = useCallback((peaks: StereoPeaks) => report(peer.id, peaks), [peer.id, report]);
  useEffect(() => () => report(peer.id, [0, 0]), [peer.id, report]);
  return (
    <VoicePlayer
      id={id}
      stream={peer.voice}
      level={level}
      gainDb={gainDb}
      output={output}
      onPeaks={onPeaks}
      onError={onError}
    />
  );
}

function Video({
  id,
  stream,
  visible = true,
  label,
}: {
  id: string;
  stream: MediaStream | null;
  visible?: boolean;
  label: string;
}) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (video) video.srcObject = stream;
    return () => {
      if (video) video.srcObject = null;
    };
  }, [stream]);
  return (
    <video
      id={id}
      ref={ref}
      autoPlay
      playsInline
      muted
      hidden={!stream || !visible}
      aria-label={label}
    />
  );
}

export function ScreenStage({
  stream,
  local,
  sharing,
  error,
  onError,
  children,
  placeholder,
  afterControls,
  caption,
}: {
  stream: MediaStream | null;
  local: MediaStream | null;
  sharing: boolean;
  error: string;
  onError: (error: unknown) => void;
  children: React.ReactNode;
  placeholder: React.ReactNode;
  afterControls?: React.ReactNode;
  caption?: string;
}) {
  const [container, setContainer] = useState<HTMLElement | null>(null);
  const [full, setFull] = useState(false);
  const desktop = window.shareStreamDesktop;
  useEffect(() => {
    if (desktop) {
      const stop = desktop.onCommand((command, value) => {
        if (command === "stage-fullscreen") setFull(value === true);
      });
      return () => {
        stop();
        void desktop.setStageFullscreen(false).catch(() => {});
      };
    }
    const changed = () => setFull(!!container && document.fullscreenElement === container);
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, [container, desktop]);
  useEffect(() => {
    if (!desktop || !full) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        void desktop.setStageFullscreen(false).catch(onError);
      }
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [desktop, full, onError]);
  const fullscreen = async () => {
    try {
      if (desktop) {
        await desktop.setStageFullscreen(!full);
        return;
      }
      if (document.fullscreenElement === container) await document.exitFullscreen();
      else if (container?.requestFullscreen) await container.requestFullscreen();
      else
        throw new Error(
          "Fullscreen is unavailable in this browser. Try Chrome, Edge, Firefox or desktop Safari.",
        );
    } catch (error) {
      onError(error);
    }
  };
  return (
    <section
      ref={setContainer}
      className={`panel stage${desktop && full ? " desktop-fullscreen" : ""}`}
      aria-label="Screen sharing"
    >
      <TooltipContainer.Provider value={container}>
        {caption && (
          <div className="stage-caption">
            <ComputerDesktopIcon />
            <span>{caption}</span>
          </div>
        )}
        <div
          className={`screen-area ${stream && sharing ? "has-remote" : ""}`}
          onDoubleClick={(event) => {
            if (event.target instanceof HTMLVideoElement) void fullscreen();
          }}
        >
          <div id="error" className="error-banner" role="alert" hidden={!error}>
            {error}
          </div>
          <Video
            id="remote-screen"
            stream={stream}
            visible={sharing}
            label="Partner’s shared screen"
          />
          <div id="placeholder" className="placeholder" hidden={(!!stream && sharing) || !!local}>
            {placeholder}
          </div>
          <Video id="local-screen" stream={local} label="Your screen preview" />
        </div>
        <div className="stream-toolbar" role="toolbar" aria-label="Call controls">
          {children}
          <span className="toolbar-divider" />
          <Tooltip content={full ? "Exit full screen" : "Enter full screen"}>
            <Button
              id="fullscreen"
              variant="ghost"
              className="icon-button"
              aria-label={full ? "Exit full screen" : "Enter full screen"}
              aria-pressed={full}
              onClick={() => void fullscreen()}
            >
              {full ? <ArrowsPointingInIcon /> : <ArrowsPointingOutIcon />}
            </Button>
          </Tooltip>
          <div className="toolbar-end">{afterControls}</div>
        </div>
      </TooltipContainer.Provider>
    </section>
  );
}
