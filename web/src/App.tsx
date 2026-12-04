import { hasDawStream, participantMusicLabel } from "../shared/presence.js";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  ArrowUpTrayIcon,
  ComputerDesktopIcon,
  LockClosedIcon,
  MicrophoneIcon,
  SpeakerWaveIcon,
  PhoneXMarkIcon,
  UserGroupIcon,
} from "@heroicons/react/24/outline";
import {
  Button,
  Disclosure,
  Select,
  MonitorSlider,
  Tooltip,
  TooltipProvider,
  type SelectOption,
} from "./components/ui/index.js";
import { ParticipantMusic } from "./desktop/ParticipantMusic.js";
import { ScreenStage, RoomVoices } from "./components/Media.js";
import { useCall } from "./call/useCall.js";
import { useParticipants } from "./call/useParticipants.js";
import { initials, loadDisplayName, saveDisplayName } from "./call/profile.js";
import { invitationLink, type Invitation } from "./call/invitation.js";
import type { VoiceMode } from "./call/Call.js";
import { RoomDirectory } from "./components/RoomDirectory.js";
import { meterFraction, type StereoPeaks } from "./audio/monitor.js";

const supported =
  typeof navigator.mediaDevices?.getUserMedia === "function" &&
  typeof window.RTCPeerConnection === "function" &&
  typeof window.AudioContext === "function" &&
  !!crypto.subtle;
const outputSupported = "setSinkId" in HTMLMediaElement.prototype;
const defaultDevice = [{ value: "", label: "System default" }];
const modes: SelectOption[] = [
  { value: "headphones", label: "Headphones · unprocessed" },
  { value: "speakers", label: "Speakers · echo cancellation" },
];

export function App() {
  return (
    <RoomDirectory>
      {(selection) => (
        <Session key={`${selection.token}:${selection.invite?.code || ""}`} {...selection} />
      )}
    </RoomDirectory>
  );
}

