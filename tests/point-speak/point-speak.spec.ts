// Production-build E2E checks for 边说边指 (TechStack v1.1 §11.3, §12.1).
// Serves the real Vite single-entry dist/point-speak build and real bundled server handlers; intercepts only
// the lazy AgoraRTC chunk to bridge fake microphone audio in headless Chromium without putting test hooks in src/.
// All alignment responses here are marked synthetic-e2e and never count as live human evidence.
import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const AGORA_SHIM_BODY = `
const shim = {
  setLogLevel() {},
  createClient() {
    const handlers = {};
    return {
      on(ev, fn) { (handlers[ev] ||= []).push(fn); },
      async join() {
        (handlers['connection-state-change'] || []).forEach(fn => fn('CONNECTED', 'CONNECTING'));
      },
      async publish() {},
      async unpublish() {},
      async leave() {
        (handlers['connection-state-change'] || []).forEach(fn => fn('DISCONNECTED', 'CONNECTED', 'LEAVE'));
      },
    };
  },
  async createMicrophoneAudioTrack() {
    const real = await navigator.mediaDevices.getUserMedia({ audio: true });
    const ctx = new AudioContext();
    await ctx.resume();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const dest = ctx.createMediaStreamDestination();
    osc.frequency.value = 220;
    gain.gain.setValueAtTime(0.0, ctx.currentTime);
    gain.gain.setValueAtTime(0.25, ctx.currentTime + 0.08);
    osc.connect(gain);
    gain.connect(dest);
    osc.start();
    const track = dest.stream.getAudioTracks()[0];
    return {
      getMediaStreamTrack() { return track; },
      close() {
        try { osc.stop(); } catch {}
        void ctx.close().catch(() => undefined);
        real.getTracks().forEach(t => t.stop());
        dest.stream.getTracks().forEach(t => t.stop());
      },
    };
  },
};
const ns = { __esModule: true, default: shim };
export default shim;
`;

async function installAgoraShim(page: Page) {
  let cachedAliases: string[] | null = null;
  await page.route(/\/assets\/AgoraRTC_.*\.js$/i, async route => {
    if (!cachedAliases) {
      const orig = await route.fetch();
      const text = await orig.text();
      const tailMatch = text.match(/export\s*\{([^}]+)\}\s*;?\s*$/);
      cachedAliases = [];
      if (tailMatch) {
        for (const part of tailMatch[1].split(',')) {
          const m = part.trim().match(/(?:[A-Za-z0-9_$]+\s+as\s+)?([A-Za-z0-9_$]+)$/);
          if (m && m[1] !== 'default') cachedAliases.push(m[1]);
        }
      }
    }
    const extraExports = cachedAliases.map(name => `export const ${name} = ns;`).join('\n');
    await route.fulfill({ status: 200, contentType: 'application/javascript', body: `${AGORA_SHIM_BODY}\n${extraExports}\n` });
  });
}

async function setScenario(page: Page, payload: { transcript: string; offsetsMs: number[]; delayMs?: number; httpStatus?: number }) {
  const res = await page.request.post('/__e2e/scenario', { data: payload });
  expect(res.ok()).toBe(true);
}

async function hoverElement(page: Page, id: string) {
  const box = await page.locator(`[data-el-id="${id}"]`).boundingBox();
  expect(box).not.toBeNull();
  const cx = box!.x + box!.width / 2;
  const cy = box!.y + box!.height / 2;
  await page.mouse.move(cx, cy);
  await page.mouse.move(cx + 2, cy + 1);
  return { cx, cy };
}

