import { setTimeout as sleep } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { root, version, manifest } from './config.js';
import { generate, validate } from './generation.js';

const keyboard = {inline_keyboard:[
  [{text:'🔑 API-ключи',callback_data:'keys'},{text:'📖 Документация',callback_data:'docs'}],
  [{text:'💬 Тест модели',callback_data:'test'},{text:'📊 Статистика',callback_data:'stats'}],
  [{text:'🖥 Состояние',callback_data:'status'},{text:'⚙️ Управление',callback_data:'settings'}],
]};
const back = {inline_keyboard:[[{text:'← Главное меню',callback_data:'menu'}]]};

const documentationSections = {
  api: 'API',
  curl: 'cURL',
  node: 'Node.js',
  python: 'Python',
  php: 'PHP',
};

export async function readDocumentation(section, publicUrl) {
  if (!Object.hasOwn(documentationSections, section)) throw new Error('Неизвестный раздел документации');
  const markdown = await readFile(path.join(root, 'docs', 'api.md'), 'utf8');
  const title = documentationSections[section];
  const content = markdown.split(/^## /m).find(part => part.startsWith(title + '\n'));
  if (!content) throw new Error('Раздел документации отсутствует: ' + title);
  return content.trim()
    .replace(/^```[a-z]*[ \t]*$/gm, '')
    .replaceAll('https://ai.example.com', publicUrl);
}

export async function startBot({cfg,store,queue,signal}) {
  const endpoint = 'https://api.telegram.org/bot' + cfg.botToken;
  const sessions = new Map();
  const testing = new Set();
  async function call(method, payload, timeout=15000) {
    const response = await fetch(endpoint + '/' + method,{
      method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify(payload),
      signal:AbortSignal.any([signal,AbortSignal.timeout(timeout)])
    });
    const result = await response.json();
    if (!result.ok) throw new Error('Telegram request failed');
    return result.result;
  }
  async function send(chat,text,reply_markup) {
    const chars = Array.from(String(text));
    while(chars.length > 3800) await call('sendMessage',{chat_id:chat,text:chars.splice(0,3800).join('')});
    return call('sendMessage',{chat_id:chat,text:chars.join(''),...(reply_markup ? {reply_markup}:{}),protect_content:true});
  }
  async function handle(update) {
    const cb = update.callback_query;
    const msg = cb?.message || update.message;
    const from = cb?.from || msg?.from;
    if (!msg || !from || msg.chat.type !== 'private' || !cfg.adminIds.includes(String(from.id))) {
      if (cb) await call('answerCallbackQuery',{callback_query_id:cb.id,text:'Нет доступа'}).catch(()=>{});
      return;
    }
    const id = String(from.id);
    const chat = msg.chat.id;
    if (cb) await call('answerCallbackQuery',{callback_query_id:cb.id}).catch(()=>{});
    const value = cb?.data || msg.text || '';
    const session = sessions.get(id);
    if (cb || value.startsWith('/')) sessions.delete(id);
    if (['/start','/menu','menu','/cancel'].includes(value)) return send(chat,'🤖 Сухарик AI v'+version+'\nМодель: Gemma 3 270M IT\nГенерация: '+(store.paused()?'выключена':'включена'),keyboard);
    if (value === 'keys' || value === '/keys') {
      const keys = store.list(id);
      const active = keys.filter(k=>k.active);
      const text = active.length ? active.map(k=>'#'+k.id+' '+k.label+' — '+k.prefix+'…\nЛимит: '+k.daily+' в сутки').join('\n\n') : 'Нет активных ключей.';
      return send(chat,text,{inline_keyboard:[
        [{text:'➕ Создать ключ',callback_data:'newkey'}],
        ...active.slice(0,12).map(k=>[{text:'Отозвать #'+k.id,callback_data:'revoke:'+k.id},{text:'Лимит #'+k.id,callback_data:'limit:'+k.id}]),
        ...back.inline_keyboard
      ]});
    }
    if (value==='newkey') {
      if (store.list(id).filter(k=>k.active).length>=100) return send(chat,'Достигнут лимит ключей.',back);
      sessions.set(id,{type:'key',expires:Date.now()+300000});
      return send(chat,'Создавая ключ, вы обязуетесь соблюдать условия Gemma и ограничения использования: https://gemma.ai/resources/terms/ и https://gemma.ai/resources/prohibited-use/.\nВведите название проекта (до 60 символов), чтобы подтвердить. /cancel — отменить.');
    }
    if (/^revoke:\d+$/.test(value)) {
      const keyId=Number(value.split(':')[1]);
      return send(chat,'Отозвать ключ #'+keyId+'? Запросы с этим ключом перестанут работать.',{inline_keyboard:[[{text:'Подтвердить отзыв',callback_data:'confirm:'+keyId}],...back.inline_keyboard]});
    }
    if (/^confirm:\d+$/.test(value)) return send(chat,store.revoke(Number(value.split(':')[1]),id)?'Ключ отозван.':'Ключ не найден.',back);
    if (/^limit:\d+$/.test(value)) {
      sessions.set(id,{type:'limit',key:Number(value.split(':')[1]),expires:Date.now()+300000});
      return send(chat,'Введите новый суточный лимит (1–100000).');
    }
    if (value==='docs' || value==='/docs') return send(chat,'Документация API\nBase URL: '+cfg.publicUrl+'/v1\nМодель: '+manifest.id,{inline_keyboard:[
      [{text:'Методы API',callback_data:'doc:api'},{text:'cURL',callback_data:'doc:curl'}],
      [{text:'Node.js',callback_data:'doc:node'},{text:'Python',callback_data:'doc:python'},{text:'PHP',callback_data:'doc:php'}],...back.inline_keyboard]});
    if (value.startsWith('doc:') && Object.hasOwn(documentationSections, value.slice(4))) {
      return send(chat, await readDocumentation(value.slice(4), cfg.publicUrl), back);
    }
    if (value==='stats') {
      const text=store.list(id).filter(k=>k.active).map(k=>{
        const u=store.usage(k.id);
        return '#'+k.id+' '+k.label+'\nЗапросы: '+u.requests+'/'+k.daily+' · ошибки: '+u.errors+'\nТокены: '+(u.prompt_tokens+u.completion_tokens);
      }).join('\n\n');
      return send(chat,'Статистика за сегодня (UTC)\n\n'+(text||'Нет ключей'),back);
    }
    if (value==='status') {
      let status='недоступен';
      let ram='—';
      try{
        const r=await fetch('http://127.0.0.1:'+cfg.enginePort+'/health',{headers:{Authorization:'Bearer '+cfg.secret},signal:AbortSignal.timeout(2500)});
        const d=await r.json();
        if(r.ok){status={idle:'выгружена',loading:'загрузка',ready:'загружена',stopping:'выгрузка'}[d.status]||'неизвестно';ram=d.available_mb+' МБ';}
      }catch{}
      return send(chat,'Gemma: '+status+'\nОчередь: '+queue.size+'/'+cfg.maxQueue+'\nДоступно RAM: '+ram+'\nAPI: '+cfg.publicUrl,back);
    }
    if (value==='settings') return send(chat,'Генерация: '+(store.paused()?'выключена':'включена'),{inline_keyboard:[[{text:store.paused()?'Включить':'Отключить',callback_data:store.paused()?'resume':'pause'}],...back.inline_keyboard]});
    if (value==='pause' || value==='resume') {store.pause(value==='pause');return send(chat,value==='pause'?'Новые запросы приостановлены; активный завершается.':'Генерация включена.',back);}
    if (value==='test') {sessions.set(id,{type:'test',expires:Date.now()+300000});return send(chat,'Отправьте промпт для Gemma. /cancel — отменить.');}
    if (!cb && session && session.expires>Date.now() && msg.text) {
      sessions.delete(id);
      if(session.type==='key'){
        const label=value.trim();
        if(!label||label.length>60)return send(chat,'Некорректное название.',back);
        const key=store.create(label,id,cfg.dailyLimit);
        return send(chat,'Ключ #'+key.id+'\n\n'+key.token+'\n\nСохраните его сейчас: повторно посмотреть ключ нельзя. Не пересылайте сообщение.',back);
      }
      if(session.type==='limit'){
        const daily=Number(value);
        if(!Number.isInteger(daily)||daily<1||daily>100000)return send(chat,'Некорректный лимит.',back);
        return send(chat,store.limit(session.key,id,daily)?'Лимит изменён.':'Ключ не найден.',back);
      }
      if(session.type==='test'){
        if(testing.has(id)||store.paused())return send(chat,'Генерация занята или выключена.',back);
        try{
          const payload=validate({model:manifest.id,messages:[{role:'user',content:value}]},cfg);
          queue.assertSpace(); testing.add(id);
          await send(chat,'Запрос принят. Ответ появится после обработки.');
          queue.add(()=>{if(store.paused())throw new Error('paused');return generate(payload,cfg,signal);},signal)
            .then(r=>send(chat,r.choices?.[0]?.message?.content||'Пустой ответ',back))
            .catch(()=>send(chat,'Не удалось выполнить запрос.',back).catch(()=>{})).finally(()=>testing.delete(id));
        }catch{testing.delete(id);return send(chat,'Модель занята или запрос слишком длинный.',back);}
        return;
      }
    }
    return send(chat,'Выберите раздел.',keyboard);
  }
  let offset=0;
  while(!signal.aborted){
    try{
      const updates=await call('getUpdates',{offset,timeout:25,allowed_updates:['message','callback_query']},35000);
      for(const update of updates){offset=update.update_id+1;try{await handle(update);}catch{console.warn('Ошибка обработки команды Telegram');}}
    }catch{
      if(!signal.aborted)await sleep(3000,undefined,{signal}).catch(()=>{});
    }
  }
}
