import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../backend/config.js';
import { Store } from '../backend/database.js';
import { Queue } from '../backend/queue.js';
import { createApi } from '../backend/api.js';
import { verifyIntegrity } from '../backend/integrity.js';
import { modelPath, defaultModel } from '../backend/models.js';
import { mediaById, mediaPath } from '../backend/media-models.js';
import { parseOllamaSearch, ollamaSearchUrl } from '../backend/ollama-search.js';
import { checkWave } from '../backend/auxiliary.js';
import { runAuxiliary } from '../backend/auxiliary-engine.js';

const dir=await mkdtemp(path.join(tmpdir(),'cyxapuk-extra-check-'));
const realFetch=globalThis.fetch;
const whisper=mediaById('whisper-tiny-q5_1');
const piper=mediaById('piper-irina');
const cfg=config({ENGINE_SECRET:'0'.repeat(64),DB_PATH:path.join(dir,'state.sqlite'),
  WHISPER_BIN:path.join(dir,'whisper'),PIPER_BIN:path.join(dir,'piper'),
  OLLAMA_EMBED_MODELS:'embed-test=nomic-embed-text:latest',
  JOB_WEBHOOK_URL:'https://example.test/notify',JOB_WEBHOOK_SECRET:'a'.repeat(32)});
const store=new Store(cfg.dbPath,cfg.secret);
const key=store.create('one','1',100);
const queue=new Queue(4);
const wave=Buffer.alloc(108);
wave.write('RIFF',0);wave.writeUInt32LE(wave.length-8,4);wave.write('WAVEfmt ',8);
wave.writeUInt32LE(16,16);wave.writeUInt16LE(1,20);wave.writeUInt16LE(1,22);wave.writeUInt32LE(16000,24);wave.writeUInt32LE(32000,28);wave.writeUInt16LE(2,32);wave.writeUInt16LE(16,34);wave.write('data',36);wave.writeUInt32LE(64,40);
const webhook=[];
const embedding={embeddings:[[0.1,0.2]],prompt_eval_count:3};
const result={choices:[{message:{content:'ok'},finish_reason:'stop'}],usage:{prompt_tokens:2,completion_tokens:1,total_tokens:3}};
const server=createApi({cfg,store,queue,infer:async()=>result,
  inferAuxiliary:(route,payload,_,signal)=>runAuxiliary(route,payload,cfg,signal)});
