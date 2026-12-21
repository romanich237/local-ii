import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { HttpError } from './http.js';
import { validate } from './generation.js';
import { activeModel, modelCatalog, modelPath } from './models.js';

const invalid = message => { throw new HttpError(400,message); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = prefix => prefix + randomUUID().replaceAll('-','');
export const generationRoutes = new Set(['/v1/chat/completions','/v1/completions','/v1/responses','/v1/jobs']);
export function availableModels(cfg,store) {
  const models=[];
  for (const model of modelCatalog) {
    // Один stat на модель, без повторного обхода каталога для local-ai.
    try {
      const file=statSync(modelPath(cfg,model),{throwIfNoEntry:false});
      if (file?.isFile() && file.size===model.bytes) models.push({
        id:model.id,object:'model',owned_by:model.owner,created:Math.floor(file.mtimeMs/1000),
      });
    } catch {}
  }
  const current=models.find(model=>model.id===store.activeModelId()) || models[0];
  return current?[{...current,id:'local-ai',owned_by:'local',active_model:current.id},...models]:models;
}
function text(value) {
  if (typeof value==='string') return value;
  if (!Array.isArray(value) || !value.length) invalid('Поддерживается только текст');
  return value.map(part=>{
    if (!object(part) || !['text','input_text','output_text'].includes(part.type) || typeof part.text!=='string') invalid('Поддерживается только текст');
    return part.text;
  }).join('\n');
}
function messages(items,instructions) {
  if (!Array.isArray(items) || items.length>20) invalid('Некорректные сообщения');
  const result=[];
  const system=[];
  if (instructions!==undefined && instructions!==null) {
    if (typeof instructions!=='string') invalid('Некорректные instructions');
    if (instructions.trim()) system.push(instructions);
  }
  for (const item of items) {
    if (!object(item) || !['system','developer','user','assistant'].includes(item.role) ||
        (item.type!==undefined && item.type!=='message') || item.tool_calls || item.function_call) invalid('Поддерживаются только текстовые сообщения');
    const content=text(item.content);
    if (!content.trim()) invalid('Пустое сообщение');
    if (['system','developer'].includes(item.role)) {
      if (result.length) invalid('Инструкции должны идти перед диалогом');
      system.push(content);
    } else if (result.at(-1)?.role===item.role) {
      result.at(-1).content+='\n\n'+content;
    } else result.push({role:item.role,content});
  }
  return system.length?[{role:'system',content:system.join('\n\n')},...result]:result;
}
export function normalizeRequest(route,input,cfg,store) {
  if (!object(input)) invalid('Требуется объект JSON');
  const kind=route==='/v1/responses'?'response':route==='/v1/completions'?'completion':'chat';
  const common=['model','temperature','top_p','stream','frequency_penalty','presence_penalty','seed','stop','user'];
  const options=kind==='response'?['input','instructions','max_output_tokens','store','text','tools','tool_choice']:
    kind==='completion'?['prompt','max_tokens','n','stream_options','echo','best_of','logprobs']:
    ['messages','max_tokens','max_completion_tokens','stream_options','n','store','response_format','tools','tool_choice','logprobs'];
  for (const key of Object.keys(input)) if (![...common,...options].includes(key)) invalid('Параметр не поддерживается: '+key);
  if (input.n!==undefined && input.n!==1 || input.best_of!==undefined && input.best_of!==1 ||
      input.echo!==undefined && input.echo!==false || input.logprobs!==undefined && input.logprobs!==null && input.logprobs!==false) invalid('Доступен только один текстовый ответ без logprobs и echo');
  if (input.store!==undefined && input.store!==false) invalid('Хранение ответов не поддерживается. Используйте store: false');
  if (input.tools!==undefined && (!Array.isArray(input.tools)||input.tools.length) ||
      input.tool_choice!==undefined && !['none','auto'].includes(input.tool_choice)) invalid('Инструменты не поддерживаются');
  if (input.response_format!==undefined && input.response_format?.type!=='text' ||
      input.text!==undefined && (!object(input.text) || input.text.format?.type!=='text' || Object.keys(input.text).some(key=>key!=='format'))) invalid('Поддерживается только текстовый формат');
  if (input.stream!==undefined && typeof input.stream!=='boolean') invalid('Некорректный stream');
  const stream=input.stream??false;
  if (stream && route==='/v1/jobs') invalid('Потоковая выдача для фоновых задач не поддерживается');
  const streamOptions=input.stream_options;
  if (streamOptions!==undefined && (!stream || !object(streamOptions) ||
      Object.keys(streamOptions).some(key=>key!=='include_usage') ||
      streamOptions.include_usage!==undefined && typeof streamOptions.include_usage!=='boolean')) invalid('Некорректный stream_options');
  let dialog;
  if (kind==='response') dialog=messages(typeof input.input==='string'?[{role:'user',content:input.input}]:input.input,input.instructions);
  else if (kind==='completion') {
    // Instruct-модели используют свой шаблон диалога, а не необработанный токеновый prompt.
    if (typeof input.prompt!=='string') invalid('prompt должен быть строкой');
    dialog=[{role:'user',content:input.prompt}];
  } else dialog=messages(input.messages);
  if (input.max_tokens!==undefined && input.max_completion_tokens!==undefined) invalid('Укажите только один лимит токенов');
  const normalized={model:input.model==='local-ai'?activeModel(cfg,store)?.id:input.model,messages:dialog,stream};
  const maxTokens=kind==='response'?input.max_output_tokens:input.max_completion_tokens??input.max_tokens;
  if (maxTokens!==undefined) normalized.max_tokens=maxTokens;
  for (const key of ['temperature','top_p','frequency_penalty','presence_penalty','seed','stop']) {
    if (input[key]!==undefined && input[key]!==null) normalized[key]=input[key];
  }
  return {kind,stream,includeUsage:streamOptions?.include_usage===true,payload:validate(normalized,cfg)};
}

export function responseIdentity(kind,model) {
  return {id:id(kind==='response'?'resp_':kind==='completion'?'cmpl-':'chatcmpl-'),
    created:Math.floor(Date.now()/1000),model,itemId:id('msg_')};
}
export function responseItem(identity,text,status) {
  return {id:identity.itemId,type:'message',role:'assistant',status,
    content:[{type:'output_text',text,annotations:[],logprobs:[]}]};
}
export function formattedResponse(request,result,identity=responseIdentity(request.kind,request.payload.model)) {
  if (request.kind==='chat') return result;
  const choice=result.choices[0];
  const content=choice.message.content;
  const {id,created,model}=identity;
  if (request.kind==='completion') return {id,object:'text_completion',created,model,
    choices:[{text:content,index:0,logprobs:null,finish_reason:choice.finish_reason}],usage:result.usage};
  const status=choice.finish_reason==='length'?'incomplete':'completed';
  const usage=result.usage;
  return {id,object:'response',created_at:created,model,status,error:null,
    incomplete_details:status==='incomplete'?{reason:'max_output_tokens'}:null,
    output:[responseItem(identity,content,status)],
    usage:{input_tokens:usage.prompt_tokens,output_tokens:usage.completion_tokens,total_tokens:usage.total_tokens,
      input_tokens_details:{cached_tokens:0},output_tokens_details:{reasoning_tokens:0}},
    parallel_tool_calls:false,tool_choice:'none',tools:[],store:false,metadata:{},
    temperature:request.payload.temperature,top_p:request.payload.top_p??1,
    max_output_tokens:request.payload.max_tokens,previous_response_id:null,
    text:{format:{type:'text'}},truncation:'disabled',instructions:null};
}
