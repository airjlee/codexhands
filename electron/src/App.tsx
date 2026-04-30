import { useEffect } from 'react';
import { VoiceAgent } from './components/VoiceAgent';

function App() {
  // Handle window dragging - make glass non-interactive during drag
  useEffect(() => {
    const handleMouseDown = () => {};
    const handleMouseUp = () => {};
    
    document.addEventListener('mousedown', handleMouseDown);
    document.addEventListener('mouseup', handleMouseUp);
    
    return () => {
      document.removeEventListener('mousedown', handleMouseDown);
      document.removeEventListener('mouseup', handleMouseUp);
    };
  }, []);

  return (
    <div 
      style={{ 
        width: '100vw', 
        height: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: 'transparent',
        position: 'relative',
      }}
    >
      {/* Transparent glass panel. CSS backdrop-filter avoids SVG edge artifacts in Electron. */}
      <div style={{
        width: '700px',
        height: '350px',
        position: 'absolute',
        zIndex: 1,
        borderRadius: '26px',
        background: 'rgba(255, 255, 255, 0.045)',
        backdropFilter: 'blur(18px) saturate(135%)',
        WebkitBackdropFilter: 'blur(18px) saturate(135%)',
        border: '1px solid rgba(255, 255, 255, 0.18)',
        boxShadow: '0 18px 46px rgba(0, 0, 0, 0.16), inset 0 1px 0 rgba(255, 255, 255, 0.16)',
        pointerEvents: 'none',
      }} />

      {/* Content layer on top of glass */}
      <div style={{
        width: '700px',
        height: '350px',
        position: 'absolute',
        zIndex: 2,
      }}>
        <VoiceAgent />
      </div>
    </div>
  );
}

export default App;
