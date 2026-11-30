import { PointerHistory, attachPointerTracker } from '../../../apps/studio/src/point-speak/pointer-tracker.ts';
const history = new PointerHistory();
let version = 2;
const c = document.getElementById('c')!;
let hover: string | null = null;
const h = attachPointerTracker(c, { history, sceneVersion: () => version, onHover: id => { hover = id; } });
(window as any).probe = { history, setVersion: (v: number) => { version = v; }, hover: () => hover, h };
document.title = 'ready';
