// Controlled 「木间香薰商品页」 scene (TechStack v1.1 §6.1). The canvas is a fixed 960×600 CSS-pixel box rendered
// without transforms, so pointer coordinates, SceneSnapshot coordinates and DOM coordinates are the same numbers.
// Editable instances: three shared <Button> instances (A–C) and three benefit cards (D–F), each with a stable
// data-el-id that never changes across re-renders, recolouring or moves.
import type { SceneSnapshot } from '@spatial/shared/deixis';

export const CANVAS = { width: 960, height: 600 } as const;

export interface ElementContent {
  badge: string;
  kind: 'button' | 'card';
  /** Button caption, or card title. */
  title: string;
  number?: string;
  text?: string;
}

export const ELEMENT_CONTENT: Readonly<Record<string, ElementContent>> = {
  'btn-buy': { badge: 'A', kind: 'button', title: '立即购买' },
  'btn-save': { badge: 'B', kind: 'button', title: '收藏香气' },
  'btn-gift': { badge: 'C', kind: 'button', title: '为重要的人选一份' },
  'card-01': { badge: 'D', kind: 'card', number: '01', title: '让呼吸慢下来', text: '雪松与佛手柑，像雨后走进一片安静的森林。' },
  'card-02': { badge: 'E', kind: 'card', number: '02', title: '让角落有温度', text: '琥珀色瓶身与木质瓶盖，把自然留在你喜欢的角落。' },
  'card-03': { badge: 'F', kind: 'card', number: '03', title: '让日常有仪式', text: '读书、休息、等一杯茶，让淡淡香气陪你片刻。' },
};

/** Version 0 of the scene; reset returns to these contents under a new version. */
export const INITIAL_SCENE: SceneSnapshot = {
  version: 0,
  width: CANVAS.width,
  height: CANVAS.height,
  elements: [
    { id: 'btn-buy', label: 'A', kind: 'button', x: 48, y: 344, width: 128, height: 44, background: '#756044' },
    { id: 'btn-save', label: 'B', kind: 'button', x: 192, y: 344, width: 128, height: 44, background: '#faf6ee' },
    { id: 'btn-gift', label: 'C', kind: 'button', x: 744, y: 500, width: 168, height: 44, background: '#756044' },
    { id: 'card-01', label: 'D', kind: 'card', x: 48, y: 468, width: 200, height: 116, background: '#f7f1e6' },
    { id: 'card-02', label: 'E', kind: 'card', x: 272, y: 468, width: 200, height: 116, background: '#f7f1e6' },
    { id: 'card-03', label: 'F', kind: 'card', x: 496, y: 468, width: 200, height: 116, background: '#f7f1e6' },
  ],
};

/** A visible blank landing zone (not an element: pointing here yields elementId null with a valid point). */
export const BLANK_ZONE = { x: 344, y: 250, width: 236, height: 150 } as const;

export const labelOf = (id: string) => ELEMENT_CONTENT[id]?.badge ?? id;
