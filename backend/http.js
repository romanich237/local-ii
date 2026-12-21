export class HttpError extends Error {
  constructor(status, message, code = 'invalid_request', headers={}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}
export function json(res,status,body,headers={}) {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  res.writeHead(status,{
    'Content-Type':'application/json; charset=utf-8',
    'Cache-Control':'no-store',
    'X-Content-Type-Options':'nosniff',
    'Referrer-Policy':'no-referrer',
    ...headers,
  });
  res.end(JSON.stringify(body));
}
export function failure(res,error,req) {
  const known=error instanceof HttpError;
  const status=known?error.status:500;
  const headers={...(known?error.headers:{})};
  if (status===401) headers['WWW-Authenticate']='Bearer';
  if (status===429 && !headers['Retry-After']) headers['Retry-After']='5';
  if (req && (!req.complete || !req.readableEnded && (req.headers['content-length'] || req.headers['transfer-encoding']))) {
    headers.Connection='close';
    res.shouldKeepAlive=false;
  }
  json(res,status,{error:{
    message:known?error.message:'Внутренняя ошибка сервиса',
    type:status>=500?'server_error':status===401?'authentication_error':status===429?'rate_limit_error':'invalid_request_error',
    code:known?error.code:'internal_error',
    param:null,
  },...(known&&error.usage?{usage:error.usage}:{})},headers);
}
export function rawBody(req,max=32768,timeout=10000) {
  if (req.headers['content-encoding'] && req.headers['content-encoding'].toLowerCase()!=='identity') throw new HttpError(415,'Сжатое тело запроса не поддерживается','unsupported_media_type');
  const length=req.headers['content-length'];
  if (length!==undefined && (!/^\d+$/.test(length)||Number(length)>max)) throw new HttpError(413,'Слишком большой запрос','payload_too_large');
  return new Promise((resolve,reject)=>{
    let bytes=0;
    const chunks=[];
    const timer=setTimeout(()=>finish(new HttpError(408,'Время чтения запроса истекло','request_timeout')),timeout);
    timer.unref();
    function finish(error,value) {
      clearTimeout(timer);
      req.off('data',onData);
      req.off('end',onEnd);
      req.off('aborted',onAbort);
      req.off('error',onAbort);
      if (error) { req.pause(); req.once('error',()=>{}); reject(error); }
      else resolve(value);
    }
    function onData(chunk) {
      bytes+=chunk.length;
      if (bytes>max) return finish(new HttpError(413,'Слишком большой запрос','payload_too_large'));
      chunks.push(chunk);
    }
    function onAbort() { finish(new HttpError(400,'Запрос прерван','invalid_request')); }
    function onEnd() { finish(null,Buffer.concat(chunks)); }
    req.on('data',onData);
    req.once('end',onEnd);
    req.once('aborted',onAbort);
    req.once('error',onAbort);
  });
}
export async function body(req,max=32768,timeout=10000) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']||'')) throw new HttpError(415,'Требуется application/json','unsupported_media_type');
  const bytes=await rawBody(req,max,timeout);
  try { return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
  catch { throw new HttpError(400,'Некорректный JSON'); }
}
export function bearer(req) {
  const values=req.headersDistinct?.authorization || (req.headers.authorization?[req.headers.authorization]:[]);
  const match=values.length===1 && /^Bearer ([a-z0-9_-]{1,128})$/i.exec(values[0]);
  if (!match) throw new HttpError(401,'Укажите API-ключ в Authorization: Bearer','unauthorized');
  return match[1];
}
