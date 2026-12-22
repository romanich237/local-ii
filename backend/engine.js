import http from 'node:http';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from './config.js';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { modelById, modelPath } from './models.js';
import { modelChatArgs, modelStops } from './model-templates.js';
import { body, json, failure, HttpError } from './http.js';
import { validate } from './generation.js';
import { completeWithRetry } from './completion.js';
import { readModelStream, writeChunk } from './stream.js';
import { auxiliaryRoutes, audioLimit } from './auxiliary.js';
import { runAuxiliary } from './auxiliary-engine.js';
import { mediaById } from './media-models.js';
import { probeGpu, gpuArgs } from './gpu.js';
import { modelStartError } from './model-start-error.js';

const cfg = config();
const upstream = 'http://127.0.0.1:' + cfg.llamaPort;
let child = null;
let loadedModel = null;
let busy = false;
let idleTimer;
let stopping;
let state = 'idle';
let activeBackend = null;
let startupDiagnostic = '';
let gpu = null;
let gpuRetryAt = 0;
const gpuProbe = cfg.gpuMode === 'auto' ? probeGpu(cfg.gpuBin).then(device=>{ gpu=device; }) : Promise.resolve();
function availableMB() {
  const match = /^MemAvailable:\s+(\d+)\s+kB/m.exec(readFileSync('/proc/meminfo','utf8'));
  return match ? Math.floor(Number(match[1]) / 1024) : 0;
}
function memoryLimitMB() {
  // Учитываем реальный лимит сервиса на cgroup v2 и на прежнем cgroup v1.
  function readLimit(base, group, file) {
    let directory = path.join(base, group || '/');
    let limit = Infinity;
    while (directory === base || directory.startsWith(base + '/')) {
      try {
        const value = Number(readFileSync(path.join(directory,file),'utf8').trim());
        // cgroup v1 использует огромное значение для отсутствующего лимита.
        if (Number.isFinite(value) && value > 0 && value < 2 ** 60) limit = Math.min(limit,value);
      } catch {}
      if (directory === base) break;
      directory = path.dirname(directory);
    }
    return limit;
  }
  try {
    const groups = readFileSync('/proc/self/cgroup','utf8').split('\n');
    const unified = groups.find(line=>line.startsWith('0::'));
    const memory = groups.find(line=>line.split(':')[1]?.split(',').includes('memory'));
    const limits = [];
    if (unified) limits.push(readLimit('/sys/fs/cgroup',unified.slice(3),'memory.max'));
    if (memory) limits.push(readLimit('/sys/fs/cgroup/memory',memory.split(':').slice(2).join(':'),'memory.limit_in_bytes'));
    const limit = Math.min(...limits);
    return Number.isFinite(limit) ? Math.floor(limit / 1024 / 1024) : null;
  } catch { return null; }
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
function launchModel(model, device) {
  state = 'loading';
  startupDiagnostic = '';
  const process = spawn(device ? cfg.gpuBin : cfg.llamaBin, [
    '--model', modelPath(cfg, model), '--host','127.0.0.1','--port',String(cfg.llamaPort),
    '--alias',model.id,'--ctx-size',String(cfg.context),'--threads','1','--threads-batch','1',
    '--parallel','1','--batch-size','128','--ubatch-size','64', ...gpuArgs(device,cfg.gpuLayers),
    '--poll','0','--no-webui','--no-context-shift','--log-verbosity','2', ...modelChatArgs(model)
  ], { stdio:['ignore','ignore','pipe'], cwd:rootDir() });
  child = process;
  loadedModel = model.id;
  activeBackend = device ? 'gpu' : 'cpu';
  function clearProcess() {
    if (child === process) { child = null; loadedModel = null; activeBackend = null; state = 'idle'; }
  }
  // Only keep transient startup diagnostics; never save raw logs, prompts or answers.
  process.stderr.on('data',chunk=>{
    if (child===process && state==='loading') startupDiagnostic=(startupDiagnostic+chunk.toString()).slice(-16384);
  });
  process.on('error',error=>{ if (child===process) startupDiagnostic+=' '+error.code; clearProcess(); });
  process.on('close',(code,signal)=>{ if (child===process && state==='loading') startupDiagnostic+=' '+(signal||code||''); clearProcess(); });
}
async function waitReady(signal) {
  const process = child;
  const deadline = Date.now() + cfg.startTimeout;
  while (process && child === process && Date.now() < deadline) {
    signal.throwIfAborted();
    try {
      const response = await fetch(upstream + '/health', {
        signal: AbortSignal.any([signal,AbortSignal.timeout(1000)])
      });
      if (response.ok && child === process) { state = 'ready'; startupDiagnostic=''; return true; }
    } catch { signal.throwIfAborted(); }
    await sleep(500,undefined,{signal});
  }
  return false;
}
async function startModel(model, signal) {
  clearTimeout(idleTimer);
  if (stopping) await stopping;
  if (child && loadedModel !== model.id) await stopModel();
  if (child) {
    const usedGpu = activeBackend === 'gpu';
    if (await waitReady(signal)) return;
    await stopModel();
    if (usedGpu) gpuRetryAt = Date.now()+300000;
  }
  await gpuProbe;
  signal.throwIfAborted();
  if (availableMB() < cfg.minAvailable) throw new HttpError(503, 'Недостаточно свободной памяти. Повторите запрос позже', 'memory_pressure');
  // GPU-first only when the backend enumerated a real device. A failed initialization
  // is retried once on the separate CPU binary, not inside a partially streamed answer.
  if (gpu && Date.now() >= gpuRetryAt) {
    launchModel(model,gpu);
    if (await waitReady(signal)) return;
    await stopModel();
    signal.throwIfAborted();
    gpuRetryAt = Date.now()+300000;
    console.warn('GPU-движок не запустил модель; переход на CPU');
  }
  if (availableMB() < cfg.minAvailable) throw new HttpError(503, 'Недостаточно свободной памяти. Повторите запрос позже', 'memory_pressure');
  launchModel(model,null);
  if (await waitReady(signal)) return;
  const error=modelStartError(startupDiagnostic,!!child);
  await stopModel();
  startupDiagnostic='';
  console.warn('Запуск модели завершился: '+error.code);
  throw error;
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
  if (!template.ok) throw new HttpError(503, 'Движок не смог применить шаблон модели', 'model_error');
  const applied = await template.json();
  const tokens = await fetch(upstream + '/tokenize', {...opts, body:JSON.stringify({content:applied.prompt,add_special:true})});
  if (!tokens.ok) throw new HttpError(503, 'Не удалось проверить длину текста', 'model_error');
  const result = await tokens.json();
  if (!Array.isArray(result.tokens)) throw new HttpError(503, 'Ошибка токенизатора', 'model_error');
  if (result.tokens.length + payload.max_tokens + 16 > cfg.context) throw new HttpError(400, 'Текст превышает контекст модели. Сократите запрос', 'context_length_exceeded');
}
const server = http.createServer({maxHeaderSize:8192,requestTimeout:15000,headersTimeout:10000,connectionsCheckingInterval:1000},async (req,res) => {
  let acquired = false;
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableEnded) controller.abort(); });
  try {
    if (!authorized(req)) throw new HttpError(401, 'Нет доступа');
    if (req.method === 'GET' && req.url === '/health') return json(res,200,{status:state,busy,available_mb:availableMB(),model:loadedModel,cores:availableParallelism(),memory_limit_mb:memoryLimitMB(),gpu,active_backend:activeBackend,gpu_fallback:gpuRetryAt>Date.now(),gpu_mode:cfg.gpuMode});
    if (req.method==='POST' && req.url==='/unload') {
      if (busy) throw new HttpError(409,'Модель занята','model_busy');
      busy=acquired=true;
      await stopModel();
      return json(res,200,{status:'idle'});
    }
    if (req.method==='POST' && req.url.startsWith('/auxiliary/') && auxiliaryRoutes.has('/v1'+req.url.slice('/auxiliary'.length))) {
      if (busy) throw new HttpError(429,'Модель занята','model_busy');
      busy=acquired=true;
      const route='/v1'+req.url.slice('/auxiliary'.length);
      const input=await body(req,route==='/v1/audio/transcriptions'?Math.ceil(audioLimit/3)*4+16384:32768);
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(cfg.timeout)]);
      await stopModel();
      const available=availableMB();
      const model=mediaById(input?.model);
      if (available<cfg.minAvailable || route!=='/v1/embeddings' && model?.ram>Math.min(available,memoryLimitMB()??Infinity)) throw new HttpError(503,'Недостаточно свободной памяти или лимита движка','memory_pressure');
      return json(res,200,await runAuxiliary(route,input,cfg,signal));
    }
    if (req.method !== 'POST' || req.url !== '/generate') throw new HttpError(404,'Не найдено');
    if (busy) throw new HttpError(429, 'Модель занята', 'model_busy');
    busy = acquired = true;
    const payload = validate(await body(req),cfg);
    const signal = AbortSignal.any([controller.signal,AbortSignal.timeout(cfg.timeout)]);
    const model = modelById(payload.model);
    await startModel(model, signal);
    const record = async value => {
      if (!res.headersSent) res.writeHead(200,{'Content-Type':'application/x-ndjson','Cache-Control':'no-store'});
      await writeChunk(res,JSON.stringify(value)+'\n',signal);
    };
    const data = await completeWithRetry(payload, async attempt => {
      await checkContext(attempt,signal);
      const result = await fetch(upstream + '/v1/chat/completions', {
        method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({...attempt,stop:modelStops(model,attempt.stop),cache_prompt:false,...(attempt.stream?{stream_options:{include_usage:true}}:{})}),signal
      });
      if (!result.ok) throw new HttpError(result.status === 400 ? 400 : 503, 'Модель не смогла выполнить запрос', 'model_error');
      if (attempt.stream) return readModelStream(result,attempt,delta=>record({type:'delta',text:delta}),signal);
      return result.json();
    },signal);
    if (controller.signal.aborted) throw new HttpError(499,'Запрос отменён','cancelled');
    if (payload.stream) { await record({type:'done',result:data});res.end(); }
    else json(res,200,data);
  } catch (e) {
    // После таймаута останавливаем дочерний процесс: он не продолжает загрузку CPU.
    if (acquired && !(e instanceof HttpError)) await stopModel();
    const error=e instanceof HttpError?e:new HttpError(503,'Ошибка или таймаут генерации','model_unavailable');
    if (res.headersSent) {
      if (!res.destroyed && !res.writableEnded) res.end(JSON.stringify({type:'error',status:error.status,error:{message:error.message,code:error.code},usage:error.usage})+'\n');
    } else failure(res,error,req);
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
