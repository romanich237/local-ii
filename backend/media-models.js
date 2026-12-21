import path from 'node:path';
import { readFileSync, statSync, createWriteStream } from 'node:fs';
import { mkdir, rename, rm, statfs } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { root } from './config.js';

const MiB = 1024 * 1024;
// Пакеты для отдельных движков. Никогда не передаются в llama.cpp.
export const mediaCatalog = Object.freeze(JSON.parse(readFileSync(path.join(root,'models','media-catalog.json'),'utf8')).map(model =>
  Object.freeze({...model, bytes:model.files.reduce((sum,file)=>sum+file.bytes,0), files:Object.freeze(model.files.map(Object.freeze))})
));
export const mediaById = id => mediaCatalog.find(model=>model.id===id);
export const mediaDirectory = cfg => path.join(path.dirname(cfg.dbPath),'media-models');
export const mediaPath = (cfg,model) => path.join(mediaDirectory(cfg),model.id);

export function mediaInstalled(cfg,model) {
  try {
    return model.files.every(file=>{
      const stat=statSync(path.join(mediaPath(cfg,model),file.path));
      return stat.isFile() && stat.size===file.bytes;
    });
  } catch { return false; }
}

export function mediaRecommendation(model,resources) {
  // Видео требует отдельного GPU-движка, которого текущая установка не содержит.
  if (model.category==='video') return false;
  return (resources.available_mb??0)>=model.ram && (resources.cores??0)>=1;
}

export class MediaModelManager {
  constructor(cfg) {
    this.cfg=cfg;
    this.progress=null;
  }

  async install(model,signal) {
    if (this.progress) throw new Error('Выполняется другое скачивание');
    if (!mediaCatalog.includes(model)) throw new Error('Неизвестный пакет');
    if (mediaInstalled(this.cfg,model)) return;
    this.progress={id:model.id,bytes:0,phase:'checking'};
    const timeout=AbortSignal.any([signal,AbortSignal.timeout(8*60*60*1000)]);
    let temporary;
    try {
      const directory=mediaDirectory(this.cfg);
      const destination=mediaPath(this.cfg,model);
      await mkdir(directory,{recursive:true,mode:0o700});
      // Повторная попытка удаляет незавершённый пакет после аварийного рестарта.
      temporary=path.join(directory,'.'+model.id+'.part');
      await rm(temporary,{recursive:true,force:true});
      const disk=await statfs(directory,{bigint:true});
      if (disk.bavail*disk.bsize<BigInt(model.bytes+64*MiB)) throw new Error('На диске недостаточно места.');
      await mkdir(temporary,{mode:0o700});
      this.progress.phase='downloading';
      for (const file of model.files) {
        timeout.throwIfAborted();
        const target=path.join(temporary,file.path);
        await mkdir(path.dirname(target),{recursive:true,mode:0o700});
        const url='https://huggingface.co/'+model.repo+'/resolve/'+model.revision+'/'+file.sourcePath.split('/').map(encodeURIComponent).join('/');
        const response=await fetch(url,{signal:timeout,redirect:'follow'});
        if (!response.ok || !response.body) {
          await response.body?.cancel().catch(()=>{});
          throw new Error('Источник пакета недоступен.');
        }
        let bytes=0;
        const hash=createHash('sha256');
        const progress=this.progress;
        const meter=new Transform({
          transform(chunk,encoding,callback) {
            bytes+=chunk.length;
            if (bytes>file.bytes) return callback(new Error('Файл больше ожидаемого размера.'));
            hash.update(chunk);
            progress.bytes+=chunk.length;
            callback(null,chunk);
          }
        });
        await pipeline(Readable.fromWeb(response.body),meter,createWriteStream(target,{flags:'wx',mode:0o600}),{signal:timeout});
        if (bytes!==file.bytes || hash.digest('hex')!==file.sha256) throw new Error('Размер или SHA-256 не совпадает.');
      }
      this.progress.phase='verifying';
      timeout.throwIfAborted();
      // Не заменяем рабочий пакет неполными файлами. Повреждённую папку
      // удаляем только после успешной проверки всех новых файлов.
      if (mediaInstalled(this.cfg,model)) return;
      await rm(destination,{recursive:true,force:true});
      await rename(temporary,destination);
      temporary=undefined;
    } finally {
      try { if (temporary) await rm(temporary,{recursive:true,force:true}); }
      finally { this.progress=null; }
    }
  }
}
