import assert from 'node:assert/strict';
import path from 'node:path';
import { modelCatalog, ollamaCatalog, defaultModel } from '../backend/models.js';
import { modelChatArgs } from '../backend/model-templates.js';

const ids=new Set();
const files=new Set();
assert.equal(defaultModel.id,'gemma-3-270m');
for (const model of modelCatalog) {
  assert(/^[a-z0-9][a-z0-9._-]{0,47}$/.test(model.id),model.id);
  assert(!ids.has(model.id),'Повторный ID: '+model.id);
  ids.add(model.id);
  assert(path.basename(model.file)===model.file && model.file.endsWith('.gguf'),model.file);
  assert(!files.has(model.file),'Повторный файл: '+model.file);
  files.add(model.file);
  assert(Number.isSafeInteger(model.bytes) && model.bytes>0,model.id);
  assert(/^[a-f0-9]{64}$/.test(model.sha256),model.id);
}
for (const model of ollamaCatalog) {
  const match=/^([a-z0-9][a-z0-9._-]*):([a-zA-Z0-9._-]+)$/.exec(model.ollamaTag);
  assert(match,model.id);
  const prefix='https://registry.ollama.ai/v2/library/'+match[1]+'/blobs/sha256:';
  assert.equal(model.source,prefix+model.sha256);
  assert(model.licenseSource.startsWith(prefix) && /^[a-f0-9]{64}$/.test(model.licenseSource.slice(prefix.length)),model.id);
  assert(/^[a-f0-9]{64}$/.test(model.manifestSha256),model.id);
  assert(model.license && model.quant && Number.isSafeInteger(model.ram) && model.ram>0,model.id);
  assert(modelChatArgs(model).length>=2,model.id);
}
console.log('Каталог моделей проверен: '+modelCatalog.length+' текстовых, '+ollamaCatalog.length+' из Ollama.');
