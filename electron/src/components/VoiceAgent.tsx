import { useState, useCallback, useEffect, useRef, type FormEvent } from "react";
import { useRealtimeAgent } from "@/hooks/useRealtimeAgent";
import type { AgentState, TranscriptEntry } from "@/lib/types";

export function VoiceAgent() {
  const [entries, setEntries] = useState<TranscriptEntry[]>([]);
  const [streamingText, setStreamingText] = useState("");
  const [agentState, setAgentState] = useState<AgentState>("idle");
  const [error, setError] = useState<string | null>(null);
  const [hasInteracted, setHasInteracted] = useState(false);
  const [typedMessage, setTypedMessage] = useState("");
  const [isPhoneMode, setIsPhoneMode] = useState(false);

  const streamingTextRef = useRef("");
  const scrollRef = useRef<HTMLDivElement>(null);
  const messageCountRef = useRef(0);
  const realtime = useRealtimeAgent({
    onUserText: (text) => {
      messageCountRef.current++;
      setHasInteracted(true);
      setEntries((prev) => [...prev, {
        id: crypto.randomUUID(),
        role: "user",
        text,
        timestamp: Date.now(),
      }]);
    },
    onAssistantDelta: (text) => {
      streamingTextRef.current += text;
      setStreamingText(streamingTextRef.current);
    },
    onAssistantDone: () => {
      const finalText = streamingTextRef.current.trim();
      if (finalText) {
        setEntries((prev) => [...prev, {
          id: crypto.randomUUID(),
          role: "assistant",
          text: finalText,
          timestamp: Date.now(),
        }]);
      }
      streamingTextRef.current = "";
      setStreamingText("");
    },
    onConsoleLog: (message) => {
      setEntries((prev) => [...prev, {
        id: crypto.randomUUID(),
        role: "console",
        text: message,
        timestamp: Date.now(),
      }]);
    },
    onError: (message) => {
      setError(message);
      setTimeout(() => setError(null), 5000);
    },
  });

  const sendTypedMessage = useCallback((text: string) => {
    const trimmed = text.trim();
    if (!trimmed) return;

    if (trimmed === "/reset") {
      setEntries([]);
      setStreamingText("");
      streamingTextRef.current = "";
      setHasInteracted(false);
      messageCountRef.current = 0;
      void fetch(`${import.meta.env.VITE_SERVER_URL || "http://localhost:3001"}/api/reset-context`, {
        method: "POST",
      }).catch(() => {});
      return;
    }

    if (realtime.isConnected) {
      realtime.sendTextPrompt(trimmed);
    } else {
      void realtime.connect({ useMicrophone: false, textPrompt: trimmed });
    }
  }, [realtime.isConnected, realtime.sendTextPrompt, realtime.connect]);

  const handleTypedSubmit = useCallback((event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const message = typedMessage;
    setTypedMessage("");
    sendTypedMessage(message);
  }, [typedMessage, sendTypedMessage]);

  // Derive combined state
  useEffect(() => {
    let next: AgentState;
    if (realtime.state === "thinking" || realtime.state === "speaking") {
      next = realtime.state;
    } else if (realtime.state === "listening" || realtime.state === "connected") {
      next = "listening";
    } else {
      next = "idle";
    }
    setAgentState(next);
  }, [realtime.state]);

  // Auto-scroll chat log to bottom
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [entries, streamingText]);

  useEffect(() => {
    const unsubscribePrompt = window.electron?.onTestPrompt((prompt) => {
      sendTypedMessage(prompt);
    });
    const unsubscribeError = window.electron?.onTestPromptError((message) => {
      setEntries((prev) => [...prev, {
        id: crypto.randomUUID(),
        role: "console",
        text: message,
        timestamp: Date.now(),
      }]);
    });

    return () => {
      unsubscribePrompt?.();
      unsubscribeError?.();
    };
  }, [sendTypedMessage]);

  const handleMicClick = useCallback(() => {
    if (realtime.isConnected) {
      setIsPhoneMode(false);
      realtime.disconnect();
    } else {
      setIsPhoneMode(false);
      void realtime.connect({ useMicrophone: true });
    }
  }, [realtime.isConnected, realtime.disconnect, realtime.connect]);

  const handlePhoneClick = useCallback(() => {
    if (realtime.state === "connecting") return;

    if (isPhoneMode) {
      setIsPhoneMode(false);
      realtime.disconnect();
      setEntries((prev) => [...prev, {
        id: crypto.randomUUID(),
        role: "console",
        text: "[Phone] Twilio bridge session ended.",
        timestamp: Date.now(),
      }]);
      return;
    }

    setIsPhoneMode(true);
    setHasInteracted(true);
    setEntries((prev) => [...prev, {
      id: crypto.randomUUID(),
      role: "console",
      text: "[Phone] Twilio bridge armed. Mic capture is disabled for this mode.",
      timestamp: Date.now(),
    }]);
    if (realtime.isConnected) {
      realtime.disconnect();
    }
    void realtime.connect({
      useMicrophone: false,
      textPrompt: "Say hello, this is Codex.",
    });
  }, [isPhoneMode, realtime.state, realtime.isConnected, realtime.disconnect, realtime.connect]);

  return (
    <div style={{ 
      width: '700px', 
      height: '350px', 
      display: 'flex', 
      flexDirection: 'column',
      position: 'relative',
      background: 'transparent',
      overflow: 'hidden',
    }}>
      {/* Title - top left */}
      <div style={{ 
        position: 'absolute',
        top: '16px',
        left: '16px',
        zIndex: 20,
        pointerEvents: 'none'
      }}>
        <span style={{ 
          color: 'rgba(255, 255, 255, 0.5)', 
          fontSize: '13px', 
          fontWeight: '500',
          letterSpacing: '-0.4px',
          fontFamily: '"SF Pro Rounded", "SF Pro Display", "SF Pro Text", -apple-system, BlinkMacSystemFont, system-ui, sans-serif',
          textShadow: '0 1px 3px rgba(0,0,0,0.28)'
        }}>
        Codex Hands
        </span>
      </div>

      {/* Status dot - top right */}
      <div style={{ 
        position: 'absolute',
        top: '16px',
        right: '16px',
        zIndex: 20,
        pointerEvents: 'none'
      }}>
        <div style={{
          width: '10px',
          height: '10px',
          borderRadius: '50%',
          background: agentState === 'listening' ? '#10b981' : (realtime.isConnected ? '#6b7280' : '#ef4444'),
          boxShadow: agentState === 'listening' ? '0 0 12px rgba(16, 185, 129, 0.8)' : 'none',
        }} />
      </div>

      {/* Draggable area - top bar */}
      <div 
        className="drag-region"
        style={{ 
          position: 'absolute',
          top: 0,
          left: 0,
          right: 0,
          height: '50px',
          zIndex: 10,
          cursor: 'move',
          pointerEvents: 'auto'
        }}
      />

      {/* Content area */}
      <div 
        ref={scrollRef}
        style={{ 
          position: 'absolute',
          top: '45px',
          left: 0,
          right: 0,
          bottom: '72px',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: (entries.length === 0 && !streamingText && !hasInteracted) ? 'center' : 'flex-end',
          alignItems: (entries.length === 0 && !streamingText && !hasInteracted) ? 'center' : 'stretch',
          padding: '8px 24px 8px 24px',
          overflowY: 'auto',
          overflowX: 'hidden',
          zIndex: 5,
        }} 
        className="custom-scrollbar"
      >

        {entries.length === 0 && !streamingText && !hasInteracted ? (
          /* Greeting when no conversation yet */
          <div style={{ 
            textAlign: 'center',
            color: 'white',
            fontSize: '28px',
            fontWeight: '300',
            opacity: 0.9,
            textShadow: '0 1px 6px rgba(0,0,0,0.35)',
            alignSelf: 'center',
            fontFamily: '"SF Pro Rounded", "SF Pro Display", -apple-system, BlinkMacSystemFont, system-ui, sans-serif',
          }}>
            Hello, Jordan.
          </div>
        ) : (
          /* Chat log */
          <div style={{ 
            display: 'flex', 
            flexDirection: 'column', 
            gap: '6px',
            width: '100%',
          }}>
            {entries.map((entry) => (
              <div
                key={entry.id}
                style={{
                  display: 'flex',
                  justifyContent: entry.role === 'user' ? 'flex-end' : 'flex-start',
                }}
              >
                {entry.role === 'console' ? (
                  <div style={{
                    padding: '2px 0',
                    fontSize: '11px',
                    color: 'rgba(255,255,255,0.4)',
                    fontStyle: 'italic',
                    lineHeight: '1.4',
                    maxWidth: '90%',
                    textShadow: '0 1px 3px rgba(0,0,0,0.25)',
                    fontWeight: '400',
                  }}>
                    {entry.text}
                  </div>
                ) : (
                  <div style={{
                    padding: '6px 12px',
                    borderRadius: '12px',
                    fontSize: '13px',
                    color: entry.role === 'user' ? 'rgba(255,255,255,0.7)' : 'rgba(255,255,255,0.9)',
                    background: entry.role === 'user' 
                      ? 'rgba(255, 255, 255, 0.08)' 
                      : 'rgba(255, 255, 255, 0.12)',
                    lineHeight: '1.5',
                    maxWidth: '80%',
                    textShadow: '0 1px 3px rgba(0,0,0,0.28)',
                    fontWeight: '400',
                  }}>
                    {entry.text}
                  </div>
                )}
              </div>
            ))}

            {/* Streaming assistant response — appears as latest bubble */}
            {streamingText && (
              <div style={{ display: 'flex', justifyContent: 'flex-start' }}>
                <div style={{
                  padding: '6px 12px',
                  borderRadius: '12px',
                  fontSize: '13px',
                  color: 'rgba(255,255,255,0.9)',
                  background: 'rgba(255, 255, 255, 0.12)',
                  lineHeight: '1.5',
                  maxWidth: '80%',
                  textShadow: '0 1px 3px rgba(0,0,0,0.28)',
                  fontWeight: '400',
                }}>
                  {streamingText}
                  <span style={{ 
                    display: 'inline-block', 
                    width: '2px', 
                    height: '14px', 
                    background: 'white',
                    marginLeft: '4px',
                    verticalAlign: 'middle',
                    animation: 'blink 1s infinite'
                  }} />
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Bottom controls - mic + mute */}
      <div
        className="no-drag"
        style={{
          position: 'absolute',
          bottom: '20px',
          left: '50%',
          transform: 'translateX(-50%)',
          display: 'flex',
          alignItems: 'center',
          gap: '12px',
          pointerEvents: 'auto',
          zIndex: 20
        }}
      >
        <form
          onSubmit={handleTypedSubmit}
          style={{
            width: '420px',
            opacity: 1,
            overflow: 'hidden',
            transition: 'width 0.2s ease, opacity 0.2s ease',
            pointerEvents: 'auto',
          }}
        >
          <input
            className="no-drag"
            value={typedMessage}
            onChange={(event) => setTypedMessage(event.target.value)}
            disabled={realtime.state === "connecting"}
            placeholder={isPhoneMode ? "Type in phone mode..." : (realtime.isConnected ? "Type through Realtime..." : "Type to start Realtime...")}
            style={{
              width: '100%',
              height: '42px',
              boxSizing: 'border-box',
              borderRadius: '999px',
              border: '1px solid rgba(255, 255, 255, 0.2)',
              outline: 'none',
              background: 'rgba(255, 255, 255, 0.08)',
              color: 'rgba(255, 255, 255, 0.92)',
              padding: '0 16px',
              fontSize: '13px',
              fontFamily: '"SF Pro Rounded", "SF Pro Display", -apple-system, BlinkMacSystemFont, system-ui, sans-serif',
              backdropFilter: 'blur(14px)',
              WebkitBackdropFilter: 'blur(14px)',
              boxShadow: 'inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 6px 18px rgba(0,0,0,0.16)',
            }}
          />
        </form>

        {/* Mute button - only visible when listening */}
        {realtime.isConnected && !isPhoneMode && (
          <div
            onClick={realtime.toggleMute}
            style={{
              width: '38px',
              height: '38px',
              borderRadius: '50%',
              background: realtime.isMuted ? 'rgba(234, 179, 8, 0.35)' : 'rgba(255, 255, 255, 0.12)',
              backdropFilter: 'blur(12px)',
              border: realtime.isMuted ? '2px solid rgba(234, 179, 8, 0.6)' : '2px solid rgba(255, 255, 255, 0.25)',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              cursor: 'pointer',
              transition: 'all 0.3s ease',
              boxShadow: realtime.isMuted ? '0 0 16px rgba(234, 179, 8, 0.4)' : '0 2px 8px rgba(0,0,0,0.2)',
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              {realtime.isMuted ? (
                <>
                  <line x1="1" y1="1" x2="23" y2="23" />
                  <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
                  <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .76-.12 1.5-.35 2.18" />
                  <line x1="12" y1="19" x2="12" y2="22" />
                  <line x1="8" y1="22" x2="16" y2="22" />
                </>
              ) : (
                <>
                  <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  <line x1="12" y1="19" x2="12" y2="22" />
                  <line x1="8" y1="22" x2="16" y2="22" />
                </>
              )}
            </svg>
          </div>
        )}

        {/* Test prompt phone button */}
        <div
          onClick={handlePhoneClick}
          style={{
            cursor: realtime.state === 'connecting' ? 'not-allowed' : 'pointer',
            opacity: realtime.state === 'connecting' ? 0.5 : 1,
          }}
        >
          <div style={{
            width: '50px',
            height: '50px',
            borderRadius: '50%',
            background: isPhoneMode ? 'rgba(16, 185, 129, 0.34)' : 'rgba(14, 165, 233, 0.28)',
            backdropFilter: 'blur(12px)',
            border: isPhoneMode ? '2px solid rgba(110, 231, 183, 0.62)' : '2px solid rgba(125, 211, 252, 0.48)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            transition: 'all 0.3s ease',
            boxShadow: isPhoneMode ? '0 0 22px rgba(16, 185, 129, 0.52)' : '0 4px 14px rgba(14, 165, 233, 0.22)'
          }}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6A19.79 19.79 0 0 1 2.12 4.18 2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.12.91.33 1.8.62 2.65a2 2 0 0 1-.45 2.11L8.09 9.67a16 16 0 0 0 6.24 6.24l1.19-1.19a2 2 0 0 1 2.11-.45c.85.29 1.74.5 2.65.62A2 2 0 0 1 22 16.92z" />
            </svg>
          </div>
        </div>

        {/* Mic button */}
        <div
          onClick={handleMicClick}
          style={{
            cursor: 'pointer',
            opacity: realtime.state === 'connecting' ? 0.5 : 1,
          }}
        >
          <div style={{
            width: '50px',
            height: '50px',
            borderRadius: '50%',
            background: realtime.isConnected && !isPhoneMode ? 'rgba(239, 68, 68, 0.4)' : 'rgba(255, 255, 255, 0.2)',
            backdropFilter: 'blur(12px)',
            border: '2px solid rgba(255, 255, 255, 0.4)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            transition: 'all 0.3s ease',
            boxShadow: realtime.isConnected && !isPhoneMode ? '0 0 24px rgba(239, 68, 68, 0.6)' : '0 4px 12px rgba(0,0,0,0.3)'
          }}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
              {realtime.isConnected && !isPhoneMode ? (
                <rect x="9" y="9" width="6" height="6" />
              ) : (
                <>
                  <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z" />
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                  <line x1="12" y1="19" x2="12" y2="22" />
                  <line x1="8" y1="22" x2="16" y2="22" />
                </>
              )}
            </svg>
          </div>
        </div>
      </div>

      {error && (
        <div style={{
          position: 'absolute',
          bottom: '80px',
          left: '50%',
          transform: 'translateX(-50%)',
          padding: '10px 16px',
          background: 'rgba(239, 68, 68, 0.9)',
          backdropFilter: 'blur(12px)',
          border: '1px solid rgba(239, 68, 68, 0.6)',
          borderRadius: '10px',
          color: 'white',
          fontSize: '12px',
          fontWeight: '500',
          boxShadow: '0 4px 16px rgba(0,0,0,0.4)',
          whiteSpace: 'nowrap',
          zIndex: 20
        }}>
          {error}
        </div>
      )}
    </div>
  );
}
