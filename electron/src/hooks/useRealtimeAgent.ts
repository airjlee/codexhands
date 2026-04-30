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

interface ResponseDebug {
  id?: string;
  status?: string;
  status_details?: unknown;
  output?: Array<{
    type?: string;
    name?: string;
    role?: string;
    content?: Array<{
      type?: string;
      text?: string;
      transcript?: string;
    }>;
  }>;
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

function createRealtimeId(prefix: string) {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;
}

function responseCreateEvent(instructions?: string) {
  return {
    type: "response.create",
    response: {
      output_modalities: ["audio"],
      ...(instructions ? { instructions } : {}),
    },
  };
}

function extractResponseText(response: any): string {
  const parts: string[] = [];

  for (const item of response?.output || []) {
    for (const content of item.content || []) {
      const text = content.text || content.transcript;
      if (typeof text === "string" && text.trim()) {
        parts.push(text.trim());
      }
    }
  }

  return parts.join("\n").trim();
}

function summarizeResponse(response: ResponseDebug) {
  const output = response?.output || [];
  const items = output.map((item) => {
    const content = item.content?.map((part) => part.type || "content").join("+");
    return [item.type, item.name, content].filter(Boolean).join(":");
  });

  return [
    `status=${response?.status || "unknown"}`,
    `items=${items.length ? items.join(",") : "none"}`,
    response?.status_details ? `details=${JSON.stringify(response.status_details).slice(0, 240)}` : "",
  ].filter(Boolean).join(" ");
}

function isConversationItemAck(type: string) {
  return type === "conversation.item.created" ||
    type === "conversation.item.added" ||
    type === "conversation.item.done";
}

export function useRealtimeAgent(options: UseRealtimeAgentOptions = {}) {
  const [state, setState] = useState<RealtimeState>("idle");
  const [isMuted, setIsMuted] = useState(false);

  const peerConnectionRef = useRef<RTCPeerConnection | null>(null);
  const dataChannelRef = useRef<RTCDataChannel | null>(null);
  const mediaStreamRef = useRef<MediaStream | null>(null);
  const remoteAudioRef = useRef<HTMLAudioElement | null>(null);
  const pendingTextPromptRef = useRef<string | null>(null);
  const pendingUserPromptResponsesRef = useRef<Set<string>>(new Set());
  const pendingToolOutputResponsesRef = useRef<Map<string, string>>(new Map());
  const sessionReadyRef = useRef(false);
  const assistantTextRef = useRef("");
  const responseCountRef = useRef(0);

  const optionsRef = useRef(options);
  optionsRef.current = options;

  const sendEvent = useCallback((event: unknown) => {
    const dataChannel = dataChannelRef.current;
    if (!dataChannel || dataChannel.readyState !== "open") {
      optionsRef.current.onError?.("Realtime data channel is not open.");
      return;
    }
    const eventType = typeof event === "object" && event && "type" in event ? String((event as { type: unknown }).type) : "unknown";
    if (eventType === "response.create" || eventType === "session.update" || eventType === "conversation.item.create") {
      optionsRef.current.onConsoleLog?.(`[Realtime ->] ${eventType}`);
    }
    dataChannel.send(JSON.stringify(event));
  }, []);

  const createToolOutputResponse = useCallback((callId: string, source: "ack" | "fallback") => {
    const instructions = pendingToolOutputResponsesRef.current.get(callId);
    if (!instructions) return;

    pendingToolOutputResponsesRef.current.delete(callId);
    optionsRef.current.onConsoleLog?.(
      `[Realtime] Tool output ${source === "ack" ? "accepted" : "sent"}; asking voice to summarize.`,
    );
    sendEvent(responseCreateEvent(instructions));
  }, [sendEvent]);

  const createUserPromptResponse = useCallback((itemId: string, source: "ack" | "fallback") => {
    if (!pendingUserPromptResponsesRef.current.has(itemId)) return;

    pendingUserPromptResponsesRef.current.delete(itemId);
    if (source === "fallback") {
      optionsRef.current.onConsoleLog?.("[Realtime] User prompt fallback; asking voice to respond.");
    } else {
      optionsRef.current.onConsoleLog?.("[Realtime] User prompt accepted; asking voice to respond.");
    }
    sendEvent(responseCreateEvent());
  }, [sendEvent]);

  const sendTextPrompt = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;

    const dataChannel = dataChannelRef.current;
    if (!dataChannel || dataChannel.readyState !== "open" || !sessionReadyRef.current) {
      pendingTextPromptRef.current = trimmed;
      return;
    }

    const itemId = createRealtimeId("msg");
    pendingUserPromptResponsesRef.current.add(itemId);
    optionsRef.current.onUserText?.(trimmed);
    sendEvent({
      type: "conversation.item.create",
      item: {
        id: itemId,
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
    window.setTimeout(() => createUserPromptResponse(itemId, "fallback"), 900);
  }, [createUserPromptResponse, sendEvent]);

  const disconnect = useCallback(() => {
    dataChannelRef.current?.close();
    peerConnectionRef.current?.close();
    mediaStreamRef.current?.getTracks().forEach((track) => track.stop());
    remoteAudioRef.current?.pause();
    remoteAudioRef.current?.remove();

    dataChannelRef.current = null;
    peerConnectionRef.current = null;
    mediaStreamRef.current = null;
    remoteAudioRef.current = null;
    pendingTextPromptRef.current = null;
    pendingUserPromptResponsesRef.current.clear();
    pendingToolOutputResponsesRef.current.clear();
    sessionReadyRef.current = false;
    assistantTextRef.current = "";
    responseCountRef.current = 0;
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

      pendingToolOutputResponsesRef.current.set(
        call.call_id,
        "Read the function result, then speak one short natural sentence to the user with the answer.",
      );
      sendEvent({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify(result),
        },
      });
      window.setTimeout(() => createToolOutputResponse(call.call_id, "fallback"), 900);
    } catch (error) {
      const result = {
        ok: false,
        summary: `The local Codex tool failed before it could run: ${readError(error)}`,
        raw_tail: readError(error),
        duration_ms: 0,
      };

      optionsRef.current.onError?.(result.summary);
      pendingToolOutputResponsesRef.current.set(
        call.call_id,
        "Tell the user the local Codex tool failed, briefly.",
      );
      sendEvent({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: call.call_id,
          output: JSON.stringify(result),
        },
      });
      window.setTimeout(() => createToolOutputResponse(call.call_id, "fallback"), 900);
    }
  }, [createToolOutputResponse, sendEvent]);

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

    if (
      event.type === "session.created" ||
      event.type === "session.updated" ||
      event.type === "response.created" ||
      event.type === "response.output_item.added" ||
      event.type === "response.output_item.done" ||
      event.type === "response.content_part.added" ||
      event.type === "response.content_part.done" ||
      event.type === "response.output_audio.done" ||
      event.type === "response.output_audio_transcript.done"
    ) {
      const itemType = event.item?.type || event.part?.type || "";
      const responseId = event.response?.id || event.response_id || "";
      optionsRef.current.onConsoleLog?.(
        `[Realtime <-] ${event.type}${itemType ? ` ${itemType}` : ""}${responseId ? ` ${responseId}` : ""}`,
      );
    }

    if (event.type === "input_audio_buffer.speech_started") {
      setState("listening");
    }

    if (event.type === "session.updated") {
      sessionReadyRef.current = true;
      const pending = pendingTextPromptRef.current;
      pendingTextPromptRef.current = null;
      if (pending) {
        sendTextPrompt(pending);
      }
    }

    if (isConversationItemAck(event.type) && event.item?.type === "message" && event.item?.role === "user") {
      createUserPromptResponse(event.item.id, "ack");
    }

    if (isConversationItemAck(event.type) && event.item?.type === "function_call_output") {
      createToolOutputResponse(event.item.call_id, "ack");
    }

    if (event.type === "conversation.item.input_audio_transcription.completed" && event.transcript) {
      optionsRef.current.onUserText?.(event.transcript);
    }

    if (
      (event.type === "response.audio_transcript.delta" ||
        event.type === "response.output_audio_transcript.delta" ||
        event.type === "response.output_text.delta" ||
        event.type === "response.text.delta") &&
      event.delta
    ) {
      setState("speaking");
      assistantTextRef.current += event.delta;
      if (assistantTextRef.current.length === event.delta.length) {
        optionsRef.current.onConsoleLog?.("[Realtime] Assistant transcript started.");
      }
      optionsRef.current.onAssistantDelta?.(event.delta);
    }

    if (
      (event.type === "response.output_audio_transcript.done" ||
        event.type === "response.output_text.done" ||
        event.type === "response.text.done") &&
      event.transcript &&
      !assistantTextRef.current
    ) {
      setState("speaking");
      assistantTextRef.current = event.transcript;
      optionsRef.current.onConsoleLog?.("[Realtime] Assistant final transcript received.");
      optionsRef.current.onAssistantDelta?.(event.transcript);
    }

    if (event.type === "response.done") {
      responseCountRef.current += 1;
      const output = event.response?.output || [];
      const calls = output.filter((item: any) => item.type === "function_call" && item.name === "run_task");
      optionsRef.current.onConsoleLog?.(
        `[Realtime <-] response.done #${responseCountRef.current} ${summarizeResponse(event.response)}`,
      );
      if (calls.length > 0) {
        optionsRef.current.onConsoleLog?.(`[Realtime] Function call(s): ${calls.map((call: any) => call.name).join(", ")}`);
        for (const call of calls) {
          void handleRunTaskCall(call);
        }
        return;
      }

      if (!assistantTextRef.current) {
        const finalText = extractResponseText(event.response);
        if (finalText) {
          assistantTextRef.current = finalText;
          optionsRef.current.onAssistantDelta?.(finalText);
        }
      }

      if (assistantTextRef.current) {
        assistantTextRef.current = "";
        optionsRef.current.onAssistantDone?.();
      } else {
        optionsRef.current.onConsoleLog?.(
          `[Realtime] Response completed without assistant text. ${summarizeResponse(event.response)}`,
        );
      }
      setState("connected");
    }

    if (event.type === "response.audio.done" || event.type === "response.output_audio.done") {
      setState("connected");
    }
  }, [createToolOutputResponse, createUserPromptResponse, handleRunTaskCall, sendTextPrompt]);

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
      remoteAudio.playsInline = true;
      remoteAudioRef.current = remoteAudio;
      peerConnection.ontrack = (event) => {
        optionsRef.current.onConsoleLog?.(`[Realtime] Remote audio track received: ${event.track.kind}`);
        remoteAudio.srcObject = event.streams[0];
        void remoteAudio.play().catch(() => {
          optionsRef.current.onConsoleLog?.("[Realtime] Audio playback is waiting for a user gesture.");
        });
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
        sessionReadyRef.current = false;
        optionsRef.current.onConsoleLog?.("[Realtime] Data channel open; updating session.");
        sendEvent({
          type: "session.update",
          session: {
            type: "realtime",
            tools: [runTaskToolDefinition()],
            tool_choice: "auto",
            output_modalities: ["audio"],
            audio: {
              input: {
                transcription: {
                  model: "gpt-4o-transcribe",
                },
              },
              output: {
                voice: "marin",
              },
            },
            instructions:
              "You are Codex Hands. For any requested computer action, browsing, shopping, coding, or research task, call run_task. Speak briefly and naturally.",
          },
        });

        window.setTimeout(() => {
          if (!sessionReadyRef.current) {
            sessionReadyRef.current = true;
            const pending = pendingTextPromptRef.current;
            pendingTextPromptRef.current = null;
            if (pending) {
              sendTextPrompt(pending);
            }
          }
        }, 750);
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
