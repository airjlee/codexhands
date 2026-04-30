import "dotenv/config";
import cors from "cors";
import express from "express";
import { createServer } from "http";
import { spawn, type ChildProcess } from "child_process";
import path from "path";
import { fileURLToPath } from "url";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { Server, type Socket } from "socket.io";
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
  });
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

io.on("connection", attachSocketHandlers);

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
