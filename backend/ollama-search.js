const origin='https://ollama.com';
const modelPath=/^\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/;
export function parseOllamaSearch(html) {
  const found=new Map();
  // Ссылки только из карточек поиска, без произвольного HTML и внешних URL.
  const cards=html.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*\bclass="[^"]*\bgroup\s+grid\b[^"]*"[^>]*>([\s\S]*?)<\/a>/gi);
  for (const [,path,card] of cards) {
    if (!modelPath.test(path) || !/<h2\b/i.test(card)) continue;
    const name=path.startsWith('/library/')?path.slice(9):path.slice(1);
    found.set(path,{name,url:origin+path});
    if (found.size>=30) break;
  }
  const hasMore=/data-has-more="true"/i.test(html)||/hx-get="\/search\?page=\d+/i.test(html);
  if (!found.size && !/data-result-count="0"|data-has-more="false"|No models found/i.test(html)) {
    throw new Error('Формат публичного каталога изменился');
  }
  return {models:[...found.values()],hasMore};
}
export function ollamaSearchUrl(query,page=1) {
  const url=new URL('/search',origin);
  url.searchParams.set('q',query);
  if (page>1) url.searchParams.set('page',String(page));
  return url.href;
}
export async function searchOllama(query,page=1,signal) {
  if (typeof query!=='string'||!query.trim()||query.length>120||!Number.isSafeInteger(page)||page<1||page>100) throw new Error('Некорректный поиск');
  const response=await fetch(ollamaSearchUrl(query,page),{
    signal:signal?AbortSignal.any([signal,AbortSignal.timeout(8000)]):AbortSignal.timeout(8000),redirect:'error',
    headers:{Accept:'text/html','HX-Request':'true','User-Agent':'Cyxapuk-AI public model search'}
  });
  if (!response.ok || !response.body) throw new Error('Ollama недоступна');
  let bytes=0;
  const chunks=[];
  for await (const chunk of response.body) {
    bytes+=chunk.length;
    if (bytes>1024*1024) throw new Error('Ответ каталога слишком большой');
    chunks.push(Buffer.from(chunk));
  }
  return parseOllamaSearch(Buffer.concat(chunks).toString('utf8'));
}
