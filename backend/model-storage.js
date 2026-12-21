import { rm, lstat } from 'node:fs/promises';
import { modelCatalog, modelDirectory, modelPath, activeModel } from './models.js';
import { mediaCatalog, mediaDirectory, mediaPath } from './media-models.js';
import path from 'node:path';
import { HttpError } from './http.js';

export async function storedModel(cfg,model) {
  const destination=model.category?mediaPath(cfg,model):modelPath(cfg,model);
  const partial=model.category?path.join(mediaDirectory(cfg),'.'+model.id+'.part'):destination+'.part';
  for (const file of [destination,partial]) {
    try { await lstat(file); return true; }
    catch (error) { if (error.code!=='ENOENT') throw error; }
  }
  return false;
}

export async function deleteModels({cfg,store,queue,model,downloadActive,unload=unloadModel}) {
  if (model && !modelCatalog.includes(model) && !mediaCatalog.includes(model)) throw new HttpError(400,'Неизвестная модель');
  if (downloadActive()) throw new HttpError(409,'Дождитесь окончания скачивания','model_busy');
  queue.beginMaintenance();
  try {
    // Выгрузка перед удалением исключает зависший mmap и гонку с генерацией.
    if (!model || !model.category) await unload(cfg);
    if (!model) {
      await rm(modelDirectory(cfg),{recursive:true,force:true});
      await rm(mediaDirectory(cfg),{recursive:true,force:true});
    } else if (model.category) {
      await rm(mediaPath(cfg,model),{recursive:true,force:true});
      await rm(path.join(mediaDirectory(cfg),'.'+model.id+'.part'),{recursive:true,force:true});
    } else {
      await rm(modelPath(cfg,model),{force:true});
      await rm(modelPath(cfg,model)+'.part',{force:true});
    }
  } finally {
    try { store.setActiveModelId(activeModel(cfg,store)?.id??null); }
    finally { queue.endMaintenance(); }
  }
}
async function unloadModel(cfg) {
  try {
    const response=await fetch('http://127.0.0.1:'+cfg.enginePort+'/unload',{
      method:'POST',headers:{Authorization:'Bearer '+cfg.secret},signal:AbortSignal.timeout(10000),
    });
    if (!response.ok) throw new Error('unload failed');
    await response.body?.cancel();
  } catch {
    throw new HttpError(503,'Не удалось выгрузить модель. Проверьте состояние движка и повторите удаление.','model_unavailable');
  }
}
