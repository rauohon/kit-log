// Promo demo video (2026-11-26): drives the real app in headless Edge over CDP, records the screen
// with Page.startScreencast, draws captions / a fake cursor / title cards on top of the page, then
// encodes an MP4 with ffmpeg. Script: docs/kitlog_demo_script.md.
//
// Tied to the 윙제로커스텀 data (kit 11; step 03-2 = id 13 makes runner C fully used; decal page d1p16).
// Run against a COPY of the DB, never the real one — it completes a step and slashes decals:
//   1. VACUUM INTO a demo folder, start `KITLOG_DATA_DIR=<demo> KITLOG_PORT=4611 node server/index.js`
//   2. prepare progress (steps 10 11 12 34 35 40 65 completed, 13 not)
//   3. msedge --headless=new --disable-gpu --hide-scrollbars --force-device-scale-factor=1.25
//        --remote-debugging-port=9333 --user-data-dir=<temp> --window-size=1536,864 about:blank
//      (portrait: --window-size=864,1536). Without the scale flag the capture is 1536 px and gets upscaled;
//      a magenta-corner check before recording catches a bad capture and re-applies the override.
//   4. FFMPEG=<ffmpeg.exe> node tools/demo-video/record.mjs <outDir>   (CUT=youtube / ORIENT=portrait)
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const outDir = path.resolve(process.argv[2] ?? 'demo-out');
const BASE = process.env.BASE ?? 'http://kitlog.localhost:4611';
// ORIENT=portrait → 1080x1920 for shorts / reels (the app itself is laid out at that size, not cropped)
const PORTRAIT = process.env.ORIENT === 'portrait';
const W = PORTRAIT ? 1080 : 1920;
const H = PORTRAIT ? 1920 : 1080;
const BAND = 250; // portrait: CSS px of the caption band on top
// CUT=youtube (landscape only) → longer cut: "not released yet" card, fixing a part position by dragging,
// 잠정 → 확인 완료, and limitation cards before the end. Writes chapters.txt (YouTube chapter lines) too.
const YT = process.env.CUT === 'youtube' && !PORTRAIT;
const OUT = PORTRAIT ? 'kitlog_demo_vertical.mp4' : YT ? 'kitlog_demo_youtube.mp4' : 'kitlog_demo.mp4';
const KIT = 11;
// Node does not resolve *.localhost; API calls from this script go to 127.0.0.1
const API = BASE.replace('://kitlog.localhost', '://127.0.0.1');
const STEP = 13; // 03-2
// the app is drawn 1.25x (CSS viewport 1536x864) so its small text stays readable in a 1080p video
const ZOOM = 1.25;
const CW = Math.round(W / ZOOM);
const CH = Math.round(H / ZOOM);
const framesDir = path.join(outDir, 'frames');
fs.rmSync(framesDir, { recursive: true, force: true });
fs.mkdirSync(framesDir, { recursive: true });

// ---- CDP ----
const targets = await (await fetch('http://127.0.0.1:9333/json')).json();
const page = targets.find((t) => t.type === 'page' && (t.url === 'about:blank' || t.url.includes('kitlog.localhost')));
if (!page) throw new Error('no about:blank / kitlog tab');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let msgId = 0;
const pending = new Map();
let onProbe = null; // set while checking what the screencast captures
const frames = []; // { file, t }
const send = (method, params = {}) => new Promise((res) => { const i = ++msgId; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result ?? m.error); pending.delete(m.id); return; }
  if (m.method === 'Page.screencastFrame' && onProbe) {
    onProbe(Buffer.from(m.params.data, 'base64'));
    send('Page.screencastFrameAck', { sessionId: m.params.sessionId });
    return;
  }
  if (m.method === 'Page.screencastFrame') {
    const file = `f${String(frames.length).padStart(5, '0')}.jpg`;
    fs.writeFileSync(path.join(framesDir, file), Buffer.from(m.params.data, 'base64'));
    frames.push({ file, t: m.params.metadata.timestamp });
    send('Page.screencastFrameAck', { sessionId: m.params.sessionId });
  }
  if (m.method === 'Runtime.exceptionThrown') console.log('EXCEPTION', m.params.exceptionDetails.exception?.description?.slice(0, 300));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function js(expr) {
  const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) throw new Error(`eval failed: ${expr.slice(0, 80)} → ${r.exceptionDetails.exception?.description}`);
  return r.result?.value;
}

