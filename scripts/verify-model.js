import { createReadStream, statSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { root, manifest } from '../backend/config.js';

const file = path.join(root, 'models', manifest.file);

// В CI не загружаем 253 МБ на каждую проверку: проверяем точный LFS-указатель.
if (process.argv.includes('--pointer')) {
  const expected = [
    'version https://git-lfs.github.com/spec/v1',
    'oid sha256:' + manifest.sha256,
    'size ' + manifest.bytes,
  ].join('\n') + '\n';
  if (statSync(file).size > 1024 || readFileSync(file, 'utf8') !== expected) {
    throw new Error('Указатель Git LFS не соответствует манифесту модели');
  }
  console.log('Указатель Git LFS проверен: ' + manifest.file);
} else {
  if (statSync(file).size !== manifest.bytes) {
    throw new Error('Размер GGUF не совпадает. Выполните git lfs pull.');
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== manifest.sha256) throw new Error('Контрольная сумма модели не совпадает');
  console.log('GGUF проверен: ' + manifest.file);
}
