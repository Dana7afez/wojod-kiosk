# WOJOD — Digital Presence kiosk

Touchless interactive installation: a visitor raises an open palm, a five-second countdown runs, one still photo is
captured, its background is removed, and an image-generation service turns it into the visitor's digital version,
shown before/after and then full screen. Nothing is stored; the session is wiped when it ends.

## Run locally

```
node server.mjs
```

Open http://localhost:8787 (Node 20+; no dependencies). `Ctrl+Shift+D` opens the hidden developer settings.
Add `?debug=1` for the technical overlay.

## Connect the AI transformation

Copy `.env.example` to `.env`, put ONE API key in it, restart the server. The key never reaches the browser.
Without a key the journey runs up to the capture and then says the transformation is unavailable.

## Live test link (GitHub Pages)

Pages serves the front end only (camera, palm gesture, countdown, capture, cut-out). It has no server, so the AI
transformation and QR sharing need `server.mjs` hosted somewhere and the page opened with `?api=https://that-host/`.

## Files

- `index.html`, `app.js` — the kiosk screen and its state machine
- `server.mjs` — static files, `/api/transform`, `/api/share`, temporary share links (memory only, expiring)
- `transform.mjs` — provider adapters (Gemini, OpenAI, BFL) and the transformation prompt
- `mirror.html` — the earlier real-time mirror experiment, kept for reference
- `assets/logo.svg` (or `.png`) — put the official logo here; the screen shows it top-left when present
