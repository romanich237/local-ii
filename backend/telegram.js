import { setTimeout as sleep } from 'node:timers/promises';
import { version } from './config.js';
import { availableParallelism, freemem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { activeModel, modelCatalog, modelById, installed, recommendation, ModelManager } from './models.js';
import { createPanelSender, escapeHtml, paragraphs, table, details } from './rich.js';
import { generate, validate } from './generation.js';
import { HttpError } from './http.js';
import { botMessages, completionText } from './completion.js';
import { documentationSections, documentationPanel } from './documentation.js';
export { readDocumentation } from './documentation.js';
import { button, createTelegramSender } from './emoji.js';

const keyboard = {
  inline_keyboard: [
    [button('API-ключи', 'keys', 'key'), button('Документация', 'docs', 'docs')],
    [button('Тест модели', 'test', 'chat', 'primary'), button('Модели', 'models', 'bot')],
    [button('Статистика', 'stats', 'stats'), button('Состояние', 'status', 'server')],
  ],
};
const back = { inline_keyboard: [[button('← Главное меню', 'menu')]] };

const modelActions = { inline_keyboard: [[button('Модели', 'models', 'bot'), button('Тест модели', 'test', 'chat')], ...back.inline_keyboard] };
const answerActions = { inline_keyboard: [[button('Новый запрос', 'test', 'chat', 'primary'), button('Модели', 'models', 'bot')], ...back.inline_keyboard] };
const formatMB = bytes => (bytes / 1000000).toFixed(0) + ' МБ';
const seconds = ms => (ms / 1000).toFixed(2).replace('.', ',') + ' с';
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : '—';

export function answerPanel(model, result, duration, waiting) {
  const answer = completionText(result);
  const emptyMessage = 'Модель не смогла сформировать ответ. Уточните запрос или выберите другую модель.';
  const usage = result.usage || {};
  const total = usage.total_tokens ?? (Number.isSafeInteger(usage.prompt_tokens) && Number.isSafeInteger(usage.completion_tokens)
    ? usage.prompt_tokens + usage.completion_tokens : undefined);
  const rows = [
    ['Модель', model.name], ['Обработка', seconds(duration)], ['Ожидание в очереди', seconds(waiting)],
    ['Токены запроса', tokenCount(usage.prompt_tokens)], ['Токены ответа', tokenCount(usage.completion_tokens)],
    ['Всего токенов', tokenCount(total)],
  ];
  // Средняя скорость по измеренному времени обработки (включая загрузку, prefill и повтор).
  const speed = Number.isSafeInteger(usage.completion_tokens) && duration >= 50
    ? usage.completion_tokens / (duration / 1000) : 0;
  if (answer && Number.isFinite(speed) && speed > 0) rows.push(['Средняя скорость', speed.toFixed(2).replace('.', ',') + ' ток/с']);
  if (result.generation_attempts > 1) rows.push(['Попыток', String(result.generation_attempts)]);
  if (result.choices?.[0]?.finish_reason === 'length') rows.push(['Завершение', 'Достигнут лимит ответа']);
  return {
    title: answer ? 'Ответ модели' : 'Ошибка генерации', icon: answer ? 'bot' : 'error', markup: answerActions,
    body: paragraphs(answer || emptyMessage) + details('Статистика генерации', table(rows)),
    text: (answer || emptyMessage) + '\n\nСтатистика генерации\n' + rows.map(([key, value]) => key + ': ' + value).join('\n'),
  };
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
      const state = !installed(cfg, model) ? 'Скачать' : model.id === current.id ? 'Активна' : 'На сервере';
      return { model, fit, state };
    });
    const details = rows.map(({model,fit,state}) =>
      (fit.recommended ? '🟢 ' : '🔴 ') + model.name + ' · ' + state + '\n' +
      model.quant + ' · ' + formatMB(model.bytes) + ' · ' + fit.ram + ' МБ RAM\n' + model.description);
    const progress = manager.progress;
    const pending = progress ? 'Сейчас: ' + modelById(progress.id).name + ' — ' +
      (progress.phase === 'downloading' ? Math.floor(progress.bytes/modelById(progress.id).bytes*100) + '%' : 'проверка') : '';
    const hardwareText = 'Доступно RAM: ' + hardware.available_mb + ' МБ · CPU: ' + hardware.cores +
      (hardware.memory_limit_mb ? ' · лимит движка: ' + hardware.memory_limit_mb + ' МБ' : '');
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

  async function modelMenu(chat, model, options = {}) {
    if (!installed(cfg, model)) return modelsMenu(chat);
    const active = selected().id === model.id;
    const rows = [
      ['ID модели', model.id],
      ['Статус', active ? 'Активна' : 'Установлена'],
      ['Квантизация', model.quant],
      ['Размер', formatMB(model.bytes)],
    ];
    const markup = {inline_keyboard: [
      [{text:'Скопировать ID модели',copy_text:{text:model.id},style:'primary'}],
      ...(active ? [] : [[button('Сделать активной','selectmodel:'+model.id,'success','success')]]),
      [button('← Модели','models')], ...back.inline_keyboard,
    ]};
    const notice = options.notice || '';
    return panel(chat, {title:model.name, icon:'bot', markup, editId:options.editId,
      body:(notice ? paragraphs(notice) : '') + table(rows),
      text:[notice,...rows.map(([key,value])=>key+': '+value)].filter(Boolean).join('\n')});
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
      if (result.ok) {
        return modelMenu(chat, model, {editId:message?.message_id,
          notice:'Модель выбрана. Движок загрузит её при следующем запросе.'});
      }
      const text='Не удалось проверить или скачать '+model.name+'. Прежний выбор сохранён. Проверьте место на диске и доступ к Hugging Face.';
      await panel(chat,{title:'Не удалось сменить модель',icon:'error',
        body:paragraphs(text),text,markup:modelActions,editId:message?.message_id});
    }).catch(()=>{});
  }
  const keysBack={inline_keyboard:[[button('← API-ключи','keys')],...back.inline_keyboard]};
  async function keysMenu(chat, owner, page=0, notice='') {
    const keys=store.list(owner);
    const perPage=10;
    page=Math.max(0,Math.min(page,Math.ceil(keys.length/perPage)-1));
    const visible=keys.slice(page*perPage,(page+1)*perPage);
    const text=[notice,'Активных ключей: '+keys.length,keys.length?'Выберите нужный ключ.':'Создайте первый ключ.'].filter(Boolean).join('\n');
    const navigation=[];
    if (page>0) navigation.push(button('←','keys:'+(page-1)));
    if ((page+1)*perPage<keys.length) navigation.push(button('→','keys:'+(page+1)));
    return panel(chat,{title:'API-ключи',icon:'key',text,body:paragraphs(text),markup:{inline_keyboard:[
      [button('Создать ключ','newkey','add','primary')],
      ...visible.map(key=>[button(key.label+' · #'+key.id,'key:'+key.id,'key')]),
      ...(navigation.length?[navigation]:[]),...back.inline_keyboard
    ]}});
  }
  async function keyMenu(chat, owner, keyId, notice='') {
    const key=store.get(keyId,owner);
    if (!key?.active) return send(chat,'Ключ не найден или уже отозван.',keysBack,'error');
    const usage=store.usage(keyId);
    const token=store.secret(keyId,owner);
    const rows=[['Проект',key.label],['Ключ',key.prefix+'…'],['Лимит в сутки',String(key.daily)],
      ['Запросы сегодня (UTC)',usage.requests+'/'+key.daily]];
    const hint=token?'Не передавайте ключ посторонним.':'Полный ключ не сохранён. Можно привязать ранее сохранённый оригинал или создать новый ключ.';
    const markup={inline_keyboard:[
      token?[{text:'Скопировать API-ключ',copy_text:{text:token},style:'primary'}]:
        [button('Привязать сохранённый ключ','keyrestore:'+keyId,'key')],
      [button('Изменить лимит','keylimit:'+keyId,'settings')],
      [button('Отозвать ключ','keyrevoke:'+keyId,'error','danger')],
      ...keysBack.inline_keyboard
    ]};
    return panel(chat,{title:'Ключ #'+key.id,icon:'key',markup,
      body:(notice?paragraphs(notice):'')+table(rows)+paragraphs(hint),
      text:[notice,...rows.map(([k,v])=>k+': '+v),hint].filter(Boolean).join('\n')});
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
      if (!model) return modelsMenu(chat);
      return installed(cfg, model) ? modelMenu(chat, model) : chooseModel(chat, model);
    }
    if (value.startsWith('selectmodel:')) {
      const model = modelById(value.slice('selectmodel:'.length));
      if (!model || !installed(cfg, model)) return modelsMenu(chat);
      return selected().id === model.id ? modelMenu(chat, model) : chooseModel(chat, model);
    }
    if (value === 'keys' || value === '/keys' || /^keys:[0-9]+$/.test(value)) {
      return keysMenu(chat,id,Number(value.split(':')[1]) || 0);
    }
    if (/^key:[0-9]+$/.test(value)) return keyMenu(chat,id,Number(value.split(':')[1]));
    if (value==='newkey') {
      if (store.activeCount(id)>=100) return send(chat,'Достигнут лимит ключей.',keysBack,'error');
      sessions.set(id,{type:'key',expires:Date.now()+300000});
      return send(chat,'Введите название проекта (до 60 символов).',keysBack,'add');
    }
    if (/^key(revoke|confirm|limit|restore):[0-9]+$/.test(value)) {
      const keyId=Number(value.split(':')[1]);
      const key=store.get(keyId,id);
      if (!key?.active) return send(chat,'Ключ не найден или уже отозван.',keysBack,'error');
      const keyBack={inline_keyboard:[[button('← Ключ','key:'+keyId)],...keysBack.inline_keyboard]};
      if (value.startsWith('keyrevoke:')) return send(chat,'Отозвать ключ «'+key.label+'»? Запросы с этим ключом перестанут работать.',{
        inline_keyboard:[[button('Подтвердить отзыв','keyconfirm:'+keyId,'error','danger')],...keyBack.inline_keyboard]
      },'key');
      if (value.startsWith('keyconfirm:')) {
        const revoked=store.revoke(keyId,id);
        return keysMenu(chat,id,0,revoked?'Ключ отозван.':'Ключ не найден.');
      }
      const restore=value.startsWith('keyrestore:');
      sessions.set(id,{type:restore?'restore':'limit',key:keyId,expires:Date.now()+300000});
      return send(chat,restore?'Отправьте ранее сохранённый API-ключ этой записи.':'Введите новый суточный лимит (1–100000).',keyBack,'settings');
    }
    if (value==='docs' || value==='/docs' || (value.startsWith('doc:') && !Object.hasOwn(documentationSections,value.slice(4)))) {
      const rows=[['Base URL',cfg.publicUrl+'/v1'],['Авторизация','Bearer API-ключ'],['Модель API','local-ai'],['Активна',selected().name]];
      const menu={inline_keyboard:[
        [button('Методы API','doc:api','docs','primary')],
        [button('cURL · Linux','doc:curl','server'),button('curl.exe · Windows','doc:curlwin','server')],
        [button('Python','doc:python','docs')],...back.inline_keyboard,
      ]};
      const notice=cfg.publicUrl.startsWith('http:')?'HTTP не шифрует ключи и данные. Используйте доверенную сеть.':'';
      return panel(chat,{title:'Документация API',icon:'docs',
        body:table(rows)+(notice?'<footer>'+escapeHtml(notice)+'</footer>':''),
        text:rows.map(([k,v])=>k+': '+v).join('\n')+(notice?'\n\n'+notice:''),markup:menu});
    }
    if (value.startsWith('doc:') && Object.hasOwn(documentationSections, value.slice(4))) {
      const markup={inline_keyboard:[[button('← Документация','docs','docs')],...back.inline_keyboard]};
      return panel(chat,await documentationPanel(value.slice(4),cfg.publicUrl,markup));
    }
    if (value==='stats') {
      const text=store.list(id).filter(k=>k.active).map(k=>{
        const u=store.usage(k.id);
        return '#'+k.id+' '+k.label+'\nЗапросы: '+u.requests+'/'+k.daily+' · ошибки: '+u.errors+'\nТокены: '+(u.prompt_tokens+u.completion_tokens);
      }).join('\n\n');
      return panel(chat,{title:'Статистика за сегодня (UTC)',icon:'stats',body:paragraphs(text||'Нет ключей'),text:text||'Нет ключей',markup:back});
    }
    if (value==='status' || value==='settings' || value==='pause' || value==='resume') {
      if (value==='pause' || value==='resume') store.pause(value==='pause');
      const paused=store.paused();
      const d=await resources();
      const state={idle:'Выгружена',loading:'Загружается',ready:'В памяти',stopping:'Выгружается'}[d.status]||'Недоступен';
      const rows=[['Выбрана',selected().name],['В движке',modelById(d.model)?.name||'—'],['Движок',state],
        ['Генерация',paused?'Приостановлена':'Включена'],['Очередь',queue.size+'/'+cfg.maxQueue],
        ['Доступно RAM',d.available_mb+' МБ'],['API',cfg.publicUrl]];
      const markup={inline_keyboard:[
        [button(paused?'Включить генерацию':'Приостановить генерацию',paused?'resume':'pause',paused?'success':'error',paused?'success':'danger')],
        [button('Обновить состояние','status','stats')],...back.inline_keyboard,
      ]};
      const notice=value==='pause'?'Новые запросы приостановлены; активный запрос завершится.':value==='resume'?'Генерация включена.':'';
      return panel(chat,{title:'Состояние сервера',icon:'server',
        body:table(rows)+(notice?paragraphs(notice):''),text:rows.map(([k,v])=>k+': '+v).join('\n')+(notice?'\n\n'+notice:''),markup});
    }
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
        if(store.activeCount(id)>=100)return send(chat,'Достигнут лимит ключей.',keysBack,'error');
        const key=store.create(label,id,cfg.dailyLimit);
        return keyMenu(chat,id,key.id,'Ключ создан.');
      }
      if(session.type==='limit'){
        const daily=Number(value);
        if(!Number.isInteger(daily)||daily<1||daily>100000)return send(chat,'Некорректный лимит.',back,'error');
        const updated = store.limit(session.key, id, daily);
        return keyMenu(chat,id,session.key,updated?'Лимит изменён.':'Ключ не найден.');
      }
      if(session.type==='restore'){
        const restored=store.restoreSecret(session.key,id,value.trim());
        // В личном чате стараемся удалить сообщение с открытым ключом.
        await call('deleteMessage',{chat_id:chat,message_id:msg.message_id}).catch(()=>{});
        return keyMenu(chat,id,session.key,restored?'Ключ привязан.':'Не удалось привязать: ключ не совпадает.');
      }
      if(session.type==='test'){
        if(testing.has(id)||store.paused())return send(chat,'Генерация занята или выключена.',back,'error');
        try{
          const model=selected();
          const payload=validate({model:model.id,messages:botMessages(value)},cfg);
          queue.assertSpace(); testing.add(id);
          const queuedAt=performance.now();
          let startedAt;
          const task=queue.add(async ()=>{
            if(store.paused())throw new HttpError(503,'Генерация приостановлена.','paused');
            startedAt=performance.now();
            const result=await generate(payload,cfg,signal);
            return {result,duration:performance.now()-startedAt,waiting:startedAt-queuedAt};
          },signal);
          const outcome=task.then(data=>({data}),error=>({error,duration:startedAt===undefined?null:performance.now()-startedAt,waiting:startedAt===undefined?null:startedAt-queuedAt}));
          const progress=await panel(chat,{title:'Обработка запроса',icon:'chat',
            body:paragraphs(model.name+'\nЗапрос в очереди или уже обрабатывается.'),
            text:model.name+'\nЗапрос в очереди или уже обрабатывается.'}).catch(()=>null);
          void outcome.then(async ({data,error,duration,waiting})=>{
            if(signal.aborted)return;
            if(error) {
              if(error.code==='empty_model_response' && duration!==null) {
                return panel(chat,{...answerPanel(model,{usage:error.usage},duration,waiting),editId:progress?.message_id});
              }
              const text=error instanceof HttpError ? error.message : 'Не удалось выполнить запрос.';
              return panel(chat,{title:'Ошибка генерации',icon:'error',body:paragraphs(text),text,markup:answerActions,editId:progress?.message_id});
            }
            return panel(chat,{...answerPanel(model,data.result,data.duration,data.waiting),editId:progress?.message_id});
          }).catch(()=>{}).finally(()=>testing.delete(id));
        }catch(error){testing.delete(id);return send(chat,error instanceof HttpError ? error.message : 'Не удалось принять запрос.',answerActions,'error');}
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
