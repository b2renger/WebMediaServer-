# Fragmented Screen — documentation

Version 0.6 (prototype). New in this version: a desktop app for macOS and Windows, with an updater, and an application icon. Version 0.5 added a fit setting (fill, fit, stretch) and a rotation for each screen. Version 0.4 added OSC control and put the whole application in English. Version 0.3 added playlists, loop control and saved configurations. The code review of version 0.2 is in [REVIEW.md](REVIEW.md); what was added since has been tested but not independently reviewed.

## 1. How it works

A Node.js server, on the same local network as the devices, serves three pages:

| Page | Address | Purpose |
| --- | --- | --- |
| Admin | `/admin` | upload videos, declare live sources, create screens, place frames, build playlists, save configurations |
| Screen | `/s/<number>` | the page opened on each tablet or phone |
| QR codes | `/qr` | printable sheet, one QR code per screen |

```
TouchDesigner ──RTSP/SRT (H.264)──→ ffmpeg (relay, no re-encoding) ──┐
TouchDesigner ──NDI───────────────→ GStreamer (H.264 encoding) ──────┤→ mediasoup ──WebRTC──→ screen pages
                                                                     │
Video files (admin) ─────────────────────────────── HTTP ────────────┴──────────────────────→ screen pages
                     server ──── live state (frames, sources) ──────────────────────────────→ screen pages
TouchDesigner / show controller ──OSC (UDP)──→ server
```

There are two ways to get a picture onto a screen:

- **File or playlist**: the page plays the files over HTTP and aligns its position on the server clock. The server does no encoding.
- **Live source**: ffmpeg or GStreamer receives the stream and hands it to mediasoup, which redistributes it over WebRTC.

## 2. What has been tested, and what has not

| Item | Status |
| --- | --- |
| Files: upload, synchronised playback, frames, both modes, server restart, recovery after a playback error | tested in a browser (Chromium), simulated screens |
| Playlists: right video, right position, no blank frame between videos, loop or hold on the last frame | tested in Chromium, two simulated screens |
| Configurations: save, live reload, hand-edited file, faulty file rejected, load at startup | tested |
| Fit (fill, fit, stretch) and rotation: picture position and size, orientation checked on the pixels of a four-colour video, admin, OSC, configurations, state saved by an older version | tested in Chromium, simulated screens |
| OSC: decoder, every command, malformed packets, bursts of 3000 messages, access rules | tested with a sender written for the tests, not with TouchDesigner |
| ffmpeg: test pattern, SRT relay without re-encoding, RTP packets produced | tested with the real ffmpeg |
| Live supervision: source stopping and returning, tool relaunch, no orphan process | tested with the real ffmpeg and a fake mediasoup |
| Page/server protocol for live sources (open, reconnect, close, no leak) | tested with a fake mediasoup and a fake WebRTC client |
| Security: paths, command injection, cross-site requests, password | tested |
| Real mediasoup: installs, its worker starts, the H.264 router answers | tested at every build on GitHub's machines: macOS (Apple Silicon and Intel) and Windows |
| WebRTC with the real mediasoup, down to the picture on the pages | **not tested**; written and reviewed against mediasoup's documentation |
| Desktop app: builds into installers; launched on the build machine, it starts its server, opens the admin window, and the server stops when the app is killed | tested at every build on GitHub's machines: macOS (Apple Silicon and Intel) and Windows |
| Desktop app: the control window (version, update check, progress, port, errors) | tested in Chromium with a stand-in for the app |
| Desktop app on a real Mac or PC: installer, first-launch confirmation, firewall, updating from one version to the next | **not tested** |
| RTSP from TouchDesigner | **not tested** with TouchDesigner (the ffmpeg command was checked by the reviewer against a minimal RTSP server) |
| NDI through GStreamer | **not tested**; elements and properties checked against the GStreamer documentation |
| macOS and Windows | start-up only, on GitHub's machines (see above). Everything else was developed and tested on Linux |
| Real phones and tablets, Wi-Fi | **not tested** |

Suggested first run on a new machine: a video file, then the "Test pattern", then TouchDesigner.

## 3. Installation

### In every case

1. Install Node.js 22 or later.
2. In the project folder: `npm install`, then `npm start`.
3. Open the "Admin" address printed in the terminal.

