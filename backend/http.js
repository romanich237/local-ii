export class HttpError extends Error {
  constructor(status, message, code = 'invalid_request') {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export function json(res, status, body) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}
export function failure(res, error) {
  const known = error instanceof HttpError;
  const status = known ? error.status : 500;
  json(res, status, { error: {
    message: known ? error.message : 'Внутренняя ошибка сервиса',
    type: status >= 500 ? 'server_error' : 'invalid_request_error',
    code: known ? error.code : 'internal_error',
    param: null,
  }, ...(known && error.usage ? {usage:error.usage} : {}) });
}
export async function body(req, max = 32768) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new HttpError(415, 'Требуется application/json');
  if (Number(req.headers['content-length']) > max) throw new HttpError(413, 'Слишком большой запрос');
  let bytes = 0;
  const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > max) throw new HttpError(413, 'Слишком большой запрос');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new HttpError(400, 'Некорректный JSON'); }
}
export function bearer(req) {
  const auth = req.headers.authorization || '';
  if (!auth.startsWith('Bearer ')) throw new HttpError(401, 'Укажите API-ключ в Authorization: Bearer', 'unauthorized');
  return auth.slice(7);
}
