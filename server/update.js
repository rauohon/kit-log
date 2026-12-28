// Updating the packaged app: look at the GitHub releases, and when the user asks for it download the zip,
// check it, unpack it, start the new version once on a copy of the records (trial.js), and then ask
// Kitlog.exe to swap the files (tools/release/Swap.cs; it has to stop this server for that).
//
// Everything but the swap is done here because Norton's behavior protection suspends a small unsigned
// Kitlog.exe that can also download and unpack programs (0.1.2 and 0.1.3), even while it does not do it.
//
//   <program folder>\kitlog-update\   new\ (unpacked), old\ (what was replaced)
//   <records folder>\update-test\     copy of the records for the trial start
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { TRIAL_DIR } from './trial.js';

export const LATEST_URL = 'https://api.github.com/repos/rauohon/kit-log/releases/latest';
const DAY = 24 * 3600e3;
const inflate = promisify(zlib.inflateRaw);
const remove = (dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 40, retryDelay: 500 });

class Problem extends Error {} // text for the user

// '0.1.10' > '0.1.9'
export function isNewer(a, b) {
  const [x, y] = [a, b].map((v) => v.split('.').map(Number));
  const i = x.findIndex((n, k) => n !== y[k]);
  return i >= 0 && x[i] > y[i];
}

// The zip has one top folder, "Kitlog"; its contents go to dir.
export async function unpack(zip, dir, signal) {
  const root = path.resolve(dir) + path.sep;
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip file');
  let at = zip.readUInt32LE(end + 16);
  for (let n = zip.readUInt16LE(end + 10); n > 0; n--) {
    signal?.throwIfAborted();
    if (zip.readUInt32LE(at) !== 0x02014b50) throw new Error('damaged zip file');
    const method = zip.readUInt16LE(at + 10);
    const packed = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength).replaceAll('\\', '/');
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const cut = name.indexOf('/');
    const to = path.resolve(dir, name.slice(cut + 1));
    if (cut < 0 || !(to + path.sep).startsWith(root)) throw new Error(`unexpected entry: ${name}`);
    if (name.endsWith('/')) {
      await fs.mkdir(to, { recursive: true });
      continue;
    }
    const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    const data = zip.subarray(from, from + packed);
    if (method !== 0 && method !== 8) throw new Error(`unknown compression: ${name}`);
    await fs.mkdir(path.dirname(to), { recursive: true });
    await fs.writeFile(to, method ? await inflate(data) : data);
  }
}

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer().once('error', reject);
  s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// program: folder of Kitlog.exe; swap(): asks it to take over; failed: the swap before this start was undone
