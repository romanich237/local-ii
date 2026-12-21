import assert from 'node:assert/strict';
import { mkdtemp, mkdir, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { config } from '../backend/config.js';
import { defaultModel, modelPath, modelCatalog } from '../backend/models.js';
import { converse, rememberTurn } from '../backend/dialog.js';
import { HttpError } from '../backend/http.js';
import { Queue } from '../backend/queue.js';
import { startBot } from '../backend/telegram.js';

const dir=await mkdtemp(path.join(tmpdir(),'cyxapuk-dialog-'));
const cfg=config({ENGINE_SECRET:'0'.repeat(64),DB_PATH:path.join(dir,'state.sqlite'),BOT_TOKEN:'test',ADMIN_IDS:'123'});
const answer=content=>({choices:[{message:{content},finish_reason:'stop'}],
  usage:{prompt_tokens:20,completion_tokens:10,total_tokens:30}});
async function fakeModel(model) {
  const name=modelPath(cfg,model);
  await mkdir(path.dirname(name),{recursive:true});
  const fd=await open(name,'w');
  await fd.truncate(model.bytes);
  await fd.close();
}
try {
  await fakeModel(defaultModel);
  const second=modelCatalog[1];
  await fakeModel(second);
  const dialog={modelId:defaultModel.id,history:[]};
  const first=await converse({dialog,question:'Привет',cfg,infer:async payload=>{
    assert.equal(payload.model,defaultModel.id);
    assert.equal(payload.messages.at(-1).role,'user');
    return answer('Здравствуйте!');
  }});
  rememberTurn(dialog,'Привет',first.result);
  const next=await converse({dialog,question:'Как дела?',cfg,infer:async payload=>{
    assert.equal(payload.messages.at(-2).content,'Здравствуйте!');
    assert.equal(payload.messages.at(-1).content,'Как дела?');
    return answer('Хорошо');
  }});
  assert.equal(next.history.length,2);
  rememberTurn(dialog,'Как дела?',next.result);
  let retried=0;
  const pruned=await converse({dialog,question:'Продолжим общение',cfg,infer:async payload=>{
    retried++;
    if (retried===1) throw new HttpError(400,'Контекст превышен','context_length_exceeded');
    assert(payload.messages.length<5);
    return answer('Да');
  }});
  assert(pruned.pruned);
  assert.equal(retried,2);
  assert.equal(dialog.history.length,4,'Ошибка или сокращение не меняет исходную историю до успешного ответа');
  for(let i=0;i<20;i++) rememberTurn(dialog,'x'+i,answer('y'));
  assert.equal(dialog.history.length,16);
  assert.equal(dialog.history[0].role,'user');
  assert.equal(dialog.history.at(-1).role,'assistant');

  // Проверка навигации и контекста через имитацию Telegram Bot API и шлюза.
  const realFetch=globalThis.fetch;
  const controller=new AbortController();
  const telegram=[];
  const prompts=[];
  let step=0;
  let latest;
  let stopButton;
  let oldStop;
  let pendingGate;
  let wasAborted=false;
  const store={activeModelId:()=>defaultModel.id,paused:()=>false};
  const buttons=()=>latest?.reply_markup?.inline_keyboard?.flat()||[];
  const find=prefix=>buttons().find(item=>item.callback_data?.startsWith(prefix));
  const html=()=>latest?.rich_message?.html||latest?.text||'';
  const user=text=>({update_id:step,message:{chat:{id:123,type:'private'},from:{id:123},text}});
  const cb=data=>({update_id:step,callback_query:{id:String(step),data,from:{id:123},message:{chat:{id:123,type:'private'}}}});
  const response=result=>new Response(JSON.stringify({ok:true,result}));
  const queue=new Queue(4);
  async function awaitPanel(predicate) {
    for(let i=0;i<600;i++){ if (predicate()) return; await sleep(5); }
    throw new Error('Не дождались сообщения, шаг '+step);
  }
  globalThis.fetch=async (url,options)=>{
    if (url.startsWith('http://127.0.0.1:')) {
      if (url.endsWith('/health')) return new Response(JSON.stringify({available_mb:1500,cores:1,memory_limit_mb:650}));
      assert(url.endsWith('/generate'));
      const payload=JSON.parse(options.body);
      prompts.push(payload);
      if (pendingGate) {
        await new Promise((resolve,reject)=>{
          options.signal.addEventListener('abort',()=>{wasAborted=true;reject(new Error('abort'));},{once:true});
        });
      }
      assert.equal(payload.stream,true);
      const number=prompts.length;
      const result=answer('Ответ '+number);
      return new Response(new ReadableStream({
        start(controller){
          const encoder=new TextEncoder();
          controller.enqueue(encoder.encode(JSON.stringify({type:'delta',text:'Ответ '+number})+'\n'));
          const finish=()=>{controller.enqueue(encoder.encode(JSON.stringify({type:'done',result})+'\n'));controller.close();};
          if(number===1) setTimeout(finish,1700);else finish();
        }
      }));
    }
    assert(url.startsWith('https://api.telegram.org/bottest/'));
    if (url.endsWith('/answerCallbackQuery')) return response(true);
    if (url.endsWith('/sendRichMessage')||url.endsWith('/editMessageText')||url.endsWith('/sendMessage')) {
      latest=JSON.parse(options.body);telegram.push(latest);
      return response({message_id:telegram.length,...latest});
    }
    if (!url.endsWith('/getUpdates')) throw new Error('Неизвестный метод');
    step++;
    try {
      switch(step){
        case 1:return response([user('/start')]);
        case 2:assert.equal(find('chat').callback_data,'chat');return response([cb('chat')]);
        case 3:assert(find('chat:model:'+second.id));return response([cb('chat:model:'+second.id)]);
        case 4:assert(html().includes(second.name));return response([user('Привет')]);
        case 5:await awaitPanel(()=>html().includes('Модель отвечает…'));assert(html().includes('Ответ 1'));
          await awaitPanel(()=>html().includes('Статистика генерации'));assert(prompts[0].model===second.id);return response([user('Продолжай')]);
        case 6:await awaitPanel(()=>html().includes('Ответ 2'));assert(prompts[1].messages.some(m=>m.role==='assistant'&&m.content==='Ответ 1'));
          return response([cb(find('chat:new:').callback_data)]);
        case 7:assert(html().includes('Диалог с ИИ'));return response([user('Новый вопрос')]);
        case 8:await awaitPanel(()=>html().includes('Ответ 3'));assert(!prompts[2].messages.some(m=>m.role==='assistant'));
          pendingGate=true;return response([user('Долгий запрос')]);
        case 9:await awaitPanel(()=>Boolean(find('chat:stop:')));stopButton=find('chat:stop:').callback_data;oldStop=stopButton;
          return response([cb(stopButton)]);
        case 10:await awaitPanel(()=>html().includes('Запрос остановлен'));assert(wasAborted);pendingGate=false;
          return response([user('Ещё вопрос')]);
        case 11:await awaitPanel(()=>html().includes('Ответ 5'));assert(!prompts[4].messages.some(m=>m.content==='Долгий запрос'));
          return response([cb(oldStop)]);
        case 12:assert(html().includes('Этот запрос уже завершён'));return response([cb(find('chat:change:').callback_data)]);
        case 13:assert(find('chat:model:'+defaultModel.id));return response([cb('chat:model:'+defaultModel.id)]);
        case 14:assert(html().includes(defaultModel.name));return response([cb('menu')]);
        case 15:assert(find('chat'));controller.abort();return response([]);
        default:throw new Error('Лишний шаг');
      }
    } catch(error) {
      controller.abort();
      throw error;
    }
  };
  try {
    await startBot({cfg,store,queue,signal:controller.signal});
    assert.equal(step,15);
    assert.equal(prompts.length,5);
    assert.equal(store.activeModelId(),defaultModel.id);
  } finally {controller.abort();globalThis.fetch=realFetch;}
  console.log('Диалог: выбор модели, контекст, сброс, остановка, смена модели и навигация — OK');
} finally {await rm(dir,{recursive:true,force:true});}
