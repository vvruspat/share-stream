# Development

Use the root repository for all components; invitation fixtures in `Tests/Invitations.json` are shared by C++ and TypeScript tests.

| Path | Component |
| --- | --- |
| `Source/` | JUCE plug-in, desktop music engine and streaming protocol |
| `server/` | Python UDP introduction/relay service |
| `web/src/` | React + TypeScript browser client, Radix UI and Heroicons |
| `desktop/` | Electron main/preload, shared native session bridge and separate app windows |
| `web/server/` | TypeScript signaling and TURN credentials |
| `web/shared/` | Browser/server protocol types and limits |
| `Tests/`, `web/tests/` | Native, relay and browser tests |
| `scripts/ci/`, `.github/workflows/` | CI, Apple signing, releases and Coolify deployment |

## Web

```sh
bash scripts/web.sh ci
bash scripts/web.sh exec playwright install chromium
bash scripts/web.sh run dev
bash scripts/web.sh run verify
```

Node 24.22.0 is pinned in `web/.node-version`. The wrapper can run it without changing your global Node. Browser tests generate synthetic media; they do not capture your microphone or screen.

## Native

Install Xcode command line tools, CMake 3.22+ and Ninja, then:

```sh
bash scripts/ci/test-native.sh
```

This compiles and runs test executables with `SHARE_STREAM_BUILD_PRODUCTS=OFF`.
The CMake configuration contains no plugin, receiver, host-probe or installer
targets. Audio processor/editor, real UDP transport, codecs and updater
transaction tests still run. On macOS it tests the host architecture.

After merging to main, `bash scripts/ci/build-native.sh` performs full universal
product builds, host probes and Setup validation. macOS release packaging requires
the owner's Developer ID; see the root README and [release guide](docs/releases.md).

## CI stages

Pull requests run lint, formatting/type checks, Python tests, native test binaries
on macOS (other platforms are currently paused), desktop tests, and web unit/browser tests. Browser tests use the
Vite development server (`TEST_WEB_DEV=1`); unit tests use isolated static-file
fixtures. They require no production web bundle. PRs do not build/upload plugins,
apps, installers, packages or Docker images, and never sign, deploy or publish.

Pushes to main run the full product/package and backend-image builds. Releases
remain explicit `vX.Y.Z` tags whose commit has already been merged into main;
the release version gate validates this before any builds or secrets are used.

To reproduce the web PR checks without generating `web/dist`:

```sh
bash scripts/web.sh run check
bash scripts/web.sh test
TEST_WEB_DEV=1 bash scripts/web.sh run test:e2e
```

Keep music transport separate from screen and voice. Restore the last music connection and Send/Listen role on launch; explicit Disconnect stays off. Never restore microphone or screen capture automatically. Preserve compatibility with existing invitation links and test cross-language protocol changes against the shared fixtures.

`AudioCodec` links the pinned libopus source statically. Encoding/decoding and encryption
run on the network worker, never in the audio callback. The encoded packet metadata
is authenticated; Opus frames must be exactly 120 stereo samples and are decoded in
playout sequence after reordering. The Float32 packet remains unchanged. New codecs
require fresh encrypted capabilities from the registered partner through the relay;
absence/expiry falls back to Float32. Monitor automation applies after capturing the
raw Send source. The transport fixture tests each quality, live switches and a legacy relay.

Before publishing, run the checks and inspect the diff for room codes, credentials and generated artifacts. The GitHub CI uses no production or Apple credentials for pull requests. Third-party license requirements are documented in [THIRD_PARTY.md](THIRD_PARTY.md).


For Windows x64, use Visual Studio 2022 C++ tools, CMake, Python and Inno Setup 6, then run `./scripts/ci/build-windows.ps1` in PowerShell. The script builds/tests the VST3 and receiver and smoke-tests Setup and uninstall. The C++ runtime is linked statically.

For Ubuntu 24.04 or Fedora 44, install the dependencies listed in `.github/workflows/native-platforms.yml`, then run `bash scripts/ci/build-linux.sh deb` or `bash scripts/ci/build-linux.sh rpm`. Use an x86_64 machine/container matching the target distro. CI also installs the resulting package, probes the installed VST3 and removes it. GUI tests use a private Xvfb display and synthetic audio.

Updater tests cover stable-version selection, repository/tag/asset trust, missing hashes, archive traversal, staging failures, whole-install rollback and retained backups. On macOS, `build/update_tests /absolute/path/to/payload.zip` additionally verifies installation of the actual owner-signed bundles into a temporary directory, including executable permissions. It does not change the user’s installed applications.

After publishing, build `update_probe` explicitly and run it to exercise the production updater against the actual public GitHub Release. It models an older installed version, downloads the platform installer and validates its hash/signature, but never launches the installer or changes installed applications. This network acceptance probe is excluded from the default build and deterministic test suites.

## Desktop Chat (macOS 13+)

```sh
bash scripts/web.sh ci
bash scripts/web.sh run build
cmake --build build --target session_helper
bash scripts/chat.sh ci
bash scripts/chat.sh start
```

The privileged Electron process reads the same owner-only account file as JUCE.
All writes go through `session_helper` and the same native store lock. On macOS
and Linux, each writer locks the permanent owner-only `accounts.json.lock`
sidecar with `flock` before reading or editing JSON. The lock serializes both
processes and independent plug-in threads; it is never renamed or unlinked.
Busy or unusable locks reject the write without changing accounts. Windows
retains its named mutex. JSON replacement remains atomic.
Renderer JavaScript receives public users/rooms and participant bindings, never
account bearer tokens. Native commands are consumed by a single Chat instance.
The renderer is bundled locally with a secure custom scheme, sandboxed preload
and narrow IPC. Auxiliary windows never own microphone/screen streams.

Run `bash scripts/ci/test-desktop.sh` after `test-native.sh` for the PR integration
tests. They transpile the server fixture and use the Vite development renderer;
no installer or production client bundle is produced. Tests use isolated profiles,
accounts and synthetic media; they do not touch installed apps or real devices.
After merging, `build-native.sh` packages universal Chat alongside the JUCE bundles.
