import { HttpError } from './http.js';

export function modelStartError(diagnostic, timedOut=false) {
  const text=String(diagnostic || '');
  if (/ENOENT|EACCES|error while loading shared libraries|exec format error|illegal instruction/i.test(text))
    return new HttpError(503,'Движок llama.cpp недоступен или несовместим с системой. Проверьте установку движка.','engine_unavailable');
  if (/out of memory|bad_alloc|failed to allocat|cannot allocate memory|allocation failed|SIGKILL/i.test(text))
    return new HttpError(503,'Недостаточно памяти для загрузки модели. Выберите более компактную модель или проверьте лимиты RAM.','model_memory');
  if (/address already in use|failed to bind|couldn.t bind|bind.*failed/i.test(text))
    return new HttpError(503,'Локальный порт движка занят. Проверьте состояние сервера и настройки портов.','engine_port_conflict');
  if (/invalid.*gguf|failed to load model|error loading model|unknown model architecture|unsupported.*architecture|failed to open.*model|invalid magic/i.test(text))
    return new HttpError(503,'Движок не смог прочитать модель. Проверьте её целостность в разделе «Модели» и при необходимости переустановите.','model_load_failed');
  if (timedOut)
    return new HttpError(503,'Модель не успела загрузиться. Выберите более лёгкую модель или повторите запрос после освобождения ресурсов.','model_start_timeout');
  return new HttpError(503,'Не удалось запустить модель. Проверьте её целостность и свободную память в состоянии сервера.','model_unavailable');
}
