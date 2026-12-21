import assert from 'node:assert/strict';
import path from 'node:path';
import { modelCatalog, ollamaCatalog, defaultModel } from '../backend/models.js';
import { modelChatArgs } from '../backend/model-templates.js';
import { mediaCatalog } from '../backend/media-models.js';
import { categoryModels, searchModels } from '../backend/model-search.js';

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
for (const model of mediaCatalog) {
  assert(/^[a-z0-9][a-z0-9._-]{0,47}$/.test(model.id),model.id);
  assert(!ids.has(model.id),'Повторный ID: '+model.id);
  ids.add(model.id);
  assert(['voice','video','stt'].includes(model.category),model.id);
  assert(/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(model.repo),model.id);
  assert(/^[a-f0-9]{40}$/.test(model.revision),model.id);
  assert(model.files.length>0,model.id);
  const paths=new Set();
  for (const file of model.files) {
    for (const value of [file.path,file.sourcePath]) {
      assert(typeof value==='string' && value.split('/').every(part=>part && part!=='.' && part!=='..' && /^[a-zA-Z0-9._-]+$/.test(part)),model.id);
    }
    assert(!paths.has(file.path),model.id);
    paths.add(file.path);
    assert(Number.isSafeInteger(file.bytes) && file.bytes>0,model.id);
    assert(/^[a-f0-9]{64}$/.test(file.sha256),model.id);
  }
  assert(Number.isSafeInteger(model.bytes) && model.bytes>0,model.id);
  if (model.category==='stt') {
    assert.equal(model.engine,'whisper.cpp');
    assert(model.language && model.license==='MIT',model.id);
    assert(Number.isSafeInteger(model.ram) && model.ram>0,model.id);
    assert(model.files.some(file=>file.path.endsWith('.bin')),model.id);
  }
}
const speech=categoryModels('stt');
assert.equal(speech.length,10);
assert.equal(searchModels('WHISPER').length,speech.length);
assert.equal(searchModels('распознавание речи').length,speech.length);
assert.equal(searchModels('Speech to Text','stt').length,speech.length);
assert.equal(searchModels('Whisper Tiny')[0].id,'whisper-tiny-q5_1');
assert.equal(searchModels('whisper-tiny.en-q5_1')[0].id,'whisper-tiny.en-q5_1');
assert.equal(searchModels('Qwen 2.5').some(model=>model.id==='qwen2.5-0.5b'),true);
assert.equal(searchModels('ollama').length,ollamaCatalog.length);
assert.equal(searchModels('PIPER Ирина')[0].id,'piper-irina');
assert.deepEqual(searchModels('not-a-real-model-1234567'),[]);
assert.deepEqual(searchModels('!!!'),[]);
assert.deepEqual(searchModels('Qwen','stt'),[]);
console.log('Каталог и поиск проверены: '+modelCatalog.length+' текстовых, '+ollamaCatalog.length+' из Ollama, '+mediaCatalog.length+' медиапакетов.');
