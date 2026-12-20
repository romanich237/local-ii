import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { config, manifest } from './config.js';
import { body, json, failure, HttpError } from './http.js';
import { validate } from './generation.js';

const cfg = config();
const upstream = 'http://127.0.0.1:' + cfg.llamaPort;
let child = null;
let busy = false;
let idleTimer;
let stopping;
let state = 'idle';
function availableMB() {
  const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readFileSync('/proc/meminfo','utf8'));
  return match ? Math.floor(Number(match[1]) / 1024) : 0;
}
function authorized(req) {
  const got = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from('Bearer ' + cfg.secret);
  return got.length === expected.length && timingSafeEqual(got, expected);
}
async function stopModel() {
  clearTimeout(idleTimer);
  if (stopping) return stopping;
  if (!child) { state = 'idle'; return; }
  const previous = child;
  state = 'stopping';
  stopping = new Promise(resolve => {
    const forced = setTimeout(() => previous.kill('SIGKILL'), 5000);
    previous.once('close', () => { clearTimeout(forced); state = 'idle'; resolve(); });
    previous.kill('SIGTERM');
  });
  try { await stopping; } finally { stopping = undefined; }
}
async function startModel(signal) {
  clearTimeout(idleTimer);
  if (stopping) await stopping;
  if (!child) {
    if (availableMB() < cfg.minAvailable) throw new HttpError(503, 'Недостаточно свободной памяти. Повторите запрос позже', 'memory_pressure');
    state = 'loading';
    const process = spawn(cfg.llamaBin, [
      '--model', cfg.modelPath, '--host','127.0.0.1','--port',String(cfg.llamaPort),
      '--alias',manifest.id,'--ctx-size',String(cfg.context),'--threads','1','--threads-batch','1',
      '--parallel','1','--batch-size','128','--ubatch-size','64','--n-gpu-layers','0',
      '--poll','0','--no-webui','--no-context-shift','--log-disable'
    ], { stdio:'ignore', cwd:rootDir() });
    child = process;
    process.on('error', () => { if (child === process) { child = null; state = 'idle'; } });
    process.on('close', () => { if (child === process) { child = null; state = 'idle'; } });
  }
  const deadline = Date.now() + 60000;
  while (child && Date.now() < deadline) {
    if (signal.aborted) throw new HttpError(499, 'Запрос отменён', 'cancelled');
    try {
      const response = await fetch(upstream + '/health', { signal: AbortSignal.timeout(1000) });
      if (response.ok) { state = 'ready'; return; }
    } catch {}
    await sleep(500);
  }
  await stopModel();
  throw new HttpError(503, 'Не удалось запустить модель', 'model_unavailable');
}
function rootDir() { return new URL('..', import.meta.url); }
function armIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (!busy) void stopModel(); }, cfg.idleSeconds * 1000);
  idleTimer.unref();
}
async function checkContext(payload, signal) {
  // Используем реальный шаблон чата и токенизатор модели, а не оценку по символам.
  const opts = {method:'POST',headers:{'Content-Type':'application/json'},signal};
  const template = await fetch(upstream + '/apply-template', {...opts, body:JSON.stringify({messages:payload.messages})});
  if (!template.ok) throw new HttpError(503, 'Движок не смог применить шаблон Gemma', 'model_error');
  const applied = await template.json();
  const tokens = await fetch(upstream + '/tokenize', {...opts, body:JSON.stringify({content:applied.prompt,add_special:true})});
  if (!tokens.ok) throw new HttpError(503, 'Не удалось проверить длину текста', 'model_error');
  const result = await tokens.json();
  if (!Array.isArray(result.tokens)) throw new HttpError(503, 'Ошибка токенизатора', 'model_error');
  if (result.tokens.length + payload.max_tokens + 16 > cfg.context) throw new HttpError(400, 'Текст превышает контекст модели. Сократите запрос', 'context_length_exceeded');
}
const server = http.createServer(async (req,res) => {
  let acquired = false;
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    if (!authorized(req)) throw new HttpError(401, 'Нет доступа');
    if (req.method === 'GET' && req.url === '/health') return json(res,200,{status:state,busy,available_mb:availableMB(),model:manifest.id});
    if (req.method !== 'POST' || req.url !== '/generate') throw new HttpError(404,'Не найдено');
    if (busy) throw new HttpError(429, 'Модель занята', 'model_busy');
    busy = acquired = true;
    const payload = validate(await body(req),cfg);
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(cfg.timeout)]);
    await startModel(signal);
    await checkContext(payload,signal);
    const result = await fetch(upstream + '/v1/chat/completions', {
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...payload,cache_prompt:false}),signal
    });
    const data = await result.json();
    if (!result.ok) throw new HttpError(result.status === 400 ? 400 : 503, 'Модель не смогла выполнить запрос', 'model_error');
    if (controller.signal.aborted) throw new HttpError(499,'Запрос отменён','cancelled');
    json(res,200,data);
  } catch (e) {
    // После таймаута останавливаем дочерний процесс: он не продолжает загрузку CPU.
    if (acquired && !(e instanceof HttpError)) await stopModel();
    failure(res, e instanceof HttpError ? e : new HttpError(503,'Ошибка или таймаут генерации','model_unavailable'));
  } finally {
    if (acquired) {
      if (controller.signal.aborted) await stopModel();
      busy = false;
      armIdle();
    }
  }
});
server.requestTimeout = 15000;
server.headersTimeout = 10000;
server.listen(cfg.enginePort,'127.0.0.1', () => console.log('Локальный шлюз модели запущен'));
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, async () => { server.close(); await stopModel(); process.exit(0); });
