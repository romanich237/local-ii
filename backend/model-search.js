import { modelCatalog } from './models.js';
import { mediaCatalog } from './media-models.js';

export const categories = Object.freeze({
  text: 'Текстовые модели',
  voice: 'Генерация голоса',
  stt: 'Распознавание речи',
  video: 'Генерация видео',
});

const aliases = Object.freeze({
  text: 'текст чат llm языковая text chat генерация текста',
  voice: 'голос озвучка синтез речи tts text to speech',
  stt: 'голос аудио расшифровка транскрипция распознавание речи перевод в текст speech to text stt asr transcription audio',
  video: 'видео видеогенерация video text to video image to video',
});

const allModels = [...modelCatalog, ...mediaCatalog];
export const modelCategory = model => model.category || 'text';

function compareModels(a, b) {
  return (a.ram ?? Infinity) - (b.ram ?? Infinity) || a.bytes - b.bytes || a.id.localeCompare(b.id);
}

export function categoryModels(category) {
  return allModels.filter(model => modelCategory(model) === category).sort(compareModels);
}

function normalize(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function compact(value) {
  return normalize(value).replace(/ /g, '');
}

export function searchModels(query, category) {
  const normalized = normalize(query);
  if (!normalized || normalized.length > 120) return [];
  const tokens = normalized.split(/ +/);
  const condensed = compact(query);
  const matches = [];
  for (const model of allModels) {
    const group = modelCategory(model);
    if (category && category !== group) continue;
    const names = [model.id, model.name, model.ollamaTag].filter(Boolean).map(normalize);
    const fields = [...names, ...[model.description, model.owner, model.quant, model.format, model.language,
      model.engine, model.license, model.repo, categories[group], aliases[group], model.ollamaTag ? 'ollama' : '']
      .filter(Boolean).map(normalize)];
    const haystack = fields.join(' ');
    const exact = names.some(name => name === normalized || compact(name) === condensed);
    const prefix = names.some(name => name.startsWith(normalized));
    const nameMatch = names.some(name => name.includes(normalized) || compact(name).includes(condensed));
    const wordsMatch = tokens.every(token => haystack.includes(token));
    if (!(exact || prefix || nameMatch || wordsMatch)) continue;
    const score = exact ? 0 : prefix ? 1 : nameMatch ? 2 : 3;
    matches.push({ model, score });
  }
  return matches.sort((a, b) => a.score - b.score || compareModels(a.model, b.model)).map(item => item.model);
}