test.describe('边说边指 production build E2E (synthetic)', () => {
  test('SC-01: multi-instance color isolation across shared <Button> components + collapsed diagnostics + clean export', async ({ page }) => {
    await installAgoraShim(page);
    await setScenario(page, { transcript: '这个改成红色，这个改成蓝色', offsetsMs: [250, 1050] });
    await page.goto('/');

    const diagnostics = page.getByTestId('diagnostics');
    await expect(diagnostics).toBeVisible();
    await expect(diagnostics).not.toHaveAttribute('open', '');

    await page.getByTestId('start').click();
    await expect(page.getByTestId('connection')).toContainText('已连接');

    // Hover A while speech starts, hold briefly, then move to B before sealing manually
    await hoverElement(page, 'btn-buy');
    await expect(page.getByTestId('status')).toContainText('正在录这一句');
    await page.waitForTimeout(350);
    await hoverElement(page, 'btn-save');
    await page.waitForTimeout(550);

    await page.getByRole('button', { name: '说完' }).click();
    await expect(page.getByTestId('receipt')).toContainText('已修改');

    await expect(page.locator('[data-el-id="btn-buy"]')).toHaveCSS('background-color', 'rgb(214, 69, 65)');
    await expect(page.locator('[data-el-id="btn-save"]')).toHaveCSS('background-color', 'rgb(47, 111, 214)');
    // Third shared <Button> instance must remain untouched
    await expect(page.locator('[data-el-id="btn-gift"]')).toHaveCSS('background-color', 'rgb(117, 96, 68)');

    // Expand diagnostics, export redacted JSON, verify no tokens & in-element point recorded
    await diagnostics.locator('summary').click();
    const downloadPromise = page.waitForEvent('download');
    await diagnostics.getByRole('button', { name: '导出脱敏 JSON' }).click();
    const download = await downloadPromise;
    const downloadPath = await download.path();
    const jsonText = readFileSync(downloadPath!, 'utf8');
    expect(jsonText).not.toContain('pst1.');
    expect(jsonText).not.toContain('synthetic-e2e-signing-secret-only');
    expect(jsonText).not.toMatch(/\b007[A-Za-z0-9+/=]{40,}/);
    const parsed = JSON.parse(jsonText);
    expect(parsed.schema).toBe('point-speak-trace/v1');
    expect(parsed.mode).toBe('synthetic');
    expect(parsed.alignment.provider.timingProvider).toBe('synthetic-gemini');
    expect(parsed.pointer.some((s: { elementId: string | null; point: unknown }) => s.elementId !== null && s.point !== null)).toBe(true);

    await page.getByRole('button', { name: '停止' }).click();
    await expect(page.getByTestId('connection')).toContainText('未连接');
  });

  test('SC-02: move_to renders visual landing marker and whole-turn undo restores coordinates', async ({ page }) => {
    await installAgoraShim(page);
    await setScenario(page, { transcript: '把这个挪到这里', offsetsMs: [250, 1050] });
    await page.goto('/');

    const beforeBox = await page.locator('[data-el-id="btn-buy"]').boundingBox();
    const canvasBox = await page.getByTestId('ps-canvas').boundingBox();
    expect(beforeBox).not.toBeNull();
    expect(canvasBox).not.toBeNull();

    await page.getByTestId('start').click();
    await expect(page.getByTestId('connection')).toContainText('已连接');

    await hoverElement(page, 'btn-buy');
    await expect(page.getByTestId('status')).toContainText('正在录这一句');
    await page.waitForTimeout(350);

    // Move to visible blank landing zone (x=460, y=320 inside canvas)
    await page.mouse.move(canvasBox!.x + 460, canvasBox!.y + 320);
    await page.mouse.move(canvasBox!.x + 462, canvasBox!.y + 321);
    await page.waitForTimeout(550);

    await page.getByRole('button', { name: '说完' }).click();
    await expect(page.getByTestId('receipt')).toContainText('移到');
    await expect(page.getByTestId('landing-marker')).toBeVisible();

    const movedBox = await page.locator('[data-el-id="btn-buy"]').boundingBox();
    expect(Math.abs(movedBox!.x + movedBox!.width / 2 - (canvasBox!.x + 462))).toBeLessThan(15);
    expect(Math.abs(movedBox!.y + movedBox!.height / 2 - (canvasBox!.y + 321))).toBeLessThan(15);

    await page.getByRole('button', { name: '撤销上一轮' }).click();
    await expect(page.getByTestId('receipt')).toContainText('已撤销');
    const undoneBox = await page.locator('[data-el-id="btn-buy"]').boundingBox();
    expect(Math.abs(undoneBox!.x - beforeBox!.x)).toBeLessThan(2);
    expect(Math.abs(undoneBox!.y - beforeBox!.y)).toBeLessThan(2);
  });

  test('clarification highlights candidates and applies atomically without re-transcribing audio', async ({ page }) => {
    await installAgoraShim(page);
    await setScenario(page, { transcript: '这个改成绿色', offsetsMs: [1150] });

    let alignCalls = 0;
    page.on('request', req => {
      if (req.url().includes('/api/align-and-edit')) alignCalls++;
    });

    await page.goto('/');
    const canvasBox = await page.getByTestId('ps-canvas').boundingBox();
    expect(canvasBox).not.toBeNull();

    await page.getByTestId('start').click();
    await expect(page.getByTestId('connection')).toContainText('已连接');

    // Dwell similarly on A (~350ms) and B (~350ms), then move to blank zone before speech onset (1150ms)
    // so bounded-lookback finds two competing candidates without a 2x winner -> clarify.
    await hoverElement(page, 'btn-buy');
    await expect(page.getByTestId('status')).toContainText('正在录这一句');
    await page.waitForTimeout(320);
    await hoverElement(page, 'btn-save');
    await page.waitForTimeout(320);
    await page.mouse.move(canvasBox!.x + 460, canvasBox!.y + 320);
    await page.waitForTimeout(320);
    await page.getByRole('button', { name: '说完' }).click();

    await expect(page.getByTestId('clarify-bar')).toBeVisible();
    expect(alignCalls).toBe(1);
    // Neither candidate has changed color before user confirms
    await expect(page.locator('[data-el-id="btn-buy"]')).toHaveCSS('background-color', 'rgb(117, 96, 68)');
    await expect(page.locator('[data-el-id="btn-save"]')).toHaveCSS('background-color', 'rgb(250, 246, 238)');

    await page.getByTestId('clarify-candidate').filter({ hasText: 'A' }).click();
    await expect(page.getByTestId('receipt')).toContainText('已修改');
    await expect(page.locator('[data-el-id="btn-buy"]')).toHaveCSS('background-color', 'rgb(47, 158, 91)');
    expect(alignCalls).toBe(1);
  });

  test('reset during in-flight alignment discards late response without mutating scene', async ({ page }) => {
    await installAgoraShim(page);
    await setScenario(page, { transcript: '这个改成紫色', offsetsMs: [250], delayMs: 900 });
    await page.goto('/');

    await page.getByTestId('start').click();
    await expect(page.getByTestId('connection')).toContainText('已连接');

    await hoverElement(page, 'btn-buy');
    await expect(page.getByTestId('status')).toContainText('正在录这一句');
    await page.waitForTimeout(300);

    await page.getByRole('button', { name: '说完' }).click();
    await expect(page.getByTestId('status')).toContainText('处理中');

    await page.getByRole('button', { name: '重置' }).click();
    await page.waitForTimeout(1200);
    await expect(page.locator('[data-el-id="btn-buy"]')).toHaveCSS('background-color', 'rgb(117, 96, 68)');
  });

  test('two visitor contexts receive isolated sessions and tampered tokens return 401', async ({ browser, request }) => {
    const c1 = await browser.newContext();
    const c2 = await browser.newContext();
    const p1 = await c1.newPage();
    const p2 = await c2.newPage();
    await installAgoraShim(p1);
    await installAgoraShim(p2);

    const sessions: Array<{ channel: string; uid: number; sessionToken: string }> = [];
    for (const p of [p1, p2]) {
      p.on('response', async res => {
        if (res.url().includes('/api/copilot/sessions') && res.status() === 200) {
          sessions.push(await res.json());
        }
      });
      await p.goto('/');
      await p.getByTestId('start').click();
      await expect(p.getByTestId('connection')).toContainText('已连接');
    }

    expect(sessions).toHaveLength(2);
    expect(sessions[0].channel).not.toBe(sessions[1].channel);
    expect(sessions[0].sessionToken).not.toBe(sessions[1].sessionToken);

    const tamperSessionToken = (token: string): string => {
      const parts = token.split('.');
      const sigBytes = Buffer.from(parts[2], 'base64url');
      sigBytes[0] ^= 0x01;
      parts[2] = sigBytes.toString('base64url');
      return parts.join('.');
    };

    const tampered = tamperSessionToken(sessions[0].sessionToken);
    const badLeave = await request.post('/api/copilot/leave', {
      headers: { origin: 'http://127.0.0.1:3199' },
      data: { sessionToken: tampered },
    });
    expect(badLeave.status()).toBe(401);

    const crossOrigin = await request.post('/api/copilot/sessions', {
      headers: { origin: 'https://evil.example.com' },
      data: {},
    });
    expect(crossOrigin.status()).toBe(403);

    // Stopping visitor 1 leaves visitor 2 live
    await p1.getByRole('button', { name: '停止' }).click();
    await expect(p1.getByTestId('connection')).toContainText('未连接');
    await expect(p2.getByTestId('connection')).toContainText('已连接');

    await c1.close();
    await c2.close();
  });

  test('failed synthetic turn still exports mode="synthetic" when alignment is null', async ({ page }) => {
    await installAgoraShim(page);
    await setScenario(page, { transcript: '这个改成红色', offsetsMs: [250], httpStatus: 500 });
    await page.goto('/');

    await page.getByTestId('start').click();
    await expect(page.getByTestId('connection')).toContainText('已连接');

    await hoverElement(page, 'btn-buy');
    await expect(page.getByTestId('status')).toContainText('正在录这一句');
    await page.waitForTimeout(300);

    await page.getByRole('button', { name: '说完' }).click();
    await expect(page.getByTestId('receipt')).toContainText('未执行');

    const diagnostics = page.getByTestId('diagnostics');
    await diagnostics.locator('summary').click();
    const downloadPromise = page.waitForEvent('download');
    await diagnostics.getByRole('button', { name: '导出脱敏 JSON' }).click();
    const download = await downloadPromise;
    const downloadPath = await download.path();
    const parsed = JSON.parse(readFileSync(downloadPath!, 'utf8'));
    expect(parsed.mode).toBe('synthetic');
    expect(parsed.alignment).toBeNull();
  });

  test('push-to-talk: noise never opens a turn; hold Space to talk, release to submit; repeat, blur and short presses stay safe', async ({ page }) => {
    await installAgoraShim(page);
    await setScenario(page, { transcript: '这个改成红色', offsetsMs: [250] });
    let alignCalls = 0;
    page.on('request', req => { if (req.url().includes('/api/align-and-edit')) alignCalls++; });
    await page.goto('/');
    await page.getByTestId('start').click();
    await expect(page.getByTestId('connection')).toContainText('已连接');

    // The fake microphone plays a continuous tone, so auto mode is already capturing it: switching cancels that cleanly.
    await expect(page.getByTestId('status')).toContainText('正在录这一句');
    await page.getByTestId('mode-ptt').click();
    await expect(page.getByTestId('mode-ptt')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('status')).toContainText('按住空格键说话');
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('BUTTON'); // mouse clicks leave no focus
    await page.waitForTimeout(800);
    await expect(page.getByTestId('status')).toContainText('按住空格键说话'); // the tone keeps playing: still no turn
    expect(alignCalls).toBe(0);

    // Shift+Space on a focused mode button neither talks nor clicks the button.
    await page.getByTestId('mode-auto').focus();
    await page.keyboard.press('Shift+Space');
    await expect(page.getByTestId('mode-ptt')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.getByTestId('status')).toContainText('按住空格键说话');
    await page.getByTestId('mode-auto').blur();

    // A short press (< 200 ms) is dropped silently.
    await page.keyboard.down('Space');
    await page.keyboard.up('Space');
    await expect(page.getByTestId('status')).toContainText('按住空格键说话');

    // Hold Space while pointing at A (the key repeats), release: one request, A turns red.
    await hoverElement(page, 'btn-buy');
    await page.keyboard.down('Space');
    await expect(page.getByTestId('status')).toContainText('松开空格提交');
    await page.keyboard.down('Space'); // auto-repeat keydown
    await page.waitForTimeout(600);
    await page.keyboard.up('Space');
    await expect(page.getByTestId('receipt')).toContainText('已修改');
    await expect(page.locator('[data-el-id="btn-buy"]')).toHaveCSS('background-color', 'rgb(214, 69, 65)');
    expect(alignCalls).toBe(1);

    // Switching windows while holding never leaves it recording: the blur submits the hold.
    await page.keyboard.down('Space');
    await expect(page.getByTestId('status')).toContainText('松开空格提交');
    await page.waitForTimeout(400);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await expect(page.getByTestId('status')).not.toContainText('松开空格提交');
    await page.keyboard.up('Space');
    await expect.poll(() => alignCalls).toBe(2);

    // Escape cancels a hold, even with a button focused; the Space keyup after it submits nothing.
    await expect(page.getByTestId('status')).toContainText('按住空格键说话');
    await page.getByTestId('mode-auto').focus();
    await page.keyboard.down('Space');
    await expect(page.getByTestId('status')).toContainText('松开空格提交');
    await page.waitForTimeout(300);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('status')).toContainText('按住空格键说话');
    await page.keyboard.up('Space');
    await page.waitForTimeout(300);
    expect(alignCalls).toBe(2);
    await page.getByTestId('mode-auto').blur();

    // Review r1: hold 按住说话 with the mouse and drag onto B — the canvas still tracks the pointer (no pointer
    // capture), a Shift+Space in between does not end the mouse hold, and B is the one that changes.
    await setScenario(page, { transcript: '这个改成蓝色', offsetsMs: [650] }); // mention ≈ 450 ms after the press
    await page.getByTestId('ptt').hover();
    await page.mouse.down();
    await expect(page.getByTestId('status')).toContainText('松开空格提交');
    await hoverElement(page, 'btn-save');
    await page.keyboard.press('Shift+Space');
    await page.waitForTimeout(800);
    await expect(page.getByTestId('status')).toContainText('松开空格提交');
    await page.mouse.up();
    await expect.poll(() => alignCalls).toBe(3);
    await expect(page.locator('[data-el-id="btn-save"]')).toHaveCSS('background-color', 'rgb(47, 111, 214)');

    // Review r2: a touch that starts on the button's 「Space」 label and drags onto A still reaches the canvas tracker.
    await expect(page.getByTestId('status')).toContainText('按住空格键说话');
    await setScenario(page, { transcript: '这个改成绿色', offsetsMs: [650] });
    const label = await page.getByTestId('ptt').locator('kbd').boundingBox();
    const target = await page.locator('[data-el-id="btn-buy"]').boundingBox();
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: string, x: number, y: number) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    await touch('touchStart', label!.x + label!.width / 2, label!.y + label!.height / 2);
    await expect(page.getByTestId('status')).toContainText('松开空格提交');
    const to = { x: target!.x + target!.width / 2, y: target!.y + target!.height / 2 };
    for (let i = 1; i <= 8; i++) await touch('touchMove', label!.x + (to.x - label!.x) * i / 8, label!.y + (to.y - label!.y) * i / 8);
    await page.waitForTimeout(900);
    await touch('touchEnd', to.x, to.y);
    await expect.poll(() => alignCalls).toBe(4);
    await expect(page.locator('[data-el-id="btn-buy"]')).toHaveCSS('background-color', 'rgb(47, 158, 91)');

    // Review r2: a pointerup missed outside the window — the owner pointer moving again with no button down ends the hold.
    await expect(page.getByTestId('status')).toContainText('按住空格键说话');
    await page.evaluate(() => window.addEventListener('pointerdown', e => { document.body.dataset.pid = String(e.pointerId); }, { capture: true }));
    await page.getByTestId('ptt').hover();
    await page.mouse.down();
    await expect(page.getByTestId('status')).toContainText('松开空格提交');
    await page.waitForTimeout(300);
    await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointermove', { pointerId: Number(document.body.dataset.pid), buttons: 0 })));
    await expect(page.getByTestId('status')).not.toContainText('松开空格提交');
    await expect.poll(() => alignCalls).toBe(5);
    await page.mouse.up();
    await page.waitForTimeout(300);
    expect(alignCalls).toBe(5);
  });
});
