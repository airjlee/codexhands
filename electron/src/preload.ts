import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('electron', {
  toggleOverlay: () => ipcRenderer.send('toggle-overlay'),
  setClickThrough: (enabled: boolean) => ipcRenderer.send('set-click-through', enabled),
  onServerStatus: (callback: (status: 'starting' | 'ready' | 'crashed') => void) => {
    ipcRenderer.on('server-status', (_event, status) => callback(status));
  },
  onTestPrompt: (callback: (prompt: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, prompt: string) => callback(prompt);
    ipcRenderer.on('test-prompt', listener);
    return () => ipcRenderer.removeListener('test-prompt', listener);
  },
  onTestPromptError: (callback: (message: string) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, message: string) => callback(message);
    ipcRenderer.on('test-prompt-error', listener);
    return () => ipcRenderer.removeListener('test-prompt-error', listener);
  },
});
