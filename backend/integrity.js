import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { modelPath } from './models.js';
import { mediaPath } from './media-models.js';

export async function verifyIntegrity(cfg,model,signal,onProgress=()=>{}) {
  const files=model.category?model.files.map(file=>({...file,target:path.join(mediaPath(cfg,model),file.path)})):
    [{path:model.file,target:modelPath(cfg,model),bytes:model.bytes,sha256:model.sha256}];
  let bytes=0;
  const failures=[];
  for (const file of files) {
    signal?.throwIfAborted();
    try {
      const info=await lstat(file.target);
      if (!info.isFile()||info.size!==file.bytes) {failures.push({file:file.path,reason:'размер или тип файла не совпадает'});continue;}
      const hash=createHash('sha256');
      let length=0;
      for await (const chunk of createReadStream(file.target,{signal,highWaterMark:256*1024})) {
        length+=chunk.length;
        bytes+=chunk.length;
        if (length>file.bytes) break;
        hash.update(chunk);
        onProgress(bytes,model.bytes);
      }
      if (length!==file.bytes||hash.digest('hex')!==file.sha256) failures.push({file:file.path,reason:'SHA-256 не совпадает'});
    } catch (error) {
      if (signal?.aborted) throw error;
      failures.push({file:file.path,reason:error.code==='ENOENT'?'файл отсутствует':'файл не читается'});
    }
  }
  return {ok:failures.length===0,checked:files.length,failures};
}