await send('Runtime.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: CW, height: CH, deviceScaleFactor: ZOOM, mobile: false });
await send('Page.bringToFront');
await send('Emulation.setFocusEmulationEnabled', { enabled: true });
await send('Page.navigate', { url: `${BASE}/` });
await js(`localStorage.clear()`); // no remembered viewer page / mode from an earlier run
// YouTube cut: put F27's first printed position a bit off, so the video can show dragging it back
let F27_DX = 0;
if (YT) {
  const P = await (await fetch(`${API}/api/kits/${KIT}/parts`)).json();
  const part = P.steps.find((s) => s.id === STEP).parts.find((p) => p.runner === 'F' && p.partNo === 27);
  const sp = part.spots[0];
  F27_DX = sp.x > 0.5 ? -0.06 : 0.06;
  await fetch(`${API}/api/part-spots/${sp.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ x: sp.x + F27_DX, y: sp.y + 0.03 }) });
  console.log(`F27 spot ${sp.id} moved off by ${F27_DX}`);
  // runner C unconfirmed, so finishing 03-2 shows "버려도 됨(잠정)" first
  const C = P.runners.find((r) => r.name === 'C');
  await fetch(`${API}/api/runners/${C.id}/confirm`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ max: null }) });
}
await send('Page.reload');
await sleep(2500);
// the metrics override sometimes does not stick on a fresh Edge (2026-11-26: a whole take came out at
// 1536 px inside the 1920 frame) — re-apply until the page reports it
for (let i = 0; ; i++) {
  const m = await js(`({ w: innerWidth, dpr: devicePixelRatio })`);
  if (m.w === CW && Math.abs(m.dpr - ZOOM) < 0.01) break;
  if (i === 5) throw new Error(`viewport ${m.w} @${m.dpr}, want ${CW} @${ZOOM}`);
  await send('Emulation.setDeviceMetricsOverride', { width: CW, height: CH, deviceScaleFactor: ZOOM, mobile: false });
  await sleep(800);
}

// ---- overlay: caption, cursor, highlight, title card (all pointer-events: none) ----
await js(`(() => {
  const css = document.createElement('style');
  css.textContent = \`
    #dm-cap { position: fixed; left: 50%; top: 52px; transform: translate(-50%, -8px); z-index: 99999; max-width: min(1150px, 92vw);
      padding: 12px 28px; border-radius: 16px; background: rgb(12 18 32 / .9); color: #fff; text-align: center;
      font: 700 32px/1.35 'Malgun Gothic', sans-serif; letter-spacing: -.5px; word-break: keep-all; box-shadow: 0 10px 40px rgb(0 0 0 / .35);
      opacity: 0; transition: opacity .35s, transform .35s; pointer-events: none; }
    #dm-cap.on { opacity: 1; transform: translate(-50%, 0); }
    #dm-cap small { display: block; font-size: 20px; font-weight: 400; opacity: .8; margin-top: 4px; }
    #dm-cur { position: fixed; left: 0; top: 0; z-index: 100000; width: 34px; height: 34px; pointer-events: none;
      transition: transform .7s cubic-bezier(.45,.05,.25,1); filter: drop-shadow(0 2px 3px rgb(0 0 0 / .45)); }
    .dm-ripple { position: fixed; z-index: 99998; width: 60px; height: 60px; margin: -30px 0 0 -30px; border-radius: 50%;
      border: 4px solid #ffc400; pointer-events: none; animation: dm-rip .55s ease-out forwards; }
    @keyframes dm-rip { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.4); opacity: 0; } }
    #dm-hl { position: fixed; z-index: 99997; border: 5px solid #ffc400; border-radius: 12px; pointer-events: none;
      box-shadow: 0 0 0 9999px rgb(0 0 0 / .35); opacity: 0; transition: opacity .35s; }
    #dm-hl.on { opacity: 1; }
    #dm-card { position: fixed; inset: 0; z-index: 100001; display: flex; flex-direction: column; align-items: center; justify-content: center;
      background: radial-gradient(circle at 50% 40%, #24314f, #0b1020 70%); color: #fff; font-family: 'Malgun Gothic', sans-serif;
      opacity: 1; transition: opacity .7s; pointer-events: none; text-align: center; }
    #dm-card.off { opacity: 0; }
    #dm-card h1 { font-size: 74px; margin: 0; letter-spacing: -2px; }
    #dm-card p { font-size: 30px; margin: 22px 0 0; opacity: .85; }
    #dm-card .tag { margin-top: 40px; font-size: 22px; padding: 10px 26px; border: 2px solid #ffc400; border-radius: 999px; color: #ffc400; }
    #dm-card .logo { display: flex; align-items: center; gap: 22px; font-size: 84px; font-weight: 800; letter-spacing: -2px; }
    #dm-card .logo i { width: 84px; height: 84px; border-radius: 20px; background: #4263eb; display: grid; place-items: center; font-style: normal; font-size: 52px; }
    #dm-card h2 { font-size: 54px; margin: 0; letter-spacing: -1.5px; }
    #dm-card ul { list-style: none; margin: 34px 0 0; padding: 0; text-align: left; font-size: 31px; line-height: 1.4; word-break: keep-all; max-width: 1300px; }
    #dm-card li { position: relative; margin: 16px 0; padding-left: 44px; }
    #dm-card li::before { content: ''; position: absolute; left: 10px; top: .5em; width: 14px; height: 14px; border-radius: 50%; background: #ffc400; }
    #dm-card li small { display: block; font-size: 23px; opacity: .7; }
    #dm-card .note { margin-top: 44px; font-size: 20px; opacity: .55; }
  \`;
  if (${PORTRAIT}) css.textContent += \`
    body { padding-top: ${BAND}px; box-sizing: border-box; background: #0b1020; }
    #app { min-height: calc(100vh - ${BAND}px); }
    #app:has(> main.wide) { height: calc(100vh - ${BAND}px); }
    #dm-band { position: fixed; left: 0; right: 0; top: 0; height: ${BAND}px; z-index: 99998; background: radial-gradient(circle at 50% 0, #24314f, #0b1020 80%); pointer-events: none; }
    #dm-cap { top: ${BAND / 2}px; transform: translate(-50%, calc(-50% - 8px)); background: none; box-shadow: none; font-size: 44px; width: 92vw; padding: 0; }
    #dm-cap.on { transform: translate(-50%, -50%); }
    #dm-cap small { font-size: 26px; margin-top: 10px; color: #ffc400; opacity: 1; }
  \`;
  document.head.appendChild(css);
  if (${PORTRAIT}) document.body.appendChild(Object.assign(document.createElement('div'), { id: 'dm-band' }));
  const cap = Object.assign(document.createElement('div'), { id: 'dm-cap' });
  const cur = Object.assign(document.createElement('div'), { id: 'dm-cur' });
  cur.innerHTML = '<svg viewBox="0 0 24 24" width="34" height="34"><path d="M3 2 L3 19 L7.5 15 L10.5 22 L13.5 20.7 L10.6 14 L17 14 Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>';
  cur.style.transform = 'translate(${CW / 2}px, ${CH / 2}px)';
  const hl = Object.assign(document.createElement('div'), { id: 'dm-hl' });
  const card = Object.assign(document.createElement('div'), { id: 'dm-card' });
  document.body.append(cap, cur, hl, card);
})()`);

let cx = CW / 2;
let cy = CH / 2;
// "|" in a caption = line break in the portrait band, a space in landscape
const caption = async (text, sub = '') => {
  text = text.replace(/\|/g, PORTRAIT ? '<br>' : ' ');
  await js(`(() => { const c = document.getElementById('dm-cap'); c.classList.remove('on'); })()`);
  await sleep(250);
  if (!text) return;
  await js(`(() => { const c = document.getElementById('dm-cap'); c.innerHTML = ${JSON.stringify(text)} + (${JSON.stringify(sub)} ? '<small>' + ${JSON.stringify(sub)} + '</small>' : ''); c.classList.add('on'); })()`);
};
const card = (html) => js(`(() => { const c = document.getElementById('dm-card'); c.innerHTML = ${JSON.stringify(html)}; c.classList.remove('off'); })()`);
const hideCard = () => js(`document.getElementById('dm-card').classList.add('off')`);
async function moveTo(x, y, ms = 700) {
  await js(`(() => { const c = document.getElementById('dm-cur'); c.style.transitionDuration = '${ms}ms'; c.style.transform = 'translate(${x - 4}px, ${y - 3}px)'; })()`);
  await sleep(ms + 60);
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
  cx = x;
  cy = y;
}
async function clickAt(x, y, ms) {
  await moveTo(x, y, ms);
  await js(`(() => { const r = document.createElement('div'); r.className = 'dm-ripple'; r.style.left = '${x}px'; r.style.top = '${y}px'; document.body.appendChild(r); setTimeout(() => r.remove(), 700); })()`);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await sleep(70);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}
// find an element with a JS expression, return its centre (and box)
async function box(findExpr) {
  const b = await js(`(() => { const el = (${findExpr}); if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, l: r.left, t: r.top, w: r.width, h: r.height }; })()`);
  if (!b) throw new Error(`not found: ${findExpr}`);
  return b;
}
const clickEl = async (findExpr, ms) => { const b = await box(findExpr); await clickAt(b.x, b.y, ms); return b; };
const byText = (sel, text, exact = true) => `[...document.querySelectorAll(${JSON.stringify(sel)})].find((e) => ${exact ? `e.textContent.trim() === ${JSON.stringify(text)}` : `e.textContent.trim().startsWith(${JSON.stringify(text)})`})`;
async function highlight(findExpr, pad = 8) {
  const b = await box(findExpr);
  await js(`(() => { const h = document.getElementById('dm-hl'); Object.assign(h.style, { left: '${b.l - pad}px', top: '${b.t - pad}px', width: '${b.w + pad * 2}px', height: '${b.h + pad * 2}px' }); h.classList.add('on'); })()`);
}
const unhighlight = () => js(`document.getElementById('dm-hl').classList.remove('on')`);
// real press → stepped moves → release (pointer capture works only with real input)
async function dragBy(x, y, dx, dy, ms = 1000) {
  await moveTo(x, y, 500);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  const n = 24;
  for (let i = 1; i <= n; i++) {
    const e = 0.5 - Math.cos((Math.PI * i) / n) / 2;
    const px = x + dx * e;
    const py = y + dy * e;
    await js(`(() => { const c = document.getElementById('dm-cur'); c.style.transitionDuration = '0ms'; c.style.transform = 'translate(${px - 4}px, ${py - 3}px)'; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: px, y: py, button: 'left', buttons: 1 });
    await sleep(ms / n);
  }
  await sleep(150);
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x + dx, y: y + dy, button: 'left', buttons: 0, clickCount: 1 });
  cx = x + dx;
  cy = y + dy;
}
const hold = (ms) => sleep(YT ? ms * 1.3 : ms); // the YouTube cut lingers a little longer
// chapter marks: index of the next frame (screencast timestamps are not on this process's clock)
const marks = [];
const mark = (title) => marks.push({ title, i: frames.length });


// ---- record ----
// The screencast does not always draw what the metrics override says (2026-11-26: on a fresh Edge the
// app came out 1536 px wide in a corner of the 1920 frame, or cropped and enlarged — while the page and
// the frame metadata both reported the right size). So look at the picture: a magenta square in the
// page's bottom-right corner must land in the frame's bottom-right corner. Re-apply until it does.
const ffmpegBin = process.env.FFMPEG ?? 'ffmpeg';
function jpegSize(buf) {
  for (let i = 2; i + 9 < buf.length; ) {
    const mk = buf[i + 1];
    if (mk >= 0xc0 && mk <= 0xc2) return { w: buf.readUInt16BE(i + 7), h: buf.readUInt16BE(i + 5) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return null;
}
function cornerIsMagenta(buf) {
  const file = path.join(outDir, 'probe.jpg');
  fs.writeFileSync(file, buf);
  const px = execFileSync(ffmpegBin, ['-v', 'error', '-i', file, '-vf', 'crop=4:4:iw-8:ih-8', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1']);
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < px.length; i += 3) { r += px[i]; g += px[i + 1]; b += px[i + 2]; }
  const n = px.length / 3;
  return r / n > 180 && g / n < 90 && b / n > 180;
}
await js(`document.body.appendChild(Object.assign(document.createElement('div'), { id: 'dm-probe', style: 'position:fixed;right:0;bottom:0;width:24px;height:24px;background:#f0f;z-index:2147483647' }))`);
for (let i = 0; ; i++) {
  const got = new Promise((res) => (onProbe = res));
  await send('Page.startScreencast', { format: 'jpeg', quality: 90, maxWidth: W, maxHeight: H });
  const buf = await Promise.race([got, sleep(3000).then(() => null)]);
  await send('Page.stopScreencast');
  onProbe = null;
  await sleep(300);
  const size = buf && jpegSize(buf);
  const corner = !!size && Math.abs(size.w / size.h - W / H) < 0.01 && cornerIsMagenta(buf);
  if (corner) { console.log(`screencast ${size.w}x${size.h}${size.w < W ? " (upscaled to " + W + " when encoding — launch Edge with --force-device-scale-factor=" + ZOOM + " for full size)" : ""}`); break; }
  if (i === 8) throw new Error(`screencast still wrong (${size ? size.w + 'x' + size.h : 'no frame'}) — restart Edge and try again`);
  console.log(`screencast check ${i + 1}: ${size ? size.w + 'x' + size.h : 'no frame'}, ${size ? 'corner wrong' : ''} — re-applying the metrics override`);
  await send('Emulation.clearDeviceMetricsOverride');
  await sleep(400);
  await send('Emulation.setDeviceMetricsOverride', { width: CW, height: CH, deviceScaleFactor: ZOOM, mobile: false });
  await sleep(1000);
}
await js(`document.getElementById('dm-probe').remove()`);
await send('Page.startScreencast', { format: 'jpeg', quality: 88, maxWidth: W, maxHeight: H, everyNthFrame: 1 });
await sleep(300);

// 1. hook
mark('시작');
await card(`<h1>"A13… 어디 있더라?"</h1><p>설명서 한 번, 런너 한 번, 다시 설명서…</p>`);
await sleep(3200);
if (YT) {
  // say up front what this is — not a released product
  await card(`<h2>개발 중인 개인 프로젝트입니다</h2><ul>
    <li>아직 배포하지 않았습니다 — 지금은 만든 사람 PC에서만 돌아가요</li>
    <li>실제 앱 화면을 녹화했습니다<small>시연을 위해 진행 상태와 틀린 위치 하나는 미리 맞춰 두었어요</small></li></ul>
    <div class="note">영상 속 설명서: 직접 구입한 키트 · 설명서 그림의 저작권은 BANDAI SPIRITS에 있습니다</div>`);
  await sleep(6500);
}
await hideCard();
await sleep(800);

// 2. kit list → 보기 → build mode
mark('설명서 → 조립 단계');
await caption('설명서를 넣으면|조립 단계가 정리됩니다', '로컬 AI가 단계 · 부품 · 데칼을 읽어 둡니다');
await sleep(1200);
await clickEl(byText('tr', '윙제로', false) + `.querySelector('button')`);
await sleep(2600);
await clickEl(byText('.panel button', '다음 단계', false));
if (PORTRAIT) {
  // narrow stage: zoom the manual in (1.25^3) so the parts are readable, keep the step labels in view
  for (let i = 0; i < 3; i++) await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: '+' }))`);
  await sleep(300);
  await js(`(() => { const st = document.querySelector('.stage'); const g = [...document.querySelectorAll('.step-layer .st')].find((e) => e.textContent.startsWith('03-2')); const r = g.getBoundingClientRect(), b = st.getBoundingClientRect(); st.scrollLeft = 0; st.scrollTop += r.top - b.top - b.height / 3; })()`);
}
await sleep(2200);

// 3. part locate
mark('부품 위치 찾기');
await caption('부품 번호를 누르면,|그림 어디에 있는지 바로');
await sleep(600);
await clickEl(byText('.panel button.part', 'C14'));
await hold(2300);
await clickEl(byText('.panel button.part', 'A20'), 500);
await hold(2300);
await clickEl(byText('.panel button.part', 'F27'), 500);
await sleep(2000);
if (YT) {
  // F27's position was put a bit off before recording: show the fix
  mark('AI가 틀렸을 때');
  await caption('AI가 찾은 위치는 "대략" — 가끔 빗나갑니다', '그럴 땐 노란 원을 끌어서 고치면, 다시 분석해도 그대로 남아요');
  await sleep(2600);
  const ring = await box(`document.querySelector('.spot-mark')`);
  const slot = await box(`document.querySelector('.spot-mark').closest('.slot')`);
  await dragBy(ring.x, ring.y, -F27_DX * slot.w, -0.03 * slot.h, 1200);
  await sleep(1400);
  await highlight(`document.querySelector('.spot-bar')`, 6);
  await caption('위치 추가 · 지우기도 아래 막대에서');
  await sleep(2800);
  await unhighlight();
}
await js(`window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);

// 4. complete the step → runner progress
mark('단계 완료 · 런너 정리');
await caption('단계를 끝내면,|쓴 부품이 런너별로 정리되고');
await sleep(500);
await highlight(`document.querySelectorAll('.panel .runners .runner')[2]`, 6);
await sleep(1300);
await clickEl(byText('.panel button', '완료'));
await sleep(1600);

// 5. 버려도 됨
await caption('다 쓴 런너는 "버려도 됨"', '부품 남은 런너를 버리는 실수, 이제 그만');
await sleep(1200);
await clickEl(`document.querySelectorAll('.panel .runners .runner')[2].querySelector('.rhead')`);
await sleep(600);
await highlight(`document.querySelectorAll('.panel .runners .runner')[2]`, 6);
await hold(2600);
if (YT) {
  // provisional until a person checks the real runner's last number
  mark('"버려도 됨"은 잠정부터');
  await highlight(`document.querySelectorAll('.panel .runners .runner')[2].querySelector('.badge')`, 6);
  await caption('처음엔 "잠정"입니다', 'AI는 설명서에서 빠뜨린 부품을 모릅니다');
  await sleep(3200);
  await highlight(`document.querySelectorAll('.panel .runners .runner')[2].querySelector('.confirm')`, 6);
  await caption('실물 런너의 마지막 번호를 보고 확인하면 확정', '번호 칸 중간이 비면 "확인 필요"로 먼저 알려 줘요');
  await sleep(2400);
  await clickEl(`[...document.querySelectorAll('.panel .runners .runner')[2].querySelectorAll('.confirm button')].find((b) => b.textContent.trim() === '확인 완료')`);
  await sleep(900);
  await highlight(`document.querySelectorAll('.panel .runners .runner')[2].querySelector('.rhead')`, 6);
  await sleep(2600);
}
await unhighlight();

// 6. decals
mark('데칼 체크');
await caption('데칼은 붙인 번호에 빗금', '양쪽에 붙이는 번호는 1/2 → 2/2');
await sleep(400);
await clickEl(byText('.mode-group button', '데칼 작업'));
await sleep(900);
await js(`(() => { const i = document.querySelector('.page-input'); i.value = '16'; i.dispatchEvent(new Event('input')); i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); })()`);
await sleep(1500);
// centre the stage on the marker cluster (17, 18, 11×2 around y 0.57)
await js(`(() => { const st = document.querySelector('.stage'); const g = document.querySelector('.decal-layer .loc[data-id="121"]'); const r = g.getBoundingClientRect(), s = st.getBoundingClientRect(); st.scrollTop += r.top - s.top - s.height / 2; st.scrollLeft += r.left - s.left - s.width / 2; })()`);
await sleep(1500);
const loc = (id) => `document.querySelector('.decal-layer .loc[data-id="${id}"] .hit')`;
await clickEl(loc(121));
await sleep(900);
await clickEl(loc(122), 500);
await sleep(900);
await clickEl(loc(120), 600);
await sleep(1100);
await clickEl(loc(120), 300);
await sleep(1600);

// 7. progress
await caption('어디까지 했는지 한눈에');
await highlight(`document.querySelector('.panel .bar').parentElement`, 6);
await hold(2600);
await unhighlight();
await caption('');

if (YT) {
  mark('지금의 한계');
  await card(`<h2>지금 알아 두셔야 할 것</h2><ul>
    <li>설명서 파일은 직접 준비해야 합니다<small>앱이 설명서를 주지 않아요. 가진 PDF·스캔 이미지를 넣는 방식</small></li>
    <li>AI 분석에는 지금 고사양 그래픽카드가 필요합니다<small>이 PC(RTX 5090)에서 돌리는 로컬 AI · 설명서 43쪽에 약 8분</small></li>
    <li>반다이 건프라 설명서로만 시험해 봤어요<small>다른 회사 설명서는 아직 모릅니다</small></li></ul>`);
  await sleep(8500);
  await card(`<h2>AI는 틀릴 수 있습니다</h2><ul>
    <li>단계 · 부품 · 데칼 번호를 잘못 읽거나 빠뜨릴 수 있어요<small>그래서 사람이 확인하고 고치는 화면이 같이 있습니다</small></li>
    <li>부품 위치는 정확한 표시가 아니라 "대략 어디" 안내입니다</li>
    <li>"버려도 됨"은 런너 끝번호를 직접 확인하기 전까지 잠정</li></ul>`);
  await sleep(8500);
}

// 8. end card
await card(`<div class="logo"><i>✎</i>Kitlog</div><p>설명서 옆에 두는 조립 도우미</p><div class="tag">개발 중 · 베타 테스터를 찾고 있어요</div>`);
await sleep(3800);
const tEnd = Date.now() / 1000; // a still screen sends no frames: the last frame lasts until here
await send('Page.stopScreencast');
await sleep(300);
ws.close();

// ---- encode: variable-rate frames → 30fps MP4 ----
const list = [];
for (let i = 0; i < frames.length; i++) {
  const d = i + 1 < frames.length ? frames[i + 1].t - frames[i].t : tEnd - frames[i].t;
  list.push(`file 'frames/${frames[i].file}'`, `duration ${Math.max(0.001, d).toFixed(4)}`);
}
list.push(`file 'frames/${frames[frames.length - 1].file}'`);
fs.writeFileSync(path.join(outDir, 'list.txt'), list.join('\n'));
const total = tEnd - frames[0].t;
console.log(`${frames.length} frames, ${total.toFixed(1)}s`);
const ffmpeg = process.env.FFMPEG ?? 'ffmpeg';
execFileSync(ffmpeg, ['-y', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', 'list.txt',
  '-vf', `fps=30,scale=${W}:${H}:flags=lanczos,format=yuv420p`, '-c:v', 'libx264', '-preset', 'slow', '-crf', '20', '-movflags', '+faststart', OUT], { cwd: outDir, stdio: 'inherit' });
console.log('→', path.join(outDir, OUT));
if (YT) {
  // YouTube chapters: first must be 0:00, each at least 10 s apart
  const t0 = frames[0].t;
  const fmt = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;
  const at = (m) => (frames[m.i] ?? frames[frames.length - 1]).t - t0;
  const lines = marks.map((m, i) => `${i ? fmt(at(m)) : '0:00'} ${m.title}`);
  fs.writeFileSync(path.join(outDir, 'chapters.txt'), lines.join('\n') + '\n');
  console.log(lines.join('\n'));
}
