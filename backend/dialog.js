import { botMessages, completionText } from './completion.js';
import { generate, generateStream, validate } from './generation.js';
import { HttpError } from './http.js';

export const dialogLifetime=30*60*1000;
const maxTurns=8;
const maxHistoryChars=10000;
const chars=messages=>messages.reduce((total,message)=>total+message.content.length,0);

export function rememberTurn(dialog,user,result) {
  const answer=completionText(result);
  if (!answer) return;
  dialog.history.push({role:'user',content:user.trim()},{role:'assistant',content:answer});
  // Храним только полные пары реплик; не обрезаем текущий вопрос или ответ.
  while (dialog.history.length>maxTurns*2 || chars(dialog.history)>maxHistoryChars) dialog.history.splice(0,2);
}

export async function converse({dialog,question,cfg,signal,infer=generate,onDelta}) {
  const current=botMessages(question);
  const user=current.at(-1);
  const instructions=current.length>1?current.slice(0,-1):[];
  let history=dialog.history.map(message=>({...message}));
  // Для маленького контекста заранее убираем старые пары по консервативной
  // оценке символов. Настоящий лимит проверяет токенизатор движка.
  const budget=Math.min(12000,Math.max(512,(cfg.context-Math.min(128,cfg.maxTokens)-64)*3));
  while (history.length && (chars(history)+chars(current)>budget || history.length+current.length>20)) history.splice(0,2);
  let pruned=history.length!==dialog.history.length;
  for (;;) {
    signal?.throwIfAborted();
    const messages=[...instructions,...history,user];
    const payload=validate({model:dialog.modelId,messages,stream:Boolean(onDelta)},cfg);
    let emitted=false;
    try {
      const result=onDelta?await generateStream(payload,cfg,signal,delta=>{emitted=true;return onDelta(delta);}):await infer(payload,cfg,signal);
      return {result,history,pruned};
    } catch (error) {
      // Ошибка контекста возникает до генерации. Сокращаем только старые пары,
      // логарифмически, чтобы не перегружать слабый CPU повторной токенизацией.
      if (!(error instanceof HttpError) || error.code!=='context_length_exceeded' || !history.length || emitted) throw error;
      history=history.slice(2*Math.ceil(history.length/4));
      pruned=true;
    }
  }
}