export function createUpdater({ current, program, home, url = LATEST_URL, swap, failed = false, log = console.log, waits = [3, 10, 20, 30] }) {
  const work = path.join(program, 'kitlog-update');
  const fresh = path.join(work, 'new');
  const trialHome = path.join(home, TRIAL_DIR);
  let state = { current, phase: 'none', version: '', pct: 0, error: failed ? '파일을 바꾸지 못해 쓰던 버전으로 되돌렸습니다. 다른 프로그램이 Kitlog 폴더를 쓰고 있지 않은지 보고 다시 해 주세요.' : '' };
  let asset = null; // { url, sha256, size }
  let busy = false;
  let lastCheck = 0;
  let stop = new AbortController();
  const set = (s) => { state = { ...state, ...s }; };

  async function check(asked) {
    let error = asked ? '' : state.error;
    if (asked) set({ phase: 'checking', pct: 0, error });
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'Kitlog' }, signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const release = await res.json();
      const version = release.tag_name.replace(/^v/, '');
      asset = null;
      if (/^\d+\.\d+\.\d+$/.test(version) && isNewer(version, current)) {
        const a = release.assets.find((x) => x.name === `Kitlog-${version}-win-x64.zip` && x.digest?.startsWith('sha256:'));
        if (a) asset = { url: a.browser_download_url, sha256: a.digest.slice(7).toLowerCase(), size: a.size, version };
      }
      lastCheck = Date.now();
      log(asset ? `update check: ${version} available, this is ${current}` : `update check: ${version} is the latest, this is ${current}`);
    } catch (e) {
      log(`update check: ${e.cause?.code ?? e.message}`);
      if (asked) error = '새 버전이 있는지 확인하지 못했습니다. 인터넷 연결을 확인하고 다시 해 주세요.';
    }
    set({ phase: asset ? 'available' : 'none', version: asset?.version ?? '', pct: 0, error });
  }

  // An antivirus may hold back the end of a program it has not seen, and cut the connection after about
  // 20 seconds (Norton, seen 2026-12-28). Once it has made up its mind the same download works.
  async function download() {
    for (let i = 0; ; i++) {
      try {
        const quiet = new AbortController(); // nothing received for a minute
        let timer = setTimeout(() => quiet.abort(new Error('timeout')), 60000);
        try {
          const res = await fetch(asset.url, { headers: { 'User-Agent': 'Kitlog' }, signal: AbortSignal.any([stop.signal, quiet.signal]) });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const parts = [];
          let got = 0;
          for await (const part of res.body) {
            timer.refresh();
            parts.push(part);
            got += part.length;
            if (got > asset.size) break; // the hash check rejects it
            set({ pct: Math.floor((got * 100) / asset.size) });
          }
          if (got < asset.size) throw new Error(`got ${got} of ${asset.size} bytes`);
          return Buffer.concat(parts);
        } finally {
          clearTimeout(timer);
        }
      } catch (e) {
        stop.signal.throwIfAborted();
        log(`update: download cut (${i + 1}): ${e.cause?.code ?? e.message}`);
        if (i === waits.length) throw new Problem('받다가 끊겼습니다. 인터넷 연결을 확인하고 잠시 뒤에 다시 해 주세요.');
        await sleep(waits[i] * 1000, null, { signal: stop.signal });
      }
    }
  }

  // Start the new server on the copy of the records and ask it a few things. Not through the new Kitlog.exe:
  // Norton blocks or suspends one it has not seen when we start it, but knows the signed node.exe.
  async function trial() {
    const app = path.join(fresh, 'app');
    const port = await freePort();
    const env = { ...process.env, KITLOG_HOME: trialHome, KITLOG_PORT: String(port), KITLOG_LAUNCHER: 'selftest' };
    delete env.KITLOG_DATA_DIR;
    let said;
    let p;
    try {
      p = spawn(path.join(app, 'node.exe'), ['--use-system-ca', '--no-warnings=ExperimentalWarning', 'server\\index.js'], { cwd: app, env, windowsHide: true });
      p.stdin.on('error', () => {});
      p.stderr.on('data', (d) => log(`update: trial: ${d}`.trimEnd()));
      const ready = new Promise((resolve, reject) => {
        let out = '';
        p.stdout.on('data', (d) => { out += d; if (out.includes('Kitlog: http')) resolve(); });
        p.once('error', reject).once('exit', (code) => reject(new Error(`server exited: ${code}`)));
      });
      const late = sleep(120000, null, { signal: stop.signal, ref: false }).then(() => { throw new Error('no answer'); });
      late.catch(() => {});
      await Promise.race([ready, late]);
      const ask = async (at) => {
        const res = await fetch(`http://127.0.0.1:${port}${at}`, { signal: AbortSignal.any([stop.signal, AbortSignal.timeout(30000)]) });
        if (!res.ok) throw new Error(`${at}: HTTP ${res.status}`);
        return res.text();
      };
      await ask('/api/config');
      await ask('/api/kits');
      said = (await ask('/')).includes('id="app"') ? 'ok' : 'no page';
    } catch (e) {
      said = e.message;
    }
    if (p?.pid && p.exitCode === null && p.signalCode === null) {
      const exited = new Promise((resolve) => p.once('exit', resolve));
      p.stdin.end(); // it quits by itself
      if (await Promise.race([exited.then(() => true), sleep(5000, false, { ref: false })]) === false) { p.kill(); await exited; }
    }
    stop.signal.throwIfAborted();
    log(`update: trial start: ${said}`);
    if (said !== 'ok') throw new Problem('새 버전이 이 PC에서 켜지지 않아 바꾸지 않았습니다. 지금 버전을 그대로 쓰면 됩니다.');
  }

  // Can the unpacked files be moved? An antivirus may hold them for a while.
  async function movable() {
    for (const [from, to] of [[fresh, `${fresh}-ready`], [`${fresh}-ready`, fresh]]) {
      for (let i = 0; ; i++) {
        try { await fs.rename(from, to); break; }
        catch (e) {
          if (i === 120) throw e;
          await sleep(500, null, { signal: stop.signal });
        }
      }
    }
  }

  async function install() {
    stop = new AbortController();
    log(`update: ${current} to ${asset.version}`);
    let error;
    try {
      set({ phase: 'download', pct: 0, error: '' });
      try {
        await remove(work);
        await fs.mkdir(fresh, { recursive: true });
      } catch (e) {
        log(`update: ${e.message}`);
        throw new Problem('프로그램 폴더에 새 파일을 쓸 수 없습니다. 쓰기가 막히지 않은 곳(예: 문서 폴더)으로 Kitlog 폴더를 옮기고 다시 해 주세요.');
      }
      const zip = await download();
      if (createHash('sha256').update(zip).digest('hex') !== asset.sha256) throw new Problem('받은 파일이 온전하지 않아 바꾸지 않았습니다. 다시 해 주세요.');
      set({ phase: 'test', pct: 0 });
      await unpack(zip, fresh, stop.signal);
      await trial();
      await movable();
      stop.signal.throwIfAborted();
      set({ phase: 'swap' });
      swap(); // stops this server
      return;
    } catch (e) {
      if (stop.signal.aborted) {
        log('update: cancelled');
        error = '';
      } else {
        log(`update failed: ${e instanceof Problem ? e.message : e.stack}`);
        error = e instanceof Problem ? e.message : '업데이트하지 못했습니다. 쓰던 버전은 그대로 있습니다. 계속 안 되면 기록 폴더의 kitlog.log를 확인하세요.';
      }
    }
    await cleanUp();
    set({ phase: 'available', pct: 0, error });
  }

  async function cleanUp() {
    for (const d of [work, trialHome]) await remove(d).catch((e) => log(`update: could not delete ${d}: ${e.message}`));
  }

  async function run(job) {
    busy = true;
    try { await job(); } finally { busy = false; }
  }

  return {
    state: () => state,
    // check | install | cancel → the state right after it
    command(c) {
      if (c === 'cancel') { if (['download', 'test'].includes(state.phase)) stop.abort(); }
      else if (!busy && c === 'check') run(() => check(true));
      else if (!busy && c === 'install' && asset) run(install);
      return state;
    },
    checkIfDue() {
      if (!busy && Date.now() - lastCheck >= DAY) return run(() => check(false));
    },
    // the leftovers of the last update, the first look soon after the start, then once a day
    begin() {
      run(cleanUp).then(() => sleep(failed ? 0 : 3000)).then(() => this.checkIfDue());
      setInterval(() => this.checkIfDue(), 3600e3).unref();
    },
  };
}
