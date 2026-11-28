# Fragmented Screen

A Node.js server that plays video on dozens of web pages (tablets, phones) on the local network, each page showing its own fragment. Runs on Windows and macOS.

- **Split image**: one source, each screen shows a frame of it; frames can be moved live from the admin page or over OSC.
- **One content per screen**: each screen has its own source, full screen.
- **Sources**: video files and playlists (synchronised, looping or not), TouchDesigner over RTSP or SRT, NDI.
- **Configurations**: saved under a name, loaded live without restarting.
- **OSC**: play any media, load a configuration or move frames from TouchDesigner or a show controller.
- **QR codes**: one per screen, plus a printable sheet (`/qr`).

## Getting started

```
npm install
npm start
```

Then open the "Admin" address printed in the terminal. Node.js 22 or later.

For live sources: ffmpeg (RTSP, SRT, test pattern); GStreamer with the NDI plugin (NDI only).

Full documentation, including what has and has not been tested: [DOCUMENTATION.md](DOCUMENTATION.md). Code review notes: [REVIEW.md](REVIEW.md).

## Licence

MIT — see [LICENSE](LICENSE).
