import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../backend/database.js';
import { Queue } from '../backend/queue.js';
import { validate } from '../backend/generation.js';
import { createApi } from '../backend/api.js';
import { config } from '../backend/config.js';

const cfg = config({ENGINE_SECRET:'a'.repeat(64)});
const sample = {model:'gemma-3-270m',messages:[{role:'user',content:'Скажи привет'}],max_tokens:20};
test('API-ключи хешируются, лимит и отзыв действуют',()=>{
  const store=new Store(':memory:');
  const key=store.create('test','123',1);
  assert.equal(store.authenticate(key.token).id,key.id);
  const row=store.db.prepare('SELECT digest FROM keys').get();
  assert.notEqual(row.digest,key.token);
  store.reserve(store.authenticate(key.token));
  assert.throws(()=>store.reserve(store.authenticate(key.token)),/лимит/);
  assert.equal(store.revoke(key.id,'other'),false);
  assert.equal(store.revoke(key.id,'123'),true);
  assert.throws(()=>store.authenticate(key.token),/Недействительный/);
  store.close();
});
test('ограничения формата запроса и системная инструкция',()=>{
  assert.throws(()=>validate({...sample,stream:true},cfg),/Потоковая/);
  assert.throws(()=>validate({...sample,max_tokens:999},cfg),/max_tokens/);
  assert.throws(()=>validate({...sample,messages:[{role:'assistant',content:'text'}]},cfg),/чередоваться/);
  assert.throws(()=>validate({...sample,tools:[]},cfg),/не поддерживается/);
  assert.match(validate({...sample,messages:[{role:'system',content:'Кратко'},...sample.messages]},cfg).messages[0].content,/Кратко/);
});
test('очередь обрабатывает задачи последовательно и ограничивает размер',async()=>{
  const q=new Queue(2);
  let release;
  const order=[];
  const a=q.add(async()=>{order.push(1);await new Promise(r=>release=r);order.push(2);});
  const b=q.add(async()=>{order.push(3);});
  assert.throws(()=>q.add(async()=>{}),/Очередь заполнена/);
  release();
  await Promise.all([a,b]);
  assert.deepEqual(order,[1,2,3]);
});
test('HTTP API: авторизация, генерация, статистика, фоновые задачи, изоляция и пауза',async()=>{
  const store=new Store(':memory:');
  const key=store.create('one','1',3);
  const other=store.create('two','2',5);
  const queue=new Queue(2);
  const fake={choices:[{message:{content:'Привет'}}],usage:{prompt_tokens:8,completion_tokens:2}};
  const server=createApi({cfg,store,queue,infer:async()=>fake});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const base='http://127.0.0.1:'+server.address().port;
  const call=(route,token,method='GET',data)=>fetch(base+route,{method,headers:{...(token?{Authorization:'Bearer '+token}:{}),...(data?{'Content-Type':'application/json'}:{})},...(data?{body:JSON.stringify(data)}:{})});
  try{
    assert.equal((await call('/v1/models')).status,401);
    assert.equal((await call('/health')).status,200);
    assert.equal((await call('/v1/models',key.token)).status,200);
    const response=await call('/v1/chat/completions',key.token,'POST',sample);
    assert.equal(response.status,200);
    assert.equal((await response.json()).choices[0].message.content,'Привет');
    const job=await call('/v1/jobs',key.token,'POST',sample);
    assert.equal(job.status,202);
    const {id}=await job.json();
    assert.equal((await call('/v1/jobs/'+id,other.token)).status,404);
    const status=await (await call('/v1/jobs/'+id,key.token)).json();
    assert.equal(status.status,'completed');
    const usage=await (await call('/v1/usage',key.token)).json();
    assert.equal(usage.requests,2);
    assert.equal(usage.prompt_tokens,16);
    store.pause(true);
    assert.equal((await call('/v1/chat/completions',key.token,'POST',sample)).status,503);
  }finally{await new Promise(r=>server.close(r));store.close();}
});

test('Документация бота: все разделы доступны и используют текущий адрес API',async()=>{
  const { readDocumentation } = await import('../backend/telegram.js');
  const url = 'https://test.example.org:8443';
  for (const section of ['api','curl','node','python','php']) {
    const content = await readDocumentation(section,url);
    assert.ok(content.includes(url + '/v1'));
    assert.ok(!content.includes('https://ai.example.com'));
    assert.ok(!content.includes('```'));
  }
  await assert.rejects(readDocumentation('unknown',url),/Неизвестный/);
});
