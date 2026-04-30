import "dotenv/config";
import cors from "cors";
import express from "express";
import { createServer, type IncomingMessage } from "http";
import { spawn, type ChildProcess } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { Server, type Socket } from "socket.io";
import { WebSocketServer, type WebSocket } from "ws";
import { CartesiaTTS } from "./tts/cartesia.js";
import { DeepgramSTT } from "./stt/deepgram.js";

const PORT = Number.parseInt(process.env.PORT || "3001", 10);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CODEX_WORKDIR = path.resolve(__dirname, "../..");
const SESSION_ID_PATTERN = /session id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;
const CODEX_PROMPT_VERSION = 2;

type AgentState = "idle" | "thinking" | "speaking";

interface ActiveRun {
  process: ChildProcess;
  output: string;
}

interface CodexSessionStore {
  sessionId: string;
  updatedAt: string;
  promptVersion?: number;
}

interface RunTaskBody {
  goal?: string;
  mode?: string;
  spoken_context?: string;
}

interface TwilioCallSession {
  callSid: string;
  streamSid?: string;
  status: "ringing" | "streaming" | "ended";
  startedAt: string;
  updatedAt: string;
  mediaPackets: number;
  lastEvent?: string;
  from?: string;
  to?: string;
}

interface TwilioMediaMessage {
  event?: "connected" | "start" | "media" | "dtmf" | "mark" | "stop";
  streamSid?: string;
  start?: {
    streamSid?: string;
    callSid?: string;
    tracks?: string[];
    mediaFormat?: {
      encoding?: string;
      sampleRate?: number;
      channels?: number;
    };
    customParameters?: Record<string, string>;
  };
  media?: {
    payload?: string;
    track?: string;
    chunk?: string;
    timestamp?: string;
  };
  dtmf?: {
    digit?: string;
  };
  stop?: {
    callSid?: string;
  };
}

function emitStatus(socket: Socket, state: AgentState, generating = state !== "idle") {
  socket.emit("status", { state, generating });
}

function buildCodexPrompt(userText: string): string {
  return [
    "You are Codex running behind a voice-first desktop overlay.",
    "You are running locally on this Mac through Codex CLI, not in a remote chat-only environment.",
    "You can use shell commands and local desktop tools when the user asks for desktop or browser actions.",
    "For browser requests, prefer opening the real browser instead of fetching pages in the terminal.",
    'On macOS, open Chrome with commands like: open -a "Google Chrome" "https://example.com".',
    "If a website blocks terminal fetches, do not give up; open the browser for the user.",
    "Do not say you cannot control the desktop unless the local command actually fails.",
    "Keep the final response concise and conversational because it may be spoken aloud.",
    "",
    `User request: ${userText}`,
  ].join("\n");
}

function getSessionPath() {
  return process.env.CODEX_SESSION_FILE || path.join(tmpdir(), "codexhands-codex-session.json");
}

function loadCodexSessionId(): string | null {
  const sessionPath = getSessionPath();
  if (!existsSync(sessionPath)) return null;

  try {
    const store = JSON.parse(readFileSync(sessionPath, "utf8")) as CodexSessionStore;
    if (store.promptVersion !== CODEX_PROMPT_VERSION) return null;
    return store.sessionId || null;
  } catch {
    return null;
  }
}

function saveCodexSessionId(sessionId: string) {
  const store: CodexSessionStore = {
    sessionId,
    updatedAt: new Date().toISOString(),
    promptVersion: CODEX_PROMPT_VERSION,
  };
  writeFileSync(getSessionPath(), JSON.stringify(store, null, 2));
}

function clearCodexSession() {
  const sessionPath = getSessionPath();
  if (existsSync(sessionPath)) {
    unlinkSync(sessionPath);
  }
}

const twilioSessions = new Map<string, TwilioCallSession>();

function nowIso() {
  return new Date().toISOString();
}

