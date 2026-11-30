// Entry of the standalone 边说边指 trial page. It imports nothing from the Studio workbench; the Agora SDK is loaded
// lazily by agora-transport when the user presses 「开始」.
import { createRoot } from 'react-dom/client';
import { App } from './App.tsx';
import { alignAndEdit, createSession, leaveSession, leaveSessionBeacon } from './api.ts';
import { startRtc } from './agora-transport.ts';
import { startCapture } from './audio/capture-worklet.ts';
import type { EngineDeps } from './engine.ts';
import './point-speak.css';

const deps: EngineDeps = {
  createSession, alignAndEdit, leaveSession, leaveSessionBeacon, startRtc, startCapture,
  now: () => performance.now(),
  configVersion: import.meta.env.VITE_POINT_SPEAK_CONFIG_VERSION ?? 'v1',
};

createRoot(document.getElementById('root')!).render(<App deps={deps}/>);
