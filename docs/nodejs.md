Node.js 24+ — без дополнительных библиотек

const response = await fetch('https://ai.example.com/v1/chat/completions', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ' + process.env.AI_API_KEY,
    'Content-Type': 'application/json'
  },
  signal: AbortSignal.timeout(600000),
  body: JSON.stringify({
    model: 'gemma-3-270m',
    messages: [{role:'user',content:'Составь три вопроса по тексту: ...'}],
    max_tokens: 128
  })
});
const data = await response.json();
if (!response.ok) throw new Error(data.error?.message);
console.log(data.choices[0].message.content);
