// Local settings live in config.json (machine-specific, not shared): at the project root, or in
// KITLOG_HOME. The packaged app sets that to %LOCALAPPDATA%\Kitlog, so replacing the program folder
// with a newer version keeps the records.
// Paths and port are settings, not constants, so the app can later move to another host.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HOME = process.env.KITLOG_HOME ? path.resolve(process.env.KITLOG_HOME) : PROJECT_ROOT;
const CONFIG_PATH = path.join(HOME, 'config.json');

const DEFAULTS = {
  port: 4610,
  host: '127.0.0.1',
  manualRoot: '',
  dataDir: 'data',
  // local vision model for "로컬 AI 분석" (docs §06 로컬 AI 시험)
  ollamaUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen3-vl:32b-instruct',
  // 'ollama' (this PC's GPU) or 'claude' (the user's own Anthropic API key — pages go to Anthropic)
  aiProvider: 'ollama',
  anthropicApiKey: '',
  claudeModel: 'claude-opus-5-5',
  claudeEffort: 'low',
};

export function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const cfg = { ...DEFAULTS, ...fileCfg };
  if (process.env.KITLOG_DATA_DIR) cfg.dataDir = process.env.KITLOG_DATA_DIR; // for trial runs without touching data/
  if (process.env.KITLOG_PORT) cfg.port = Number(process.env.KITLOG_PORT);
  if (process.env.KITLOG_OLLAMA_MODEL) cfg.ollamaModel = process.env.KITLOG_OLLAMA_MODEL;
  if (process.env.KITLOG_AI_PROVIDER) cfg.aiProvider = process.env.KITLOG_AI_PROVIDER;
  if (process.env.KITLOG_CLAUDE_MODEL) cfg.claudeModel = process.env.KITLOG_CLAUDE_MODEL;
  cfg.dataDirAbs = path.resolve(HOME, cfg.dataDir);
  return cfg;
}

export function saveConfig(patch) {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_PATH)) fileCfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  const next = { ...fileCfg, ...patch };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2) + '\n', 'utf8');
  return loadConfig();
}
