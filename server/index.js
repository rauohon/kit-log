// Entry point: node server/index.js (start.bat and the packaged Kitlog.exe do this and open the browser).
import path from 'node:path';
import { loadConfig, PROJECT_ROOT, HOME } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { createJobRunner } from './ai/jobs.js';
import { connectLauncher } from './launcher.js';
import { createUpdater } from './update.js';
import pkg from '../package.json' with { type: 'json' };

const config = loadConfig();
const db = openDb(path.join(config.dataDirAbs, 'kitlog.db'));
const ctx = { db, config }; // app replaces ctx.config on settings changes; the job runner reads it from here
ctx.jobs = createJobRunner(ctx);
ctx.jobs.start(); // picks up jobs left queued/running before the last shutdown
const app = createApp(ctx);

const server = app.listen(config.port, config.host, (err) => {
  if (err) {
    console.error(err.code === 'EADDRINUSE' ? `Port ${config.port} is already in use (is Kitlog already running?)` : err);
    process.exit(err.code === 'EADDRINUSE' ? 98 : 1); // tools/release/Launcher.cs knows 98
  }
  console.log(`Kitlog: http://kitlog.localhost:${config.port}`); // the launcher waits for this line
  console.log(`  manual root: ${config.manualRoot || '(not set)'}`);
});

// Started by Kitlog.exe: our stdin is a pipe it holds, so its end means the launcher quit (or died).
if (process.env.KITLOG_LAUNCHER) {
  const onGone = () => {
    ctx.jobs.stop();
    server.close();
    db.close();
    process.exit(0);
  };
  const launcher = connectLauncher({ input: process.stdin, output: process.stdout, onGone });
  ctx.pickFolder = launcher.pickFolder;
  if (process.env.KITLOG_LAUNCHER === '1') { // not in the trial start of a new version
    ctx.updater = createUpdater({
      current: pkg.version, program: path.dirname(PROJECT_ROOT), home: HOME, swap: launcher.swap,
      url: process.env.KITLOG_UPDATE_URL || undefined, failed: process.env.KITLOG_SWAP_FAILED === '1',
    });
    ctx.updater.begin();
  }
}