try {
  assert.equal(checkWave(wave),32);
  assert.throws(()=>checkWave(Buffer.alloc(100)),{status:400});
  const html='<li><a href="/library/example" class="group grid"><h2>Example</h2></a></li><li><a href="/author/model" class="group grid"><h2>Community</h2></a></li><a href="https://evil.example/x" class="group grid"><h2>bad</h2></a><div data-has-more="true"></div>';
  assert.deepEqual(parseOllamaSearch(html).models.map(m=>m.name),['example','author/model']);
  assert(parseOllamaSearch(html).hasMore);
  assert.equal(new URL(ollamaSearchUrl('qwen & test',2)).searchParams.get('q'),'qwen & test');
  assert.throws(()=>parseOllamaSearch('<html>error</html>'));
  await mkdir(path.dirname(cfg.modelPath),{recursive:true});
  const sample={id:'integrity-test',file:'integrity.gguf',bytes:3,sha256:createHash('sha256').update('abc').digest('hex')};
  await writeFile(modelPath(cfg,sample),'abc');
  assert((await verifyIntegrity(cfg,sample)).ok);
  await writeFile(modelPath(cfg,sample),'xyz');
  assert.equal((await verifyIntegrity(cfg,sample)).ok,false);
  const fd=await open(cfg.modelPath,'w');await fd.truncate(defaultModel.bytes);await fd.close();
  for (const model of [whisper,piper]) {
    for(const file of model.files) {
      const target=path.join(mediaPath(cfg,model),file.path);
      await mkdir(path.dirname(target),{recursive:true});
      const handle=await open(target,'w');await handle.truncate(file.bytes);await handle.close();
    }
  }
  // Имитация CLI: проверяем аргументы/формат файлов и реальные границы HTTP,
  // не загружая модели и не запускаем тяжёлые движки во время CI.
  await writeFile(cfg.whisperBin,'#!'+process.execPath+'\nconst fs=require("fs");const a=process.argv;fs.writeFileSync(a[a.indexOf("-of")+1]+".txt","Тест");\n',{mode:0o700});
  await writeFile(cfg.piperBin,'#!'+process.execPath+'\nconst fs=require("fs");const a=process.argv;fs.writeFileSync(a[a.indexOf("--output_file")+1],Buffer.from("'+wave.toString('base64')+'","base64"));\n',{mode:0o700});
  globalThis.fetch=async (url,options)=>{
    if (url===cfg.webhookUrl) {webhook.push(options);return new Response(null,{status:204});}
    if (url==='http://127.0.0.1:'+cfg.ollamaPort+'/api/embed') {
      assert.equal(JSON.parse(options.body).keep_alive,0);
      return new Response(JSON.stringify(embedding));
    }
    return realFetch(url,options);
  };
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  const base='http://127.0.0.1:'+server.address().port;
  const request=(route,body,token=key.token)=>{
    const form=body instanceof FormData;
    return fetch(base+route,{method:body===undefined?'GET':'POST',
      headers:{Authorization:'Bearer '+token,...(!form&&body!==undefined?{'Content-Type':'application/json'}:{})},
      ...(body===undefined?{}:{body:form?body:JSON.stringify(body)})});
  };
  const embeddings=await request('/v1/embeddings',{model:'embed-test',input:'data'});
  assert.equal(embeddings.status,200);assert.deepEqual((await embeddings.json()).data[0].embedding,[0.1,0.2]);
  const form=new FormData();form.append('model',whisper.id);form.append('file',new Blob([wave],{type:'audio/wav'}),'audio.wav');
  const transcribed=await request('/v1/audio/transcriptions',form);
  assert.equal(transcribed.status,200);assert.equal((await transcribed.json()).text,'Тест');
  const invalid=new FormData();invalid.append('model',whisper.id);invalid.append('file',new Blob(['not wav']),'audio.wav');
  assert.equal((await request('/v1/audio/transcriptions',invalid)).status,400);
  const spoken=await request('/v1/audio/speech',{model:piper.id,voice:piper.id,input:'Привет',response_format:'wav'});
  assert.equal(spoken.status,200);assert.deepEqual(Buffer.from(await spoken.arrayBuffer()),wave);
  assert(store.modelAccess(key.id,'1',['embed-test']));
  const visible=(await (await request('/v1/models')).json()).data;
  assert.deepEqual(visible.map(m=>m.id),['embed-test']);
  const chat={model:'local-ai',messages:[{role:'user',content:'test'}]};
  assert.equal((await request('/v1/chat/completions',chat)).status,403);
  assert.equal((await request('/v1/audio/speech',{model:piper.id,input:'Привет'})).status,403);
  assert(store.modelAccess(key.id,'1',null));
  const job=await request('/v1/jobs',{...chat,webhook:true});assert.equal(job.status,202);
  const id=(await job.json()).id;
  for(let i=0;i<100&&!webhook.length;i++) await sleep(10);
  assert.equal(webhook.length,1);
  const sent=webhook[0];
  const signature=createHmac('sha256',cfg.webhookSecret).update(sent.headers['X-Webhook-Timestamp']+'.'+sent.body).digest('hex');
  assert.equal(sent.headers['X-Webhook-Signature'],'sha256='+signature);
  assert.deepEqual(JSON.parse(sent.body),{event:'job.completed',id,status:'completed'});
  assert.equal((await (await request('/v1/jobs/'+id)).json()).webhook,'delivered');
  assert.equal((await request('/v1/jobs',{...chat,webhook:'https://evil.example'})).status,400);
  console.log('Расширение API: WAV, Whisper/Piper CLI, эмбеддинги, ACL, подпись webhook, целостность и поиск — OK');
} finally {
  globalThis.fetch=realFetch;
  server.closeAllConnections();
  await new Promise(resolve=>server.close(resolve));
  store.close();await rm(dir,{recursive:true,force:true});
}
