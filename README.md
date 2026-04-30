# codexhands

Conversational computer use for the visually impaired.

## Run the Electron overlay

```bash
cd electron
npm run dev
```

The Electron app starts the local backend automatically. The backend is now a thin
bridge between OpenAI Realtime and Codex CLI:

- UI opens a WebRTC Realtime session through `POST /session`
- Realtime handles speech-to-text and text-to-speech
- Realtime calls the local `run_task` tool when Codex should do work
- backend runs `codex exec` and returns the result to Realtime

Useful backend env vars live in `server/.env`:

```bash
OPENAI_API_KEY=
REALTIME_MODEL=gpt-realtime
REALTIME_TRANSCRIPTION_MODEL=gpt-4o-transcribe
REALTIME_VOICE=marin

PUBLIC_BASE_URL=https://your-tunnel.example
TWILIO_ACCOUNT_SID=
TWILIO_AUTH_TOKEN=
TWILIO_PHONE_NUMBER=

CODEX_BIN=codex
CODEX_WORKDIR=/Users/airjlee/codexhands
CODEX_MODEL=gpt-5.5
CODEX_SANDBOX=workspace-write
CODEX_APPROVAL_POLICY=never
CODEX_BYPASS_SANDBOX=false
CODEX_SESSION_FILE=/tmp/codexhands-codex-session.json
```

For desktop-control testing, set `CODEX_BYPASS_SANDBOX=true` in `server/.env`.
This lets Codex open apps and control the local machine, but it also means the
Electron overlay will not show per-command confirmations.

The backend keeps Codex context by saving the active session id in
`CODEX_SESSION_FILE`. Type `/reset` in the overlay text box to clear it.

For text-only voice pipeline testing, click the phone button in the overlay. It
starts a Realtime session without opening the microphone and sends one greeting.
After that, type into the box normally. `Command+Shift+P` on macOS or
`Ctrl+Shift+P` on Windows/Linux sends the next prompt from
`electron/test-prompts.txt` through the same text-only path.

## Twilio Phone Bridge

The backend includes a Twilio-style phone bridge framework for demos:

- `POST /twilio/voice` returns TwiML with `<Connect><Stream>`
- `WS /twilio/media` accepts Twilio Media Stream events
- `POST /twilio/status` records call lifecycle callbacks
- `GET /api/phone/status` shows recent call sessions and bridge state

To expose it to Twilio during a demo, tunnel the server and set
`PUBLIC_BASE_URL` in `server/.env` to the HTTPS tunnel URL. Configure your
Twilio number's voice webhook to:

```text
POST https://your-tunnel.example/twilio/voice
```

This is currently the call-control and media-stream framework. The remaining
production step is bridging Twilio `audio/x-mulaw` 8kHz packets to/from OpenAI
Realtime audio.

Run the visualizer separately if you want the standalone particle overlay:

```bash
cd visualizer
npm run dev:electron
```
