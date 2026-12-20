Сухарик AI — API v1

Base URL: https://ai.example.com/v1
Авторизация: Authorization: Bearer ВАШ_API_КЛЮЧ
Content-Type: application/json

GET /v1/models — список моделей.
POST /v1/chat/completions — синхронная генерация.
POST /v1/jobs — фоновая генерация, ответ 202 с id.
GET /v1/jobs/{id} — статус: queued, running, completed, failed.
GET /v1/usage — суточный расход ключа (UTC).
GET /health — доступность самого API, не готовность модели (без ключа).

Тело генерации:
{
  "model": "gemma-3-270m",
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
