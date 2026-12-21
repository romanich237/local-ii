import { mediaCatalog, mediaById, mediaInstalled } from './media-models.js';
import { body, rawBody, HttpError } from './http.js';

export const auxiliaryRoutes=new Set(['/v1/audio/transcriptions','/v1/audio/speech','/v1/embeddings']);
export const audioLimit=2000000;
export const speechLimit=4000000;
const invalid=message=>{throw new HttpError(400,message);};
const disabled=()=>{throw new HttpError(503,'Дополнительный движок не настроен','engine_disabled');};
const unknown=()=>{throw new HttpError(400,'Модель не установлена или недоступна','model_not_found');};
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(value,key)=>Object.hasOwn(value||{},key);
export function auxiliaryModels(cfg) {
  const audio=mediaCatalog.filter(model=>(
    model.category==='stt'&&cfg.whisperBin||model.category==='voice'&&cfg.piperBin
  )&&mediaInstalled(cfg,model)).map(model=>({id:model.id,object:'model',created:0,owned_by:'local',capability:model.category==='stt'?'transcription':'speech'}));
  const embedding=Object.keys(cfg.embeddingModels||{}).map(id=>({id,object:'model',created:0,owned_by:'ollama',capability:'embedding'}));
  return [...audio,...embedding];
}
export function audioModel(cfg,id,category) {
  if (category==='stt'?!cfg.whisperBin:!cfg.piperBin) disabled();
  const model=mediaById(id);
  if (!model||model.category!==category||!mediaInstalled(cfg,model)) unknown();
  return model;
}
export function checkWave(data) {
  if (!Buffer.isBuffer(data)||data.length<44||data.length>audioLimit||data.toString('ascii',0,4)!=='RIFF'||data.toString('ascii',8,12)!=='WAVE'||data.readUInt32LE(4)!==data.length-8) invalid('Требуется WAV PCM 16 бит, 16 кГц, моно, до 60 секунд');
  let format=false;
  let samples=0;
  let offset=12;
  while (offset+8<=data.length) {
    const id=data.toString('ascii',offset,offset+4);
    const length=data.readUInt32LE(offset+4);
    const start=offset+8;
    if (length>data.length-start) invalid('Некорректный WAV');
    if (id==='fmt ') {
      if (format||length!==16||data.readUInt16LE(start)!==1||data.readUInt16LE(start+2)!==1||
          data.readUInt32LE(start+4)!==16000||data.readUInt32LE(start+8)!==32000||
          data.readUInt16LE(start+12)!==2||data.readUInt16LE(start+14)!==16) invalid('Требуется WAV PCM 16 бит, 16 кГц, моно');
      format=true;
    }
    if (id==='data') {
      if (samples||length%2||length>1920000) invalid('Длительность WAV должна быть не более 60 секунд');
      samples=length/2;
    }
    offset=start+length+(length%2);
  }
  if (!format||!samples||offset!==data.length) invalid('Некорректный WAV');
  return samples;
}
function allowed(input,fields) {
  if (!isObject(input)||Object.keys(input).some(key=>!fields.includes(key))) invalid('Некорректные поля запроса');
}
export function validateAuxiliary(route,input,cfg) {
  if (route==='/v1/audio/transcriptions') {
    allowed(input,['model','language','audio','response_format']);
    audioModel(cfg,input.model,'stt');
    const language=input.language??'auto';
    if (typeof language!=='string'||!/^(auto|[a-z]{2,3})$/.test(language)) invalid('Некорректный язык');
    if (!['json','text',undefined].includes(input.response_format)) invalid('Поддерживается JSON или text');
    if (typeof input.audio!=='string'||input.audio.length>Math.ceil(audioLimit/3)*4||!/^[A-Za-z0-9+/]+={0,2}$/.test(input.audio)) invalid('Некорректное аудио');
    const data=Buffer.from(input.audio,'base64');
    checkWave(data);
    return {model:input.model,language,audio:input.audio,response_format:input.response_format??'json'};
  }
  if (route==='/v1/audio/speech') {
    allowed(input,['model','input','voice','response_format','speed']);
    audioModel(cfg,input.model,'voice');
    if (typeof input.input!=='string'||!input.input.trim()||input.input.length>1000) invalid('Текст должен содержать 1–1000 символов');
    if (input.voice!==undefined&&input.voice!==input.model) invalid('voice должен совпадать с ID голоса Piper');
    if (input.response_format!==undefined&&input.response_format!=='wav'||input.speed!==undefined&&input.speed!==1) invalid('Поддерживается только WAV, speed=1');
    return {model:input.model,input:input.input.trim()};
  }
  if (route==='/v1/embeddings') {
    allowed(input,['model','input','encoding_format','user']);
    if (!Object.keys(cfg.embeddingModels||{}).length) disabled();
    if (typeof input.model!=='string'||!own(cfg.embeddingModels,input.model)) unknown();
    const texts=typeof input.input==='string'?[input.input]:input.input;
    if (!Array.isArray(texts)||!texts.length||texts.length>8||texts.some(t=>typeof t!=='string'||!t.trim())||
      texts.reduce((n,t)=>n+t.length,0)>12000) invalid('Укажите 1–8 строк, всего до 12000 символов');
    if (input.encoding_format!==undefined&&input.encoding_format!=='float') invalid('Поддерживается encoding_format: float');
    return {model:input.model,input:texts};
  }
  invalid('Неизвестный маршрут');
}
export async function auxiliaryRequest(route,req,cfg) {
  if (route!=='/v1/audio/transcriptions') return validateAuxiliary(route,await body(req),cfg);
  if (!cfg.whisperBin) disabled();
  const type=req.headers['content-type']||'';
  if (!/^multipart\/form-data\s*;/i.test(type)) throw new HttpError(415,'Требуется multipart/form-data','unsupported_media_type');
  const bytes=await rawBody(req,audioLimit+16384,10000);
  let form;
  try {form=await new Response(bytes,{headers:{'Content-Type':type}}).formData();}
  catch {invalid('Некорректный multipart');}
  const keys=[...form.keys()];
  if (keys.length>4||new Set(keys).size!==keys.length||keys.some(k=>!['model','file','language','response_format'].includes(k))) invalid('Некорректные поля multipart');
  const file=form.get('file');
  if (!(file instanceof Blob)||file.size>audioLimit) invalid('Укажите WAV-файл до 2 МБ');
  const data=Buffer.from(await file.arrayBuffer());
  checkWave(data);
  return validateAuxiliary(route,{
    model:form.get('model'),audio:data.toString('base64'),
    language:form.get('language')??undefined,response_format:form.get('response_format')??undefined,
  },cfg);
}
export async function limitedResponse(response,max) {
  let size=0;
  const chunks=[];
  if (!response.body) throw new Error('Пустой ответ');
  for await (const chunk of response.body) {
    size+=chunk.length;
    if(size>max) throw new Error('Ответ слишком большой');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
export async function callAuxiliary(route,payload,cfg,signal) {
  try {
    const response=await fetch('http://127.0.0.1:'+cfg.enginePort+'/auxiliary'+route.slice(3),{
      method:'POST',headers:{Authorization:'Bearer '+cfg.secret,'Content-Type':'application/json'},
      body:JSON.stringify(payload),signal:AbortSignal.any([signal,AbortSignal.timeout(cfg.timeout+15000)]),
    });
    const data=JSON.parse((await limitedResponse(response,6*1024*1024)).toString('utf8'));
    if (!response.ok) throw new HttpError(response.status,data.error?.message||'Ошибка движка',data.error?.code||'model_error');
    return data;
  } catch(error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(signal?.aborted?499:503,'Дополнительный движок недоступен','model_unavailable');
  }
}
