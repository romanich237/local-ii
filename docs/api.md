# Документация Сухарик AI
Документация API и примеры интеграции. Эти же разделы доступны в Telegram-боте.

## API
Сухарик AI — API v1

Base URL: https://ai.example.com/v1
Авторизация: Authorization: Bearer ВАШ_API_КЛЮЧ
Content-Type: application/json

При использовании HTTP по IP ключи и данные передаются без TLS. Используйте только доверенную сеть или VPN; ограничьте доступ в firewall.

GET /v1/models — список установленных моделей и псевдоним local-ai, который использует активную модель в боте. Явный ID, например gemma-3-270m, фиксирует модель в запросе.
POST /v1/chat/completions — синхронная генерация.
POST /v1/jobs — фоновая генерация, ответ 202 с id.
GET /v1/jobs/{id} — статус: queued, running, completed, failed.
GET /v1/usage — суточный расход ключа (UTC).
GET /health — доступность самого API, не готовность модели (без ключа).

Тело генерации:
{
  "model": "local-ai",
  "messages": [{"role":"user","content":"Кратко перескажи письмо..."}],
  "max_tokens": 128,
  "temperature": 0.2,
  "stream": false
}

Ответ OpenAI-совместимый: choices[0].message.content, usage.
Поддержка только текстовых сообщений; system первым, затем чередование user/assistant, последний user. Системная инструкция добавляется к первому user для Gemma.
По умолчанию контекст 2048 и выход до 256 токенов, один запрос одновременно. Streaming, tools, embeddings не реализованы.
Фоновые ответы хранятся в RAM 10 минут после завершения и исчезают при рестарте. Запрос засчитывается в лимит при принятии, даже если генерация не удалась.
Ошибки: 400 — параметры/контекст; 401 — ключ; 429 — лимит/очередь; 503 — модель/память/пауза. Повторяйте с увеличивающейся задержкой.
Не отправляйте лишние секреты. Не заменяйте оригинал письма: модель может ошибаться.

Пользователь API обязан соблюдать условия Gemma, включая ограничения раздела 3.2: https://gemma.ai/resources/terms/ и https://gemma.ai/resources/prohibited-use/.

## cURL
cURL

```bash
curl --max-time 600 -fsS https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer $AI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"local-ai","messages":[{"role":"user","content":"Кратко перескажи текст: ..."}],"max_tokens":128}'
```

## Node.js
Node.js 24+ — без дополнительных библиотек

```javascript
const response = await fetch('https://ai.example.com/v1/chat/completions', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ' + process.env.AI_API_KEY,
    'Content-Type': 'application/json'
  },
  signal: AbortSignal.timeout(600000),
  body: JSON.stringify({
    model: 'local-ai',
    messages: [{role:'user',content:'Составь три вопроса по тексту: ...'}],
    max_tokens: 128
  })
});
const data = await response.json();
if (!response.ok) throw new Error(data.error?.message);
console.log(data.choices[0].message.content);
```

## Python
Python (requests)

```python
import os, requests
r = requests.post(
    "https://ai.example.com/v1/chat/completions",
    headers={"Authorization": "Bearer " + os.environ["AI_API_KEY"]},
    json={"model": "local-ai", "messages": [{"role": "user", "content": "Перескажи письмо: ..."}], "max_tokens": 128},
    timeout=600
)
r.raise_for_status()
print(r.json()["choices"][0]["message"]["content"])
```

## PHP
PHP (расширение cURL)

```php
$ch = curl_init('https://ai.example.com/v1/chat/completions');
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT => 600,
    CURLOPT_HTTPHEADER => [
        'Authorization: Bearer ' . getenv('AI_API_KEY'),
        'Content-Type: application/json'
    ],
    CURLOPT_POSTFIELDS => json_encode([
        'model' => 'local-ai',
        'messages' => [['role'=>'user','content'=>'Перескажи письмо: ...']],
        'max_tokens' => 128
    ])
]);
$result = curl_exec($ch);
$code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);
if ($code !== 200) throw new RuntimeException('Ошибка API: ' . $code);
echo json_decode($result, true)['choices'][0]['message']['content'];
```

