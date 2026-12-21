import { HttpError } from './http.js';
export function modelAllowed(key,id) {
  // NULL означает отсутствие ограничений. Повреждённая запись закрывает доступ.
  if (key.allowed_models===null||key.allowed_models===undefined) return true;
  try {
    const models=JSON.parse(key.allowed_models);
    return Array.isArray(models)&&models.includes(id);
  } catch {return false;}
}
export function assertModelAllowed(key,id) {
  if (!modelAllowed(key,id)) throw new HttpError(403,'API-ключ не имеет доступа к этой модели','model_forbidden');
}