`npm install` installs mediasoup (WebRTC) and qrcode (QR codes), and builds `public/vendor/mediasoup-client.js`. mediasoup downloads a ready-made binary for the machine; if none is available it compiles one, which needs Python and a compiler (on a Mac: the Xcode command line tools).

Without `npm install`, `node server.js` still starts, with video files only and without QR codes.

At startup the terminal says which tools were found; the admin repeats it at the bottom of the **Live sources** section.

### Tools for live sources

| Source | Tool to install on the server |
| --- | --- |
| TouchDesigner over RTSP or SRT, test pattern | **ffmpeg** |
| NDI | **GStreamer** with the NDI plugin (gst-plugins-rs), and the NDI runtime (NDI Tools or SDK) |

The server looks for `ffmpeg` and `gst-launch-1.0` in the PATH, then in the usual locations (Homebrew and the official GStreamer package on a Mac, `C:\gstreamer` on Windows). The `FFMPEG` and `GST_LAUNCH` variables give an exact path.

To check the NDI plugin: `gst-inspect-1.0 ndisrc`. The plugin loads the NDI library at run time; if it cannot find it, give its folder in the `NDI_RUNTIME_DIR_V6` (or `NDI_RUNTIME_DIR_V5`) variable.

Firewall on the server machine: allow Node.js and the `mediasoup-worker` program, or open the HTTP port (8080), ports 40000–40999 over UDP and TCP, and the OSC port (9000, UDP). If the firewall blocks WebRTC, screens show "No video link to the server (firewall?)".

### Admin password

By default anyone on the network can open the admin. To protect it, start the server with the `ADMIN_PASSWORD` variable. The browser then asks for a password (any user name). Screen pages stay open without a password. Over HTTP this password travels in clear text: it keeps the curious out, not an attacker.

With a password set, OSC is only accepted from the addresses listed in `OSC_FROM`.

## 4. Desktop app (macOS and Windows)

The desktop app is the same server in a window. Nothing else has to be installed to play video files: it carries its own Node.js runtime (version 26, the current long-term-support line), the server and mediasoup. ffmpeg and GStreamer are not included; live sources need them installed as described above.

It is built by GitHub from this repository, for Macs with Apple Silicon, Macs with an Intel processor, and Windows (64-bit). It needs macOS 13.5 or later, or Windows 10 or later: those are the systems Node.js 26 runs on.

### Getting it

- **Released versions**: the repository's **Releases** page. Take the `.dmg` marked `aarch64` for an Apple Silicon Mac, the `.dmg` marked `x64` for an Intel Mac, or the `-setup.exe` for Windows.
- **Latest build, before any release**: the **Actions** tab, the latest green "Desktop app" run, **Artifacts** at the bottom of the page. GitHub only offers these downloads to signed-in users.

### First launch

The app is not signed with a paid developer certificate, so both systems ask for confirmation once.

- **macOS**: opening the app is refused the first time. Open **System Settings → Privacy & Security**, scroll to the message about Fragmented Screen and click **Open Anyway**.
- **Windows**: "Windows protected your PC" appears. Click **More info**, then **Run anyway**.
- **Firewall**: when the system asks whether to allow incoming connections (for the app, for Node.js or for `mediasoup-worker`), allow them. Otherwise the tablets and phones cannot reach the server.

### The two windows

- **The control window** opens first: the version installed, **Check for updates**, the state of the server, its port, and the server's log (what `npm start` prints in a terminal). **Closing this window quits the app and stops the server.**
- **The admin window** opens as soon as the server is ready. It is the admin page described in the rest of this document. It can be closed and reopened with **Open the admin**; **Open in the browser** shows the same page in the default browser.

Screens connect exactly as with `npm start`: the QR codes carry the server's address on the network.

![The control window: up to date on the left, an update available on the right](docs/screenshots/desktop-control.png)

This picture was drawn in a browser with stand-in data; it is not a capture of the running app.

### Port

The server uses port 8080. If another program already has it, the server cannot start and the control window says so: type another port and click **Restart the server**. The choice is remembered. The port is part of every screen's address: after changing it, hand out the QR codes again.

### Where the data is

Videos, saved state and configurations are kept outside the app, so they survive updates and reinstalling:

| System | Folder |
| --- | --- |
| macOS | `~/Library/Application Support/io.github.b2renger.fragmentedscreen/data` |
| Windows | `%APPDATA%\io.github.b2renger.fragmentedscreen\data` |

