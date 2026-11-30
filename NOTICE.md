# Third-party software

Fragmented Screen itself is under the MIT licence (see `LICENSE`). The desktop app also carries the
programs and libraries below, each under its own licence. They run as separate programs or are loaded
at run time; none of them is compiled into Fragmented Screen's own code.

## FFmpeg 9.0.2 (desktop app: `server/bin/ffmpeg`)

FFmpeg receives and encodes live sources. The builds carried are licensed under the **GNU General Public
License, version 3** (they include x264 and SRT); the licence text is next to the program, in
`server/bin/ffmpeg-LICENSE.txt`. The app carries them unmodified.

- Windows: the "essentials" build by Gyan Doshi, <https://www.gyan.dev/ffmpeg/builds/>, from
  <https://github.com/GyanD/codexffmpeg/releases/tag/9.0.2>.
- macOS: the release build by Martin Riedl, <https://ffmpeg.martin-riedl.de/>; build scripts at
  <https://git.martin-riedl.de/ffmpeg/build-script>.

Source code: FFmpeg 9.0.2, <https://ffmpeg.org/releases/ffmpeg-9.0.2.tar.xz>, with the configuration printed
by `ffmpeg -version` and the libraries each builder's page lists. On request, the maintainers of this repository
will provide the complete corresponding source code of the FFmpeg builds they distributed, for three years
after the last release that carried them.

When the server runs with `npm start`, it uses the ffmpeg installed on the machine instead.

## NDI® runtime

NDI® is a registered trademark of Vizrt NDI AB. NDI support uses the free NDI® runtime, <https://ndi.video>.
It is loaded at run time and is not linked into any program here.

- Windows: the app's installer runs NDI's own runtime installer, unmodified, when the runtime is not already
  on the machine. It installs under NDI's licence agreement, shown in its own folder
  (`C:\Program Files\NDI\NDI 6 Runtime\v6`).
- macOS: the app carries `libndi.dylib` from the NDI® SDK for Apple, redistributed under the NDI® SDK licence.

## Node.js modules

- mediasoup (ISC), <https://mediasoup.org>
- koffi (MIT), <https://koffi.dev>
- qrcode (MIT), <https://github.com/soldair/node-qrcode>

## Node.js (desktop app: the runtime that runs the server)

Node.js is under the MIT licence, <https://nodejs.org>.
