import { setTimeout as sleep } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { root, version } from './config.js';
import { availableParallelism, freemem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { activeModel, modelCatalog, modelById, installed, recommendation, ModelManager } from './models.js';
import { createPanelSender, escapeHtml, paragraphs, table } from './rich.js';
import { generate, validate } from './generation.js';
import { button, createTelegramSender } from './emoji.js';

const keyboard = {
  inline_keyboard: [
    [button('API-ключи', 'keys', 'key'), button('Документация', 'docs', 'docs')],
    [button('Тест модели', 'test', 'chat', 'primary'), button('Модели', 'models', 'bot')],
    [button('Статистика', 'stats', 'stats')],
    [button('Состояние', 'status', 'server'), button('Управление', 'settings', 'settings')],
  ],
};
const back = { inline_keyboard: [[button('← Главное меню', 'menu')]] };

const modelActions = { inline_keyboard: [[button('Модели', 'models', 'bot'), button('Тест модели', 'test', 'chat')], ...back.inline_keyboard] };
const answerActions = { inline_keyboard: [[button('Новый запрос', 'test', 'chat', 'primary'), button('Модели', 'models', 'bot')], ...back.inline_keyboard] };
const formatMB = bytes => (bytes / 1000000).toFixed(0) + ' МБ';
const seconds = ms => (ms / 1000).toFixed(2).replace('.', ',') + ' с';
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : '—';

export function answerPanel(model, result, duration, waiting) {
  const answer = result.choices?.[0]?.message?.content?.trim() || 'Модель вернула пустой ответ.';
  const usage = result.usage || {};
  const total = usage.total_tokens ?? (Number.isSafeInteger(usage.prompt_tokens) && Number.isSafeInteger(usage.completion_tokens)
    ? usage.prompt_tokens + usage.completion_tokens : undefined);
  const rows = [
    ['Модель', model.name], ['Обработка', seconds(duration)], ['Ожидание в очереди', seconds(waiting)],
    ['Токены запроса', tokenCount(usage.prompt_tokens)], ['Токены ответа', tokenCount(usage.completion_tokens)],
    ['Всего токенов', tokenCount(total)],
  ];
  const speed = result.timings?.predicted_per_second;
  if (Number.isFinite(speed) && speed > 0) rows.push(['Скорость', speed.toFixed(1).replace('.', ',') + ' ток/с']);
  if (result.choices?.[0]?.finish_reason === 'length') rows.push(['Завершение', 'Достигнут лимит ответа']);
  return {
    title: 'Ответ модели', icon: 'bot', markup: answerActions,
    body: paragraphs(answer) + '<hr/><h2>Статистика генерации</h2>' + table(rows),
    text: answer + '\n\n' + rows.map(([key, value]) => key + ': ' + value).join('\n'),
  };
}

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
      error.telegramNotModified = result.error_code === 400 && /message is not modified/i.test(result.description || '');
      throw error;
    }
    return result.result;
  }
  const send = createTelegramSender(call);
  const panel = createPanelSender(call, send);
  const manager = new ModelManager(cfg, store);
  const selected = () => activeModel(cfg, store);
  async function resources() {
    try {
      const response = await fetch('http://127.0.0.1:' + cfg.enginePort + '/health', {
        headers:{Authorization:'Bearer '+cfg.secret}, signal:AbortSignal.timeout(2500),
      });
      if (response.ok) return await response.json();
    } catch {}
    return { status: 'unavailable', available_mb: Math.floor(freemem() / 1024 / 1024),
      cores: availableParallelism(), memory_limit_mb: 650 };
  }

  async function mainMenu(chat) {
    const model = selected();
    const rows = [['Модель', model.name], ['Генерация', store.paused() ? 'Приостановлена' : 'Включена'],
      ['Очередь', queue.size + '/' + cfg.maxQueue]];
    return panel(chat, { title:'Сухарик AI', icon:'bot', markup:keyboard,
      body:'<p>Локальный ИИ · v' + escapeHtml(version) + '</p>' + table(rows) + '<footer>Управление API и моделями</footer>',
      text:'Версия ' + version + '\n' + rows.map(([k,v])=>k+': '+v).join('\n') });
  }

  async function modelsMenu(chat) {
    const hardware = await resources();
    const current = selected();
    const rows = modelCatalog.map(model => {
      const fit = recommendation(model, hardware, cfg.context);
      const state = model.id === current.id ? 'Активна' : installed(cfg, model) ? 'На сервере' : 'Скачать';
      return { model, fit, state };
    });
    const details = rows.map(({model,fit,state}) =>
      (fit.recommended ? '🟢 ' : '🔴 ') + model.name + ' · ' + state + '\n' +
      model.quant + ' · ' + formatMB(model.bytes) + ' · ~' + fit.ram + ' МиБ RAM\n' + model.description);
    const progress = manager.progress;
    const pending = progress ? 'Сейчас: ' + modelById(progress.id).name + ' — ' +
      (progress.phase === 'downloading' ? Math.floor(progress.bytes/modelById(progress.id).bytes*100) + '%' : 'проверка') : '';
    const hardwareText = 'Доступно RAM: ' + hardware.available_mb + ' МиБ · CPU: ' + hardware.cores +
      (hardware.memory_limit_mb ? ' · лимит движка: ' + hardware.memory_limit_mb + ' МиБ' : '');
    const legend = '🟢 Рекомендуется · 🔴 повышенная нагрузка (выбор разрешён). Оценки RAM ориентировочные.';
    return panel(chat, { title:'Модели', icon:'bot',
      body: paragraphs(hardwareText) + details.map(detail=>'<hr/>'+paragraphs(detail)).join('') +
        (pending ? '<p><b>'+escapeHtml(pending)+'</b></p>' : '') + '<footer>'+escapeHtml(legend)+'</footer>',
      text: [hardwareText, ...details, pending, legend].filter(Boolean).join('\n\n'),
      markup: {inline_keyboard: [
        ...rows.map(({model,fit,state})=>[button((fit.recommended ? '🟢 ' : '🔴 ') + model.name +
          (state==='Активна'?' ✓':state==='Скачать'?' ↓':''), 'model:'+model.id, undefined, fit.recommended?'success':'danger')]),
        [button('Обновить список','models','stats')], ...back.inline_keyboard,
      ]},
    });
  }

  async function chooseModel(chat, model) {
    if (manager.progress) return send(chat,'Уже выполняется загрузка или проверка. Статус можно посмотреть в разделе «Модели».',modelActions,'settings');
    const wasInstalled = installed(cfg,model);
    // select синхронно резервирует единственную фоновую операцию до первого await.
    const task = manager.select(model, signal);
    const outcome = task.then(()=>({ok:true}),()=>({ok:false}));
    let message;
    try {
      message = await panel(chat,{title:wasInstalled?'Проверка модели':'Загрузка модели',icon:'bot',
        text:model.name+' · '+formatMB(model.bytes)+'\nПроверяем SHA-256. Прежняя модель остаётся доступной до завершения.',
        body:paragraphs(model.name+' · '+formatMB(model.bytes)+'\nПроверяем SHA-256. Прежняя модель остаётся доступной до завершения.'),
        markup:modelActions});
    } catch {}
    let progressEdit;
    const progressTimer = setInterval(()=>{
      const p=manager.progress;
      if (progressEdit || !message?.message_id || p?.id!==model.id || p.phase!=='downloading') return;
      const progressText=model.name+' · '+Math.floor(p.bytes/model.bytes*100)+'%\n'+formatMB(p.bytes)+' из '+formatMB(model.bytes);
      // Обновление не блокирует обработку других команд.
      progressEdit=panel(chat,{title:'Загрузка модели',icon:'bot',body:paragraphs(progressText),text:progressText,markup:modelActions,editId:message.message_id,editOnly:true}).catch(()=>{}).finally(()=>{progressEdit=undefined;});
    },15000);
    progressTimer.unref();
    void outcome.then(async result=>{
      clearInterval(progressTimer);
      await progressEdit;
      if (signal.aborted) return;
      const text=result.ok ? model.name+' выбрана. Движок загрузит её при следующем запросе.' :
        'Не удалось проверить или скачать '+model.name+'. Прежний выбор сохранён. Проверьте место на диске и доступ к Hugging Face.';
      await panel(chat,{title:result.ok?'Модель выбрана':'Не удалось сменить модель',icon:result.ok?'success':'error',
        body:paragraphs(text),text,markup:modelActions,editId:message?.message_id});
    }).catch(()=>{});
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
    if (['/start','/menu','menu','/cancel'].includes(value)) return mainMenu(chat);
    if (value === 'models' || value === '/models') return modelsMenu(chat);
    if (value.startsWith('model:')) {
      const model = modelById(value.slice(6));
      return model ? chooseModel(chat, model) : modelsMenu(chat);
    }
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
    if (value==='docs' || value==='/docs') {
      const rows=[['Base URL',cfg.publicUrl+'/v1'],['Модель API','local-ai'],['Активна',selected().name]];
      return panel(chat,{title:'Документация API',icon:'docs',body:table(rows),text:rows.map(([k,v])=>k+': '+v).join('\n'),
        markup:{inline_keyboard:[
          [button('Методы API','doc:api','docs'),button('cURL','doc:curl','docs')],
          [button('Node.js','doc:node','docs'),button('Python','doc:python','docs'),button('PHP','doc:php','docs')],...back.inline_keyboard]}});
    }
    if (value.startsWith('doc:') && Object.hasOwn(documentationSections, value.slice(4))) {
      return send(chat, await readDocumentation(value.slice(4), cfg.publicUrl), back, 'docs');
    }
    if (value==='stats') {
      const text=store.list(id).filter(k=>k.active).map(k=>{
        const u=store.usage(k.id);
        return '#'+k.id+' '+k.label+'\nЗапросы: '+u.requests+'/'+k.daily+' · ошибки: '+u.errors+'\nТокены: '+(u.prompt_tokens+u.completion_tokens);
      }).join('\n\n');
      return panel(chat,{title:'Статистика за сегодня (UTC)',icon:'stats',body:paragraphs(text||'Нет ключей'),text:text||'Нет ключей',markup:back});
    }
    if (value==='status') {
      const d=await resources();
      const state={idle:'Выгружена',loading:'Загружается',ready:'В памяти',stopping:'Выгружается'}[d.status]||'Недоступен';
      const rows=[['Выбрана',selected().name],['В движке',modelById(d.model)?.name||'—'],['Движок',state],
        ['Очередь',queue.size+'/'+cfg.maxQueue],['Доступно RAM',d.available_mb+' МиБ'],['API',cfg.publicUrl]];
      return panel(chat,{title:'Состояние сервера',icon:'server',body:table(rows),text:rows.map(([k,v])=>k+': '+v).join('\n'),markup:back});
    }
    if (value==='settings') return send(chat,'Генерация: '+(store.paused()?'выключена':'включена'),{inline_keyboard:[[button(store.paused()?'Включить':'Отключить',store.paused()?'resume':'pause',store.paused()?'success':'error')],...back.inline_keyboard]},'settings');
    if (value==='pause' || value==='resume') {store.pause(value==='pause');return send(chat,value==='pause'?'Новые запросы приостановлены; активный завершается.':'Генерация включена.',back,value==='pause'?'settings':'success');}
    if (value==='test') {
      sessions.set(id,{type:'test',expires:Date.now()+300000});
      const text='Модель: '+selected().name+'\nОтправьте текст или вопрос. /cancel — отменить.';
      return panel(chat,{title:'Тест модели',icon:'chat',body:paragraphs(text),text,markup:back});
    }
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
          const model=selected();
          const payload=validate({model:model.id,messages:[{role:'user',content:value}]},cfg);
          queue.assertSpace(); testing.add(id);
          const queuedAt=performance.now();
          let startedAt;
          const task=queue.add(async ()=>{
            if(store.paused())throw new Error('Генерация приостановлена.');
            startedAt=performance.now();
            const result=await generate(payload,cfg,signal);
            return {result,duration:performance.now()-startedAt,waiting:startedAt-queuedAt};
          },signal);
          const outcome=task.then(data=>({data}),error=>({error}));
          const progress=await panel(chat,{title:'Обработка запроса',icon:'chat',
            body:paragraphs(model.name+'\nЗапрос в очереди или уже обрабатывается.'),
            text:model.name+'\nЗапрос в очереди или уже обрабатывается.'}).catch(()=>null);
          void outcome.then(async ({data,error})=>{
            if(signal.aborted)return;
            if(error) {
              const text=error.code ? error.message : 'Не удалось выполнить запрос.';
              return panel(chat,{title:'Ошибка генерации',icon:'error',body:paragraphs(text),text,markup:answerActions,editId:progress?.message_id});
            }
            return panel(chat,{...answerPanel(model,data.result,data.duration,data.waiting),editId:progress?.message_id});
          }).catch(()=>{}).finally(()=>testing.delete(id));
        }catch{testing.delete(id);return send(chat,'Модель занята или запрос слишком длинный.',back,'error');}
        return;
      }
    }
    return mainMenu(chat);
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
