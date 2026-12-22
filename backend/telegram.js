import { gpuStatus } from './gpu.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { version } from './config.js';
import { availableParallelism, freemem } from 'node:os';
import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';
import { categories, categoryModels, modelCategory, searchModels } from './model-search.js';
import { searchOllama, ollamaSearchUrl } from './ollama-search.js';
import { verifyIntegrity } from './integrity.js';
import { deleteModels, storedModel } from './model-storage.js';
import { auxiliaryModels } from './auxiliary.js';
import { activeModel, modelById, installed, recommendation, ModelManager } from './models.js';
import { createPanelSender, escapeHtml, paragraphs, table, details } from './rich.js';
import { mediaById, mediaInstalled, mediaRecommendation, MediaModelManager } from './media-models.js';
import { checkUpdate, updateState, requestUpdate } from './updates.js';
import { converse, dialogLifetime, rememberTurn } from './dialog.js';
import { HttpError } from './http.js';
import { completionText } from './completion.js';
import { documentationSections, documentationPanel } from './documentation.js';
export { readDocumentation } from './documentation.js';
import { button, createTelegramSender } from './emoji.js';

const keyboard = {
  inline_keyboard: [
    [button('Общение с ИИ','chat','chat','primary')],
    [button('API-ключи', 'keys', 'key'), button('Документация', 'docs', 'docs')],
    [button('Модели', 'models', 'bot'), button('Состояние сервера', 'status', 'server')],
    [button('Статистика', 'stats', 'stats')],
  ],
};
const navigate = (label, action) => ({inline_keyboard:[[button('← '+label,action)]]});
const back = navigate('Главное меню','menu');
const keysBack = navigate('API-ключи','keys');
const statusBack = navigate('Состояние','status');
const modelsBack = navigate('Каталог моделей','models');
const pageSize = 6;
const categoryBack = (category,model) => {
  const index=model?categoryModels(category).findIndex(item=>item.id===model.id):-1;
  const page=index>=0?Math.floor(index/pageSize):0;
  return navigate(categories[category],'models:'+category+(page?':'+page:''));
};
const formatMB = bytes => bytes>=1000000000 ? (bytes/1000000000).toFixed(2).replace('.',',')+' ГБ' : (bytes/1000000).toFixed(0)+' МБ';
const seconds = ms => (ms / 1000).toFixed(2).replace('.', ',') + ' с';
const tokenCount = value => Number.isSafeInteger(value) && value >= 0 ? String(value) : '—';

export function answerPanel(model, result, duration, waiting, markup=back, pruned=false) {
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
    title: answer ? 'Ответ модели' : 'Ошибка генерации', icon: answer ? 'bot' : 'error', markup,
    body: paragraphs(answer || emptyMessage) + details('Статистика генерации', table(rows)) + (pruned?'<footer>Старые сообщения исключены из контекста.</footer>':''),
    text: (answer || emptyMessage) + '\n\nСтатистика генерации\n' + rows.map(([key, value]) => key + ': ' + value).join('\n')+(pruned?'\nСтарые сообщения исключены из контекста.':''),
  };
}

