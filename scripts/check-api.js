import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdtemp, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Store } from '../backend/database.js';
import { Queue } from '../backend/queue.js';
import { createApi } from '../backend/api.js';
import { config } from '../backend/config.js';
import { activeModel, defaultModel, modelCatalog, modelPath } from '../backend/models.js';
import { deleteModels, storedModel } from '../backend/model-storage.js';
import { mediaCatalog, mediaPath } from '../backend/media-models.js';

const dir=await mkdtemp(path.join(tmpdir(),'cyxapuk-ai-check-'));
const cfg=config({ENGINE_SECRET:'0'.repeat(64),DB_PATH:path.join(dir,'state.sqlite'),API_RATE_LIMIT:'60'});
const store=new Store(cfg.dbPath,cfg.secret);
const queue=new Queue(4);
const key=store.create('one','1',100);
const second=store.create('two','2',100);
const legacy='cyx_'+'a'.repeat(64);
store.db.prepare('INSERT INTO keys(label,digest,prefix,owner,daily,created) VALUES(?,?,?,?,?,?)')
  .run('legacy',createHash('sha256').update(legacy).digest('hex'),legacy.slice(0,12),'1',100,new Date().toISOString());
assert.match(key.token,/^sk-[a-f0-9]{64}$/);
assert.equal(store.secret(key.id,'1'),key.token);
assert.equal(store.secret(key.id,'2'),null);
assert(store.authenticate(legacy));
const rotated=store.rotate(key.id,'1');
assert.match(rotated,/^sk-/);
assert.throws(()=>store.authenticate(key.token),{status:401});
assert.equal(store.rotate(key.id,'2'),null);
const usageKey=store.authenticate(rotated);
const day=store.reserve(usageKey);
store.finish(usageKey.id,day,{usage:{prompt_tokens:2,completion_tokens:3}},false);
assert.equal(store.usage(key.id).requests,1);

let gate;
let calls=0;
const result={id:'chatcmpl-test',choices:[{message:{content:'ok'},finish_reason:'stop'}],
  usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}};
