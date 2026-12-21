import path from 'node:path';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync, statSync } from 'node:fs';
import { mkdir, rename, rm, statfs } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { manifest, root } from './config.js';

const MiB = 1024 * 1024;
// Не читаем сеть при запуске. Реестр Ollama закреплён по размерам и SHA-256 blob.
export const ollamaCatalog = Object.freeze(JSON.parse(
  readFileSync(path.join(root,'models','ollama-catalog.json'),'utf8')
).map(model=>Object.freeze(model)));
export const modelCatalog = Object.freeze([
  Object.freeze({ ...manifest, name: 'Gemma 3 270M IT', quant: 'Q4_K_M', owner: 'google',
    ram: 500, cores: 1, description: 'Универсальная компактная модель', systemRole: false }),
  Object.freeze({ id: 'smollm2-135m', name: 'SmolLM2 135M Instruct', quant: 'Q4_K_M',
    file: 'SmolLM2-135M-Instruct-Q4_K_M.gguf', bytes: 105454432,
    sha256: '2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d',
    source: 'https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/c6f2d396a5faa22c9722908d47e8da81a5d8cebc/SmolLM2-135M-Instruct-Q4_K_M.gguf',
    license: 'Apache-2.0', owner: 'HuggingFaceTB', ram: 300, cores: 1,
    description: 'Самая лёгкая, преимущественно английский язык', systemRole: true }),
  Object.freeze({ id: 'qwen2.5-0.5b', name: 'Qwen2.5 0.5B Instruct', quant: 'Q3_K_M',
    file: 'Qwen2.5-0.5B-Instruct-Q3_K_M.gguf', bytes: 355466656,
    sha256: 'e14591771b0a3070c50ff11ee6055ffbb25f0bf50b6f9474ec4a16ff4ace8df6',
    source: 'https://huggingface.co/bartowski/Qwen2.5-0.5B-Instruct-GGUF/resolve/d71b21e09fe053c278d73092a855b8a99684693a/Qwen2.5-0.5B-Instruct-Q3_K_M.gguf',
    license: 'Apache-2.0', owner: 'Qwen', ram: 720, cores: 2,
    description: 'Многоязычная, более требовательная к ресурсам', systemRole: true }),
  Object.freeze({ id: 'qwen2.5-1.5b', name: 'Qwen2.5 1.5B Instruct', quant: 'Q4_K_M',
    file: 'Qwen2.5-1.5B-Instruct-Q4_K_M.gguf', bytes: 986048768,
    sha256: '1adf0b11065d8ad2e8123ea110d1ec956dab4ab038eab665614adba04b6c3370',
    source: 'https://huggingface.co/bartowski/Qwen2.5-1.5B-Instruct-GGUF/resolve/9eadc66189c7641e1ddd226b8267a9119b2ce2d4/Qwen2.5-1.5B-Instruct-Q4_K_M.gguf',
    license: 'Apache-2.0', owner: 'Qwen', ram: 1500, cores: 2,
    description: 'Многоязычная модель для более качественной обработки текста', systemRole: true }),
  Object.freeze({ id: 'tinyllama-1.1b', name: 'TinyLlama 1.1B Chat', quant: 'Q4_K_M',
    file: 'tinyllama-1.1b-chat-v1.0.Q4_K_M.gguf', bytes: 668788096,
    sha256: '9fecc3b3cd76bba89d504f29b616eedf7da85b96540e490ca5824d3f7d2776a0',
    source: 'https://huggingface.co/TheBloke/TinyLlama-1.1B-Chat-v1.0-GGUF/resolve/52e7645ba7c309695bec7ac98f4f005b139cf465/tinyllama-1.1b-chat-v1.0.Q4_K_M.gguf',
    license: 'Apache-2.0', owner: 'TinyLlama', ram: 1100, cores: 2,
    description: 'Диалоговая модель, преимущественно английский язык', systemRole: true }),
  ...ollamaCatalog,
]);
export const defaultModel = modelCatalog[0];
export const modelById = id => modelCatalog.find(model => model.id === id);
export const modelDirectory = cfg => path.join(path.dirname(cfg.dbPath), 'models');
export const modelPath = (cfg, model) => model.id === defaultModel.id
  ? cfg.modelPath : path.join(modelDirectory(cfg), model.file);

export function installed(cfg, model) {
  try {
    const file = statSync(modelPath(cfg, model));
    return file.isFile() && file.size === model.bytes;
  } catch { return false; }
}

export function activeModel(cfg, store) {
  const selected = modelById(store.activeModelId());
  return selected && installed(cfg, selected) ? selected : defaultModel;
}

export function recommendation(model, resources, context = 2048) {
  // Ориентировочная RAM с запасом на движок и KV-кэш, не аппаратный запрет.
  const ram = model.ram + Math.max(0, Math.ceil((context - 2048) / 1024)) * 32;
  const available = Math.min(resources.available_mb ?? 0, resources.memory_limit_mb ?? Infinity);
  return { ram, recommended: available >= ram && (resources.cores ?? 0) >= model.cores };
}

async function verified(file, model, signal) {
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    for await (const chunk of createReadStream(file, { signal })) {
      bytes += chunk.length;
      hash.update(chunk);
    }
    return bytes === model.bytes && hash.digest('hex') === model.sha256;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

export class ModelManager {
  constructor(cfg, store) {
    this.cfg = cfg;
    this.store = store;
    this.progress = null;
  }

  async select(model, signal) {
    if (this.progress) throw new Error('Уже выполняется загрузка или проверка модели.');
    this.progress = { id: model.id, bytes: 0, phase: 'checking' };
    const minutes = Math.max(20, Math.min(480, Math.ceil(model.bytes / 1000000000) * 60));
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(minutes * 60 * 1000)]);
    let temporary;
    try {
      const file = modelPath(this.cfg, model);
      if (installed(this.cfg, model) && await verified(file, model, timeout)) {
        this.store.setActiveModelId(model.id);
        return;
      }
      if (model.id === defaultModel.id) throw new Error('Базовый файл повреждён. Выполните git lfs pull на сервере.');
      const directory = modelDirectory(this.cfg);
      await mkdir(directory, { recursive: true, mode: 0o700 });
      temporary = file + '.part';
      await rm(temporary, { force: true });
      const disk = await statfs(directory, { bigint: true });
      if (disk.bavail * disk.bsize < BigInt(model.bytes + 64 * MiB)) throw new Error('На диске недостаточно места.');
      this.progress.phase = 'downloading';
      const response = await fetch(model.source, { signal: timeout, redirect: 'follow' });
      if (!response.ok || !response.body) throw new Error('Источник модели недоступен. Попробуйте позже.');
      const hash = createHash('sha256');
      let bytes = 0;
      const progress = this.progress;
      const meter = new Transform({
        transform(chunk, encoding, callback) {
          bytes += chunk.length;
          if (bytes > model.bytes) return callback(new Error('Размер файла превышает ожидаемый.'));
          hash.update(chunk);
          progress.bytes = bytes;
          callback(null, chunk);
        },
      });
      await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(temporary, { flags: 'wx', mode: 0o600 }), { signal: timeout });
      this.progress.phase = 'verifying';
      if (bytes !== model.bytes || hash.digest('hex') !== model.sha256) throw new Error('Проверка размера или SHA-256 не пройдена.');
      // Публикуем только целый проверенный файл, сохраняя прежний выбор при сбое.
      await rename(temporary, file);
      temporary = undefined;
      this.store.setActiveModelId(model.id);
    } finally {
      try { if (temporary) await rm(temporary, { force: true }); }
      finally { this.progress = null; }
    }
  }
}
