import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { bearer, body, failure, json, HttpError } from './http.js';
import { generate, generateStream } from './generation.js';
import { availableModels, normalizeRequest, formattedResponse, generationRoutes } from './openai.js';
import { streamWriter } from './stream.js';
import { version } from './config.js';
import { activeModel } from './models.js';
export function createApi({cfg, store, queue, infer=generate,inferStream=generateStream}) {
  const jobs = new Map();
  const ttl = 10 * 60 * 1000;
  function purge() {
    for (const [id, job] of jobs) if (job.expires && job.expires < Date.now()) jobs.delete(id);
  }
  const timer = setInterval(purge,60000);
  timer.unref();
  const server = http.createServer(async (req,res) => {
    const controller = new AbortController();
    res.on('close', () => { if (!res.writableEnded) controller.abort(); });
    let writer;
    try {
      const route = new URL(req.url,'http://localhost').pathname;
      if (req.method === 'GET' && route === '/health') return json(res,200,{status:'ok',version,model:activeModel(cfg,store).id});
      const key = store.authenticate(bearer(req));
      if (req.method==='GET' && (route==='/v1/models' || /^\/v1\/models\/[^/]+$/.test(route))) {
        const models=availableModels(cfg,store);
        if (route==='/v1/models') return json(res,200,{object:'list',data:models});
        const model=models.find(item=>item.id===route.split('/').at(-1));
        if (!model) throw new HttpError(404,'Модель не найдена','model_not_found');
        return json(res,200,model);
      }
      if (req.method === 'GET' && route === '/v1/usage') return json(res,200,{...store.usage(key.id),daily_limit:key.daily,period:'UTC'});
      if (req.method === 'GET' && /^\/v1\/jobs\/[a-f0-9-]+$/.test(route)) {
        purge();
        const id = route.split('/').at(-1);
        const job = jobs.get(id);
        if (!job || job.owner !== key.id) throw new HttpError(404,'Задача не найдена');
        const {owner,expires,...data} = job;
        return json(res,200,{id,...data});
      }
      const asyncJob = route === '/v1/jobs';
      if (req.method !== 'POST' || !generationRoutes.has(route)) throw new HttpError(404,'Метод не найден');
      if (store.paused()) throw new HttpError(503,'Генерация временно отключена','paused');
      const request=normalizeRequest(route,await body(req),cfg,store);
      const {payload}=request;
      if (request.stream) writer=streamWriter(res,request,controller.signal);
      queue.assertSpace();
      purge();
      if (asyncJob && jobs.size >= 100) throw new HttpError(429,'Слишком много сохранённых задач','jobs_full');
      const day = store.reserve(key);
      const job = asyncJob ? {owner:key.id,status:'queued'} : null;
      const id = asyncJob ? randomUUID() : null;
      if (job) jobs.set(id,job);
      const promise = queue.add(async () => {
        if (job) job.status = 'running';
        if (store.paused()) throw new HttpError(503,'Генерация отключена','paused');
        if (!asyncJob && controller.signal.aborted) throw new HttpError(499,'Запрос отменён','cancelled');
        // Повторно проверяем факт отзыва ключа перед запуском.
        store.authenticate(bearer(req));
        return writer?inferStream(payload,cfg,controller.signal,delta=>writer.delta(delta)):infer(payload,cfg,asyncJob ? undefined : controller.signal);
      },asyncJob?undefined:controller.signal);
      const tracked = promise.then(result => {
        store.finish(key.id,day,result,false);
        if (job) Object.assign(job,{status:'completed',result,expires:Date.now()+ttl});
        return result;
      }, error => {
        store.finish(key.id,day,error.usage ? {usage:error.usage} : null,true);
        if (job) Object.assign(job,{status:'failed',error:{message:error instanceof HttpError ? error.message : 'Ошибка генерации',code:error.code || 'model_error'},...(error.usage ? {usage:error.usage} : {}),expires:Date.now()+ttl});
        throw error;
      });
      if (asyncJob) { tracked.catch(()=>{}); return json(res,202,{id,status:'queued'}); }
      const result=await tracked;
      if (writer) return await writer.finish(result);
      return json(res,200,formattedResponse(request,result));
    } catch (error) {
      if (writer?.started) await writer.fail(error).catch(()=>res.destroy());
      else failure(res,error);
    }
  });
  server.requestTimeout=15000;
  server.headersTimeout=10000;
  server.on('close',()=>clearInterval(timer));
  return server;
}
