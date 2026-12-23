// Entry point: node server/index.js (start.bat does this and opens the browser).
import path from 'node:path';
import { loadConfig } from './config.js';
import { openDb } from './db.js';
import { createApp } from './app.js';
import { createJobRunner } from './ai/jobs.js';

const config = loadConfig();
const db = openDb(path.join(config.dataDirAbs, 'kitlog.db'));
const ctx = { db, config }; // app replaces ctx.config on settings changes; the job runner reads it from here
ctx.jobs = createJobRunner(ctx);
ctx.jobs.start(); // picks up jobs left queued/running before the last shutdown
const app = createApp(ctx);

app.listen(config.port, config.host, () => {
  console.log(`Kitlog: http://kitlog.localhost:${config.port}`);
  console.log(`  manual root: ${config.manualRoot || '(not set)'}`);
});
