import { HttpError } from './http.js';
import { modelById } from './models.js';

const count = n => Number.isSafeInteger(n) && n >= 0;
const fields = ['prompt_tokens','completion_tokens','total_tokens'];
export const completionText = result => {
  const content = result?.choices?.[0]?.message?.content;
  return typeof content === 'string' ? content.trim() : '';
};

function instruction(text, short = false) {
  if (/\p{Script=Cyrillic}/u.test(text)) {
    return 'Ответь пользователю ' + (short ? 'кратко ' : '') +
      'на его языке. Если сообщение — приветствие, поздоровайся. Если вопрос неясен, попроси уточнить.';
  }
  return 'Reply ' + (short ? 'briefly ' : '') +
    "in the user's language. Greet the user if they greeted you. Ask for clarification if the request is unclear.";
}

export function botMessages(value) {
  const content = value.trim();
  const messages = [{role:'user',content}];
  // Маленькая модель иногда сразу выдаёт EOS на коротких репликах без контекста.
  if (Array.from(content).length <= 32) {
    messages.unshift({role:'system',content:instruction(content,true)});
  }
  return messages;
}

function retryPayload(payload, remaining) {
  const messages = payload.messages.map(message=>({...message}));
  const last = messages.at(-1);
  const guidance = instruction(last.content);
  if (modelById(payload.model)?.systemRole) {
    if (messages[0].role === 'system') messages[0].content += '\n\n' + guidance;
    else messages.unshift({role:'system',content:guidance});
  } else {
    last.content = 'Инструкция:\n' + guidance + '\n\nЗапрос:\n' + last.content;
  }
  return {...payload,messages,max_tokens:remaining};
}

function combinedUsage(first, second) {
  const usage = {};
  for (const field of fields) {
    if (count(first?.[field]) && count(second?.[field])) usage[field] = first[field] + second[field];
  }
  if (count(usage.prompt_tokens) && count(usage.completion_tokens)) {
    usage.total_tokens = usage.prompt_tokens + usage.completion_tokens;
  }
  return usage;
}

function emptyResponse(usage) {
  const error = new HttpError(503, 'Модель не смогла сформировать ответ. Уточните вопрос или выберите другую модель.', 'empty_model_response');
  if (usage) error.usage = usage;
  return error;
}

function sanitizeTiming(result, attempts = 1) {
  const timings = result.timings;
  const output = {...result};
  if (attempts > 1) output.generation_attempts = attempts;
  if (timings) {
    // EOS без видимого текста может иметь predicted_ms=0.001 и «миллион ток/с».
    // Не выдаём бессмысленные деления за показатели производительности.
    output.timings = {...timings};
    if (!Number.isFinite(timings.predicted_ms) || timings.predicted_ms < 1 ||
        !count(timings.predicted_n) || timings.predicted_n <= 1 ||
        !Number.isFinite(timings.predicted_per_second) || timings.predicted_per_second <= 0) {
      delete output.timings.predicted_per_second;
      delete output.timings.predicted_per_token_ms;
    }
  }
  return output;
}

// Повторяем только ответ без видимого текста, один раз в той же очереди и
// с тем же общим таймаутом и бюджетом токенов. Не подделываем ответ модели.
export async function completeWithRetry(payload, run, signal) {
  const first = await run(payload);
  if (completionText(first)) return sanitizeTiming(first);
  const spent = first.usage?.completion_tokens;
  if (!count(spent) || spent >= payload.max_tokens) throw emptyResponse(first.usage);
  signal?.throwIfAborted();

  let second;
  try {
    second = await run(retryPayload(payload, payload.max_tokens - spent));
  } catch (error) {
    if (error.code === 'context_length_exceeded') throw emptyResponse(first.usage);
    if (error instanceof HttpError) error.usage = first.usage;
    throw error;
  }
  const usage = combinedUsage(first.usage, second.usage);
  if (!completionText(second)) throw emptyResponse(usage);
  return sanitizeTiming({...second,usage},2);
}
