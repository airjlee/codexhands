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

Run the visualizer separately if you want the standalone particle overlay:

```bash
cd visualizer
npm run dev:electron
```
