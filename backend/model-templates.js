// Ollama использует Go-шаблоны отдельно от GGUF. Для текстового API
// задаём совместимые шаблоны llama.cpp, а не передаём Go-синтаксис движку.
const templates = Object.freeze({
  chatml: String.raw`{%- for message in messages -%}
{{ '<|im_start|>' + message.role + '\n' + message.content + '<|im_end|>\n' }}
{%- endfor -%}
{%- if add_generation_prompt -%}{{ '<|im_start|>assistant\n' }}{%- endif -%}`,
  llama3: String.raw`{%- for message in messages -%}
{{ '<|start_header_id|>' + message.role + '<|end_header_id|>\n\n' + message.content + '<|eot_id|>' }}
{%- endfor -%}
{%- if add_generation_prompt -%}{{ '<|start_header_id|>assistant<|end_header_id|>\n\n' }}{%- endif -%}`,
  gemma: String.raw`{%- for message in messages -%}
{%- if message.role == 'assistant' -%}{{ '<start_of_turn>model\n' + message.content + '<end_of_turn>\n' }}
{%- else -%}{{ '<start_of_turn>user\n' + message.content + '<end_of_turn>\n' }}
{%- endif -%}
{%- endfor -%}
{%- if add_generation_prompt -%}{{ '<start_of_turn>model\n' }}{%- endif -%}`,
  phi3: String.raw`{%- for message in messages -%}
{{ '<|' + message.role + '|>\n' + message.content + '<|end|>\n' }}
{%- endfor -%}
{%- if add_generation_prompt -%}{{ '<|assistant|>\n' }}{%- endif -%}`,
  granite: String.raw`{%- for message in messages -%}
{{ '<|start_of_role|>' + message.role + '<|end_of_role|>' + message.content + '<|end_of_text|>\n' }}
{%- endfor -%}
{%- if add_generation_prompt -%}{{ '<|start_of_role|>assistant<|end_of_role|>' }}{%- endif -%}`,
  'mistral-v3': String.raw`{%- for message in messages -%}
{%- if message.role == 'user' -%}{{ '[INST] ' + message.content + '[/INST]' }}
{%- elif message.role == 'assistant' -%}{{ message.content + '</s>' }}
{%- endif -%}
{%- endfor -%}`,

  'qwen3-no-think': String.raw`{%- for message in messages -%}
{{ '<|im_start|>' + message.role + '\n' + message.content }}
{%- if loop.last and message.role == 'user' -%}{{ ' /no_think' }}{%- endif -%}
{{ '<|im_end|>\n' }}
{%- endfor -%}
{%- if add_generation_prompt -%}{{ '<|im_start|>assistant\n<think>\n\n</think>\n\n' }}{%- endif -%}`,
  'deepseek-no-think': String.raw`{%- for message in messages -%}
{%- if message.role == 'system' -%}{{ message.content }}
{%- elif message.role == 'user' -%}{{ '<｜User｜>' + message.content }}
{%- elif message.role == 'assistant' -%}{{ '<｜Assistant｜>' + message.content + '<｜end▁of▁sentence｜>' }}
{%- endif -%}
{%- endfor -%}
{%- if add_generation_prompt -%}{{ '<｜Assistant｜><think>\n\n</think>\n\n' }}{%- endif -%}`,
  'phi4-mini': String.raw`{%- for message in messages -%}
{{ '<|' + message.role + '|>' + message.content + '<|end|>' }}
{%- endfor -%}
{%- if add_generation_prompt -%}{{ '<|assistant|>' }}{%- endif -%}`,
});
const stops = Object.freeze({
  chatml: ['<|im_end|>','<|im_start|>'],
  'qwen3-no-think': ['<|im_end|>','<|im_start|>'],
  'deepseek-no-think': ['<｜end▁of▁sentence｜>','<｜User｜>'],
  llama3: ['<|eot_id|>','<|end_of_text|>','<|start_header_id|>'],
  gemma: ['<end_of_turn>','<start_of_turn>'],
  phi3: ['<|end|>','<|user|>'],
  'phi4-mini': ['<|end|>','<|user|>'],
  granite: ['<|end_of_text|>','<|start_of_role|>'],
  'mistral-v3': ['</s>','[INST]'],
});

export function modelChatArgs(model) {
  const name=model.chatTemplate;
  if (!name) return [];
  if (!Object.hasOwn(templates,name)) throw new Error('Неизвестный шаблон модели');
  const args=['--jinja','--chat-template',templates[name]];
  // При небольшом бюджете токенов используем режим обычного ответа.
  if (name==='qwen3-no-think' || name==='deepseek-no-think') args.push('--reasoning-format','none');
  return args;
}

export function modelStops(model, requested) {
  if (!model.chatTemplate) return requested;
  return [...new Set([...(requested??[]),...(stops[model.chatTemplate]??[])])];
}
