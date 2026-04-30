import { useCallback, useRef, useState } from "react";

const SERVER_URL = import.meta.env.VITE_SERVER_URL || "http://localhost:3001";

type RealtimeState = "idle" | "connecting" | "connected" | "listening" | "thinking" | "speaking" | "error";

interface UseRealtimeAgentOptions {
  onUserText?: (text: string) => void;
  onAssistantDelta?: (text: string) => void;
  onAssistantDone?: () => void;
  onConsoleLog?: (message: string) => void;
  onError?: (message: string) => void;
}

interface RunTaskCall {
  call_id: string;
  arguments?: string;
}

interface RunTaskArguments {
  goal?: string;
  mode?: string;
  spoken_context?: string;
}

function runTaskToolDefinition() {
  return {
    type: "function",
    name: "run_task",
    description:
      "Ask the local Codex CLI worker to complete a coding, computer-use, shopping research, screen/context, or general task for the user.",
    parameters: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description: "A clear, self-contained instruction for Codex.",
        },
        mode: {
          type: "string",
          enum: ["coding", "computer", "shopping", "screen", "general"],
          description: "The best task category.",
        },
        spoken_context: {
          type: "string",
          description: "Relevant conversation context or user preferences from this voice turn.",
        },
      },
      required: ["goal"],
    },
  };
}

function parseArguments(value?: string): RunTaskArguments {
  if (!value) return {};
  try {
    return JSON.parse(value) as RunTaskArguments;
  } catch {
    return {
      goal: value,
      mode: "general",
      spoken_context: "The function-call arguments were not valid JSON.",
    };
  }
}

