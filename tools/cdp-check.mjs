// Dev check: drive headless Edge over CDP, print console/network (incl. workers), eval, screenshot.
// Why not `msedge --screenshot`: that mode stops async work after load, so PDF.js pages never render.
// Usage: start Edge first:
//   msedge --headless=new --disable-gpu --remote-debugging-port=9333 --user-data-dir=<temp dir> about:blank
// then: SHOT=out.png node tools/cdp-check.mjs <url> [waitMs] [js-expr ...]
const [, , url, waitMs = '8000', ...exprs] = process.argv;
let targets;
for (let i = 0; i < 20; i++) {
  try { targets = await (await fetch('http://127.0.0.1:9333/json')).json(); break; } catch { await new Promise((r) => setTimeout(r, 500)); }
}
const page = targets.find((t) => t.type === 'page' && (t.url === 'about:blank' || t.url.includes('kitlog.localhost')));
if (!page) { console.log('no about:blank page; targets:', targets.map((t) => t.url)); process.exit(1); }
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
const send = (method, params = {}, sessionId) => new Promise((res) => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s]`, ...a);
ws.onmessage = async (ev) => {
  const m = JSON.parse(ev.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id)(m.result ?? m.error); pending.delete(m.id); return; }
  const where = m.sessionId ? 'worker' : 'page';
  if (m.method === 'Runtime.consoleAPICalled') log(where, m.params.type, m.params.args.map((a) => a.value ?? a.description).join(' ').slice(0, 300));
  if (m.method === 'Runtime.exceptionThrown') log(where, 'EXCEPTION', m.params.exceptionDetails.exception?.description?.slice(0, 500) ?? m.params.exceptionDetails.text);
  if (m.method === 'Log.entryAdded') log(where, 'LOG', m.params.entry.level, m.params.entry.text.slice(0, 300));
  if (m.method === 'Network.loadingFailed') log(where, 'NETFAIL', m.params.errorText, m.params.canceled ? 'canceled' : '');
  if (m.method === 'Network.responseReceived' && m.params.response.url.includes('/api/files')) log(where, 'NET', m.params.response.status, m.params.response.headers['Content-Range'] ?? m.params.response.headers['content-range'] ?? '');
  if (m.method === 'Target.attachedToTarget') {
    const s = m.params.sessionId;
    log('attached', m.params.targetInfo.type, m.params.targetInfo.url.slice(-60));
    await send('Runtime.enable', {}, s); await send('Log.enable', {}, s); await send('Network.enable', {}, s);
    await send('Runtime.runIfWaitingForDebugger', {}, s);
  }
};
await send('Runtime.enable'); await send('Log.enable'); await send('Network.enable', {});
await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
await send('Page.enable');
// A background headless tab is 'hidden': no requestAnimationFrame, no IntersectionObserver.
await send('Page.bringToFront');
await send('Emulation.setFocusEmulationEnabled', { enabled: true });
await send('Page.navigate', { url });
await new Promise((r) => setTimeout(r, Number(waitMs)));
// Real mouse input (synthetic DOM events can't take pointer capture):
//   "click:<css selector>"            press+release at the element's centre
//   "drag:<css selector>|dx,dy"        press at the centre, move by dx,dy in steps, release
//   "wait:<ms>"
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function centre(sel) {
  const r = await send('Runtime.evaluate', { expression: `(() => { const b = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return b && [b.x + b.width / 2, b.y + b.height / 2]; })()`, returnByValue: true });
  return r.result?.value;
}
const mouse = (type, x, y, extra = {}) => send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1, ...extra });
for (const e of exprs) {
  if (e.startsWith('wait:')) { await sleep(Number(e.slice(5))); continue; }
  if (e.startsWith('click:') || e.startsWith('drag:')) {
    const [sel, d = '0,0'] = e.slice(e.indexOf(':') + 1).split('|');
    const c = await centre(sel);
    if (!c) { log('MOUSE', 'not found', sel); continue; }
    const [dx, dy] = d.split(',').map(Number);
    await mouse('mouseMoved', c[0], c[1], { buttons: 0 });
    await mouse('mousePressed', c[0], c[1], { buttons: 1 });
    for (let i = 1; i <= 8 && (dx || dy); i++) await mouse('mouseMoved', c[0] + (dx * i) / 8, c[1] + (dy * i) / 8, { buttons: 1 });
    await mouse('mouseReleased', c[0] + dx, c[1] + dy, { buttons: 0 });
    log('MOUSE', e, 'at', c.map(Math.round).join(','));
    await sleep(400);
    continue;
  }
  const r = await send('Runtime.evaluate', { expression: e, awaitPromise: true, returnByValue: true });
  log('EVAL', e.slice(0, 60), '=>', JSON.stringify(r.result?.value ?? r.exceptionDetails?.exception?.description ?? r).slice(0, 500));
}
if (process.env.SHOT) {
  const r = await send('Page.captureScreenshot', { format: 'png' });
  (await import('node:fs')).writeFileSync(process.env.SHOT, Buffer.from(r.data, 'base64'));
  log('screenshot saved');
}
ws.close();
process.exit(0);
