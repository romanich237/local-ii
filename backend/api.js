import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { bearer, body, failure, json, HttpError } from './http.js';
import { generate, generateStream } from './generation.js';
import { availableModels, normalizeRequest, formattedResponse, generationRoutes } from './openai.js';
import { streamWriter } from './stream.js';

const modelRoute=/^\/v1\/models\/[a-z0-9][a-z0-9._-]{0,47}$/;
const jobRoute=/^\/v1\/jobs\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const reads=new Set(['/v1/models','/v1/usage']);
const limitError=(message,code='rate_limit_exceeded')=>new HttpError(429,message,code,{'Retry-After':'5'});

export function createApi({cfg,store,queue,infer=generate,inferStream=generateStream}) {
  const jobs=new Map();
  const keyRates=new Map();
  const inFlight=new Map();
  const ttl=10*60*1000;
  const rate=cfg.apiRateLimit??60;
  const perKey=cfg.apiKeyConcurrency??2;
  function purge(now=Date.now()) {
    for (const [id,job] of jobs) if (job.expires && job.expires<=now) jobs.delete(id);
    for (const [id,bucket] of keyRates) if (bucket.until<=now) keyRates.delete(id);
  }
  function throttle(id) {
    const now=Date.now();
    let bucket=keyRates.get(id);
    if (!bucket || bucket.until<=now) {
      if (keyRates.size>=4096) purge(now);
      if (keyRates.size>=4096 && !keyRates.has(id)) throw limitError('Слишком много активных клиентов');
      bucket={count:0,until:now+60000};
      keyRates.set(id,bucket);
    }
    if (bucket.count>=rate) throw new HttpError(429,'Лимит запросов в минуту исчерпан','rate_limit_exceeded',
      {'Retry-After':String(Math.max(1,Math.ceil((bucket.until-now)/1000)))});
    bucket.count++;
  }
  function release(id) {
    const count=(inFlight.get(id)??1)-1;
    if (count<=0) inFlight.delete(id);
    else inFlight.set(id,count);
  }
  const timer=setInterval(purge,60000);
  timer.unref();
  const server=http.createServer({maxHeaderSize:8192,requestTimeout:15000,headersTimeout:10000,
    keepAliveTimeout:5000,connectionsCheckingInterval:1000},async (req,res)=>{
    const controller=new AbortController();
    res.on('close',()=>{if (!res.writableEnded) controller.abort();});
    let writer;
    let reservedSlot;
    try {
      // Не нормализуем путь и не принимаем ключи/параметры из URL.
      const route=req.url;
      if (req.method==='GET' && route==='/health') {
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length'])>0) throw new HttpError(400,'GET не принимает тело запроса');
        return json(res,200,{status:'ok'});
      }
      const key=store.authenticate(bearer(req));
      throttle(key.id);
      if (typeof route!=='string' || route.length>128 || !/^\/[a-zA-Z0-9/._-]+$/.test(route)) {
        throw new HttpError(400,'Некорректный путь запроса','invalid_route');
      }
      const isRead=reads.has(route)||modelRoute.test(route)||jobRoute.test(route);
      const isWrite=generationRoutes.has(route);
      if (!isRead&&!isWrite) throw new HttpError(404,'Метод не найден','not_found');
      const method=isRead?'GET':'POST';
      if (req.method!==method) throw new HttpError(405,'HTTP-метод не поддерживается','method_not_allowed',{Allow:method});
      if (isRead && (req.headers['transfer-encoding'] || Number(req.headers['content-length'])>0)) {
        throw new HttpError(400,'GET не принимает тело запроса');
      }
      if (route==='/v1/models'||modelRoute.test(route)) {
        const models=availableModels(cfg,store);
        if (route==='/v1/models') return json(res,200,{object:'list',data:models});
        const model=models.find(item=>item.id===route.split('/').at(-1));
        if (!model) throw new HttpError(404,'Модель не найдена','model_not_found');
        return json(res,200,model);
      }
      if (route==='/v1/usage') return json(res,200,{...store.usage(key.id),daily_limit:key.daily,period:'UTC'});
      if (jobRoute.test(route)) {
        const id=route.split('/').at(-1);
        const job=jobs.get(id);
        if (!job || job.owner!==key.id || (job.expires && job.expires<=Date.now())) {
          throw new HttpError(404,'Задача не найдена','not_found');
        }
        const {owner,expires,...data}=job;
        return json(res,200,{id,...data});
      }
      if (store.paused()) throw new HttpError(503,'Генерация временно отключена','paused');
      queue.assertSpace();
      const count=inFlight.get(key.id)??0;
      if (count>=perKey) throw limitError('Слишком много одновременных запросов ключа','key_busy');
      inFlight.set(key.id,count+1);
      reservedSlot=key.id;
      const request=normalizeRequest(route,await body(req),cfg,store);
      const {payload}=request;
      if (controller.signal.aborted) throw new HttpError(499,'Запрос отменён','cancelled');
      if (store.paused()) throw new HttpError(503,'Генерация отключена','paused');
      queue.assertSpace();
      const asyncJob=route==='/v1/jobs';
      if (asyncJob) {
        purge();
        if (jobs.size>=100 || [...jobs.values()].filter(job=>job.owner===key.id).length>=20) {
          throw limitError('Слишком много сохранённых задач','jobs_full');
        }
      }
      if (request.stream) writer=streamWriter(res,request,controller.signal);
      const day=store.reserve(key);
      const job=asyncJob?{owner:key.id,status:'queued'}:null;
      const id=asyncJob?randomUUID():null;
      if (job) jobs.set(id,job);
      const signal=asyncJob?undefined:controller.signal;
      const output=writer;
      const promise=queue.add(async ()=>{
        if (job) job.status='running';
        if (store.paused()) throw new HttpError(503,'Генерация отключена','paused');
        // Не удерживаем исходный секрет и повторно проверяем отзыв/перевыпуск.
        store.authenticateDigest(key.digest);
        return output?inferStream(payload,cfg,signal,delta=>output.delta(delta)):infer(payload,cfg,signal);
      },signal);
      const tracked=promise.then(result=>{
        store.finish(key.id,day,result,false);
        if (job) Object.assign(job,{status:'completed',result,expires:Date.now()+ttl});
        return result;
      }).catch(error=>{
        store.finish(key.id,day,error instanceof HttpError && error.usage?{usage:error.usage}:null,true);
        if (job) Object.assign(job,{status:'failed',error:{
          message:error instanceof HttpError?error.message:'Ошибка генерации',
          code:error instanceof HttpError?error.code:'model_error',
        },...(error instanceof HttpError && error.usage?{usage:error.usage}:{}),expires:Date.now()+ttl});
        throw error;
      }).finally(()=>release(key.id));
      reservedSlot=undefined;
      if (asyncJob) { tracked.catch(()=>{}); return json(res,202,{id,status:'queued'}); }
      const result=await tracked;
      if (writer) return await writer.finish(result);
      return json(res,200,formattedResponse(request,result));
    } catch (error) {
      if (writer?.started) await writer.fail(error).catch(()=>res.destroy());
      else failure(res,error,req);
    } finally {
      if (reservedSlot!==undefined) release(reservedSlot);
    }
  });
  server.maxConnections=64;
  server.maxHeadersCount=64;
  server.maxRequestsPerSocket=100;
  server.on('checkContinue',(req,res)=>failure(res,new HttpError(417,'Expect не поддерживается','expectation_failed'),req));
  server.on('checkExpectation',(req,res)=>failure(res,new HttpError(417,'Expect не поддерживается','expectation_failed'),req));
  server.on('close',()=>clearInterval(timer));
  return server;
}