function readError(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function useRealtimeAgent(options: UseRealtimeAgentOptions = {}) {
  const [state, setState] = useState<RealtimeState>("idle");
  const [isMuted, setIsMuted] = useState(false);

  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const dataChannelRef = useRef<RTCDataChannel | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const pendingTextPromptRef = useRef<string | null>(null);
  const assistantTextRef = useRef("");

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const sendEvent = useCallback((event: unknown) => {
    const dataChannel = dataChannelRef.current;
    if (!dataChannel || dataChannel.readyState !== "open") {
      optionsRef.current.onError?.("Realtime data channel is not open.");
      return;
    }
    dataChannel.send(JSON.stringify(event));
  }, []);

  const sendTextPrompt = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;

    const dataChannel = dataChannelRef.current;
    if (!dataChannel || dataChannel.readyState !== "open") {
      pendingTextPromptRef.current = trimmed;
      return;
    }

    optionsRef.current.onUserText?.(trimmed);
    sendEvent({
      type: "conversation.item.create",
      item: {
        type: "message",
        role: "user",
        content: [
          {
            type: "input_text",
            text: trimmed,
          },
        ],
      },
    });
    sendEvent({ type: "response.create" });
  }, [sendEvent]);

  const disconnect = useCallback(() => {
    dataChannelRef.current?.close();
    peerConnectionRef.current?.close();
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());

    dataChannelRef.current = null;
    peerConnectionRef.current = null;
    mediaStreamRef.current = null;
    pendingTextPromptRef.current = null;
    assistantTextRef.current = "";
    setIsMuted(false);
    setState("idle");
  }, []);

  const handleRunTaskCall = useCallback(async (call: RunTaskCall) => {
    const args = parseArguments(call.arguments);
    setState("thinking");
    optionsRef.current.onConsoleLog?.(`[Codex] ${args.goal || "(missing goal)"}`);

    try {
      const response = await fetch(`${SERVER_URL}/api/run-task`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(args),
      });

      const result = await response.json().catch(() => ({
        ok: false,
        summary: "The local Codex tool returned a response I could not parse.",
        raw_tail: "",
        duration_ms: 0,
      }));

      optionsRef.current.onConsoleLog?.(
        `[Codex] ${result.ok ? "Completed" : "Failed"} in ${result.duration_ms ?? "unknown"}ms`,
      );

      sendEvent({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify(result),
        },
      });
      sendEvent({ type: "response.create" });
    } catch (error) {
      const result = {
        ok: false,
        summary: `The local Codex tool failed before it could run: ${readError(error)}`,
        raw_tail: readError(error),
        duration_ms: 0,
      };

      optionsRef.current.onError?.(result.summary);
      sendEvent({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify(result),
        },
      });
      sendEvent({ type: "response.create" });
    }
  }, [sendEvent]);

  const handleRealtimeMessage = useCallback((message: MessageEvent) => {
    let event: any;
    try {
      event = JSON.parse(message.data);
    } catch {
      optionsRef.current.onConsoleLog?.(`Realtime non-JSON event: ${message.data}`);
      return;
    }

    if (event.type === "error") {
      const errorMessage = event.error?.message || JSON.stringify(event.error);
      setState("error");
      optionsRef.current.onError?.(errorMessage);
      return;
    }

    if (event.type === "input_audio_buffer.speech_started") {
      setState("listening");
    }

    if (event.type === "conversation.item.input_audio_transcription.completed" && event.transcript) {
      optionsRef.current.onUserText?.(event.transcript);
    }

    if (
      (event.type === "response.audio_transcript.delta" ||
        event.type === "response.output_text.delta" ||
        event.type === "response.text.delta") &&
      event.delta
    ) {
      setState("speaking");
      assistantTextRef.current += event.delta;
      optionsRef.current.onAssistantDelta?.(event.delta);
    }

    if (event.type === "response.done") {
      const output = event.response?.output || [];
      const calls = output.filter((item: any) => item.type === "function_call" && item.name === "run_task");
      if (calls.length > 0) {
        for (const call of calls) {
          void handleRunTaskCall(call);
        }
        return;
      }

      if (assistantTextRef.current) {
        assistantTextRef.current = "";
        optionsRef.current.onAssistantDone?.();
      }
      setState("connected");
    }

    if (event.type === "response.audio.done") {
      setState("connected");
    }
  }, [handleRunTaskCall]);

  const connect = useCallback(async ({ useMicrophone = true, textPrompt }: { useMicrophone?: boolean; textPrompt?: string } = {}) => {
    if (peerConnectionRef.current) {
      if (textPrompt) sendTextPrompt(textPrompt);
      return;
    }

    setState("connecting");
    pendingTextPromptRef.current = textPrompt?.trim() || null;

    try {
      const peerConnection = new RTCPeerConnection();
      peerConnectionRef.current = peerConnection;

      const remoteAudio = document.createElement("audio");
      remoteAudio.autoplay = true;
      peerConnection.ontrack = (event) => {
        remoteAudio.srcObject = event.streams[0];
      };

      if (useMicrophone) {
        if (!navigator.mediaDevices?.getUserMedia) {
          throw new Error("Microphone capture is unavailable in this Electron context.");
        }

        const mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        mediaStreamRef.current = mediaStream;
        mediaStream.getTracks().forEach((track) => peerConnection.addTrack(track, mediaStream));
      } else {
        peerConnection.addTransceiver("audio", { direction: "recvonly" });
      }

      const dataChannel = peerConnection.createDataChannel("oai-events");
      dataChannelRef.current = dataChannel;
      dataChannel.addEventListener("message", handleRealtimeMessage);
      dataChannel.addEventListener("close", () => {
        optionsRef.current.onConsoleLog?.("[Realtime] Data channel closed");
      });
      dataChannel.addEventListener("open", () => {
        setState("connected");
        sendEvent({
          type: "session.update",
          session: {
            type: "realtime",
            tools: [runTaskToolDefinition()],
            tool_choice: "auto",
            audio: {
              input: {
                transcription: {
                  model: "gpt-4o-transcribe",
                },
              },
            },
            instructions:
              "You are Codex Hands. For any requested computer action, browsing, shopping, coding, or research task, call run_task. Speak briefly and naturally.",
          },
        });

        const pending = pendingTextPromptRef.current;
        pendingTextPromptRef.current = null;
        if (pending) {
          sendTextPrompt(pending);
        }
      });

      const offer = await peerConnection.createOffer();
      await peerConnection.setLocalDescription(offer);

      const response = await fetch(`${SERVER_URL}/session`, {
        method: "POST",
        headers: {
          "Content-Type": "application/sdp",
        },
        body: offer.sdp,
      });

      if (!response.ok) {
        throw new Error(await response.text());
      }

      await peerConnection.setRemoteDescription({
        type: "answer",
        sdp: await response.text(),
      });
    } catch (error) {
      optionsRef.current.onError?.(readError(error));
      disconnect();
      setState("error");
    }
  }, [disconnect, handleRealtimeMessage, sendEvent, sendTextPrompt]);

  const toggleMute = useCallback(() => {
    const next = !isMuted;
    mediaStreamRef.current?.getAudioTracks().forEach((track) => {
      track.enabled = !next;
    });
    setIsMuted(next);
  }, [isMuted]);

  return {
    state,
    isConnected: state !== "idle" && state !== "error",
    isListening: state === "connected" || state === "thinking" || state === "speaking",
    isMuted,
    connect,
    disconnect,
    sendTextPrompt,
    toggleMute,
  };
}