The exact path is the first line of the server log in the control window. The settings of section "Settings" are environment variables; the app hands its own environment to the server, so they still apply when the app is started from a terminal in which they are set.

### Updates

The control window shows the installed version. **Check for updates** asks GitHub whether the latest published release is newer; the app also asks quietly each time it starts, and only speaks up when there is something new. **Install and restart** downloads the new version, checks its signature, stops the server, installs, and starts the app again. Screens reconnect by themselves once the server is back.

Updates are signed with a key that belongs to you. Until that key exists, builds work but cannot update themselves: the control window says so and offers the downloads page instead.

**Creating the update key (once, on a computer with Node.js):**

```
cd desktop
npm install
npm run tauri signer generate -- -w ~/.tauri/fragmented-screen.key
```

This writes two files: the private key (`fragmented-screen.key`) and the public key (`fragmented-screen.key.pub`). Then, on GitHub, in the repository's **Settings → Secrets and variables → Actions**, create these repository secrets:

| Secret | Value |
| --- | --- |
| `TAURI_SIGNING_PRIVATE_KEY` | the whole content of the private key file |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | the password typed when generating the key (leave the secret out if there was none) |
| `TAURI_UPDATER_PUBKEY` | the whole content of the `.pub` file |

Keep a copy of the private key somewhere safe. If it is lost, apps already installed can no longer be updated: they would need a build made with a new key, installed by hand. An app built before the key existed has to be replaced by hand once, for the same reason.

### Publishing a new version

1. Set the same version number in `package.json` and in `desktop/src-tauri/tauri.conf.json` (the build refuses to go on if they differ), and push.
2. On GitHub: **Actions → Desktop app → Run workflow**, tick **release**, run.
3. When the three builds are done, a **draft** release named after the version is on the Releases page, with the installers and the update files. Try an installer. The Intel Mac build takes about a quarter of an hour, because mediasoup's worker is compiled there; the other two take about five minutes.
4. **Publish** the draft. From then on, installed apps find the new version. A draft is invisible to them.

### Building it yourself

