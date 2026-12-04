# Session interface

Share Stream Chat owns the account and music destination for VST3 and AU. Select
a room in the desktop sidebar to route the plug-in there. An active stream follows
the selection under the same account. Switching accounts or signing out stops
music. Selecting a room also moves the active voice call and screen share.

Native introductions use `stream.whitesquirrel.digital:48100/UDP`. New invites
carry this hostname. Saved projects and legacy invitations containing the former
built-in relay IP migrate to this domain; custom relay addresses remain intact.
The network worker resolves it through DNS before the existing UDP handshake.

Rooms support up to eight people. Each DAW sender has a row under their name in Participants. Unmute one or more sources to hear them. The source program, meter and music gain are separate from voice volume. Double-click a shared screen or use its full-screen button to expand it. Escape returns to the room.
Each listener has an independent authenticated P2P path, with targeted relay as
fallback. Browser voice and screen form independent WebRTC links for every pair.
Audio payload formats and encryption stay compatible; targeted relay adds a
routing envelope which the server strips before delivery. Congestion priorities
and receiver jitter-buffer behavior remain independent of room membership.

## Desktop workspace

Use the buttons beside Rooms to create a room or join by invitation code.
In Manage rooms, members can leave the selected room. Owners can disconnect
and keep it in their list, or delete it for everyone after confirmation.

Choose a room on the left. The centre shows the current call and the selected
shared screen. Room messages stay open on the right. At narrow window sizes
the conversation moves below the call. Each remote voice has a post-gain
signal meter and a 0–200% volume control in its participant row. Double-click
the slider to restore 100%.

## Native controls

![Share Stream plug-in following the desktop room](images/plugin-sender.png)

The plug-in displays the current desktop account and room. Use **Open Share Stream
Chat** to sign in or choose a room. VST3 and AU send automatically while the
desktop app is running and the host is feeding live input. The stereo meter shows
the transmitted stereo level. Stream volume adjusts the outgoing audio from Mute
(−60 dB) to +6 dB. Double-click restores unity gain. Settings lets the sender
choose the minimum playback buffer for this stream in Chat (5–100 ms).
Bypass, deactivation, offline rendering, and quitting Chat
stop transmission. Reopening the plug-in editor has no effect on routing. Old
Listen projects load as send-only inserts and pass the local mix through at unity.

The standalone receiver has its own connection and room controls. Its local
monitor ranges from −60 to +6 dB and its meters show post-monitor output. Settings
opens a separate window with transport diagnostics and, on the receiver, device selection.

## Browser controls

The browser has a room sidebar and profile menu, a room header with invitation
and contextual actions, and a compact call toolbar. Creating, renaming,
inviting and logging in happen in focused dialogs. Selecting a room previews it
without enabling capture; joining uses a separate action. When no screen is
being shared, the stage shows participants instead of a large empty screen.

The call toolbar keeps microphone, screen sharing, sound and departure actions
available. Fullscreen remains available for the stage. The fullscreen API
target is the entire stage, including controls, tooltips and media errors.
`fullscreenchange` synchronizes the button after external exits, including
Escape. Unsupported fullscreen reports an error instead of simulating it.

Sound settings are available on demand. Their contents stay mounted to preserve
device selections. Voice playback lives outside the settings panel, so closing
it never interrupts audio. Screen video
uses `object-fit: contain`; the local screen fills the stage when there is no
remote screen, otherwise it becomes a small preview.

The browser's sound panel retains the native fader design: two
L/R signal tracks, a separate narrow gain thumb, a dB gain readout and post-gain
peak in dBFS. Both controls use -60..+6 dB in 0.1 dB steps, exact mute at -60 dB,
double-click reset to 0 dB and a 20 ms linear gain ramp. Browser monitoring changes
the partner's received voice; native monitoring changes the music output.

Browser gain multiplies the decoded samples in Web Audio before they reach the
output media element. That element stays at unity and retains `setSinkId` device
selection and the explicit Play fallback. A separate muted media element keeps
Chromium's remote RTP decoder running; it cannot bypass the gain. Both elements
and the output graph are released on departure/replacement. Input tracks remain
owned by WebRTC. The meter reads the same post-gain signal at 20 Hz and clears on
mute, ended input, a suspended context or departure. The control remains mounted when voice
settings are collapsed, and the selected gain survives call reconnection.

## Participant identity and presence

A separate HTTPS `/api/presence` control endpoint combines native and browser
connections. It carries no music or screen data and cannot stop the audio
engine. Native registration runs on its own worker; browser polling runs once
per second. Source records expire after eight seconds without a heartbeat.
Room hashes match the existing browser signaling room derivation. Presence and signaling receive only the room hash and never return participant
credentials to peers. The separate authenticated saved-room directory stores room
codes encrypted at rest and can decrypt them for account members.

For signed-in members, the directory supplies one stable private participant
credential per account/room, shared across native and browser clients. Account
handoff and membership resolution finish before the call is mounted, so a
previous browser account cannot replace the identity supplied by the app.
Browser account grants use HttpOnly cookies and per-tab account selection; the
normal call screen does not display a sign-in form. For guests,
a per-installation random key is stored alongside native application settings
in `Share Stream/participant.key`. It derives a different private credential for
each room. Native instances in the same installation/room and a browser opened
from Voice & screen share this credential. Copy invite omits it. The browser
removes the binding from the fragment immediately and retains it per room in
localStorage, with tab session storage as a fallback and migration source. A
fresh native launch takes precedence over a saved browser identity. Copying a
DAW project to another computer does not copy a person's ID.

Signaling authenticates with the same private credential. Opening another tab
replaces that participant's old browser transport and stops its capture, instead
of consuming a second person's slot. Each transport still gets a fresh public
signaling ID and encryption sequence, so the partner can accept its new messages
without weakening replay checks. The replaced tab does not auto-reconnect. Native
presence does not occupy a browser signaling slot, and up to eight distinct people can
each use music, voice and screen in the same room. A ninth person is rejected.
The versioned chat handshake asks older pages to reload before reserving a slot;
old per-page sessions therefore cannot keep blocking the partner after deployment.

The public participant ID is a hash of that credential. Names do not merge
participants. A default name is derived from the ID; a person may set their name
under Voice settings. The browser remembers this name in localStorage and sends
it when joining another room or returning after a reload. Clearing the field
removes the saved name and restores the ID-derived default. If storage is blocked,
the entered name still works in the current session. Names are not read from
operating-system accounts. The list includes the current user and distinguishes music, voice-only,
muted and unjoined voice states. Speaking is shown only when actual WebRTC
`audioLevel` telemetry crosses the activity threshold and the microphone is on.
Missing activity telemetry does not produce a Speaking indicator.

Both clients need the updated presence service to display a combined roster.
An unavailable presence service is reported separately from media errors. Older
music peers remain compatible; the native editor can report an unidentified
music partner from actual transport presence when the roster is unavailable.

## Validation

Run the normal web check/build/unit/e2e commands and native CTest suite. The web
suite covers 320/390 px layouts, real fullscreen, keyboard controls, denied
microphone permission, cancelled capture, browser-ended capture, identity merge,
participant names, source expiry and uninterrupted media recovery.

For a direct native/browser presence integration check, first build the web and
`processor_tests`, then run from the repository root with Node 24 or newer:

```sh
node Tests/run_presence_integration.mjs
```

It starts an isolated local service, registers a browser participant, exercises
the native HTTP client, checks the shared ID, and checks that native departure
preserves the browser source. Ordinary native CTest disables external presence
requests through `SHARE_STREAM_PRESENCE_URL=disabled`.