function xmlEscape(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function publicBaseUrl(req: express.Request) {
  return process.env.PUBLIC_BASE_URL || `${req.protocol}://${req.get("host")}`;
}

function websocketBaseUrl(req: express.Request) {
  if (process.env.PUBLIC_WS_URL) return process.env.PUBLIC_WS_URL;
  const base = publicBaseUrl(req);
  return base.replace(/^http:/, "ws:").replace(/^https:/, "wss:");
}

function upsertTwilioSession(callSid: string, patch: Partial<TwilioCallSession>) {
  const existing = twilioSessions.get(callSid);
  const next: TwilioCallSession = {
    callSid,
    status: "ringing",
    startedAt: existing?.startedAt || nowIso(),
    updatedAt: nowIso(),
    mediaPackets: existing?.mediaPackets || 0,
    ...existing,
    ...patch,
  };
  twilioSessions.set(callSid, next);
  return next;
}

function recentTwilioSessions() {
  return Array.from(twilioSessions.values())
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .slice(0, 20);
}

function twilioVoiceResponse(streamUrl: string) {
  const safeStreamUrl = xmlEscape(streamUrl);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    "<Response>",
    "  <Say voice=\"alice\">Codex Hands phone bridge connected.</Say>",
    "  <Connect>",
    `    <Stream url="${safeStreamUrl}">`,
    "      <Parameter name=\"app\" value=\"codex-hands\" />",
    "      <Parameter name=\"bridge\" value=\"twilio-media-stream\" />",
    "    </Stream>",
    "  </Connect>",
    "</Response>",
  ].join("\n");
}

function createCodexProcess(userText: string, sessionId: string | null): ChildProcess {
  const workdir = process.env.CODEX_WORKDIR || DEFAULT_CODEX_WORKDIR;
  const sandbox = process.env.CODEX_SANDBOX || "workspace-write";
  const approvalPolicy = process.env.CODEX_APPROVAL_POLICY || "never";
  const bypassSandbox = process.env.CODEX_BYPASS_SANDBOX === "true";
  const model = process.env.CODEX_MODEL;

  const args = sessionId
    ? ["exec", "resume"]
    : ["exec", "--color", "never", "--cd", workdir];

  if (bypassSandbox) {
    args.push("--dangerously-bypass-approvals-and-sandbox");
  } else if (!sessionId) {
    args.unshift("--ask-for-approval", approvalPolicy);
    args.push("--sandbox", sandbox);
  }

  if (model) {
    args.push("--model", model);
  }

  if (sessionId) {
    args.push(sessionId, userText);
  } else {
    args.push(buildCodexPrompt(userText));
  }

  return spawn(process.env.CODEX_BIN || "codex", args, {
    cwd: workdir,
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function runCodexTask(goal: string): Promise<{ ok: boolean; summary: string; raw_tail: string; duration_ms: number }> {
  const startedAt = Date.now();
  const sessionId = loadCodexSessionId();
  const codex = createCodexProcess(goal, sessionId);
  let stdout = "";
  let stderr = "";

  return new Promise((resolve) => {
    codex.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });

    codex.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      stderr += text;
      const matchedSessionId = text.match(SESSION_ID_PATTERN)?.[1];
      if (matchedSessionId) {
        saveCodexSessionId(matchedSessionId);
      }
    });

    codex.on("error", (err) => {
      resolve({
        ok: false,
        summary: `Failed to start Codex: ${err.message}`,
        raw_tail: err.stack || err.message,
        duration_ms: Date.now() - startedAt,
      });
    });

    codex.on("close", (code) => {
      const output = stdout.trim();
      const errorTail = stderr.trim().slice(-2000);
      resolve({
        ok: code === 0,
        summary: output || (code === 0 ? "Done." : `Codex exited with code ${code}`),
        raw_tail: errorTail,
        duration_ms: Date.now() - startedAt,
      });
    });
  });
}

async function speakWithCartesia(socket: Socket, text: string) {
  const apiKey = process.env.CARTESIA_API_KEY;
  const voiceId = process.env.CARTESIA_VOICE_ID;

  if (!apiKey || !voiceId || !text.trim()) {
    socket.emit("audio_done", {});
    return;
  }

  const tts = new CartesiaTTS({ apiKey, voiceId });
  const contextId = tts.createContext();

  tts.setCallbacks(
    (chunkContextId, audioBase64) => {
      if (chunkContextId === contextId) {
        socket.emit("audio_chunk", { data: audioBase64 });
      }
    },
    (chunkContextId) => {
      if (chunkContextId === contextId) {
        socket.emit("audio_done", {});
        emitStatus(socket, "idle", false);
        tts.disconnect();
      }
    },
  );

  try {
    emitStatus(socket, "speaking", false);
    await tts.connect();
    await tts.sendChunk(contextId, text, true);
    await tts.finalizeContext(contextId);
  } catch (err) {
    socket.emit("console_log", {
      message: `[TTS] ${err instanceof Error ? err.message : "Cartesia failed"}`,
    });
    socket.emit("audio_done", {});
    emitStatus(socket, "idle", false);
    tts.disconnect();
  }
}

