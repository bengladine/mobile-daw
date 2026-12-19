# Overdub

A simple multitrack recorder for your phone, built as an installable Progressive Web App.
Record your voice, stack takes on separate tracks, mix them and export a WAV.

No build step, no dependencies: plain HTML, CSS and JavaScript (Web Audio, AudioWorklet, IndexedDB).

## Features

- **Multitrack recording** with the phone's microphone. Record while other tracks play back (overdub), with sample-accurate alignment.
- **Count-in and metronome**, adjustable tempo and beats per bar.
- **Latency compensation**: automatic estimate, manual nudge, or one-tap loopback calibration.
- **Editing**: tap a clip to select it, drag to move, drag the white handles to trim, plus split, duplicate and delete. Optional snap to beats. Recording over an existing clip replaces that part.
- **Undo / redo** for every edit.
- **Mixer**: volume, pan, mute and solo per track, plus master volume.
- **Timeline**: pinch or use the -/+ buttons to zoom, swipe to scroll, tap the ruler or an empty spot to move the playhead.
- **Import** audio files onto a new track.
- **Export** a stereo mixdown or each track separately as WAV (share sheet or download).
- **Projects** saved on the device; works offline once loaded.

Keyboard (desktop): Space play/stop, R record, S split, Delete removes the clip, Cmd/Ctrl+Z undo, Shift+Cmd/Ctrl+Z redo.

## Run locally

```sh
python3 -m http.server 8000
# open http://localhost:8000
```

The microphone only works on `localhost` or over HTTPS. To use it on your phone, host the folder on any static HTTPS host
(GitHub Pages, Netlify, Cloudflare Pages), open it in Safari or Chrome, then "Add to Home Screen" / "Install app".

## Tips

- Use headphones while recording so the playback does not bleed into the new take.
- If takes sound late, open the project settings and tap **Calibrate** (speaker on, headphones out, quiet room).
- Leave **Voice processing** off for the most natural sound; turn it on for spoken word in noisy places.

## Structure

```
index.html            app shell
css/app.css           styles
js/main.js            app state, UI, recording flow, projects
js/engine.js          audio engine: playback, mixing, metronome, recorder worklet, export
js/timeline.js        canvas timeline, waveforms, gestures
js/db.js              IndexedDB storage
js/wav.js             WAV encoder
sw.js                 service worker (offline)
manifest.webmanifest  install metadata
```
