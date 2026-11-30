<img src="docs/icon.png" alt="" width="96" align="right">

# Fragmented Screen

A media server that plays video on dozens of web pages (tablets, phones) on the local network, each page showing its own fragment. It runs with Node.js, or as a desktop app for macOS and Windows.

- **Split image**: one source, each screen shows a frame of it; frames can be moved live from the admin page or over OSC.
- **One content per screen**: each screen has its own source, full screen: cropped to fill, fitted with black bars, or stretched.
- **Any shape of screen**: portrait or landscape, phones and tablets mixed; a screen mounted sideways or upside down can have its picture turned by quarter turns.
- **Sources**: video files and playlists (synchronised, looping or not), TouchDesigner over RTSP or SRT, NDI from this computer or another one on the network (ArtLux, TouchDesigner, OBS…).
- **Configurations**: saved under a name, loaded live without restarting.
- **OSC**: play any media, load a configuration or move frames from TouchDesigner, ArtLux's OSC tracks or a show controller.
- **QR codes**: one per screen, plus a printable sheet (`/qr`).
- **Desktop app**: the server in a window, for macOS and Windows, with its version and a **Check for updates** button.

## Screenshots

These come from a demo run with eight simulated devices (browser windows sized like phones and tablets), not from real hardware.

**Admin page, split image.** One source, one movable frame per screen; each frame has the shape of its device.

![Admin page in split-image mode, with eight frames placed over the source picture](docs/screenshots/admin-split-image.jpg)

**What the screens show.** Each device's page, placed here at the position of its frame.

![The eight screens, each showing its own fragment of the picture](docs/screenshots/screens.jpg)

**One content per screen.** Each screen gets its own video, playlist or live source, with its own fit (fill, fit, stretch) and rotation.

![Admin page with source, fit and rotation selectors on each screen row](docs/screenshots/admin-one-content-per-screen.png)

**OSC.** The admin page lists the addresses and logs the last messages received.

![OSC section of the admin page, with the message log and the address table](docs/screenshots/admin-osc.png)

**On a phone.** The same admin page at phone width.

<img src="docs/screenshots/admin-phone.jpg" alt="Admin page on a phone" width="320">

The whole admin page, including videos, playlists, live sources and configurations: [full-page screenshot](docs/screenshots/admin-full-page.jpg).

## Getting started

**With Node.js** (22 or later):

```
npm install
npm start
```

Then open the "Admin" address printed in the terminal.

**As a desktop app**: installers for macOS and Windows are built by GitHub from this repository. See "Desktop app" in the documentation for where to download them, the confirmation asked at first launch, and how updates work.

Live sources: the desktop app needs nothing else (it carries ffmpeg; its Windows installer sets up the free NDI runtime, its Mac version carries it). With Node.js, install ffmpeg, and the NDI runtime for NDI. The admin's **Setup** section says what is ready and how to get what is missing.

Full documentation, including what has and has not been tested: [DOCUMENTATION.md](DOCUMENTATION.md). Code review notes: [REVIEW.md](REVIEW.md).

## Licence

MIT — see [LICENSE](LICENSE).