function attachSocketHandlers(socket: Socket) {
  console.log(`[Socket] connected ${socket.id}`);

  let activeRun: ActiveRun | null = null;
  let stt: DeepgramSTT | null = null;

  function stopActiveRun() {
    if (activeRun && !activeRun.process.killed) {
      activeRun.process.kill("SIGTERM");
    }
    activeRun = null;
    emitStatus(socket, "idle", false);
    socket.emit("audio_done", {});
  }

  socket.on("user_message", (payload: { text?: string }) => {
    const text = payload.text?.trim();
    if (!text) return;

    stopActiveRun();
    emitStatus(socket, "thinking");
    socket.emit("console_log", { message: `[Codex] ${text}` });

    const sessionId = loadCodexSessionId();
    const codex = createCodexProcess(text, sessionId);
    const run: ActiveRun = { process: codex, output: "" };
    activeRun = run;

    codex.stdout?.on("data", (chunk: Buffer) => {
      const value = chunk.toString();
      if (!value) return;
      run.output += value;
      socket.emit("assistant_text", { text: value, done: false });
    });

    codex.stderr?.on("data", (chunk: Buffer) => {
      const message = chunk.toString().trim();
      const matchedSessionId = message.match(SESSION_ID_PATTERN)?.[1];
      if (matchedSessionId) {
        saveCodexSessionId(matchedSessionId);
      }
      if (message) {
        socket.emit("console_log", { message });
      }
    });

    codex.on("error", (err) => {
      if (activeRun !== run) return;
      socket.emit("error", { message: `Failed to start Codex: ${err.message}` });
      socket.emit("assistant_text", { text: "", done: true });
      activeRun = null;
      emitStatus(socket, "idle", false);
    });

    codex.on("close", (code) => {
      if (activeRun !== run) return;
      const finalText = run.output.trim();
      activeRun = null;

      if (code !== 0) {
        socket.emit("error", { message: `Codex exited with code ${code}` });
      }

      socket.emit("assistant_text", { text: "", done: true });

      if (finalText) {
        void speakWithCartesia(socket, finalText);
      } else {
        socket.emit("audio_done", {});
        emitStatus(socket, "idle", false);
      }
    });
  });

  socket.on("stop_audio", () => {
    stopActiveRun();
  });

  socket.on("reset_context", () => {
    clearCodexSession();
    socket.emit("console_log", { message: "[Codex] Context reset" });
  });

  socket.on("stt_start", () => {
    const apiKey = process.env.DEEPGRAM_API_KEY;
    if (!apiKey) {
      socket.emit("error", { message: "Deepgram STT is not configured" });
      return;
    }
    stt = new DeepgramSTT(apiKey);
    stt.start(socket);
  });

  socket.on("stt_audio", (data: Buffer) => {
    stt?.sendAudio(Buffer.from(data));
  });

  socket.on("stt_stop", () => {
    stt?.stop();
    stt = null;
  });

  socket.on("disconnect", () => {
    stopActiveRun();
    stt?.stop();
    stt = null;
    console.log(`[Socket] disconnected ${socket.id}`);
  });
}

const app = express();
app.use(cors());
app.use(express.text({ type: ["application/sdp", "text/plain"], limit: "2mb" }));
app.use(express.urlencoded({ extended: false }));
app.use(express.json());

app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    backend: "codex-cli",
    codexWorkdir: process.env.CODEX_WORKDIR || DEFAULT_CODEX_WORKDIR,
    codexSessionId: loadCodexSessionId(),
    codexSessionFile: getSessionPath(),
    tts: process.env.CARTESIA_API_KEY && process.env.CARTESIA_VOICE_ID ? "cartesia" : "none",
    stt: process.env.DEEPGRAM_API_KEY ? "deepgram" : "none",
    phone: {
      provider: "twilio-media-stream",
      status: "framework-ready",
      activeCalls: recentTwilioSessions().filter((session) => session.status !== "ended").length,
    },
  });
});