export function Session({
  invite,
  token,
  name: accountName,
  roomName,
  actions,
  desktopAccount,
}: {
  invite: Invitation | null;
  token: string;
  name?: string;
  roomName?: string;
  actions?: ReactNode;
  desktopAccount?: string;
}) {
  const { call, state, remotes, localScreen, error, run } = useCall(token, invite?.code);
  const desktop = desktopAccount !== undefined;
  const volumeKey = `sharestream:voice-levels:${desktopAccount || "guest"}`;
  const [levels, setLevels] = useState<Record<string, number>>(() => {
    if (!desktop) return {};
    try {
      const saved = JSON.parse(localStorage.getItem(volumeKey) || "{}");
      return Object.fromEntries(
        Object.entries(saved).filter((entry): entry is [string, number] => {
          const [key, v] = entry;
          return (
            /^[a-f0-9]{32}$/.test(key) &&
            typeof v === "number" &&
            Number.isFinite(v) &&
            v >= 0 &&
            v <= 200
          );
        }),
      );
    } catch {
      return {};
    }
  });
  const volumeFor = (peer: string) => levels[call.participantIds.get(peer) || peer] ?? 100;
  const changeVolume = (peer: string, percent: number) => {
    const next = { ...levels, [call.participantIds.get(peer) || peer]: percent };
    setLevels(next);
    try {
      localStorage.setItem(volumeKey, JSON.stringify(next));
    } catch {
      /* Session-only volume. */
    }
  };
  const [watching, setWatching] = useState("");
  const screens = remotes.filter((p) => p.screen && p.media.screen);
  const viewed = screens.find((p) => p.id === watching) || screens[0];
  const [joining, setJoining] = useState(false);
  const [audioOpen, setAudioOpen] = useState(false);
  useEffect(() => {
    if (!audioOpen) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!target.closest("#audio-panel, #audio-settings, [role=listbox]")) setAudioOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setAudioOpen(false);
        document.getElementById("audio-settings")?.focus();
      }
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", escape);
    };
  }, [audioOpen]);
  const [sharing, setSharing] = useState(false);
  const [input, setInput] = useState("");
  const [output, setOutput] = useState(() =>
    window.shareStreamDesktop ? localStorage.getItem("sharestream:desktop-output") || "" : "",
  );
  const [inputs, setInputs] = useState<SelectOption[]>(defaultDevice);
  const [outputs, setOutputs] = useState<SelectOption[]>(defaultDevice);
  const [volumeDb, setVolumeDb] = useState(0);
  const [voicePeaks, setVoicePeaks] = useState<StereoPeaks>([0, 0]);
  const [name, setName] = useState(() => accountName || loadDisplayName());
  const roster = useParticipants(
    invite?.code || null,
    token,
    state.active,
    state.mic,
    state.speaking,
  );
  useEffect(() => {
    if (name) roster.rename(name);
  }, [name, roster.rename, state.active]);
  const reportError = useCallback(
    (failure: unknown) => {
      void run(() => {
        throw failure;
      });
    },
    [run],
  );

  useEffect(() => {
    // Keep the private browser/plugin binding in local browser storage,
    // never in a shareable invitation or an HTTP request URL.
    if (invite && !window.shareStreamDesktop)
      history.replaceState(null, "", invitationLink(invite, location.origin, false));
  }, [invite]);
  const devices = useCallback(async () => {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    const list = await navigator.mediaDevices.enumerateDevices();
    const options = (kind: MediaDeviceKind) => [
      ...defaultDevice,
      ...list
        .filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "default")
        .map((d, i) => ({
          value: d.deviceId,
          label: d.label || `${kind === "audioinput" ? "Microphone" : "Output"} ${i + 1}`,
        })),
    ];
    const nextInputs = options("audioinput"),
      nextOutputs = options("audiooutput");
    setInputs(nextInputs);
    setOutputs(nextOutputs);
    setInput((previous) => (nextInputs.some((d) => d.value === previous) ? previous : ""));
    setOutput((previous) => (nextOutputs.some((d) => d.value === previous) ? previous : ""));
  }, []);
  useEffect(() => {
    const changed = () => {
      void devices().catch(() => {});
    };
    navigator.mediaDevices?.addEventListener("devicechange", changed);
    return () => navigator.mediaDevices?.removeEventListener("devicechange", changed);
  }, [devices]);
  useEffect(() => {
    if (!supported || !invite?.autoJoin) return;
    let live = true;
    setJoining(true);
    void run(async () => {
      try {
        await call.join(invite.code);
        await devices();
      } finally {
        if (live) setJoining(false);
      }
    });
    return () => {
      live = false;
    };
  }, [call, invite, run, devices]);
  const join = () =>
    run(async () => {
      if (!invite) return;
      setJoining(true);
      try {
        await call.join(invite.code);
        await devices();
      } finally {
        setJoining(false);
      }
    });
  const micLabel = state.micBusy
    ? "Opening microphone…"
    : state.mic
      ? "Mute microphone"
      : call.micStream
        ? "Unmute microphone"
        : "Enable microphone";
  const modeNote =
    state.voiceMode === "headphones"
      ? "Use headphones. Echo cancellation and automatic microphone processing are off for mixing."
      : "For speakers: echo cancellation is on. macOS voice processing may lower other apps’ audio.";
  const own = roster.participants.find((p) => p.id === roster.id);
  useEffect(() => {
    window.shareStreamDesktop?.publish("settings", {
      volumeDb,
      peaks: voicePeaks,
      voiceMode: state.voiceMode,
      input,
      output,
      name,
      micBusy: state.micBusy,
      micOpen: !!call.micStream,
      inputs,
      outputs,
      outputSupported,
    });
  }, [
    volumeDb,
    voicePeaks,
    state.voiceMode,
    state.micBusy,
    input,
    output,
    name,
    inputs,
    outputs,
    call,
  ]);
  useEffect(() => {
    window.shareStreamDesktop?.publish("participants", {
      people: roster.participants,
      self: roster.id,
      roomCode: invite?.code,
    });
  }, [roster.participants, roster.id, invite?.code]);
  useEffect(
    () =>
      window.shareStreamDesktop?.onCommand((command, value) => {
        if (command === "join" && invite && value === invite.code && !call.active) {
          void run(() => call.join(invite.code));
          return;
        }
        if (command === "volumeDb" && typeof value === "number" && Number.isFinite(value))
          setVolumeDb(Math.min(6, Math.max(-60, value)));
        else if (command === "voiceMode" && (value === "headphones" || value === "speakers"))
          void run(() => call.setVoiceMode(value, input));
        else if (
          command === "input" &&
          typeof value === "string" &&
          inputs.some((device) => device.value === value)
        ) {
          setInput(value);
          if (call.micStream) void run(() => call.microphone(value));
        } else if (
          command === "output" &&
          typeof value === "string" &&
          outputs.some((device) => device.value === value)
        ) {
          setOutput(value);
          localStorage.setItem("sharestream:desktop-output", value);
        } else if (command === "name" && typeof value === "string") {
          setName(value.slice(0, 60));
          saveDisplayName(value.slice(0, 60));
          roster.rename(value.slice(0, 60));
        }
      }),
    [call, invite, input, inputs, outputs, roster.rename, run],
  );

  const [meters, setMeters] = useState<Record<string, number>>({});
  const reportPeer = useCallback((id: string, peaks: StereoPeaks) => {
    const count = Math.ceil(12 * meterFraction(Math.max(...peaks)));
    setMeters((previous) => {
      if ((previous[id] || 0) === count) return previous;
      const next = { ...previous };
      if (count) next[id] = count;
      else delete next[id];
      return next;
    });
  }, []);
  const peers = new Map(
    [...call.members].map((peer) => [call.participantIds.get(peer) || peer, peer]),
  );
  const people = [...roster.participants];
  if (desktop) {
    for (const [id, peer] of peers) {
      if (!people.some((p) => p.id === id))
        people.push({
          id,
          name: `Participant ${peer.slice(0, 4)}`,
          music: null,
          browser: true,
          speaking: false,
          mic: false,
        });
    }
  }
  const owner = viewed && people.find((p) => p.id === call.participantIds.get(viewed.id))?.name;
  const participants = (
    <section id="participants" aria-label="Participants">
      <h2 id="participant-heading">Participants · {people.length}</h2>
      {roster.unavailable && (
        <p className="small" role="status">
          Participant information is temporarily unavailable. Your media connection is unchanged.
        </p>
      )}
      {!state.active && <p className="small">Join the session to see who is here.</p>}
      <ul className="participant-list">
        {people.map((p) => {
          const peer = peers.get(p.id);
          const self = p.id === roster.id;
          const mic = self ? state.mic : p.mic;
          const speaking = mic && (self ? state.speaking : p.speaking);
          return (
            <li key={p.id} className="participant" data-participant-id={p.id}>
              <span className="avatar" aria-hidden="true">
                {initials(p.name)}
              </span>
              <div className="participant-info">
                <span className="participant-name">
                  {p.name} {self && <span className="small">(you)</span>}
                </span>
                <span className="small">{participantMusicLabel(p)}</span>
              </div>
              {desktop && peer && !self ? (
                <div className="peer-controls">
                  <span className="voice-meter" aria-hidden="true">
                    {Array.from({ length: 12 }, (_, i) => (
                      <i key={i} data-lit={i < (meters[peer] || 0)} />
                    ))}
                  </span>
                  <input
                    type="range"
                    aria-label={`Voice volume for ${p.name}`}
                    aria-valuetext={`${volumeFor(peer)}%`}
                    min={0}
                    max={200}
                    step={1}
                    value={volumeFor(peer)}
                    onChange={(e) => changeVolume(peer, Number(e.target.value))}
                    onDoubleClick={() => changeVolume(peer, 100)}
                  />
                  <output>{volumeFor(peer)}%</output>
                </div>
              ) : (
                <span className={`participant-mic ${speaking ? "is-speaking" : ""}`}>
                  {!p.browser
                    ? "Voice not joined"
                    : speaking
                      ? "Speaking"
                      : mic
                        ? "Mic on"
                        : "Mic off"}
                </span>
              )}
              {desktop && invite && hasDawStream(p) && (
                <ParticipantMusic
                  key={invite.code + p.id}
                  account={desktopAccount!}
                  code={invite.code}
                  person={p}
                  self={self}
                  output={output}
                  onPackets={roster.onPackets}
                  playback
                />
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
  return (
    <TooltipProvider delayDuration={250}>
      <main>
        <header className="page-header">
          <div className="room-title">
            <h1>
              {desktop && (
                <span className="room-hash" aria-hidden="true">
                  #{" "}
                </span>
              )}
              {roomName || (invite ? "Voice & screen" : "Your rooms")}
            </h1>
            <span
              id="status"
              className={`status-badge ${state.state.startsWith("Connected") ? "is-connected" : ""}`}
              role="status"
            >
              <span className="status-dot" />
              {state.state.startsWith("Connected") ? "Connected" : state.state}
            </span>
          </div>
          {actions}
        </header>
        {!desktop && (
          <div className="music-context">
            <span>Music streams through the plugin</span>
            <span className="small">
              {roster.participants.find((p) => p.music === "sending")?.name
                ? `${roster.participants.find((p) => p.music === "sending")!.name} is sending music`
                : "Voice & screen"}
            </span>
          </div>
        )}
        {screens.length > 1 && (
          <Select
            id="screen-select"
            label="View screen"
            value={viewed?.id || ""}
            options={screens.map((p, i) => ({ value: p.id, label: `Screen ${i + 1}` }))}
            onValueChange={setWatching}
          />
        )}
        <ScreenStage
          stream={viewed?.screen || null}
          local={localScreen}
          sharing={!!viewed}
          caption={
            desktop
              ? viewed
                ? owner
                  ? `${owner}'s screen`
                  : "Shared screen"
                : localScreen
                  ? "Your screen"
                  : "Screen share"
              : undefined
          }
          error={
            error ||
            (!supported
              ? "Open this page over HTTPS in a recent Chrome, Edge, Firefox or Safari browser."
              : "")
          }
          onError={reportError}
          placeholder={
            state.active ? (
              viewed || localScreen ? null : desktop ? (
                <div className="idle-screen">
                  <ComputerDesktopIcon />
                  <p>No screen shared</p>
                </div>
              ) : (
                participants
              )
            ) : (
              <div className="room-preview">
                <UserGroupIcon />
                <h2>{invite ? roomName || "Ready when you are" : "Make room for the mix."}</h2>
                <p className="small">
                  {invite
                    ? "Join to talk and watch. Your microphone and screen stay off."
                    : "Choose a room or open an invitation to get started."}
                </p>
                {invite && (
                  <Button
                    id="join"
                    variant="primary"
                    disabled={!supported || joining}
                    onClick={() => void join()}
                  >
                    {joining ? "Joining…" : "Join room"}
                  </Button>
                )}
              </div>
            )
          }
          afterControls={
            state.active && (
              <Button
                id="leave"
                variant="danger"
                aria-label="Leave voice & screen"
                onClick={() => call.leave()}
              >
                <PhoneXMarkIcon />
                <span className="action-label">Leave</span>
              </Button>
            )
          }
        >
          <Tooltip content={micLabel}>
            <Button
              id="mic"
              variant="ghost"
              className="call-action"
              aria-label={micLabel}
              active={state.mic}
              aria-pressed={state.mic}
              disabled={!state.active || state.micBusy}
              onClick={() =>
                void run(async () => {
                  await call.toggleMic();
                  await devices();
                })
              }
            >
              <span className={`media-icon ${!state.mic ? "is-off" : ""}`}>
                <MicrophoneIcon />
              </span>
              <span className="control-label">{state.mic ? "Mute" : "Microphone"}</span>
            </Button>
          </Tooltip>
          <Tooltip content={state.screen ? "Stop sharing" : "Share screen"}>
            <Button
              id="share"
              variant="ghost"
              className="call-action"
              aria-label={state.screen ? "Stop sharing" : "Share screen"}
              active={state.screen}
              aria-pressed={state.screen}
              disabled={!state.active || sharing}
              onClick={() =>
                void run(async () => {
                  setSharing(true);
                  try {
                    await call.shareScreen();
                  } catch (failure) {
                    // Dismissing the browser's source picker is a neutral action.
                    if (!(failure instanceof DOMException && failure.name === "NotAllowedError"))
                      throw failure;
                  } finally {
                    setSharing(false);
                  }
                })
              }
            >
              <span className={`media-icon ${state.screen ? "is-off" : "screen-upload"}`}>
                <ComputerDesktopIcon />
                {!state.screen && <ArrowUpTrayIcon className="upload-arrow" />}
              </span>
              <span className="control-label">
                {state.screen ? "Stop sharing" : "Share screen"}
              </span>
            </Button>
          </Tooltip>
          <div className="audio-control">
            <Button
              id="audio-settings"
              variant="ghost"
              className="call-action"
              aria-label="Audio settings"
              aria-expanded={audioOpen}
              aria-controls="audio-panel"
              onClick={() =>
                window.shareStreamDesktop
                  ? void window.shareStreamDesktop.openWindow("settings")
                  : setAudioOpen(!audioOpen)
              }
            >
              <SpeakerWaveIcon />
              <span className="control-label">Audio</span>
            </Button>
            <div
              id="audio-panel"
              className="audio-panel"
              hidden={!audioOpen}
              role="region"
              aria-label="Audio settings"
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  setAudioOpen(false);
                  document.getElementById("audio-settings")?.focus();
                }
              }}
            >
              <MonitorSlider
                id="volume"
                value={volumeDb}
                peaks={voicePeaks}
                onValueChange={setVolumeDb}
              />
              <Disclosure title="Voice settings" id="voice-settings">
                <div className="voice-settings-grid">
                  <div>
                    <Select
                      id="voice-mode"
                      label="Voice mode"
                      value={state.voiceMode}
                      options={modes}
                      disabled={state.micBusy}
                      describedBy="voice-mode-note"
                      onValueChange={(mode) =>
                        void run(() => call.setVoiceMode(mode as VoiceMode, input))
                      }
                    />
                    <p id="voice-mode-note" className="small mode-note">
                      {modeNote}
                    </p>
                  </div>
                  <div className="device-grid">
                    <Select
                      id="input"
                      label="Microphone"
                      value={input}
                      options={inputs}
                      disabled={!call.micStream || state.micBusy}
                      onValueChange={(device) => {
                        setInput(device);
                        void run(() => call.microphone(device));
                      }}
                    />
                    <Select
                      id="output"
                      label="Voice output"
                      value={output}
                      options={
                        outputSupported
                          ? outputs
                          : [{ value: "", label: "Use system audio settings" }]
                      }
                      disabled={!outputSupported}
                      onValueChange={setOutput}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="display-name">Your name</label>
                    <input
                      id="display-name"
                      maxLength={60}
                      value={name}
                      placeholder={own?.name || "Display name"}
                      onChange={(e) => {
                        setName(e.target.value);
                        saveDisplayName(e.target.value);
                        roster.rename(e.target.value);
                      }}
                    />
                  </div>
                </div>
                {state.voiceLimited && (
                  <p className="small">Voice quality reduced to keep the call connected.</p>
                )}
              </Disclosure>
            </div>
          </div>
        </ScreenStage>
        {(desktop || viewed || localScreen) && (
          <div className="screen-participants">{participants}</div>
        )}
        <RoomVoices
          onPeerPeaks={desktop ? reportPeer : undefined}
          levelsByPeer={
            desktop
              ? Object.fromEntries(remotes.map((p) => [p.id, volumeFor(p.id) / 100]))
              : undefined
          }
          peers={remotes}
          gainDb={volumeDb}
          output={output}
          onPeaks={setVoicePeaks}
          onError={reportError}
        />
        {!desktop && (
          <footer>
            <span>
              <LockClosedIcon />
              Private room · No recording
            </span>
          </footer>
        )}
      </main>
    </TooltipProvider>
  );
}