Needs Node.js 22 or later (the app carries whichever Node.js runs the build; GitHub's builds use version 26), Rust, and the system's build tools (Xcode command line tools on a Mac; Microsoft C++ Build Tools and WebView2 on Windows).

```
npm install
cd desktop
npm install
npm run build
```

The installers land in `desktop/src-tauri/target/release/bundle`. `node scripts/app-test.mjs` launches the app just built and checks that its server starts, that the admin window opens, and that the server stops when the app is killed; GitHub runs it after every build. `npm run build` first runs `scripts/stage.mjs`, which copies the Node runtime in use and the server into the app; `scripts/smoke.mjs` then checks that staged server.

### Limits

- No developer certificates: the first-launch confirmations above. With an Apple Developer ID or a Windows certificate, Tauri can sign and notarise the builds; `hardenedRuntime` is off in `tauri.conf.json` and would have to be turned on, with entitlements for Node.js, for notarisation.
- One copy of the app at a time: a second one finds the port taken.
- ffmpeg and GStreamer are looked for in the PATH and in the usual places, as with `npm start`; on a Mac the app adds the Homebrew folders to the PATH it gives the server.

## 5. On a Mac

The server is the same code as on Windows. What changes is how the picture leaves TouchDesigner.

- **TouchDesigner on a Mac**: the Video Stream Out TOP requires Windows and an Nvidia card, so there is no RTSP or SRT. That leaves **NDI**: an NDI Out TOP in TouchDesigner, and a source of kind "NDI" in the admin.
- With NDI the server does the encoding. On a Mac it uses Apple's hardware encoder (VideoToolbox, the `vtenc_h264` element). Each NDI source costs one decode and one encode: how many can run at once depends on the machine. Start with one and watch the load.
- **TouchDesigner on an Nvidia PC and the server on a Mac**: RTSP works, with only ffmpeg on the Mac.
- Video files and playlists need no tool at all: that mode works on a Mac with nothing but Node.js.

Typical Mac install: Node.js, then ffmpeg (for the test pattern) and GStreamer with its NDI plugin. It has not been checked whether the official GStreamer package for macOS already includes the NDI plugin: `gst-inspect-1.0 ndisrc` tells. If it is missing, it is built from gst-plugins-rs.

## 6. Using it

### Screens

1. **Screens** section: enter a number, click **Add**.
2. Scan each screen's QR code with the device you want (or print the `/qr` sheet).
3. Tap each device once: the page goes full screen.
4. Tick **Show numbers** to see which device is which.

A green dot means a device is connected; its size in pixels is shown next to it and remembered. A screen with a lasting problem (unplayable video, no video link) reports it: the message appears on its line in the admin, after a ⚠.

If the server has several network interfaces, choose under **Server address** the one on the devices' network: that address goes into the QR codes.

### Full screen and kiosk

A browser never goes full screen by itself when a page opens, whether from a QR code or a link: it requires a tap from the person holding the device. So:

- **One tap**: right after the QR code is scanned the page shows "Tap for full screen" for 20 seconds. Tap anywhere and the page takes the whole screen.
- **iPhone**: Safari on iPhone may not offer full screen for a page at all. The page then says so, and the way round is the share menu, "Add to Home Screen": opened from that icon, the page has no browser bars.
- **Home screen icon**: each screen page declares itself as a web app that opens full screen, with its own name ("Screen 3"). On Android, Chrome only installs it that way when the server is reached over HTTPS; over plain HTTP the icon opens an ordinary browser tab.
- **True kiosk** (device locked on the page, no way out): that is a device setting, not something a web page can do. On Android, a kiosk browser app started on the screen's address; on iPad and iPhone, Guided Access on top of the home screen icon; on a computer, Chrome started with `--kiosk` followed by the address. These were not tried with this project.

Rehearsing on one computer: a browser opens at most six pages to the same server. Beyond that, use a second browser or a private window.

Old devices: the screen page is written for old browsers, but this was not tried on old tablets. Check device by device, especially for live sources.

### Videos

**Videos** section: choose one or more files. Recommended format: MP4 with H.264. A file uploaded under a name already taken is renamed (`film (2).mp4`). The first page to play a video reports its duration to the server, so that every page loops at exactly the same rhythm.

### Playlists

**Playlists** section: enter a name, click **Create**, then add videos to the end. The arrows change the order. A playlist can be chosen anywhere a single video can: for the split image, or screen by screen.

- Every screen plays the same video at the same moment: the position in the playlist is computed from the server clock, as for a single video.
- The next video preloads in a second, hidden player: the transition shows no black frame. Two videos of a playlist may have different dimensions.
- A playlist therefore uses two video decoders per device. On a device that only offers one, the page notices after a second and a half, releases the old video and loads the next: the transition then goes through a short black frame.
- Durations are measured by the admin as soon as a video is uploaded. If the admin is not open, screens still move from one video to the next, report durations as they play, then fall into sync.

### Loop

The **Loop** box (**Playback** section) applies to single videos and to playlists. Unticked, playback runs to the end and holds the last frame; **Restart in sync** starts it again.

### "Split image" mode

One source for every screen. In the **Frames** section each screen has a numbered frame laid over the picture:

- drag a frame to move it;
- pull the round handle at its bottom right to resize it;
- click a screen's number in the list to bring its frame to the front if it is hidden under another;
- screens follow as you drag.

A frame has the shape of its device (portrait, landscape), turned if the screen has a rotation. A grey frame belongs to a screen that is not connected. See "Picture size, fit and orientation" below for what each screen shows exactly.

### "One content per screen" mode

Each screen gets its own source, chosen in the screen list, and shows it full screen. Next to the source, a second list sets how the picture sits on that screen: **Fill** (the default, cropped to cover the screen), **Fit** (whole picture, black bars) or **Stretch**.

### Picture size, fit and orientation

**Resolutions.** Nothing is set in pixels. A frame is stored as fractions of the source picture, and each screen page reports the size of its window to the server (the admin shows it next to the screen's address, in CSS pixels). Only the shape of the window matters: a phone and a tablet of the same proportions behave the same. Every device receives the whole source and does its own cropping, so sharpness depends on the source: see "Sizing".

**Split image.** The frame's width fills the screen's width. The frame's height is not a setting: it follows the shape of the screen, so the picture is never distorted and there are no black bars. Where a frame runs past the edge of the picture, the screen shows black. Fill, Fit and Stretch do not apply here: the frame already has the exact shape of the screen.

**One content per screen.** The list next to each screen's source decides:

| Setting | What the screen shows | Typical use |
| --- | --- | --- |
| Fill (default) | the picture enlarged until it covers the screen, centred; what overflows is cropped | content made for that shape, or where losing the edges does not matter |
| Fit | the whole picture, centred, with black bars on two sides | content that must be seen whole, such as text or a logo |
| Stretch | the whole picture, distorted to the shape of the screen | abstract content, colours, patterns |

For example, a 16:9 video on a phone held upright (390 × 844): Fill shows about a quarter of the picture's width; Fit shows all of it in a band 219 pixels high, with black above and below. A portrait screen is best served by a portrait video, and since each screen has its own source, that is only a matter of choosing the right file.

**Portrait and landscape.** When a device is turned and its browser follows, the page reports its new size at once:

- in one-content-per-screen mode the picture is laid out again for the new shape, with the same setting;
- in split-image mode the frame changes shape in the admin. It keeps its top-left corner and its width, so it now covers a different part of the picture: move or resize it.

**Rotation.** Each screen has a rotation: none, 90°, 180° or 270°, clockwise. It is for a device whose browser does not turn with it: mounted sideways or upside down with rotation locked, or running in a kiosk app. It applies in both modes. Everything on the page turns together: the picture, the screen's number and its messages. With a quarter turn the screen counts as having the turned shape: its frame in the admin goes from landscape to portrait (or back), and Fill, Fit and Stretch work on that shape. The simplest way to choose is to tick **Show numbers** and pick the value that makes the number read upright.

Fit and rotation are saved with the screens, are part of configurations, and can be set over OSC (`/fs/screen/3/fit`, `/fs/screen/3/rotate`).

**What the server does not know.** It knows the shape of each screen, not its physical size or where it hangs. A phone and a tablet given frames of the same width show the same slice of the picture at different real sizes. For a picture that reads as continuous across devices of different sizes, give each frame a width in proportion to the real width of its screen, and leave gaps between frames in proportion to the gaps between the devices, bezels included. A frame cannot be tilted to an arbitrary angle.

### Configurations

A configuration holds everything set in the admin: the screens and their frames, each screen's source, fit and rotation, the playlists, the live sources, the mode and the loop setting. It does not hold the videos.

- **Save**: **Configurations** section, enter a name, click **Save current state**.
- **Load**: the **Load** button applies the configuration live. The server does not restart, screens stay connected and switch at once. A live source whose address did not change is not interrupted. Playback starts again from the beginning, in sync.
- **Files**: each configuration is a JSON file in `data/configs`. It can be edited by hand and then loaded; a faulty file is rejected as a whole and nothing changes. **Download** and **Import a file** move a configuration from one machine to another.
- **At startup**: the `CONFIG` variable loads a configuration at launch, for example `CONFIG="Evening hall" npm start`.
- If a video named by the configuration is missing on the server, the configuration still loads and the admin says so.
- Screen numbers are kept: QR codes already handed out stay valid.

## 7. OSC

The server listens for OSC messages on UDP port 9000 (`OSC_PORT` to change it, `OSC_PORT=0` to turn it off). The **OSC** section of the admin shows the port, the address list and the last messages received, each with its outcome: that is the place to look when a cue does nothing.

| Address | Value | Effect |
| --- | --- | --- |
| `/fs/scene` | name | loads a configuration (`/fs/config` is the same) |
| `/fs/play` | name | plays a video, a playlist or a live source on every screen, from the beginning |
| `/fs/stop` | | clears every screen |
| `/fs/screen/3/play` | name | plays a media item on screen 3 only |
| `/fs/screen/3/stop` | | clears screen 3 |
| `/fs/screen/3/rect` | x y w | places the frame of screen 3 (fractions of the picture, 0 to 1; w optional) |
| `/fs/screen/3/x`, `/y`, `/w` | number | a single coordinate of the frame |
| `/fs/screen/3/fit` | `fill`, `fit` or `stretch` | how screen 3 shows its own content (`cover` and `contain` are accepted for `fill` and `fit`) |
| `/fs/screen/3/rotate` | 0, 90, 180 or 270 | turns the picture of screen 3 clockwise (-90 is the same as 270) |
| `/fs/mode` | `mosaic` or `solo` (or 0 / 1) | split image, or one content per screen |
| `/fs/loop` | 0 or 1 | loop playback |
| `/fs/identify` | 0 or 1 | shows the numbers on the screens |
| `/fs/restart` | | restarts playback in sync |

- **Media names**: the name of a video (with or without its extension), of a playlist or of a live source, case-insensitive. To settle an ambiguity: `file:name`, `playlist:name` or `live:name`.
- **`/fs/play`** follows the current mode: in split-image mode it changes the shared source; in one-content-per-screen mode it gives the media to every screen.
- **`/fs/screen/N/play`** gives that screen its own start time: the others keep playing undisturbed. `/fs/restart` puts everyone back together. It shows in one-content-per-screen mode.
- **`/fs/screen/N/fit`** is stored at once but only shows in one-content-per-screen mode; **`/fs/screen/N/rotate`** applies in both modes. A value outside the list is refused and changes nothing.
- **Frames** can be animated continuously: a burst of 3000 messages in half a second was handled in testing. While frames keep moving the state is not written to disk; it is saved three seconds after the last message.
- Numbers may be sent as integers, floats or booleans; addresses are case-insensitive; bundles are accepted.
- **Who may send**: by default any device on the network. `OSC_FROM=192.168.1.20,192.168.1.21` restricts it to those addresses. With an admin password and no `OSC_FROM`, OSC is off.

From TouchDesigner, with an OSC Out DAT pointed at the server's address and port 9000:

```python
op('oscout1').sendOSC('/fs/scene', ['Evening hall'])
op('oscout1').sendOSC('/fs/play', ['Aurora.mp4'])
op('oscout1').sendOSC('/fs/screen/3/rect', [0.25, 0.1, 0.3])
op('oscout1').sendOSC('/fs/screen/3/fit', ['fit'])
op('oscout1').sendOSC('/fs/screen/3/rotate', [90])
```

An OSC Out CHOP can drive the numeric addresses (frames, loop): it sends each channel under its channel name. Check the exact address it produces in the admin's OSC log.

## 8. Live from TouchDesigner over RTSP or SRT (Windows, Nvidia card)

TouchDesigner encodes with the graphics card; the server relays without re-encoding.

Video Stream Out TOP settings:

| Parameter | Value |
| --- | --- |
| Mode | RTSP Server (or SRT) |
| Network Port / Stream Name | your choice, for example 554 and `wall` |
| Video Codec | H.264 |
| Profile | Baseline |
| Max B-Frames | 0 |
| Keyframe Interval | the frame rate (30 at 30 fps) |
| Quality | one of the Low-Latency settings |

In the admin, **Live sources** section: kind "TouchDesigner (RTSP / SRT)", a name, and the address, for example `rtsp://192.168.1.20:554/wall` or `srt://192.168.1.20:9494?mode=caller`.

Why one keyframe per second: in this setup pages cannot ask TouchDesigner for a keyframe. A screen that joins waits for the next one.

### Several sources

One live source per line in the **Live sources** section.

- In TouchDesigner: one Video Stream Out TOP per stream. They can share a port if each has a different Stream Name.
- GeForce cards are limited to 8 simultaneous encodes; Quadro and RTX Pro cards have no such limit.
- "One content per screen" mode: each screen picks its live source.
- "Split image" mode: one source at a time.

## 9. Live over NDI (Mac or Windows)

**Live sources** section, kind "NDI", with the exact source name as NDI Studio Monitor shows it, for example `MACHINE (TouchDesigner)`. The name may only contain letters, digits, spaces and the characters `. _ ( ) - # & + , : @`.

The server decodes NDI and encodes it to H.264 at 4 Mbit/s: VideoToolbox on a Mac, x264 (CPU) elsewhere. The `GST_ENCODER` variable replaces that part of the GStreamer pipeline. It must produce H.264 with no B-frames and one keyframe per second.

## 10. What the server does when something breaks

- **The source stops** (TouchDesigner closed, cable pulled): the live source shows "error" in the admin with the tool's message, and the server retries every 3 seconds. Screens keep the last picture.
- **The source comes back**: the server relaunches the tool and screens reconnect by themselves. The picture returns at the next keyframe.
- **The tool runs but sends nothing** for 20 seconds, or the stream freezes for 8 seconds: the tool is relaunched.
- **A device loses Wi-Fi**: the page reconnects by itself, re-syncs its clock and resumes, even if file playback had stopped on an error. If the link to the server stays silent for 40 seconds, the page reopens it.
- **A passing glitch** (a few seconds) is not displayed on the screen: a message only appears if it lasts more than 8 seconds.
- **The state file is damaged** (power cut): it is set aside, and the server falls back to the backup made at the previous startup.
- **The server restarts**: screens, frames, sources and device sizes are read back from `data/state.json`; pages reconnect by themselves.
- **The server stops**: it also stops ffmpeg and GStreamer.
- **The OSC port is taken** by another program: the admin says so, and the server tries again every 5 seconds.

Live source statuses in the admin: `starting`, `waiting for the stream` (tool running, no picture yet), `live`, `error: …`.

## 11. Sound

This version is silent: files play muted (browsers refuse autoplay otherwise) and live sources carry video only.

## 12. Sizing

- **Server**: a single mediasoup process, on one core. Its documentation gives an order of magnitude of 500 streams served per core; 50 screens are far from that.
- **Network**: count the source bitrate times the number of screens watching it. 50 screens at 4 Mbit/s make 200 Mbit/s: plan several Wi-Fi access points and a wired server.
- **Resolution**: in split-image mode each screen shows only part of the picture, enlarged to its own width. A frame covering a fifth of the width of a 4K source gets about 770 source pixels across, whatever the resolution of the device. Not every phone decodes 4K: check on the oldest devices.
- **Files**: the server only serves the files; the load is low.

## 13. Settings

Environment variables, set before `npm start` (in the desktop app: only the port can be changed from the control window; see "Desktop app"):

| Variable | Purpose | Default |
| --- | --- | --- |
| `PORT` | HTTP port | 8080 |
| `HOST_IP` | server address, forced for QR codes and WebRTC (otherwise chosen in the admin) | first IPv4 found |
| `BASE_URL` | full address written in the QR codes | `http://<address>:<port>` |
| `ADMIN_PASSWORD` | admin password | none |
| `OSC_PORT` | UDP port for OSC, 0 to disable | 9000 |
| `OSC_FROM` | addresses allowed to send OSC, comma-separated | everyone |
| `CONFIG` | configuration loaded at startup | none |
| `FFMPEG` | path to ffmpeg | automatic search |
| `GST_LAUNCH` | path to `gst-launch-1.0` | automatic search |
| `FFMPEG_ENCODER` | encoder for the test pattern | libx264, 2 Mbit/s |
| `GST_ENCODER` | encoder for NDI | `vtenc_h264` on a Mac, `x264enc` elsewhere |
| `RTC_MIN_PORT`, `RTC_MAX_PORT` | WebRTC ports | 40000–40999 |
| `MAX_UPLOAD_MB` | maximum size of an uploaded video | 4096 |
| `DATA_DIR` | folder for videos, state and configurations | `./data` |

## 14. Troubleshooting

| Symptom | Where to look |
| --- | --- |
| The QR code opens nothing | the device is not on the same network, or the **Server address** chosen in the admin is the wrong one |
| No QR codes in the admin | `npm install` was not run |
| "Live sources disabled" in the admin | mediasoup is not installed (`npm install`) |
| Live source in "error: ffmpeg not found" | install ffmpeg, or give its path in `FFMPEG` |
| Live source in "error: source unreachable or stopped" | TouchDesigner is not sending, or the address is wrong |
| Live source stuck on "waiting for the stream" | the tool receives nothing: wrong NDI name, source stopped |
| Live source is "live" but screens are black | try the test pattern; then check Profile Baseline, B-Frames 0, Keyframe Interval |
| "No video link to the server (firewall?)" | allow `mediasoup-worker` in the server's firewall; check the **Server address** |
| "mediasoup-client missing" on a screen | run `npm run build` |
| "This device cannot play H.264 over WebRTC" | browser without an H.264 decoder; try an up-to-date Chrome or Safari |
| "Video cannot be played on this device" | format not supported by that browser; prefer MP4 H.264 |
| A video does not start on a device | tap the screen once |
| The page does not go full screen after scanning the QR code | tap it once; on an iPhone, use "Add to Home Screen" |
| The picture is sideways or upside down on a screen | set that screen's rotation in the admin's screen list |
| A screen shows only the middle of its video, or black bars around it | that screen's Fill / Fit / Stretch setting, in one-content-per-screen mode |
| A frame changed shape by itself | the device was turned, or its browser bars appeared or went away: the frame follows the shape of the window |
| An OSC cue does nothing | look at the **OSC** section of the admin: the message appears there with the reason, or does not appear at all (wrong address or port, firewall) |
| "OSC inactive" in the admin | the port is taken by another program, or OSC is restricted by `OSC_FROM` |
| Screens go to sleep | turn off auto-lock on the devices (keeping them awake automatically requires HTTPS) |
| Small offset between screens on a file | normal up to a few tens of milliseconds; **Restart in sync** realigns everything |
| Desktop app: "Stopped" and no admin window | the port is taken by another program: change it in the control window and restart the server |
| Desktop app: macOS or Windows refuses to open it | see "First launch" in the "Desktop app" section |
| Desktop app: "This build cannot update itself" | it was built without the update key: see "Updates" in the "Desktop app" section |
| The admin keeps asking for a password | `ADMIN_PASSWORD` is set: enter that password |

## 15. Limits of this version

- The admin is open by default; the optional password travels in clear text (HTTP). OSC has no password, only a list of allowed addresses.
- No sound.
- Frames are placed by hand or over OSC; there is no built-in animation. A screen's picture can be turned by quarter turns only, and a frame cannot be tilted.
- The server does not know the physical size or position of the screens: a wall that reads as one continuous picture is laid out by hand.
- One source at a time in split-image mode.
- HTTP only. Behind an HTTPS proxy, set `HOST_IP` and `BASE_URL`.
- The server always announces a "Baseline" H.264 profile to browsers, whatever the real profile of the stream. Decoders play what arrives in practice, but Baseline on the TouchDesigner side remains the safest choice.

## 16. The code

| File | Contents |
| --- | --- |
| `server.js` | HTTP server, state, uploads, API, configurations, OSC commands |
| `live.js` | mediasoup, launching and watching ffmpeg and GStreamer |
| `osc.js` | OSC decoder and UDP listener |
| `public/player.js` | common clock, synchronised playback, playlists, WebRTC reception |
| `public/screen.html` | screen page: framing, fit, rotation |
| `public/admin.html` | admin interface |
| `desktop/src-tauri/src/main.rs` | desktop app: starts and stops the server, windows, update check and install |
| `desktop/ui/index.html` | desktop app: the control window |
| `desktop/scripts/stage.mjs`, `smoke.mjs`, `ci-config.mjs` | desktop app: what goes into the package, its test, the updater settings of a build |
| `desktop/icon/make_icon.py` | draws the icon in every size |
| `.github/workflows/desktop.yml` | builds the installers on GitHub |

Main API (JSON; POST requests must carry `content-type: application/json`):

| Method and path | Effect |
| --- | --- |
| `GET /api/state` | full state |
| `GET /events` | live state stream (Server-Sent Events) |
| `POST /api/screens` `{count}` | add screens |
| `POST /api/screens/<id>` `{name, rect, source, fit, rotate}` | change a screen |
| `POST /api/settings` `{mode, mosaicSource, loop, identify, host, restart}` | playback settings |
| `PUT /api/media/<name>` | upload a video (raw body) |
| `POST /api/live` `{name, kind, url, ndiName}` | declare a live source (`kind`: `stream`, `ndi`, `test`) |
| `POST /api/playlists` `{name}`, `POST /api/playlists/<id>` `{name, items}` | create a playlist, change its name or its list of videos |
| `POST /api/configs` `{name}` | save the current configuration |
| `POST /api/configs/load` `{name}` | load a configuration live |
| `GET /api/configs/<name>.json`, `PUT /api/configs/<name>` | download, import |
| `POST /api/screens/<id>/hello`, `/status` | calls made by screen pages (size, current problem) |
| `DELETE /api/screens/<id>`, `/api/media/<name>`, `/api/live/<id>`, `/api/playlists/<id>`, `/api/configs/<name>` | delete |

A source is written `{type: "file", id: "film.mp4"}`, `{type: "playlist", id: 2}` or `{type: "live", id: 1}`. A frame (`rect`) is written `{x, y, w}`: top-left corner and width, as fractions of the source picture. `fit` is `"fill"`, `"fit"` or `"stretch"`; `rotate` is 0, 90, 180 or 270.
