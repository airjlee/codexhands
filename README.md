# codexhands

Conversational computer use for the visually impaired.

## Run the Electron overlay

```bash
cd electron
npm run dev
```

The Electron app starts the local backend automatically. The backend is now a thin
Socket.IO bridge to Codex CLI:

- UI sends `user_message`
- backend runs `codex exec`
- backend streams Codex output back as `assistant_text`
- existing Deepgram STT and Cartesia audio adapters are still wired in so the UI
  and visualizer contract stays the same

Useful backend env vars live in `server/.env`:

```bash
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
