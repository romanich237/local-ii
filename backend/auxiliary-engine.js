import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, readFile, stat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { mediaPath } from './media-models.js';
import { audioModel, limitedResponse, speechLimit, validateAuxiliary } from './auxiliary.js';
import { HttpError } from './http.js';

async function run(binary,args,signal,input='') {
  signal.throwIfAborted();
  await new Promise((resolve,reject)=>{
    const child=spawn(binary,args,{stdio:['pipe','ignore','ignore'],env:{
      PATH:'/usr/local/bin:/usr/bin:/bin',LANG:'C.UTF-8',OMP_NUM_THREADS:'1',OPENBLAS_NUM_THREADS:'1',MKL_NUM_THREADS:'1',
    }});
    const abort=()=>child.kill('SIGKILL');
    signal.addEventListener('abort',abort,{once:true});
    child.stdin.on('error',()=>{});
    child.once('error',()=>{signal.removeEventListener('abort',abort);reject(new HttpError(503,'Не удалось запустить дополнительный движок','engine_disabled'));});
    child.once('close',code=>{
      signal.removeEventListener('abort',abort);
      if (signal.aborted) reject(new HttpError(499,'Обработка отменена','cancelled'));
      else if(code!==0) reject(new HttpError(503,'Дополнительный движок завершился ошибкой','model_error'));
      else resolve();
    });
    child.stdin.end(input);
    if(signal.aborted) abort();
  });
}

async function smallFile(file,max) {
  const info=await stat(file);
  if(!info.isFile()||info.size>max) throw new HttpError(503,'Результат движка слишком большой','model_error');
  return readFile(file);
}

export async function runAuxiliary(route,input,cfg,signal) {
  const payload=validateAuxiliary(route,input,cfg);
  if (route==='/v1/embeddings') {
    const response=await fetch('http://127.0.0.1:'+cfg.ollamaPort+'/api/embed',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({model:cfg.embeddingModels[payload.model],input:payload.input,truncate:false,keep_alive:0}),signal,redirect:'error',
    });
    if(!response.ok) {await response.body?.cancel();throw new HttpError(response.status===404?400:503,'Модель эмбеддингов недоступна в локальной Ollama','model_unavailable');}
    const data=JSON.parse((await limitedResponse(response,2*1024*1024)).toString('utf8'));
    const vectors=data.embeddings;
    if (!Array.isArray(vectors)||vectors.length!==payload.input.length||
      vectors.some(v=>!Array.isArray(v)||!v.length||v.length>4096||v.some(x=>typeof x!=='number'||!Number.isFinite(x)))) {
      throw new HttpError(503,'Некорректный ответ Ollama','model_error');
    }
    const tokens=Number.isSafeInteger(data.prompt_eval_count)&&data.prompt_eval_count>=0?data.prompt_eval_count:0;
    return {object:'list',model:payload.model,data:vectors.map((embedding,index)=>({object:'embedding',index,embedding})),
      usage:{prompt_tokens:tokens,total_tokens:tokens}};
  }
  const directory=await mkdtemp(path.join(tmpdir(),'cyxapuk-media-'));
  try {
    if(route==='/v1/audio/transcriptions') {
      const model=audioModel(cfg,payload.model,'stt');
      const weights=path.join(mediaPath(cfg,model),model.files.find(file=>file.path.endsWith('.bin')).path);
      const inputFile=path.join(directory,'input.wav');
      const output=path.join(directory,'transcript');
      await writeFile(inputFile,Buffer.from(payload.audio,'base64'),{mode:0o600});
      await run(cfg.whisperBin,['-m',weights,'-f',inputFile,'-l',payload.language,'-t','1','-ng','-np','-otxt','-of',output],signal);
      const transcript=(await smallFile(output+'.txt',65536)).toString('utf8').trim();
      return {text:transcript};
    }
    const model=audioModel(cfg,payload.model,'voice');
    const weights=path.join(mediaPath(cfg,model),model.files.find(file=>file.path.endsWith('.onnx')).path);
    const output=path.join(directory,'speech.wav');
    await run(cfg.piperBin,['--model',weights,'--config',weights+'.json','--output_file',output],signal,payload.input+'\n');
    const audio=await smallFile(output,speechLimit);
    if (audio.length<44||audio.toString('ascii',0,4)!=='RIFF'||audio.toString('ascii',8,12)!=='WAVE') throw new HttpError(503,'Синтезатор не создал WAV','model_error');
    return {audio:audio.toString('base64')};
  } finally {await rm(directory,{recursive:true,force:true});}
}
