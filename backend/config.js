import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const manifest = JSON.parse(fs.readFileSync(path.join(root, 'models/manifest.json'), 'utf8'));
export const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

export function config(env = process.env) {
  function integer(name, fallback, min, max) {
    const value = Number(env[name] || fallback);
    if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error('Некорректный ' + name);
    return value;
  }
  const apiPort = integer('API_PORT', 28471, 1024, 65535);
  const enginePort = integer('ENGINE_PORT', 31952, 1024, 65535);
  const llamaPort = integer('LLAMA_PORT', 31953, 1024, 65535);
  if (new Set([apiPort, enginePort, llamaPort]).size !== 3) throw new Error('Локальные порты должны отличаться');
  const adminIds = String(env.ADMIN_IDS || '').split(',').map(x => x.trim()).filter(Boolean);
  if (adminIds.some(id => !/^\d{1,16}$/.test(id))) throw new Error('ADMIN_IDS: Telegram ID через запятую');
  const secret = env.ENGINE_SECRET || '';
  if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error('ENGINE_SECRET должен содержать 64 hex-символа');
  const publicUrl = new URL(env.PUBLIC_URL || 'http://127.0.0.1:' + apiPort);
  if (!['http:', 'https:'].includes(publicUrl.protocol) || publicUrl.username || publicUrl.password || publicUrl.pathname !== '/' || publicUrl.search || publicUrl.hash) throw new Error('Некорректный PUBLIC_URL');
  return {
    apiPort, enginePort, llamaPort, adminIds, secret,
    publicUrl: publicUrl.origin,
    botToken: env.BOT_TOKEN || '',
    dbPath: env.DB_PATH || path.join(root, 'data/state.sqlite'),
    llamaBin: env.LLAMA_BIN || path.join(root, 'runtime/llama/llama-server'),
    modelPath: path.join(path.dirname(env.DB_PATH || path.join(root, 'data/state.sqlite')), 'models', manifest.file),
    apiRateLimit: integer('API_RATE_LIMIT', 60, 10, 600),
    apiKeyConcurrency: integer('API_KEY_CONCURRENCY', 2, 1, 8),
    context: integer('CONTEXT_SIZE', 2048, 512, 4096),
    maxTokens: integer('MAX_OUTPUT_TOKENS', 256, 16, 512),
    maxQueue: integer('MAX_QUEUE', 8, 1, 30),
    dailyLimit: integer('DEFAULT_DAILY_LIMIT', 100, 1, 100000),
    minAvailable: integer('MIN_AVAILABLE_MB', 400, 0, 8192),
    idleSeconds: integer('IDLE_SECONDS', 300, 15, 3600),
    timeout: integer('GENERATION_TIMEOUT_MS', 240000, 10000, 600000),
  };
}
