import { setTimeout as sleep } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { root, version, manifest } from './config.js';
import { generate, validate } from './generation.js';
import { button, createTelegramSender } from './emoji.js';

const keyboard = {
  inline_keyboard: [
    [button('API-ключи', 'keys', 'key'), button('Документация', 'docs', 'docs')],
    [button('Тест модели', 'test', 'chat'), button('Статистика', 'stats', 'stats')],
    [button('Состояние', 'status', 'server'), button('Управление', 'settings', 'settings')],
  ],
};
const back = { inline_keyboard: [[button('← Главное меню', 'menu')]] };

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
    if (!result.ok) {
      const error = new Error('Telegram request failed');
      error.telegramCode = result.error_code;
      throw error;
    }
    return result.result;
  }
  const send = createTelegramSender(call);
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
    if (['/start','/menu','menu','/cancel'].includes(value)) return send(chat,'Сухарик AI v'+version+'\nМодель: Gemma 3 270M IT\nГенерация: '+(store.paused()?'выключена':'включена'),keyboard,'bot');
    if (value === 'keys' || value === '/keys') {
      const keys = store.list(id);
      const active = keys.filter(k=>k.active);
      const text = active.length ? active.map(k=>'#'+k.id+' '+k.label+' — '+k.prefix+'…\nЛимит: '+k.daily+' в сутки').join('\n\n') : 'Нет активных ключей.';
      return send(chat,text,{inline_keyboard:[
        [button('Создать ключ','newkey','add')],
        ...active.slice(0,12).map(k=>[button('Отозвать #'+k.id,'revoke:'+k.id,'error'),button('Лимит #'+k.id,'limit:'+k.id,'settings')]),
        ...back.inline_keyboard
      ]},'key');
    }
    if (value==='newkey') {
      if (store.list(id).filter(k=>k.active).length>=100) return send(chat,'Достигнут лимит ключей.',back,'error');
      sessions.set(id,{type:'key',expires:Date.now()+300000});
      return send(chat,'Создавая ключ, вы обязуетесь соблюдать условия Gemma и ограничения использования: https://gemma.ai/resources/terms/ и https://gemma.ai/resources/prohibited-use/.\nВведите название проекта (до 60 символов), чтобы подтвердить. /cancel — отменить.',undefined,'add');
    }
    if (/^revoke:\d+$/.test(value)) {
      const keyId=Number(value.split(':')[1]);
      return send(chat,'Отозвать ключ #'+keyId+'? Запросы с этим ключом перестанут работать.',{inline_keyboard:[[button('Подтвердить отзыв','confirm:'+keyId,'error')],...back.inline_keyboard]},'key');
    }
    if (/^confirm:\d+$/.test(value)) {
      const revoked = store.revoke(Number(value.split(':')[1]), id);
      return send(chat, revoked ? 'Ключ отозван.' : 'Ключ не найден.', back, revoked ? 'success' : 'error');
    }
    if (/^limit:\d+$/.test(value)) {
      sessions.set(id,{type:'limit',key:Number(value.split(':')[1]),expires:Date.now()+300000});
      return send(chat,'Введите новый суточный лимит (1–100000).',undefined,'settings');
    }
    if (value==='docs' || value==='/docs') return send(chat,'Документация API\nBase URL: '+cfg.publicUrl+'/v1\nМодель: '+manifest.id,{inline_keyboard:[
      [button('Методы API','doc:api','docs'),button('cURL','doc:curl','docs')],
      [button('Node.js','doc:node','docs'),button('Python','doc:python','docs'),button('PHP','doc:php','docs')],...back.inline_keyboard]},'docs');
    if (value.startsWith('doc:') && Object.hasOwn(documentationSections, value.slice(4))) {
      return send(chat, await readDocumentation(value.slice(4), cfg.publicUrl), back, 'docs');
    }
    if (value==='stats') {
      const text=store.list(id).filter(k=>k.active).map(k=>{
        const u=store.usage(k.id);
        return '#'+k.id+' '+k.label+'\nЗапросы: '+u.requests+'/'+k.daily+' · ошибки: '+u.errors+'\nТокены: '+(u.prompt_tokens+u.completion_tokens);
      }).join('\n\n');
      return send(chat,'Статистика за сегодня (UTC)\n\n'+(text||'Нет ключей'),back,'stats');
    }
    if (value==='status') {
      let status='недоступен';
      let ram='—';
      try{
        const r=await fetch('http://127.0.0.1:'+cfg.enginePort+'/health',{headers:{Authorization:'Bearer '+cfg.secret},signal:AbortSignal.timeout(2500)});
        const d=await r.json();
        if(r.ok){status={idle:'выгружена',loading:'загрузка',ready:'загружена',stopping:'выгрузка'}[d.status]||'неизвестно';ram=d.available_mb+' МБ';}
      }catch{}
      return send(chat,'Gemma: '+status+'\nОчередь: '+queue.size+'/'+cfg.maxQueue+'\nДоступно RAM: '+ram+'\nAPI: '+cfg.publicUrl,back,'server');
    }
    if (value==='settings') return send(chat,'Генерация: '+(store.paused()?'выключена':'включена'),{inline_keyboard:[[button(store.paused()?'Включить':'Отключить',store.paused()?'resume':'pause',store.paused()?'success':'error')],...back.inline_keyboard]},'settings');
    if (value==='pause' || value==='resume') {store.pause(value==='pause');return send(chat,value==='pause'?'Новые запросы приостановлены; активный завершается.':'Генерация включена.',back,value==='pause'?'settings':'success');}
    if (value==='test') {sessions.set(id,{type:'test',expires:Date.now()+300000});return send(chat,'Отправьте промпт для Gemma. /cancel — отменить.',undefined,'chat');}
    if (!cb && session && session.expires>Date.now() && msg.text) {
      sessions.delete(id);
      if(session.type==='key'){
        const label=value.trim();
        if(!label||label.length>60)return send(chat,'Некорректное название.',back,'error');
        const key=store.create(label,id,cfg.dailyLimit);
        return send(chat,'Ключ #'+key.id+'\n\n'+key.token+'\n\nСохраните его сейчас: повторно посмотреть ключ нельзя. Не пересылайте сообщение.',back,'key');
      }
      if(session.type==='limit'){
        const daily=Number(value);
        if(!Number.isInteger(daily)||daily<1||daily>100000)return send(chat,'Некорректный лимит.',back,'error');
        const updated = store.limit(session.key, id, daily);
        return send(chat, updated ? 'Лимит изменён.' : 'Ключ не найден.', back, updated ? 'success' : 'error');
      }
      if(session.type==='test'){
        if(testing.has(id)||store.paused())return send(chat,'Генерация занята или выключена.',back,'error');
        try{
          const payload=validate({model:manifest.id,messages:[{role:'user',content:value}]},cfg);
          queue.assertSpace(); testing.add(id);
          await send(chat,'Запрос принят. Ответ появится после обработки.',undefined,'success');
          queue.add(()=>{if(store.paused())throw new Error('paused');return generate(payload,cfg,signal);},signal)
            .then(r=>send(chat,r.choices?.[0]?.message?.content||'Пустой ответ',back))
            .catch(()=>send(chat,'Не удалось выполнить запрос.',back,'error').catch(()=>{})).finally(()=>testing.delete(id));
        }catch{testing.delete(id);return send(chat,'Модель занята или запрос слишком длинный.',back,'error');}
        return;
      }
    }
    return send(chat,'Выберите раздел.',keyboard,'bot');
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
