import { once } from 'node:events';
import { HttpError } from './http.js';
import { responseIdentity, responseItem, formattedResponse } from './openai.js';

export async function* lines(body) {
  const decoder=new TextDecoder();
  let buffer='';
  for await (const chunk of body) {
    buffer+=decoder.decode(chunk,{stream:true});
    let end;
    while ((end=buffer.indexOf('\n'))!==-1) {
      yield buffer.slice(0,end).replace(/\r$/,'');
      buffer=buffer.slice(end+1);
    }
    if (buffer.length>131072) throw new Error('Слишком длинная строка потока');
  }
  buffer+=decoder.decode();
  if (buffer.trim()) yield buffer;
}
export async function writeChunk(res,value,signal) {
  signal?.throwIfAborted();
  if (res.destroyed || res.writableEnded) throw new HttpError(499,'Запрос отменён','cancelled');
  if (!res.write(value)) await once(res,'drain',{signal});
}

// Поток llama.cpp, а не имитация вывода после завершения генерации.
export async function readModelStream(response,payload,onDelta,signal) {
  let text='',visible=false,usage,finish,timings,metadata={};
  for await (const line of lines(response.body)) {
    if (!line.startsWith('data:')) continue;
    const value=line.slice(5).trim();
    if (value==='[DONE]') break;
    const chunk=JSON.parse(value);
    if (chunk.error) throw new HttpError(503,'Ошибка модели','model_error');
    metadata={id:chunk.id??metadata.id,created:chunk.created??metadata.created,model:chunk.model??metadata.model};
    if (chunk.usage) usage=chunk.usage;
    if (chunk.timings) timings=chunk.timings;
    const choice=chunk.choices?.[0];
    if (choice?.finish_reason) finish=choice.finish_reason;
    const delta=choice?.delta?.content;
    if (typeof delta==='string' && delta) {
      text+=delta;
      if (visible) await onDelta(delta,signal);
      else if (text.trim()) {visible=true;await onDelta(text,signal);}
    }
  }
  if (!usage || !finish) throw new HttpError(503,'Движок не завершил поток','model_error');
  return {...metadata,model:payload.model,object:'chat.completion',
    choices:[{index:0,message:{role:'assistant',content:text},finish_reason:finish,logprobs:null}],usage,timings};
}
export function streamWriter(res,request,signal) {
  const identity=responseIdentity(request.kind,request.payload.model);
  const responses=request.kind==='response', chat=request.kind==='chat';
  const itemId=identity.itemId;
  let started=false,sequence=0;
  const send=async value=>writeChunk(res,'data: '+JSON.stringify(value)+'\n\n',signal);
  const event=async (type,value)=>writeChunk(res,'event: '+type+'\ndata: '+JSON.stringify({type,sequence_number:sequence++,...value})+'\n\n',signal);
  const base={id:identity.id,object:chat?'chat.completion.chunk':'text_completion',created:identity.created,model:identity.model};
  const chunk=(value,finish_reason=null)=>send({...base,choices:[chat?
    {index:0,delta:value,finish_reason,logprobs:null}:{index:0,text:value,finish_reason,logprobs:null}],
    ...(request.includeUsage?{usage:null}:{})});
  const position={item_id:itemId,output_index:0,content_index:0};
  async function start() {
    if (started) return;
    started=true;
    res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-cache, no-store','X-Accel-Buffering':'no','X-Content-Type-Options':'nosniff'});
    if (responses) {
      const initial={...formattedResponse(request,{choices:[{message:{content:''}}],usage:{}},identity),
        output:[],status:'in_progress',usage:null};
      await event('response.created',{response:initial});
      await event('response.in_progress',{response:initial});
      await event('response.output_item.added',{output_index:0,item:{...responseItem(identity,'','in_progress'),content:[]}});
      await event('response.content_part.added',{...position,part:{type:'output_text',text:'',annotations:[],logprobs:[]}});
    } else if (chat) await chunk({role:'assistant',content:''});
  }
  return {
    get started(){return started;},
    async delta(value) {
      await start();
      if (responses) await event('response.output_text.delta',{...position,delta:value,logprobs:[]});
      else await chunk(chat?{content:value}:value);
    },
    async finish(result) {
      await start();
      const choice=result.choices[0];
      if (responses) {
        const response=formattedResponse(request,result,identity);
        const item=response.output[0];
        await event('response.output_text.done',{...position,text:choice.message.content,logprobs:[]});
        await event('response.content_part.done',{...position,part:item.content[0]});
        await event('response.output_item.done',{output_index:0,item});
        await event(response.status==='incomplete'?'response.incomplete':'response.completed',{response});
      } else {
        await chunk(chat?{}:'',choice.finish_reason);
        if (request.includeUsage) await send({...base,choices:[],usage:result.usage});
        await writeChunk(res,'data: [DONE]\n\n',signal);
      }
      res.end();
    },
    async fail(error) {
      if (res.destroyed || res.writableEnded || signal.aborted) return;
      const data={message:error instanceof HttpError?error.message:'Ошибка генерации',code:error.code||'model_error',param:null};
      if (responses) await event('error',data);
      else await send({error:{...data,type:'server_error'}});
      res.end();
    }
  };
}
