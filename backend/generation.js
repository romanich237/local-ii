import { HttpError } from './http.js';
import { modelById, installed } from './models.js';
export function validate(input, cfg) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Требуется объект JSON');
  const allowed = new Set(['model', 'messages', 'max_tokens', 'temperature', 'stream', 'top_p', 'stop', 'seed', 'frequency_penalty', 'presence_penalty']);
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new HttpError(400, 'Параметр не поддерживается: ' + key);
  const model = modelById(input.model);
  if (!model || !installed(cfg, model)) throw new HttpError(400, 'Модель не установлена. Выберите доступную через /v1/models', 'model_not_found');
  if (input.stream !== undefined && typeof input.stream !== 'boolean') throw new HttpError(400, 'Некорректный stream');
  if (!Array.isArray(input.messages) || input.messages.length < 1 || input.messages.length > 20) throw new HttpError(400, 'Укажите от 1 до 20 сообщений');
  let chars = 0;
  const messages = [];
  let system = '';
  for (const [index, m] of input.messages.entries()) {
    if (!m || !['system','user','assistant'].includes(m.role) || typeof m.content !== 'string' || !m.content.trim()) throw new HttpError(400, 'Некорректное сообщение');
    chars += m.content.length;
    if (m.role === 'system') {
      if (index !== 0) throw new HttpError(400, 'system допускается только первым сообщением');
      system = m.content;
    } else {
      const expected = messages.length % 2 ? 'assistant' : 'user';
      if (m.role !== expected) throw new HttpError(400, 'Роли user и assistant должны чередоваться');
      messages.push({role:m.role,content:m.content});
    }
  }
  if (chars > 12000 || !messages.length || messages.at(-1).role !== 'user') throw new HttpError(400, 'Слишком длинный текст или последнее сообщение не user');
  // Для шаблонов без отдельной роли system встраиваем инструкцию в первое user.
  if (system && model.systemRole) messages.unshift({ role: 'system', content: system });
  else if (system) messages[0].content = 'Инструкция:\n' + system + '\n\nЗапрос:\n' + messages[0].content;
  const max_tokens = input.max_tokens ?? Math.min(128, cfg.maxTokens);
  const temperature = input.temperature ?? 0.2;
  if (!Number.isSafeInteger(max_tokens) || max_tokens < 1 || max_tokens > cfg.maxTokens || max_tokens >= cfg.context) throw new HttpError(400, 'Некорректный max_tokens');
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new HttpError(400, 'Некорректная temperature');
  const sampling = {};
  for (const [key,min,max] of [['top_p',0,1],['frequency_penalty',-2,2],['presence_penalty',-2,2]]) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'number' || !Number.isFinite(input[key]) || input[key] < min || input[key] > max) throw new HttpError(400,'Некорректный '+key);
    sampling[key]=input[key];
  }
  if (input.seed !== undefined) {
    if (!Number.isSafeInteger(input.seed) || input.seed < 0 || input.seed > 4294967295) throw new HttpError(400,'Некорректный seed');
    sampling.seed=input.seed;
  }
  if (input.stop !== undefined && input.stop !== null) {
    const stop=typeof input.stop==='string'?[input.stop]:input.stop;
    if (!Array.isArray(stop) || stop.length>4 || stop.some(value=>typeof value!=='string'||!value.length||value.length>256)) throw new HttpError(400,'Некорректный stop');
    sampling.stop=stop;
  }
  return { model:model.id, messages, max_tokens, temperature, stream:input.stream??false, ...sampling };
}
export async function generate(payload, cfg, signal) {
  const timeout = AbortSignal.timeout(cfg.timeout + 15000);
  try {
    const response = await fetch('http://127.0.0.1:' + cfg.enginePort + '/generate', {
      method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + cfg.secret},
      body:JSON.stringify(payload), signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    const result = await response.json();
    if (!response.ok) {
      const error = new HttpError(response.status, result.error?.message || 'Ошибка модели', result.error?.code || 'model_error');
      if (result.usage) error.usage = result.usage;
      throw error;
    }
    return result;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(signal?.aborted ? 499 : 503, 'Модель недоступна или время ожидания истекло', 'model_unavailable');
  }
}


export async function generateStream(payload,cfg,signal,onDelta) {
  const {lines}=await import('./stream.js');
  const timeout=AbortSignal.timeout(cfg.timeout+15000);
  try {
    const response=await fetch('http://127.0.0.1:'+cfg.enginePort+'/generate',{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+cfg.secret},
      body:JSON.stringify({...payload,stream:true}),signal:signal?AbortSignal.any([signal,timeout]):timeout
    });
    function engineError(status,data) {
      const error=new HttpError(status,data.error?.message||'Ошибка модели',data.error?.code||'model_error');
      if (data.usage) error.usage=data.usage;
      return error;
    }
    if (!response.ok) throw engineError(response.status,await response.json());
    for await (const line of lines(response.body)) {
      if (!line.trim()) continue;
      const data=JSON.parse(line);
      if (data.type==='delta') await onDelta(data.text);
      else if (data.type==='done') return data.result;
      else if (data.type==='error') throw engineError(data.status||503,data);
    }
    throw new HttpError(503,'Движок не завершил поток','model_error');
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(signal?.aborted?499:503,'Модель недоступна или время ожидания истекло','model_unavailable');
  }
}