export async function startBot({cfg,store,queue,signal}) {
  const endpoint = 'https://api.telegram.org/bot' + cfg.botToken;
  const sessions = new Map();
  const searches = new Map();
  const confirmations = new Map();
  const dialogs = new Map();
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
  const mediaManager = new MediaModelManager(cfg);
  let verification=null;
  const activeDownload = () => manager.progress || mediaManager.progress || verification;
  const modelEntry = id => modelById(id) || mediaById(id);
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
    const rows = [['Модель', model?.name||'Не выбрана'], ['Генерация', store.paused() ? 'Приостановлена' : 'Включена'],
      ['Очередь', queue.size + '/' + cfg.maxQueue]];
    return panel(chat, { title:'Сухарик AI', icon:'bot', markup:keyboard,
      body:'<p>Локальный ИИ · v' + escapeHtml(version) + '</p>' + table(rows) + '<footer>Управление API и моделями</footer>',
      text:'Версия ' + version + '\n' + rows.map(([k,v])=>k+': '+v).join('\n') });
  }

  async function modelsMenu(chat) {
    const rows = Object.entries(categories).map(([category,label])=>{
      const catalog = categoryModels(category);
      const count = catalog.filter(model=>category==='text'?installed(cfg,model):mediaInstalled(cfg,model)).length;
      return [label, count+'/'+catalog.length+' установлено'];
    });
    const text='Выберите тип модели. Ничего не скачивается без подтверждения.';
    return panel(chat,{title:'Каталог моделей',icon:'bot',
      body:table(rows)+paragraphs(text),text:rows.map(([k,v])=>k+': '+v).join('\n')+'\n\n'+text,
      markup:{inline_keyboard:[[button('Поиск моделей','modelsearch',undefined,'primary')],
        ...Object.entries(categories).map(([id,label])=>[button(label,'models:'+id)]),
        [button('Удалить все модели','deleteall',undefined,'danger')],...back.inline_keyboard]}});
  }

  async function categoryMenu(chat,category,page=0) {
    if (!Object.hasOwn(categories,category)) return modelsMenu(chat);
    const hardware=await resources();
    const isText=category==='text';
    const catalog=categoryModels(category);
    const pages=Math.max(1,Math.ceil(catalog.length/pageSize));
    page=Math.max(0,Math.min(pages-1,Number.isSafeInteger(page)?page:0));
    const rows=catalog.slice(page*pageSize,(page+1)*pageSize).map(model=>{
      const onDisk=isText?installed(cfg,model):mediaInstalled(cfg,model);
      const fit=isText?recommendation(model,hardware,cfg.context).recommended:mediaRecommendation(model,hardware);
      const state=onDisk?(isText&&selected()?.id===model.id?'Активна':'Установлена'):'Не установлена';
      return {model,fit,state,onDisk};
    });
    const descriptions=rows.map(({model,fit,state})=>
      (fit?'🟢 ':'🔴 ')+model.name+' · '+state+'\n'+formatMB(model.bytes)+' · '+(model.quant||model.format)+'\n'+(model.ollamaTag?'Ollama · ':'')+model.description);
    const progress=activeDownload();
    const running=progress?modelEntry(progress.id):null;
    const pending=running?(progress.phase==='verifying'?'Проверка: ':'Загрузка: ')+running.name+' · '+Math.floor(progress.bytes/running.bytes*100)+'%':'';
    const pageText=pages>1?'Модели '+(page*pageSize+1)+'–'+Math.min((page+1)*pageSize,catalog.length)+' из '+catalog.length:'';
    const hardwareText=['Доступно RAM: '+hardware.available_mb+' МБ · CPU: '+hardware.cores,pageText].filter(Boolean).join('\n');
    const pagination=[];
    if (page>0) pagination.push(button('◀ Предыдущая','models:'+category+':'+(page-1)));
    if (page+1<pages) pagination.push(button('Следующая →','models:'+category+':'+(page+1)));
    const legend='🟢 Рекомендуется · 🔴 повышенные требования. Цвет не запрещает скачивание.';
    const note=isText?'':category==='voice'?'Скачайте файлы голосов. Для API синтеза требуется настроить PIPER_BIN на сервере.':
      category==='stt'?'Whisper: преобразование речи в текст. Для API требуется настроить WHISPER_BIN на сервере.':
      'Файлы для отдельного видеодвижка. Для генерации требуется GPU; видеодвижок и API пока не подключены.';
    const text=[hardwareText,...descriptions,pending,legend,note].filter(Boolean).join('\n\n');
    return panel(chat,{title:categories[category],icon:'bot',
      body:paragraphs(hardwareText)+descriptions.map(item=>'<hr/>'+paragraphs(item)).join('')+
        (pending?paragraphs(pending):'')+'<footer>'+escapeHtml(legend)+'</footer>'+(note?paragraphs(note):''),text,
      markup:{inline_keyboard:[
        ...rows.map(({model,fit,state,onDisk})=>[button(model.name+(state==='Активна'?' ✓':onDisk?' · Установлена':' ↓'),
          'model:'+model.id,undefined,fit?'success':'danger')]),
        ...(pagination.length?[pagination]:[]),
        ...(progress?[[button('Обновить статус','models:'+category+':'+page,'stats')]]:[]),...modelsBack.inline_keyboard]}});
  }

  async function searchPrompt(chat,id) {
    searches.delete(id);
    sessions.set(id,{type:'modelsearch',expires:Date.now()+300000});
    const text='Введите название, ID, тег Ollama или тип модели. Например: Qwen, Whisper, русский, распознавание речи.';
    return panel(chat,{title:'Поиск моделей',icon:'bot',body:paragraphs(text),text,markup:modelsBack});
  }

  function searchNavigation(search,page) {
    return navigate('Результаты поиска','searchresults:'+search.token+':'+page);
  }

  async function searchResults(chat,search,page=0) {
    const count=search.models.length;
    const pages=Math.max(1,Math.ceil(count/pageSize));
    page=Math.max(0,Math.min(pages-1,Number.isSafeInteger(page)?page:0));
    const hardware=count?await resources():null;
    const rows=search.models.slice(page*pageSize,(page+1)*pageSize).map((model,index)=>{
      const category=modelCategory(model);
      const isText=category==='text';
      const onDisk=isText?installed(cfg,model):mediaInstalled(cfg,model);
      const fit=isText?recommendation(model,hardware,cfg.context).recommended:mediaRecommendation(model,hardware);
      const state=onDisk?(isText&&selected()?.id===model.id?'Активна':'Установлена'):'Не установлена';
      return {model,category,fit,state,index:page*pageSize+index};
    });
    const header='Запрос: '+search.query+'\n'+(count?'Найдено: '+count+' · '+(page*pageSize+1)+'–'+Math.min((page+1)*pageSize,count):'Ничего не найдено. Попробуйте другое название или тег.');
    const descriptions=rows.map(({model,category,fit,state})=>
      (fit?'🟢 ':'🔴 ')+model.name+' · '+state+'\n'+categories[category]+' · '+formatMB(model.bytes)+'\n'+model.id);
    const pagination=[];
    if (page>0) pagination.push(button('◀ Предыдущая','searchresults:'+search.token+':'+(page-1)));
    if (page+1<pages) pagination.push(button('Следующая →','searchresults:'+search.token+':'+(page+1)));
    const legend=count?'🟢 Рекомендуется · 🔴 повышенные требования. Цвет не запрещает скачивание.':'';
    return panel(chat,{title:'Результаты поиска',icon:'bot',
      body:paragraphs(header)+descriptions.map(item=>'<hr/>'+paragraphs(item)).join('')+(legend?'<footer>'+escapeHtml(legend)+'</footer>':''),
      text:[header,...descriptions,legend].filter(Boolean).join('\n\n'),
      markup:{inline_keyboard:[
        ...rows.map(({model,fit,state,index})=>[button(model.name+(state==='Активна'?' ✓':state==='Установлена'?' · Установлена':' ↓'),
          'searchmodel:'+search.token+':'+index,undefined,fit?'success':'danger')]),
        ...(pagination.length?[pagination]:[]),
        [button('Искать в Ollama','ollamasearch:'+search.token+':1','bot','primary')],
        [button('Новый поиск','modelsearch')],...modelsBack.inline_keyboard
      ]}});
  }

  async function remoteSearch(chat,search,page) {
    const nav=navigate('Локальные результаты','searchresults:'+search.token+':0');
    const url=ollamaSearchUrl(search.query,page);
    try {
      const result=await searchOllama(search.query,page,signal);
      const rows=result.models.map(model=>[{text:model.name,url:model.url}]);
      const pagination=[];
      if (page>1) pagination.push(button('◀ Предыдущая','ollamasearch:'+search.token+':'+(page-1)));
      if (result.hasMore&&page<100) pagination.push(button('Следующая →','ollamasearch:'+search.token+':'+(page+1)));
      const text='Запрос: '+search.query+'\nСтраница '+page+' · '+result.models.length+' результатов.\nВыберите модель, чтобы открыть официальный сайт. Для установки через бота используйте проверенные модели локального каталога.';
      return panel(chat,{title:'Публичный каталог Ollama',icon:'bot',body:paragraphs(text),text,markup:{inline_keyboard:[
        ...rows,...(pagination.length?[pagination]:[]),[{text:'Открыть поиск на сайте',url}],...nav.inline_keyboard]}});
    } catch {
      return send(chat,'Не удалось получить результаты Ollama. Попробуйте снова или откройте поиск на сайте.',{
        inline_keyboard:[[{text:'Открыть поиск Ollama',url}],...nav.inline_keyboard]
      },'error');
    }
  }

  async function checkIntegrity(chat,model) {
    const nav=categoryBack(modelCategory(model),model);
    if (activeDownload() || queue.maintenance) return send(chat,'Дождитесь окончания обслуживания моделей.',nav,'settings');
    verification={id:model.id,bytes:0,phase:'verifying'};
    const task=verifyIntegrity(cfg,model,signal,bytes=>{if(verification)verification.bytes=bytes;});
    const result=task.then(value=>({value}),()=>({error:true}));
    const progress=await panel(chat,{title:'Проверка целостности',icon:'settings',
      body:paragraphs(model.name+'\nСверяем размер и SHA-256 всех файлов.'),text:model.name+'\nСверяем размер и SHA-256 всех файлов.',markup:nav}).catch(()=>null);
    void result.then(async ({value,error})=>{
      if (signal.aborted) return;
      if (error) return send(chat,'Не удалось завершить проверку.',nav,'error');
      const text=value.ok?'Размер и SHA-256 совпадают. Проверено файлов: '+value.checked:
        'Целостность нарушена. Удалите и скачайте модель повторно.\n'+value.failures.map(item=>item.file+': '+item.reason).join('\n');
      return panel(chat,{title:value.ok?'Целостность подтверждена':'Модель повреждена',icon:value.ok?'success':'error',
        body:paragraphs(text),text,markup:{inline_keyboard:[[button('Карточка модели','model:'+model.id)],...nav.inline_keyboard]},editId:progress?.message_id});
    }).catch(()=>{}).finally(()=>{verification=null;});
  }

  async function modelMenu(chat,model,options={}) {
    const category=model.category||'text';
    const isText=category==='text';
    const onDisk=isText?installed(cfg,model):mediaInstalled(cfg,model);
    const active=isText&&onDisk&&selected()?.id===model.id;
    const rows=[
      [isText?'ID модели':'ID пакета',model.id],
      ['Статус',active?'Активна':onDisk?'Установлена':'Не установлена'],
      [isText?'Квантизация':'Формат',model.quant||model.format],
      ['Размер',formatMB(model.bytes)],
      ...(model.ram?[['Оценка RAM',model.ram+' МБ']]:[]),
      ...(model.ollamaTag?[['Тег Ollama',model.ollamaTag],['Лицензия',model.license]]:[]),
      ...(model.language?[['Языки',model.language]]:[]),
      ...(model.engine?[['Движок',model.engine]]:[]),
      ...(!isText&&model.license?[['Лицензия',model.license]]:[]),
    ];
    const note=[options.notice,model.description,model.note,
      model.ollamaTag?'Веса GGUF из Ollama запускаются через llama.cpp. Оценка RAM ориентировочная; учитывайте лимит движка.':'',
      model.chatTemplate?.endsWith('-no-think')?'Настроена обычная текстовая генерация без режима размышлений.':''
    ].filter(Boolean).join('\n\n');
    const actions=[];
    if (onDisk) {
      actions.push([{text:isText?'Скопировать ID модели':'Скопировать ID пакета',copy_text:{text:model.id},style:'primary'}]);
      if (isText&&!active) actions.push([button('Сделать активной',options.selectAction||'selectmodel:'+model.id,'success','success')]);
    } else {
      actions.push([button(isText?'Установить модель':'Скачать файлы · '+formatMB(model.bytes),options.installAction||'installmodel:'+model.id,'add','primary')]);
    }
    if (await storedModel(cfg,model)) actions.push([button('Проверить целостность','verify:'+model.id,'settings')]);
    if (await storedModel(cfg,model)) actions.push([button('Удалить модель','deletemodel:'+model.id,undefined,'danger')]);
    if (model.ollamaTag) actions.push([{text:'Источник Ollama и лицензия',url:'https://ollama.com/library/'+model.ollamaTag}]);
    else if (!isText) actions.push([{text:'Источник и условия использования',url:'https://huggingface.co/'+model.repo}]);
    return panel(chat,{title:model.name,icon:'bot',editId:options.editId,
      body:table(rows)+(note?paragraphs(note):''),
      text:[...rows.map(([k,v])=>k+': '+v),note].filter(Boolean).join('\n'),
      markup:{inline_keyboard:[...actions,...(options.nav||categoryBack(category,model)).inline_keyboard]}});
  }

  async function chooseModel(chat,model,options={}) {
    const category=model.category||'text';
    const isText=category==='text';
    const nav=options.nav||categoryBack(category,model);
    if (queue.maintenance) return send(chat,'Выполняется обслуживание моделей.',nav,'settings');
    if (activeDownload()) return send(chat,'Уже выполняется загрузка или проверка модели.',nav,'settings');
    const wasInstalled=isText?installed(cfg,model):mediaInstalled(cfg,model);
    if (!isText&&wasInstalled) return modelMenu(chat,model,options);
    const task=isText?manager.select(model,signal):mediaManager.install(model,signal);
    const outcome=task.then(()=>({ok:true}),error=>({ok:false,error}));
    const title=wasInstalled?'Проверка модели':'Загрузка модели';
    const text=model.name+' · '+formatMB(model.bytes)+'\nПроверяем размер и SHA-256. Активная текстовая модель остаётся доступна до завершения.';
    let message;
    try {
      message=await panel(chat,{title,icon:'bot',text,body:paragraphs(text),markup:nav});
    } catch {}
    let progressEdit;
    const progressTimer=setInterval(()=>{
      const p=activeDownload();
      if (progressEdit||!message?.message_id||p?.id!==model.id||p.phase!=='downloading') return;
      const progressText=model.name+' · '+Math.floor(p.bytes/model.bytes*100)+'%\n'+formatMB(p.bytes)+' из '+formatMB(model.bytes);
      progressEdit=panel(chat,{title:'Загрузка модели',icon:'bot',body:paragraphs(progressText),text:progressText,markup:nav,
        editId:message.message_id,editOnly:true}).catch(()=>{}).finally(()=>{progressEdit=undefined;});
    },15000);
    progressTimer.unref();
    void outcome.then(async result=>{
      clearInterval(progressTimer);
      await progressEdit;
      if (signal.aborted) return;
      if (result.ok) return modelMenu(chat,model,{...options,editId:message?.message_id,notice:isText?
        'Модель выбрана. Движок загрузит её при следующем запросе.':
        category==='stt'?'Файлы скачаны и проверены. Для распознавания речи нужен отдельный движок whisper.cpp.':'Файлы скачаны и проверены. Для генерации нужен отдельный движок.'});
      const reason=result.error?.message==='На диске недостаточно места.'?'На диске недостаточно места.':'Не удалось скачать или проверить файлы. Проверьте место на диске и доступ к источнику модели.';
      await panel(chat,{title:'Ошибка установки',icon:'error',body:paragraphs(reason),text:reason,markup:nav,editId:message?.message_id});
    }).catch(()=>{});
  }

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
    let access='Все модели';
    if (key.allowed_models!==null&&key.allowed_models!==undefined) {try {access=JSON.parse(key.allowed_models).join(', ')||'Нет доступа';} catch {access='Нет доступа';}}
    const rows=[['Проект',key.label],['Ключ',key.prefix+'…'],['Лимит в сутки',String(key.daily)],['Доступ к моделям',access],
      ['Запросы сегодня (UTC)',usage.requests+'/'+key.daily]];
    const hint=token?'Не передавайте ключ посторонним.':'Полный ключ не сохранён. Можно привязать ранее сохранённый оригинал или создать новый ключ.';
    const markup={inline_keyboard:[
      token?[{text:'Скопировать API-ключ',copy_text:{text:token},style:'primary'}]:
        [button('Привязать сохранённый ключ','keyrestore:'+keyId,'key')],
      [button('Изменить лимит','keylimit:'+keyId,'settings'),button('Доступ к моделям','keyaccess:'+keyId)],
      [button(key.prefix.startsWith('cyx_')?'Перевыпустить в sk-':'Перевыпустить ключ','keyrotate:'+keyId,'settings')],
      [button('Отозвать ключ','keyrevoke:'+keyId,'error','danger')],
      ...keysBack.inline_keyboard
    ]};
    return panel(chat,{title:'Ключ #'+key.id,icon:'key',markup,
      body:(notice?paragraphs(notice):'')+table(rows)+paragraphs(hint),
      text:[notice,...rows.map(([k,v])=>k+': '+v),hint].filter(Boolean).join('\n')});
  }
  async function statusMenu(chat,notice='') {
    const paused=store.paused();
    const d=await resources();
    const state={idle:'Выгружена',loading:'Загружается',ready:'В памяти',stopping:'Выгружается'}[d.status]||'Недоступен';
    const rows=[['Версия',version],['Выбрана',(selected()?.name||'Не выбрана')],['В движке',modelById(d.model)?.name||'—'],['Движок',state],
      ['Вычисления',d.status==='unavailable'?'Недоступно':gpuStatus(d.gpu,d.active_backend,d.gpu_fallback,d.gpu_mode)],
      ['Генерация',paused?'Приостановлена':'Включена'],['Очередь',queue.size+'/'+cfg.maxQueue],
      ['Доступно RAM',d.available_mb+' МБ'],['API',cfg.publicUrl]];
    const markup={inline_keyboard:[
      [button(paused?'Включить генерацию':'Приостановить генерацию',paused?'resume':'pause',paused?'success':'error',paused?'success':'danger')],
      [button('Проверить обновление','update:check','settings'),button('Обновить состояние','status','stats')],
      ...back.inline_keyboard,
    ]};
    return panel(chat,{title:'Состояние сервера',icon:'server',body:table(rows)+(notice?paragraphs(notice):''),
      text:rows.map(([k,v])=>k+': '+v).join('\n')+(notice?'\n'+notice:''),markup});
  }

  async function updatesMenu(chat,notice='',known) {
    const local=await updateState();
    let latest=known;
    if (!latest) {
      try { latest=await checkUpdate(); }
      catch(error) { notice=[notice,error.message].filter(Boolean).join('\n'); }
    }
    const result={running:'Выполняется',installed:'Установлено успешно','up-to-date':'Обновлений не было',failed:'Обновление завершилось ошибкой'};
    const rows=[['Установлена',version],['В GitHub',latest?.latest||'Не удалось проверить'],
      ['Состояние',local.running?'Выполняется':local.requested?'Ожидает запуска':latest?.available?'Доступна новая версия':latest?'Актуальная версия':'Неизвестно'],
      ['Последний результат',local.state?.state==='running'&&!local.running?'Не завершилось':result[local.state?.state]||'—']];
    const hint=local.enabled?'':'Для установки через бота один раз выполните на сервере: sudo bash scripts/enable-bot-updates.sh';
    const markup={inline_keyboard:[
      ...(latest?.available&&local.enabled&&!local.running&&!local.requested?[[button('Установить '+latest.latest,'update:install','add','primary')]]:[]),
      [button('Проверить снова','update:check','stats')],...statusBack.inline_keyboard,
    ]};
    const extra=[notice,hint].filter(Boolean).join('\n\n');
    return panel(chat,{title:'Обновление проекта',icon:'settings',body:table(rows)+(extra?paragraphs(extra):''),
      text:rows.map(([k,v])=>k+': '+v).join('\n')+(extra?'\n\n'+extra:''),markup});
  }
  async function confirmAction(chat,id,action,model,key) {
    const token=randomBytes(8).toString('hex');
    confirmations.set(id,{token,action,model,key,expires:Date.now()+120000});
    const nav=action==='rotate'?navigate('Ключ','key:'+key):model?categoryBack(modelCategory(model),model):modelsBack;
    const message=action==='rotate'?'Перевыпустить API-ключ? Старый ключ перестанет работать, ID проекта, лимиты и статистика сохранятся.':
      model?'Удалить «'+model.name+'» с сервера, включая незавершённые файлы? Модель можно скачать снова.':
      'Удалить все модели, включая Gemma, голосовые, видео и файлы распознавания речи? API-ключи и настройки останутся. Генерация будет недоступна до загрузки текстовой модели.';
    return panel(chat,{title:action==='rotate'?'Перевыпуск ключа':'Удаление моделей',icon:'error',
      body:paragraphs(message),text:message,markup:{inline_keyboard:[
        [button(action==='rotate'?'Перевыпустить':'Подтвердить удаление','confirm:'+token,undefined,'danger')],
        ...nav.inline_keyboard
      ]}});
  }

  function closeDialog(id) {
    const dialog=dialogs.get(id);
    if (!dialog) return;
    dialogs.delete(id);
    clearTimeout(dialog.expiration);
    dialog.history.length=0;
    dialog.pending?.controller.abort();
  }

  function touchDialog(id,dialog) {
    clearTimeout(dialog.expiration);
    dialog.expiration=setTimeout(()=>{
      if (dialogs.get(id)===dialog) closeDialog(id);
    },dialogLifetime);
    dialog.expiration.unref();
  }

  function stopActions(dialog,pending) {
    return {inline_keyboard:[[button('Остановить','chat:stop:'+dialog.token+':'+pending.token,undefined,'danger')]]};
  }

  function dialogActions(dialog) {
    return {inline_keyboard:[
      [button('Новый диалог','chat:new:'+dialog.token,'chat','primary'),button('Сменить модель','chat:change:'+dialog.token)],
      ...back.inline_keyboard
    ]};
  }

  async function chatModels(chat,page=0) {
    const models=categoryModels('text').filter(model=>installed(cfg,model));
    if (!models.length) {
      const text='Сначала установите текстовую модель через каталог.';
      return panel(chat,{title:'Выбор модели',icon:'bot',body:paragraphs(text),text,
        markup:{inline_keyboard:[[button('Каталог моделей','models','bot','primary')],...back.inline_keyboard]}});
    }
    const hardware=await resources();
    const pages=Math.ceil(models.length/pageSize);
    page=Math.max(0,Math.min(pages-1,Number.isSafeInteger(page)?page:0));
    const visible=models.slice(page*pageSize,(page+1)*pageSize);
    const pagination=[];
    if (page>0) pagination.push(button('◀ Предыдущая','chat:models:'+(page-1)));
    if (page+1<pages) pagination.push(button('Следующая →','chat:models:'+(page+1)));
    const legend='Выберите модель для общения. Выбор не меняет активную модель API.';
    const descriptions=visible.map(model=>{
      const fit=recommendation(model,hardware,cfg.context).recommended;
      return (fit?'🟢 ':'🔴 ')+model.name+' · '+model.ram+' МБ RAM';
    });
    const text=[legend,...descriptions,'🟢 Рекомендуется · 🔴 повышенные требования.'].join('\n');
    return panel(chat,{title:'Выбор модели',icon:'chat',body:paragraphs(text),text,
      markup:{inline_keyboard:[
        ...visible.map(model=>[button(model.name,'chat:model:'+model.id,undefined,
          recommendation(model,hardware,cfg.context).recommended?'success':'danger')]),
        ...(pagination.length?[pagination]:[]),...back.inline_keyboard
      ]}});
  }

  async function openDialog(chat,id,model) {
    closeDialog(id);
    if (!model || !installed(cfg,model)) return chatModels(chat);
    const dialog={modelId:model.id,token:randomBytes(8).toString('hex'),history:[],pending:null};
    dialogs.set(id,dialog);
    touchDialog(id,dialog);
    const text='Модель: '+model.name+'\nОтправьте сообщение. Можно продолжать диалог без повторного выбора модели.';
    return panel(chat,{title:'Диалог с ИИ',icon:'chat',body:paragraphs(text),text,markup:dialogActions(dialog)});
  }

  async function askDialog(chat,id,dialog,question) {
    const model=modelById(dialog.modelId);
    if (!model || !installed(cfg,model)) {
      closeDialog(id);
      return chatModels(chat);
    }
    touchDialog(id,dialog);
    if (dialog.pending) return send(chat,'Дождитесь ответа или остановите текущий запрос.',stopActions(dialog,dialog.pending),'chat');
    if (!question?.trim()) return send(chat,'Отправьте текстовое сообщение.',dialogActions(dialog),'error');
    if (store.paused()) return send(chat,'Генерация временно приостановлена.',dialogActions(dialog),'error');
    const controller=new AbortController();
    const requestSignal=AbortSignal.any([signal,controller.signal]);
    const pending={controller,token:randomBytes(6).toString('hex')};
    const queuedAt=performance.now();
    let startedAt;
    let task;
    let releaseDelivery;
    let partial='';
    let rendered='';
    let editing;
    let done=false;
    let messageId;
    function updatePartial() {
      if (done||editing||!messageId||!partial||partial===rendered||requestSignal.aborted||dialogs.get(id)!==dialog) return;
      const limit=3500;
      const visible=Array.from(partial).slice(0,limit).join('');
      if (visible===rendered) return;
      rendered=visible;
      editing=panel(chat,{title:'Модель отвечает…',icon:'bot',body:paragraphs(visible),text:visible,
        markup:stopActions(dialog,pending),editId:messageId,editOnly:true}).catch(()=>{}).finally(()=>{editing=undefined;});
    }
    try {
      // Общая очередь с API и один активный запрос на диалог.
      queue.assertSpace();
      dialog.pending=pending;
      releaseDelivery=queue.holdDelivery();
      task=queue.add(async ()=>{
        if (store.paused()) throw new HttpError(503,'Генерация приостановлена.','paused');
        startedAt=performance.now();
        const data=await converse({dialog,question,cfg,signal:requestSignal,onDelta:delta=>{partial+=delta;}});
        return {...data,duration:performance.now()-startedAt,waiting:startedAt-queuedAt};
      },requestSignal);
    } catch(error) {
      releaseDelivery?.();
      dialog.pending=null;
      return send(chat,error instanceof HttpError?error.message:'Не удалось принять запрос.',dialogActions(dialog),'error');
    }
    const outcome=task.then(data=>({data}),error=>({error,duration:startedAt===undefined?null:performance.now()-startedAt,waiting:startedAt===undefined?null:startedAt-queuedAt}));
    const progress=await panel(chat,{title:'Обработка запроса',icon:'chat',
      body:paragraphs(model.name+'\nЗапрос в очереди или уже обрабатывается.'),
      text:model.name+'\nЗапрос в очереди или уже обрабатывается.',
      markup:stopActions(dialog,pending)}).catch(()=>null);
    messageId=progress?.message_id;
    const interval=setInterval(updatePartial,1500);
    interval.unref();
    updatePartial();
    void outcome.then(async ({data,error,duration,waiting})=>{
      done=true;clearInterval(interval);await editing;
      const current=dialogs.get(id)===dialog;
      if (dialog.pending===pending) dialog.pending=null;
      if (signal.aborted) return;
      if (!current || controller.signal.aborted) {
        if (progress?.message_id) await panel(chat,{title:'Запрос остановлен',icon:'chat',
          text:'Генерация отменена.',body:paragraphs('Генерация отменена.'),
          markup:current?dialogActions(dialog):{inline_keyboard:[]},editId:progress.message_id,editOnly:true});
        return;
      }
      touchDialog(id,dialog);
      const markup=dialogActions(dialog);
      if (error) {
        if (error.code==='empty_model_response' && duration!==null) {
          return panel(chat,{...answerPanel(model,{usage:error.usage},duration,waiting,markup),editId:progress?.message_id});
        }
        const text=error instanceof HttpError?error.message:'Не удалось выполнить запрос.';
        return panel(chat,{title:'Ошибка генерации',icon:'error',body:paragraphs(text),text,markup,editId:progress?.message_id});
      }
      // Только успешные ответы попадают в историю. Удалённый/старый диалог не оживает.
      dialog.history=data.history;
      rememberTurn(dialog,question,data.result);
      return panel(chat,{...answerPanel(model,data.result,data.duration,data.waiting,markup,data.pruned),editId:progress?.message_id});
    }).catch(()=>{}).finally(()=>{
      releaseDelivery?.();
      if (dialog.pending===pending) dialog.pending=null;
    });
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
    const dialog=dialogs.get(id);
    if ((cb || value.startsWith('/')) && !value.startsWith('confirm:')) confirmations.delete(id);
    if (dialog && !cb && !value.startsWith('/')) return askDialog(chat,id,dialog,msg.text);
    if (dialog && value==='/cancel' && !cb) {
      if (dialog.pending) {
        dialog.pending.controller.abort();
        touchDialog(id,dialog);
        return;
      }
      closeDialog(id);
      return mainMenu(chat);
    }
    if (cb && /^(?:chat:(?:new|change):[a-f0-9]{16}|chat:stop:[a-f0-9]{16}:[a-f0-9]{12})$/.test(value)) {
      const [,action,token,pendingToken]=value.split(':');
      if (!dialog || dialog.token!==token) return send(chat,'Диалог завершён. Откройте «Общение с ИИ» заново.',back,'chat');
      if (action==='stop') {
        if (dialog.pending?.token===pendingToken) {
          dialog.pending.controller.abort();
          touchDialog(id,dialog);
          return;
        }
        return send(chat,'Этот запрос уже завершён.',dialog.pending?stopActions(dialog,dialog.pending):dialogActions(dialog),'chat');
      }
      if (action==='new') return openDialog(chat,id,modelById(dialog.modelId));
      closeDialog(id);
      return chatModels(chat);
    }
    if (cb || value.startsWith('/')) closeDialog(id);
    const session = sessions.get(id);
    if (cb || value.startsWith('/')) sessions.delete(id);
    if (value==='/cancel'&&session) {
      if (session.type==='key') return keysMenu(chat,id);
      if (session.type==='limit'||session.type==='restore'||session.type==='modelaccess') return keyMenu(chat,id,session.key);
      if (session.type==='modelsearch') return modelsMenu(chat);
    }
    if (!cb && session?.type==='modelsearch' && !value.startsWith('/')) {
      if (session.expires<=Date.now()) {
        sessions.delete(id);
        return searchPrompt(chat,id);
      }
      const query=(msg.text||'').trim();
      if (!query || query.length>120 || !/[\p{L}\p{N}]/u.test(query)) {
        return send(chat,'Введите название или тег модели (до 120 символов).',modelsBack,'error');
      }
      sessions.delete(id);
      const search={token:randomBytes(6).toString('hex'),query,models:searchModels(query),expires:Date.now()+600000};
      searches.set(id,search);
      return searchResults(chat,search);
    }
    if (value==='/chat' || (cb&&['chat','test'].includes(value))) return chatModels(chat);
    if (cb && /^chat:models:[0-9]+$/.test(value)) return chatModels(chat,Number(value.split(':').at(-1)));
    if (cb && value.startsWith('chat:model:')) return openDialog(chat,id,modelById(value.slice('chat:model:'.length)));
    if (value==='/modelsearch' || (cb&&value==='modelsearch')) return searchPrompt(chat,id);
    if (cb && /^ollamasearch:[a-f0-9]{12}:[0-9]+$/.test(value)) {
      const [,token,page]=value.split(':');
      const search=searches.get(id);
      if (!search||search.token!==token||search.expires<=Date.now()) return searchPrompt(chat,id);
      search.expires=Date.now()+600000;
      return remoteSearch(chat,search,Math.max(1,Math.min(100,Number(page)||1)));
    }
    if (cb && value.startsWith('verify:')) {
      const model=modelEntry(value.slice(7));
      return model?checkIntegrity(chat,model):modelsMenu(chat);
    }
    if (cb && /^search(results|model|install|select):[a-f0-9]{12}:[0-9]+$/.test(value)) {
      const [action,token,indexString]=value.split(':');
      const search=searches.get(id);
      const index=Number(indexString);
      if (!search || search.token!==token || search.expires<=Date.now() || !Number.isSafeInteger(index)) {
        return send(chat,'Результаты поиска устарели. Начните новый поиск.',{
          inline_keyboard:[[button('Новый поиск','modelsearch',undefined,'primary')],...modelsBack.inline_keyboard]
        },'settings');
      }
      search.expires=Date.now()+600000;
      if (action==='searchresults') return searchResults(chat,search,index);
      const model=search.models[index];
      if (!model) return searchResults(chat,search);
      const options={
        nav:searchNavigation(search,Math.floor(index/pageSize)),
        installAction:'searchinstall:'+token+':'+index,
        selectAction:'searchselect:'+token+':'+index,
      };
      const isText=modelCategory(model)==='text';
      const onDisk=isText?installed(cfg,model):mediaInstalled(cfg,model);
      if (action==='searchinstall' && !onDisk || action==='searchselect' && isText && onDisk && selected()?.id!==model.id) {
        return chooseModel(chat,model,options);
      }
      return modelMenu(chat,model,options);
    }
    if (cb && /^confirm:[a-f0-9]{16}$/.test(value)) {
      const confirmation=confirmations.get(id);
      confirmations.delete(id);
      if (!confirmation || confirmation.token!==value.slice(8) || confirmation.expires<=Date.now()) {
        return send(chat,'Подтверждение устарело. Откройте нужное действие заново.',back,'error');
      }
      if (confirmation.action==='rotate') {
        const token=store.rotate(confirmation.key,id);
        return keyMenu(chat,id,confirmation.key,token?'Ключ перевыпущен. Скопируйте новый sk-ключ.':'Не удалось перевыпустить ключ.');
      }
      const model=confirmation.model;
      try {
        await deleteModels({cfg,store,queue,model,downloadActive:activeDownload});
        if (model) return modelMenu(chat,model,{notice:'Модель и незавершённые файлы удалены.'});
        return panel(chat,{title:'Модели удалены',icon:'success',body:paragraphs('Все веса удалены. API-ключи, статистика и настройки сохранены. Выберите текстовую модель для возобновления генерации.'),
          text:'Все веса удалены. API-ключи, статистика и настройки сохранены. Выберите текстовую модель для возобновления генерации.',markup:modelsBack});
      } catch (error) {
        return send(chat,error instanceof HttpError?error.message:'Не удалось полностью удалить файлы. Проверьте права и повторите удаление.',modelsBack,'error');
      }
    }
    // Любое другое действие отменяет выданное ранее подтверждение.
    if (cb || value.startsWith('/')) confirmations.delete(id);
    if (cb && value==='deleteall') return confirmAction(chat,id,'delete');
    if (cb && value.startsWith('deletemodel:')) {
      const model=modelEntry(value.slice('deletemodel:'.length));
      return model?confirmAction(chat,id,'delete',model):modelsMenu(chat);
    }
    if (cb && /^keyaccess:[0-9]+$/.test(value)) {
      const keyId=Number(value.split(':')[1]);
      if (!store.get(keyId,id)?.active) return keysMenu(chat,id);
      sessions.set(id,{type:'modelaccess',key:keyId,expires:Date.now()+300000});
      const models=[...Object.keys(categories).flatMap(category=>categoryModels(category)).filter(model=>modelCategory(model)!=='video').map(model=>model.id),
        ...auxiliaryModels(cfg).map(model=>model.id)];
      const text='Введите ID разрешённых моделей через запятую. * — все модели; - — запретить все. Для local-ai проверяется ID фактической модели.\n\n'+[...new Set(models)].join(', ');
      return send(chat,text,navigate('Ключ','key:'+keyId),'settings');
    }
    if (cb && /^keyrotate:[0-9]+$/.test(value)) {
      const keyId=Number(value.split(':')[1]);
      return store.get(keyId,id)?.active?confirmAction(chat,id,'rotate',undefined,keyId):keysMenu(chat,id);
    }
    if (['/start','/menu','menu','/cancel'].includes(value)) return mainMenu(chat);
    if (value==='models'||value==='/models') return modelsMenu(chat);
    if (/^models:(text|voice|stt|video)(:[0-9]+)?$/.test(value)) {
      const [,category,page]=value.split(':');
      return categoryMenu(chat,category,page===undefined?0:Number(page));
    }
    if (value.startsWith('model:')) {
      const model=modelEntry(value.slice(6));
      return model?modelMenu(chat,model):modelsMenu(chat);
    }
    if (value.startsWith('installmodel:')) {
      const model=modelEntry(value.slice('installmodel:'.length));
      if (!model) return modelsMenu(chat);
      if (model.category?mediaInstalled(cfg,model):installed(cfg,model)) return modelMenu(chat,model);
      return chooseModel(chat,model);
    }
    if (value.startsWith('selectmodel:')) {
      const model = modelById(value.slice('selectmodel:'.length));
      if (!model || !installed(cfg, model)) return categoryMenu(chat,'text');
      return selected()?.id === model.id ? modelMenu(chat, model) : chooseModel(chat, model);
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
    if (cb && /^key(revoke|confirm|limit|restore):[0-9]+$/.test(value)) {
      const keyId=Number(value.split(':')[1]);
      const key=store.get(keyId,id);
      if (!key?.active) return send(chat,'Ключ не найден или уже отозван.',keysBack,'error');
      const keyBack=navigate('Ключ','key:'+keyId);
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
      const rows=[['Base URL',cfg.publicUrl+'/v1'],['Авторизация','Bearer sk-…'],['Модель API','local-ai'],['Активна',(selected()?.name||'Не выбрана')]];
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
      const markup=navigate('Документация','docs');
      return panel(chat,await documentationPanel(value.slice(4),cfg.publicUrl,markup));
    }
    if (value==='stats') {
      const text=store.list(id).filter(k=>k.active).map(k=>{
        const u=store.usage(k.id);
        return '#'+k.id+' '+k.label+'\nЗапросы: '+u.requests+'/'+k.daily+' · ошибки: '+u.errors+'\nТокены: '+(u.prompt_tokens+u.completion_tokens);
      }).join('\n\n');
      return panel(chat,{title:'Статистика за сегодня (UTC)',icon:'stats',body:paragraphs(text||'Нет ключей'),text:text||'Нет ключей',markup:back});
    }
    if (value==='status'||value==='settings'||value==='pause'||value==='resume') {
      if (value==='pause'||value==='resume') store.pause(value==='pause');
      const notice=value==='pause'?'Новые запросы приостановлены; активный запрос завершится.':value==='resume'?'Генерация включена.':'';
      return statusMenu(chat,notice);
    }
    if (value==='update:check') {
      return updatesMenu(chat);
    }
    if (value==='update:install') {
      try {
        const latest=await checkUpdate();
        if (!latest.available) return updatesMenu(chat,'Обновлений нет.',latest);
        await requestUpdate();
        return send(chat,'Обновление запрошено. Сервис проверит код и перезапустит приложение. После перезапуска откройте «Состояние → Проверить обновление».',statusBack,'success');
      } catch(error) {
        return send(chat,error.message,statusBack,'error');
      }
    }
    if (!cb && session && session.expires>Date.now() && msg.text) {
      sessions.delete(id);
      if(session.type==='key'){
        const label=value.trim();
        if(!label||label.length>60)return send(chat,'Некорректное название.',keysBack,'error');
        if(store.activeCount(id)>=100)return send(chat,'Достигнут лимит ключей.',keysBack,'error');
        const key=store.create(label,id,cfg.dailyLimit);
        return keyMenu(chat,id,key.id,'Ключ создан.');
      }
      if(session.type==='limit'){
        const daily=Number(value);
        if(!Number.isInteger(daily)||daily<1||daily>100000)return send(chat,'Некорректный лимит.',navigate('Ключ','key:'+session.key),'error');
        const updated = store.limit(session.key, id, daily);
        return keyMenu(chat,id,session.key,updated?'Лимит изменён.':'Ключ не найден.');
      }
      if(session.type==='modelaccess'){
        const input=value.trim();
        const ids=input==='*'?null:input==='-'?[]:input.split(',').map(item=>item.trim()).filter(Boolean);
        if (ids!==null && (ids.length>100||ids.some(modelId=>!(modelById(modelId)||mediaById(modelId)&&mediaById(modelId).category!=='video'||Object.hasOwn(cfg.embeddingModels||{},modelId))))) {
          sessions.set(id,session);
          return send(chat,'Укажите существующие ID моделей, * или -.',navigate('Ключ','key:'+session.key),'error');
        }
        const updated=store.modelAccess(session.key,id,ids);
        return keyMenu(chat,id,session.key,updated?'Доступ к моделям изменён.':'Ключ не найден.');
      }
      if(session.type==='restore'){
        const restored=store.restoreSecret(session.key,id,value.trim());
        // В личном чате стараемся удалить сообщение с открытым ключом.
        await call('deleteMessage',{chat_id:chat,message_id:msg.message_id}).catch(()=>{});
        return keyMenu(chat,id,session.key,restored?'Ключ привязан.':'Не удалось привязать: ключ не совпадает.');
      }
    }
    return mainMenu(chat);
  }
  signal.addEventListener('abort',()=>{for(const id of dialogs.keys())closeDialog(id);},{once:true});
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