app.get("/api/phone/status", (_req, res) => {
  res.json({
    ok: true,
    provider: "twilio",
    mode: "media-stream-framework",
    webhook: "/twilio/voice",
    websocket: "/twilio/media",
    bridge: {
      inboundAudio: "twilio audio/x-mulaw 8kHz",
      assistantAudio: "pending realtime-to-mulaw bridge",
      codexTool: "/api/run-task",
    },
    sessions: recentTwilioSessions(),
  });
});

app.post("/twilio/voice", (req, res) => {
  const body = req.body as Record<string, string> | undefined;
  const callSid = body?.CallSid || `local-${Date.now()}`;
  const from = body?.From;
  const to = body?.To;
  const streamUrl = `${websocketBaseUrl(req)}/twilio/media?callSid=${encodeURIComponent(callSid)}`;

  upsertTwilioSession(callSid, {
    status: "ringing",
    from,
    to,
    lastEvent: "voice-webhook",
  });

  console.log(`[Twilio] Voice webhook call=${callSid} stream=${streamUrl}`);
  res.type("text/xml").send(twilioVoiceResponse(streamUrl));
});

app.get("/twilio/voice", (req, res) => {
  const callSid = String(req.query.CallSid || `local-${Date.now()}`);
  const streamUrl = `${websocketBaseUrl(req)}/twilio/media?callSid=${encodeURIComponent(callSid)}`;

  upsertTwilioSession(callSid, {
    status: "ringing",
    lastEvent: "voice-webhook-preview",
  });

  res.type("text/xml").send(twilioVoiceResponse(streamUrl));
});

app.post("/twilio/status", (req, res) => {
  const body = req.body as Record<string, string> | undefined;
  const callSid = body?.CallSid;
  const callStatus = body?.CallStatus;

  if (callSid) {
    upsertTwilioSession(callSid, {
      status: callStatus === "completed" ? "ended" : "ringing",
      lastEvent: `call-status:${callStatus || "unknown"}`,
    });
  }

  console.log(`[Twilio] Status call=${callSid || "unknown"} status=${callStatus || "unknown"}`);
  res.json({ ok: true });
});

app.post("/session", async (req, res) => {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    res.status(500).send("OPENAI_API_KEY is not configured");
    return;
  }

  const sessionConfig = JSON.stringify({
    type: "realtime",
    model: process.env.REALTIME_MODEL || "gpt-realtime",
    output_modalities: ["audio"],
    instructions: [
      "You are Codex Hands, a concise voice assistant controlling a local Codex CLI worker.",
      "Speak naturally and briefly.",
      "When the user asks you to do something on the computer, call run_task instead of only describing what to do.",
      "After run_task returns, summarize the result in one short spoken sentence.",
    ].join(" "),
    audio: {
      input: {
        transcription: {
          model: process.env.REALTIME_TRANSCRIPTION_MODEL || "gpt-4o-transcribe",
        },
      },
      output: {
        voice: process.env.REALTIME_VOICE || "marin",
      },
    },
  });

  const formData = new FormData();
  formData.set("sdp", req.body);
  formData.set("session", sessionConfig);

  try {
    const response = await fetch("https://api.openai.com/v1/realtime/calls", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: formData,
    });

    const body = await response.text();
    if (!response.ok) {
      res.status(response.status).send(body);
      return;
    }

    res.type("application/sdp").send(body);
  } catch (err) {
    res.status(500).send(err instanceof Error ? err.message : "Failed to create Realtime session");
  }
});

app.post("/api/run-task", async (req, res) => {
  const body = req.body as RunTaskBody;
  const goal = body.goal?.trim();

  if (!goal) {
    res.status(400).json({
      ok: false,
      summary: "Missing goal for Codex.",
      raw_tail: "",
      duration_ms: 0,
    });
    return;
  }

  const context = body.spoken_context?.trim();
  const mode = body.mode?.trim();
  const prompt = [
    mode ? `Mode: ${mode}` : "",
    context ? `Spoken context: ${context}` : "",
    `Goal: ${goal}`,
  ].filter(Boolean).join("\n");

  const result = await runCodexTask(prompt);
  res.json(result);
});

app.post("/api/reset-context", (_req, res) => {
  clearCodexSession();
  res.json({ ok: true, summary: "Codex context reset." });
});

const httpServer = createServer(app);
const io = new Server(httpServer, {
  cors: {
    origin: "*",
    methods: ["GET", "POST"],
  },
});
const twilioMediaServer = new WebSocketServer({
  server: httpServer,
  path: "/twilio/media",
});

