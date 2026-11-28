# Code review — version 0.2

This review covers version 0.2. What was added afterwards (playlists, loop control, configurations, OSC, the English translation) has been tested but not independently reviewed.

## Method

The review was done in two passes.

1. **Re-reading by the author**, followed by a rewrite of the fragile parts and by tests.
2. **Blind review** by an independent reviewer who had seen nothing of how the code was written. The brief: read every line, check every API call against its official documentation, run whatever can be run, and state for each finding whether it was confirmed by running code, confirmed by documentation, or only plausible. The reviewer carried out 93 operations (reads, searches, tests) and wrote their own test scripts, including a small RTSP server.

Every finding was then fixed, except those listed at the end, and the tests were run again.

**Limit shared by both passes**: neither the real mediasoup, nor GStreamer, nor a Mac, nor a Windows PC, nor real phones were available. Whatever depends on them was checked against documentation, not by running it.

## Major findings (all fixed)

| # | Problem | Effect for the user | How it was verified | Fix |
| --- | --- | --- | --- | --- |
| A1 | After ffmpeg or GStreamer was relaunched, mediasoup would have ignored the new stream (it only keeps the first sender address) | live source lost for good as soon as TouchDesigner restarts | re-reading, then a test with the real ffmpeg | transport and producer rebuilt at each relaunch; pages reconnect thanks to a generation number |
| M1 | WebRTC links abandoned by a page stayed open on the server | one incompatible tablet used up about twenty ports a minute; eventually no page and no source could connect | run (9 links open after 25 s) | one link per page, explicit close requested by the page, automatic close after 30 s without a connection, retry only every 60 s on an incompatible device |
| M2 | When leaving a live source for a file, the server kept sending the live stream | 50 pages received the live stream for nothing, on top of the file | run | the page closes its link when leaving the live source |
| M3 | By default Node cuts any request longer than 5 minutes | upload of a large file interrupted every time, with no explanation | run (cut at 314 s) and Node documentation | time limit removed for uploads |
| M4 | A playback error on a file (server restarted, long Wi-Fi drop) was never recovered | screen frozen until someone reloaded it | run (120 MB file, server down for 3 minutes) | automatic retry every 3 seconds |
| M5 | An NDI source name containing a quote could add elements to the GStreamer command; a web page from another site could drive the server | files on the server read or overwritten by anyone on the Wi-Fi | GStreamer source code; run for the cross-site request | NDI names limited to a list of safe characters, JSON header required, origin checked, optional admin password |
| M6 | A state link that was dead without the browser knowing was never reopened | screen that no longer receives changes | re-reading (plausible, depends on the system) | heartbeat every 15 s that the page can see; reopened after 40 s of silence |
| M7 | Behind an HTTPS proxy, pages would have been given 127.0.0.1 as the WebRTC address | live sources black everywhere | re-reading | the interface address is used only if it really belongs to the server, otherwise the configured address |
| M8 | Deleting a video with an unusual name could hit another file | wrong file deleted | run | deletion by the exact name from the list |

## Minor findings fixed

- **Server crash** if launching the tool failed for lack of system resources (confirmed by running): the error is now caught and the tool relaunched.
- **Unreadable state silently replaced by an empty one**: the damaged file is set aside and a backup is used.
- **A frame deleted elsewhere while being dragged** blocked every later drag.
- **Synchronisation**: no two seeks in a row (risk of a seek loop on a slow device), a loop length shared by all browsers, faster catch-up. Measured: ±30 ms between four pages, reached in about 3 seconds.
- **Two network interfaces on the same subnet**: the server listens on the interface the page came in through.
- **iOS**: the tap for full screen might never fire on a page with no button.
- **Old devices**: the screen page no longer uses recent syntax.
- **Requests with no time limit**: now 8 seconds.
- **Messages on screens**: a glitch shorter than 8 seconds is no longer displayed; a firewall blocking WebRTC shows a message instead of a silent black screen; problems are reported to the admin.
- **Cache**: a video deleted and uploaded again under the same name is no longer played from the cache.
- **File names**: `film.mp4` no longer overwrites `Film.mp4`; two simultaneous uploads no longer collide; a very long name keeps its extension.
- **SRT**: first picture after 1.8 s instead of 5.7 s.
- **Live sources**: the same small buffer on every page, so neighbouring screens stay aligned.
- Miscellaneous: non-video files no longer listed (`Thumbs.db`), malformed requests, invalid byte ranges, RTSP passwords masked in the admin, more readable live source status, frame positions sent in order, more patient tool detection on GStreamer's first run.

## Checked and found correct

- **Files and HTTP** (by running): byte-range reads, attempts to escape the folder, hostile file names, prototype pollution, invalid request bodies, script injection in the admin and QR pages.
- **State stream** (by running): a screen page only receives its own changes; the state is saved on shutdown.
- **ffmpeg commands** (by running, with packet capture): packet type and identifier, size, headers repeated at every keyframe, one keyframe every 30 frames, RTSP and SRT relay, audio ignored.
- **mediasoup and mediasoup-client calls** (against official documentation): transport options, events, statistics, cascading close, consume parameters.
- **GStreamer NDI pipeline** (against official documentation): every element and property exists; a name with spaces and parentheses is passed as a single value.
- **Scenarios** walked through step by step: TouchDesigner restarted with 50 pages, server restart, 30 s Wi-Fi loss, two admins on the same frame, interrupted upload, video deleted while playing, two network interfaces, wrong address or NDI name, same screen opened on two devices, page open for 12 hours.

## Still unverified

- **Real mediasoup**: H.264 negotiation with real browsers, keyframe detection, behaviour when ports run out.
- **Real GStreamer**: the NDI pipeline itself, its behaviour with a wrong NDI name, the audio branch added as a precaution.
- **macOS and Windows**: tool lookup, shutdown signals, firewall, the VideoToolbox encoder.
- **iOS Safari and Android Chrome**: autoplay in low power mode, full screen, resuming after sleep, H.264 over WebRTC on entry-level devices.

## Findings left as they are

- **Six pages per browser** to the same server: a browser limit, documented.
- **mediasoup port setting** through an option its documentation calls deprecated (`rtcMinPort`): it still works and avoids requiring a newer version.
- **Two simultaneous stream requests from one page** can cancel each other; the page retries by itself after 3 seconds.
- **Announced H.264 profile** is always "Baseline", whatever the real stream: documented.
- **A list is not refreshed** while someone is typing in one of its fields: it updates when the field loses focus.

## Tests

The tests are not in the archive, because they rely on a fake mediasoup and a fake WebRTC client written for the purpose. They cover: live supervision with the real ffmpeg (test pattern, SRT, source stopping and returning, no orphan process), the API and its edge cases, the pages in Chromium (synchronisation, frames, both modes, playlists, errors, recovery, server restart, password), configurations, and OSC (decoder, every command, malformed packets, bursts). All of them pass on the delivered version.