const server=createApi({cfg,store,queue,infer:async()=>{calls++;if (gate) await gate;return result;}});
try {
  await mkdir(path.dirname(cfg.modelPath),{recursive:true});
  // Разрежённый временный файл: проверка наличия без скачивания настоящей модели.
  async function fakeModel(model) {
    const fd=await open(modelPath(cfg,model),'w');await fd.truncate(model.bytes);await fd.close();
  }
  await fakeModel(defaultModel);
  const payload={model:'local-ai',messages:[{role:'user',content:'test'}]};
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const get=(route,token=rotated,init={})=>fetch(base+route,{...init,headers:{...(token?{Authorization:'Bearer '+token}:{}),...init.headers}});
  const post=(route,data=payload,token=rotated)=>get(route,token,{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data),
  });
  assert.deepEqual(await (await get('/health','')).json(),{status:'ok'});
  assert.equal((await get('/v1/models','')).status,401);
  assert.equal((await get('/v1/models',key.token)).status,401);
  const duplicate=await new Promise((resolve,reject)=>{
    const req=http.request(base+'/v1/models',{headers:{Authorization:['Bearer '+rotated,'Bearer '+second.token]}},res=>{res.resume();resolve(res.statusCode);});
    req.on('error',reject);req.end();
  });
  assert.equal(duplicate,401);

  assert.equal((await get('/v1/models',legacy)).status,200);
  assert.equal((await get('/v1/models?key=bad')).status,400);
  const method=await get('/v1/models',rotated,{method:'POST'});
  assert.equal(method.status,405);
  assert.equal(method.headers.get('allow'),'GET');
  assert.equal((await get('/v1/not-found')).status,404);
  assert.equal((await get('/v1/chat/completions',rotated,{method:'POST',body:'abc'})).status,415);
  assert.equal((await get('/v1/chat/completions',rotated,{method:'POST',headers:{'Content-Type':'application/json'},body:'x'.repeat(33000)})).status,413);
  assert.equal((await get('/v1/chat/completions',rotated,{method:'POST',headers:{'Content-Type':'application/json'},body:'{' })).status,400);
  const chunked=await fetch(base+'/v1/chat/completions',{method:'POST',headers:{Authorization:'Bearer '+rotated,'Content-Type':'application/json'},
    body:new ReadableStream({start(controller){controller.enqueue(new Uint8Array(33000));controller.close();}}),duplex:'half'});
  assert.equal(chunked.status,413);
  assert.equal((await post('/v1/chat/completions')).status,200);
  const job=await post('/v1/jobs');
  assert.equal(job.status,202);
  const id=(await job.json()).id;
  assert.equal((await get('/v1/jobs/'+id,second.token)).status,404);
  assert.equal((await get('/v1/jobs/'+id)).status,200);
  assert.equal((await get('/v1/usage')).status,200);
  // Ограничение запросов одного ключа (не зависит от общего адреса прокси).
  const limited=store.create('rate','1',100);
  for (let i=0;i<60;i++) assert.equal((await get('/v1/usage',limited.token)).status,200);
  const rate=await get('/v1/usage',limited.token);
  assert.equal(rate.status,429);assert(rate.headers.has('retry-after'));
  assert.equal((await get('/v1/usage',second.token)).status,200);
  // Перевыпуск ключа отменяет ещё не начавшиеся задачи и не сбрасывает лимиты.
  const owner=store.create('concurrency','1',100);
  let unblock;
  gate=new Promise(resolve=>{unblock=resolve;});
  const first=await (await post('/v1/jobs',payload,owner.token)).json();
  const waiting=await (await post('/v1/jobs',payload,owner.token)).json();
  assert(first.id && waiting.id);
  const denied=await post('/v1/jobs',payload,owner.token);
  assert.equal(denied.status,429);
  assert.equal((await denied.json()).error.code,'key_busy');
  const newKey=store.rotate(owner.id,'1');
  unblock();gate=undefined;
  for (let i=0;queue.size && i<100;i++) await sleep(10);
  assert.equal(queue.size,0);
  assert.equal((await (await get('/v1/jobs/'+waiting.id,newKey)).json()).status,'failed');
  assert.equal((await get('/v1/jobs/'+first.id,owner.token)).status,401);
  assert.equal(store.usage(owner.id).requests,2);
  const blocker=new Queue(4);
  let done;
  const running=blocker.add(()=>new Promise(resolve=>{done=resolve;}));
  const controller=new AbortController();
  const pending=blocker.add(()=>assert.fail('cancelled task executed'),controller.signal);
  controller.abort();
  await assert.rejects(pending,{status:499});
  assert.equal(blocker.size,1);
  assert.throws(()=>blocker.beginMaintenance(),{status:409});
  done();await running;
  blocker.beginMaintenance();assert.throws(()=>blocker.assertSpace(),{status:503});blocker.endMaintenance();

  const another=modelCatalog[1];
  await fakeModel(another);
  const media=mediaCatalog[0];
  await mkdir(mediaPath(cfg,media),{recursive:true});
  await writeFile(path.join(mediaPath(cfg,media),'partial'),'test');
  assert(await storedModel(cfg,media));
  store.setActiveModelId(defaultModel.id);
  let unloaded=0;
  const deletion={cfg,store,queue,downloadActive:()=>false,unload:async()=>{unloaded++;assert.equal(queue.maintenance,true);}};
  await deleteModels({...deletion,model:defaultModel});
  assert.equal(await storedModel(cfg,defaultModel),false);
  assert.equal(activeModel(cfg,store).id,another.id);
  await deleteModels(deletion);
  assert.equal(await storedModel(cfg,another),false);
  assert.equal(await storedModel(cfg,media),false);
  assert.equal(activeModel(cfg,store),null);
  assert.equal(unloaded,2);
  assert.deepEqual((await (await get('/v1/models')).json()).data,[]);
  assert.equal((await post('/v1/chat/completions')).status,400);
  assert.equal(store.authenticate(rotated).id,key.id);
  assert.equal(queue.maintenance,false);
  assert(calls>=2);
  console.log('API: авторизация, лимиты, очереди, изоляция задач, удаление моделей — OK');
} finally {
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  store.close();
  await rm(dir,{recursive:true,force:true});
}