function attachTwilioMediaStream(ws: WebSocket, req: IncomingMessage) {
  const url = new URL(req.url || "/twilio/media", `http://${req.headers.host || "localhost"}`);
  const requestedCallSid = url.searchParams.get("callSid") || `ws-${Date.now()}`;
  let callSid = requestedCallSid;
  let streamSid: string | undefined;

  upsertTwilioSession(callSid, {
    status: "streaming",
    lastEvent: "websocket-open",
  });
  console.log(`[Twilio] Media WebSocket open call=${callSid}`);

  ws.on("message", (raw) => {
    let message: TwilioMediaMessage;
    try {
      message = JSON.parse(raw.toString()) as TwilioMediaMessage;
    } catch {
      console.warn("[Twilio] Ignoring non-JSON media message");
      return;
    }

    if (message.event === "connected") {
      upsertTwilioSession(callSid, { status: "streaming", lastEvent: "connected" });
      console.log(`[Twilio] connected call=${callSid}`);
      return;
    }

    if (message.event === "start") {
      callSid = message.start?.callSid || callSid;
      streamSid = message.start?.streamSid || message.streamSid;
      upsertTwilioSession(callSid, {
        streamSid,
        status: "streaming",
        lastEvent: "start",
      });
      console.log(
        `[Twilio] start call=${callSid} stream=${streamSid || "unknown"} format=${
          message.start?.mediaFormat?.encoding || "unknown"
        }/${message.start?.mediaFormat?.sampleRate || "unknown"}`,
      );
      return;
    }

    if (message.event === "media") {
      const session = twilioSessions.get(callSid);
      const packets = (session?.mediaPackets || 0) + 1;
      upsertTwilioSession(callSid, {
        streamSid,
        status: "streaming",
        mediaPackets: packets,
        lastEvent: "media",
      });

      if (packets === 1 || packets % 100 === 0) {
        console.log(`[Twilio] media call=${callSid} packets=${packets} track=${message.media?.track || "inbound"}`);
      }
      return;
    }

    if (message.event === "dtmf") {
      upsertTwilioSession(callSid, {
        streamSid,
        status: "streaming",
        lastEvent: `dtmf:${message.dtmf?.digit || "unknown"}`,
      });
      console.log(`[Twilio] dtmf call=${callSid} digit=${message.dtmf?.digit || "unknown"}`);
      return;
    }

    if (message.event === "mark") {
      upsertTwilioSession(callSid, {
        streamSid,
        status: "streaming",
        lastEvent: "mark",
      });
      return;
    }

    if (message.event === "stop") {
      upsertTwilioSession(message.stop?.callSid || callSid, {
        streamSid,
        status: "ended",
        lastEvent: "stop",
      });
      console.log(`[Twilio] stop call=${message.stop?.callSid || callSid}`);
    }
  });

  ws.on("close", () => {
    upsertTwilioSession(callSid, {
      streamSid,
      status: "ended",
      lastEvent: "websocket-close",
    });
    console.log(`[Twilio] Media WebSocket close call=${callSid}`);
  });

  ws.on("error", (err) => {
    upsertTwilioSession(callSid, {
      streamSid,
      status: "ended",
      lastEvent: "websocket-error",
    });
    console.warn(`[Twilio] Media WebSocket error call=${callSid}: ${err.message}`);
  });
}

io.on("connection", attachSocketHandlers);
twilioMediaServer.on("connection", attachTwilioMediaStream);

httpServer.listen(PORT, () => {
  console.log(`[Server] Codex bridge listening on port ${PORT}`);
  console.log(`[Server] Codex bin: ${process.env.CODEX_BIN || "codex"}`);
  console.log(`[Server] Codex workdir: ${process.env.CODEX_WORKDIR || DEFAULT_CODEX_WORKDIR}`);
  console.log(
    `[Server] Codex sandbox: ${
      process.env.CODEX_BYPASS_SANDBOX === "true"
        ? "BYPASSED"
        : process.env.CODEX_SANDBOX || "workspace-write"
    }`,
  );
  console.log(`[Server] STT: ${process.env.DEEPGRAM_API_KEY ? "Deepgram" : "disabled"}`);
  console.log(
    `[Server] TTS: ${
      process.env.CARTESIA_API_KEY && process.env.CARTESIA_VOICE_ID ? "Cartesia" : "disabled"
    }`,
  );
});
