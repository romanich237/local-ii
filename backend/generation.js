import { HttpError } from './http.js';
import { modelById, installed } from './models.js';
export function validate(input, cfg) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Требуется объект JSON');
  const allowed = new Set(['model', 'messages', 'max_tokens', 'temperature', 'stream']);
  for (const key of Object.keys(input)) if (!allowed.has(key)) throw new HttpError(400, 'Параметр не поддерживается: ' + key);
  const model = modelById(input.model);
  if (!model || !installed(cfg, model)) throw new HttpError(400, 'Модель не установлена. Выберите доступную через /v1/models', 'model_not_found');
  if (input.stream !== undefined && input.stream !== false) throw new HttpError(400, 'Потоковая выдача пока не поддерживается');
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
  // Gemma не имеет отдельной роли system: встраиваем инструкцию в первое user.
  if (system && model.systemRole) messages.unshift({ role: 'system', content: system });
  else if (system) messages[0].content = 'Инструкция:\n' + system + '\n\nЗапрос:\n' + messages[0].content;
  const max_tokens = input.max_tokens ?? Math.min(128, cfg.maxTokens);
  const temperature = input.temperature ?? 0.2;
  if (!Number.isSafeInteger(max_tokens) || max_tokens < 1 || max_tokens > cfg.maxTokens || max_tokens >= cfg.context) throw new HttpError(400, 'Некорректный max_tokens');
  if (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2) throw new HttpError(400, 'Некорректная temperature');
  return { model:model.id, messages, max_tokens, temperature, stream:false };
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
