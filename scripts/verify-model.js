import { createReadStream, statSync, readFileSync, writeFileSync, renameSync, existsSync, rmSync, copyFileSync, mkdirSync, chmodSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { root, manifest, config } from '../backend/config.js';

const file=path.join(root,'models',manifest.file);
const marker=path.join(root,'.model-storage-v2');
const env=path.join(root,'.env');
const expected=['version https://git-lfs.github.com/spec/v1','oid sha256:'+manifest.sha256,'size '+manifest.bytes].join('\n')+'\n';
function isPointer() {
  return existsSync(file) && statSync(file).size<=1024 && readFileSync(file,'utf8')===expected;
}
async function verified(candidate) {
  try {
    if (statSync(candidate).size!==manifest.bytes) return false;
    const hash=createHash('sha256');
    for await (const chunk of createReadStream(candidate)) hash.update(chunk);
    return hash.digest('hex')===manifest.sha256;
  } catch { return false; }
}
if (process.argv.includes('--pointer')) {
  if (!isPointer()) throw new Error('Указатель Git LFS не соответствует манифесту модели');
  console.log('Указатель Git LFS проверен: '+manifest.file);
} else if (process.argv.includes('--import-bundle')) {
  // Копирование в доступное боту хранилище выполняется от пользователя сервиса, не root.
  if (process.getuid?.()===0) throw new Error('Импорт выполняется от пользователя сервиса');
  const destination=config().modelPath;
  if (!await verified(destination)) {
    if (!await verified(file)) throw new Error('Контрольная сумма исходного GGUF не совпадает');
    mkdirSync(path.dirname(destination),{recursive:true,mode:0o700});
    const temporary=destination+'.'+randomBytes(8).toString('hex')+'.part';
    try {
      copyFileSync(file,temporary,1); // COPYFILE_EXCL
      chmodSync(temporary,0o600);
      if (!await verified(temporary)) throw new Error('Проверка скопированного GGUF не пройдена');
      renameSync(temporary,destination);
    } finally { rmSync(temporary,{force:true}); }
  }
  console.log('Базовая модель перенесена в хранилище данных');
} else if (process.getuid?.()===0 && existsSync(env)) {
  // Этот режим также вызывается прежним update.sh при первом переходе на 0.8.0.
  // .env и рабочая копия принадлежат root. Запись в каталог сервиса — только через runuser.
  if (!isPointer()) {
    if (!await verified(file)) throw new Error('Контрольная сумма GGUF не совпадает');
    if (!existsSync(marker)) {
      execFileSync('runuser',['-u','cyxapuk-ai','--',process.execPath,'--env-file='+env,
        new URL(import.meta.url).pathname,'--import-bundle'],{stdio:'inherit'});
    }
    const temporary=file+'.'+randomBytes(8).toString('hex')+'.part';
    try {
      writeFileSync(temporary,expected,{flag:'wx',mode:0o644});
      renameSync(temporary,file);
    } finally { rmSync(temporary,{force:true}); }
  }
  // Оставляем в Git только исходный LFS-указатель. Не восстанавливаем удалённые веса.
  if (!isPointer()) throw new Error('Не удалось проверить указатель модели');
  const digest=manifest.sha256;
  rmSync(path.join(root,'.git','lfs','objects',digest.slice(0,2),digest.slice(2,4),digest),{force:true});
  if (!existsSync(marker)) writeFileSync(marker,'2\n',{flag:'wx',mode:0o644});
  console.log('Хранилище моделей готово; Git LFS-указатель проверен');
} else {
  if (!await verified(file)) throw new Error('Размер или SHA-256 GGUF не совпадает. Выполните git lfs pull при первой установке.');
  console.log('GGUF проверен: '+manifest.file);
}
