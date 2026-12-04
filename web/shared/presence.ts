export type MusicState = "sending" | "listening" | "connecting" | null;
const musicDetails = {
  "waiting-for-listeners": "Ready · waiting for listeners",
  "waiting-for-sender": "Waiting for a sender",
  "waiting-for-audio": "Waiting for DAW audio",
  "connection-error": "Music connection error",
} as const;
export type MusicDetail = keyof typeof musicDetails;
export function isMusicDetail(value: unknown): value is MusicDetail {
  return typeof value === "string" && Object.hasOwn(musicDetails, value);
}
export function participantMusicLabel(p: Participant): string {
  if (p.music === "connecting")
    return p.musicDetail ? musicDetails[p.musicDetail] : "Connecting music…";
  if (p.music === "sending") return "Sending music";
  if (p.music === "listening") return "Listening to music";
  return "Voice only · Plugin not connected";
}
export interface Participant {
  id: string;
  name: string;
  music: MusicState;
  musicDetail?: MusicDetail;
  streamId?: string;
  bufferMs?: number;
  daw?: string;
  musicPeak?: number;
  browser: boolean;
  mic: boolean;
  speaking: boolean;
}
export interface PresenceUpdate {
  room: string;
  token: string;
  source: "plugin" | "browser";
  connected: boolean;
  music?: MusicState;
  musicDetail?: MusicDetail;
  streamId?: string;
  bufferMs?: number;
  daw?: string;
  musicPeak?: number;
  mic?: boolean;
  speaking?: boolean;
  name?: string;
}

export function hasDawStream(p: Participant) {
  return (
    !!p.streamId ||
    p.music === "sending" ||
    (p.music === "connecting" && !p.musicDetail) ||
    p.musicDetail === "waiting-for-listeners" ||
    p.musicDetail === "waiting-for-audio"
  );
}
