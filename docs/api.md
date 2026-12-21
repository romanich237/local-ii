# Документация Сухарик AI

Локальный API для генерации текста, вопросов и ответов и конспектирования. Поддерживает текстовые маршруты OpenAI Chat Completions, Completions и Responses, а также опциональные методы аудио и эмбеддингов. В Telegram-боте доступны методы API и примеры cURL (Linux), curl.exe (Windows) и Python; остальные примеры находятся здесь.

## API

### Подключение

**Base URL:** `https://ai.example.com/v1`

**Авторизация:** `Authorization: Bearer sk-…`

**Content-Type:** `application/json`

Создайте ключ в Telegram-боте: новые ключи начинаются с `sk-` (64 шестнадцатеричных символа после префикса). Ранее созданные `cyx_` продолжают работать до перевыпуска или отзыва. Перевыпуск доступен в карточке ключа; ID проекта, лимиты и статистика сохраняются. Если используется HTTP по IP, передавайте данные только через доверенную сеть или VPN.

### Методы

| Метод | Путь | Назначение |
|---|---|---|
| GET | `/health` | Доступность API (без ключа; только статус) |
| GET | `/v1/models` | Доступные модели |
| GET | `/v1/models/{id}` | Информация о модели |
| POST | `/v1/chat/completions` | Диалог и генерация текста |
| POST | `/v1/completions` | Генерация по строке prompt |
| POST | `/v1/responses` | Современный API генерации |
| POST | `/v1/audio/transcriptions` | Транскрипция WAV (Whisper; multipart) |
| POST | `/v1/audio/speech` | Синтез WAV (Piper; JSON) |
| POST | `/v1/embeddings` | Эмбеддинги (локальная Ollama; JSON) |
| POST | `/v1/jobs` | Создать фоновую задачу, опциональный webhook |
| GET | `/v1/jobs/{id}` | Статус и результат задачи |
| GET | `/v1/usage` | Суточная статистика ключа (UTC) |

### Тело запроса

Передайте JSON в `/v1/chat/completions` или `/v1/jobs`:

```json
{
  "model": "local-ai",
  "messages": [
    {"role": "user", "content": "Кратко перескажи письмо: ..."}
  ],
  "max_tokens": 128,
  "temperature": 0.2,
  "stream": false
}
```

`local-ai` использует активную модель в боте. Явный ID, например `gemma-3-270m`, закрепляет конкретную установленную модель. Модель должна быть скачана заранее. После удаления всех текстовых моделей текстовые модели исчезают из списка, а генерация возвращает `model_not_found` до установки новой. Для моделей из Ollama используйте именно локальный ID из карточки бота или ответа `GET /v1/models` (например, `qwen3-0.6b`), а не исходный тег Ollama.

### Форматы запросов и ответов

| Маршрут | Вход | Текст ответа |
|---|---|---|
| Chat Completions | `messages`, `max_tokens` или `max_completion_tokens` | `choices[0].message.content` |
| Completions | `prompt` (строка), `max_tokens` | `choices[0].text` |
| Responses | `input` (строка или список сообщений), `instructions`, `max_output_tokens` | `output[0].content[0].text` |

Responses возвращает `usage.input_tokens` и `usage.output_tokens`; остальные — `usage.prompt_tokens` и `usage.completion_tokens`. Все возвращают `usage.total_tokens`. Для Responses используйте `store: false`.

### Потоковая выдача

`stream: true` включает настоящий SSE-поток у трёх маршрутов генерации. Для Chat Completions и Completions можно запросить статистику через `stream_options: {"include_usage": true}`. Responses завершает поток событием `response.completed` или `response.incomplete`.

Поддерживаются `temperature`, `top_p`, `stop`, `seed`, `frequency_penalty`, `presence_penalty`.

При пустом ответе возможна одна повторная попытка в рамках исходного лимита выходных токенов и таймаута. Статистика включает обе попытки. Если ответа по-прежнему нет, API возвращает `503 empty_model_response`, а не успешный ответ без текста.

### Фоновые задачи

`POST /v1/jobs` возвращает HTTP 202 и идентификатор `id`. Проверяйте `GET /v1/jobs/{id}` каждые несколько секунд. Статусы: `queued`, `running`, `completed`, `failed`. При завершении ответ находится в `result`, при ошибке — в `error`.

Ответы доступны только ключу проекта, создавшему задачу. Сохраняются в памяти 10 минут после завершения и удаляются при перезапуске. Максимум 20 сохранённых задач на ключ и 100 на сервер.

### Ограничения

Контекст по умолчанию — 2048 токенов, выход до 256, одновременно один запрос. `max_tokens` по умолчанию 128, `temperature` — 0.2. Сообщения только текстовые: инструкции `system` / `developer` перед диалогом; последнее сообщение — `user`. Одна последовательность ответа за запрос. Completions использует шаблон диалога локальной Instruct-модели. Tools, изображения, видео и сохранение Responses не поддерживаются. Аудио и эмбеддинги доступны после настройки опциональных движков; методы не запускаются автоматически.

По умолчанию действует дополнительный лимит 60 обращений к защищённым маршрутам в минуту и 2 незавершённых запроса генерации на один ключ (включая фоновые задачи и SSE). При превышении возвращается HTTP 429 с `Retry-After`. Настройки сервера: `API_RATE_LIMIT`, `API_KEY_CONCURRENCY`. Максимальный размер JSON — 32 КиБ (32 768 байт), чтение тела — до 10 секунд. Не передавайте ключ в URL; используется только заголовок Authorization.

В карточке API-ключа можно ограничить доступ по ID моделей. Лимит применяется при просмотре списка моделей, принятии запросов и запуске задач; `local-ai` проверяется по фактической модели. Старые ключи без ограничений сохраняют доступ.

### Ошибки

| Код | Причина |
|---|---|
| 400 | Неверные параметры, модель или контекст |
| 401 | Нет ключа или ключ отозван |
| 403 | Ключ не имеет доступа к модели |
| 404 | Маршрут, модель или задача не найдены |
| 405 | Неподдерживаемый HTTP-метод |
| 408 | Истекло время приёма тела запроса |
| 413 | Размер превышает лимит JSON или аудио |
| 415 | Неверный Content-Type или сжатое тело |
| 429 | Суточный лимит, частота запросов, лимит ключа или очередь |
| 503 | Модель, нехватка памяти, обслуживание, пауза или пустой ответ |

В JSON ошибки смотрите `error.message` и `error.code`. Запрос учитывается в лимите при принятии, в том числе при неудачной генерации. Для продолжительных задач используйте очередь. Условия использования зависят от выбранной модели. Поддержка: help@romanich237.dev.

## Дополнительные движки

### Настройка на сервере

Все опциональные маршруты защищены Bearer-ключом, суточной квотой и общей очередью. По умолчанию отключены. Установите нужный движок отдельно, скачайте аудиомодель в каталоге бота и добавьте параметры в `/opt/cyxapuk-ai/.env`:

```dotenv
# Укажите реальные абсолютные пути к установленным CLI
WHISPER_BIN=/opt/whisper.cpp/build/bin/whisper-cli
PIPER_BIN=/opt/piper-venv/bin/piper
# Для эмбеддингов (не требуется для Whisper/Piper):
OLLAMA_PORT=11434
OLLAMA_EMBED_MODELS=embed-nomic=nomic-embed-text:latest
```

- Whisper: используйте инструкцию [whisper.cpp](https://github.com/ggml-org/whisper.cpp) по сборке CPU-only `whisper-cli`. На слабом VPS сборка может занять много времени; можно собрать на другой совместимой машине. Для VPS с 2 ГБ RAM рекомендуются Tiny / Base.
- Piper: установите [piper-tts](https://github.com/OHF-Voice/piper1-gpl) в виртуальное окружение Python в `/opt/piper-venv` (`python3 -m venv /opt/piper-venv`, затем `/opt/piper-venv/bin/pip install piper-tts`). Используется CLI с поддержкой `--model`, `--config`, `--output_file` и stdin.
- Эмбеддинги: отдельно запустите [Ollama](https://ollama.com/download) с привязкой к `127.0.0.1`, скачайте разрешённый тег (`ollama pull nomic-embed-text:latest`) и настройте его ID в `OLLAMA_EMBED_MODELS`. Можно указать несколько пар `embed-id=repo:tag` через запятую. Не открывайте порт Ollama наружу. Настройте ограничение CPU/RAM самого сервиса Ollama; рекомендуются один параллельный запрос и одна загруженная модель. Встроенный шлюз отправляет `keep_alive: 0` и выгружает llama.cpp перед вызовом. Модели внешней Ollama не удаляются ботом.
- Пути к CLI должны быть доступны системному пользователю `cyxapuk-ai`. Whisper/Piper запускаются внутри существующего изолированного движка (по умолчанию 650 МБ RAM и 25% одного CPU). Более крупные модели могут потребовать изменения лимитов; при нехватке RAM API вернёт ошибку.

Оставьте неиспользуемые параметры пустыми. Перезапустите оба сервиса:

```bash
sudo systemctl restart cyxapuk-ai-engine cyxapuk-ai
```

Для Nginx, установленного предыдущей версией проекта, разрешите аудиозагрузку:

```bash
cd /opt/cyxapuk-ai
sudo bash scripts/enable-audio-upload.sh
```

При ручной настройке прокси обеспечьте размер тела до 2 МБ. JSON ограничен 32 КиБ независимо от Nginx. На аудиопроцесс распространяются общий таймаут и ресурсные ограничения. Аудиофайлы удаляются из временного каталога после завершения. Не передавайте конфиденциальные аудио через открытый HTTP.

### Распознавание речи

`POST /v1/audio/transcriptions` принимает multipart с обязательными полями `model` и `file`. WAV PCM16, моно, 16000 Гц, не более 60 секунд и 2 МБ. Опциональные поля: `language` (например, `ru`, `auto`), `response_format` (`json` или `text`). Другие аудиоформаты пока не принимаются.

```bash
curl -X POST 'https://ai.example.com/v1/audio/transcriptions' \
  -H "Authorization: Bearer $AI_API_KEY" \
  -F 'model=whisper-tiny-q5_1' -F 'language=ru' \
  -F 'file=@audio.wav;type=audio/wav'
```

Ответ: `{"text":"Распознанная речь"}`. Для подготовки файла можно использовать `ffmpeg -i input.mp3 -ar 16000 -ac 1 -c:a pcm_s16le audio.wav` (ffmpeg устанавливается отдельно). При длинном аудио поделите файл на фрагменты.

### Синтез речи

`POST /v1/audio/speech` принимает JSON: `model` — ID голоса Piper, `input` — до 1000 символов, `voice` (если задан) совпадает с ID модели, `response_format: "wav"`, `speed: 1`. Ответ — бинарный WAV до 4 МБ.

```bash
curl -X POST 'https://ai.example.com/v1/audio/speech' \
  -H "Authorization: Bearer $AI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"piper-irina","voice":"piper-irina","input":"Привет!","response_format":"wav"}' \
  -o speech.wav
```

### Эмбеддинги

`POST /v1/embeddings` принимает настроенный локальный ID и строку или список из 1–8 строк, максимум 12000 символов. Поддерживается `encoding_format: "float"`. Ответ совместим с формой OpenAI: `data[].embedding`, `data[].index`, `usage`.

```bash
curl -X POST 'https://ai.example.com/v1/embeddings' \
  -H "Authorization: Bearer $AI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"embed-nomic","input":["Первый текст","Второй текст"]}'
```

### Webhook для фоновых задач

Администратор задаёт в `.env` один доверенный HTTPS endpoint и случайный секрет длиной не менее 32 символов:

```dotenv
JOB_WEBHOOK_URL=https://example.com/ai-webhook
JOB_WEBHOOK_SECRET=ЗАМЕНИТЕ_СЛУЧАЙНЫМ_СЕКРЕТОМ
```

Перезапустите API и передайте `"webhook": true` в обычном JSON запроса `POST /v1/jobs`. URL от клиента не принимается. После завершения или ошибки сервер отправит POST с JSON:

```json
{"event":"job.completed","id":"UUID","status":"completed"}
```

Заголовок `X-Webhook-Timestamp` содержит Unix-время в секундах. Заголовок `X-Webhook-Signature` — `sha256=` и HMAC-SHA256 от строки `timestamp + "." + исходное JSON-тело` с секретом. Проверяйте подпись в constant-time и допустимое время доставки; ответы и запросы модели не передаются. Webhook отправляется однократно с таймаутом 5 секунд (best effort, без гарантии доставки или повтора). Состояние доставки `pending`, `delivered` или `failed` отображается в `GET /v1/jobs/{id}`; результат задачи доступен по этому маршруту с исходным API-ключом.

## cURL (Linux)

### Подготовка

В Linux или macOS задайте переменную окружения с API-ключом:

```bash
export AI_API_KEY='sk-ВАШ_КЛЮЧ'
```

### Генерация

```bash
curl --max-time 600 -fsS 'https://ai.example.com/v1/chat/completions' \
  -H "Authorization: Bearer $AI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{
    "model": "local-ai",
    "messages": [{"role":"user","content":"Кратко перескажи текст: ..."}],
    "max_tokens": 128
  }'
```

### Список моделей и расход

```bash
curl -fsS 'https://ai.example.com/v1/models' \
  -H "Authorization: Bearer $AI_API_KEY"

curl -fsS 'https://ai.example.com/v1/usage' \
  -H "Authorization: Bearer $AI_API_KEY"
```

Полученный JSON содержит ответ в `choices[0].message.content`.

## curl.exe (Windows)

### Подготовка

Используйте PowerShell и именно `curl.exe`, а не псевдоним curl. Установите ключ в переменную текущей сессии.

```powershell
$env:AI_API_KEY = 'sk-ВАШ_КЛЮЧ'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
```

### Генерация

```powershell
$body = @{
    model = "local-ai"
    messages = @(@{
        role = "user"
        content = "Кратко перескажи текст: ..."
    })
    max_tokens = 128
} | ConvertTo-Json -Depth 5 -Compress

$body | curl.exe --max-time 600 -fsS `
    "https://ai.example.com/v1/chat/completions" `
    -H "Authorization: Bearer $env:AI_API_KEY" `
    -H "Content-Type: application/json" `
    --data-binary "@-"
```

### Список моделей и расход

```powershell
curl.exe -fsS "https://ai.example.com/v1/models" `
    -H "Authorization: Bearer $env:AI_API_KEY"

curl.exe -fsS "https://ai.example.com/v1/usage" `
    -H "Authorization: Bearer $env:AI_API_KEY"
```

## Python

### Подготовка

Установите библиотеку:

```bash
python -m pip install requests
```

Задайте `AI_API_KEY` в окружении и укажите адрес своего API.

### Генерация

```python
import os
import requests

response = requests.post(
    "https://ai.example.com/v1/chat/completions",
    headers={"Authorization": "Bearer " + os.environ["AI_API_KEY"]},
    json={
        "model": "local-ai",
        "messages": [{"role": "user", "content": "Перескажи письмо: ..."}],
        "max_tokens": 128,
    },
    timeout=600,
)
response.raise_for_status()
data = response.json()
print(data["choices"][0]["message"]["content"])
print(data["usage"])
```

### Список моделей

```python
response = requests.get(
    "https://ai.example.com/v1/models",
    headers={"Authorization": "Bearer " + os.environ["AI_API_KEY"]},
    timeout=10,
)
response.raise_for_status()
print(response.json())
```

## OpenAI SDK

Официальные библиотеки OpenAI работают с локальным адресом. Нужен **ключ Сухарик AI**, а не ключ облачного OpenAI. Модель `local-ai` соответствует выбранной в боте. Используйте `base_url` / `baseURL` с окончанием `/v1`.

Python:

```bash
python -m pip install openai
```

```python
import os
from openai import OpenAI

client = OpenAI(
    api_key=os.environ["AI_API_KEY"],
    base_url="https://ai.example.com/v1",
    timeout=600,
    max_retries=0,
)

print(client.models.list().data)
chat = client.chat.completions.create(
    model="local-ai",
    messages=[{"role": "user", "content": "Составь короткий конспект текста: ..."}],
    max_completion_tokens=128,
)
print(chat.choices[0].message.content)

response = client.responses.create(
    model="local-ai",
    input="Сформулируй три вопроса по тексту: ...",
    max_output_tokens=128,
    store=False,
)
print(response.output_text)

stream = client.chat.completions.create(
    model="local-ai",
    messages=[{"role": "user", "content": "Объясни, что такое API"}],
    max_tokens=128,
    stream=True,
    stream_options={"include_usage": True},
)
for chunk in stream:
    if chunk.choices:
        print(chunk.choices[0].delta.content or "", end="", flush=True)
    if chunk.usage:
        print("\n", chunk.usage)
```

JavaScript:

```bash
npm install openai
```

```javascript
import OpenAI from 'openai';

const client = new OpenAI({
  apiKey: process.env.AI_API_KEY,
  baseURL: 'https://ai.example.com/v1',
  timeout: 600_000,
  maxRetries: 0,
});

const response = await client.responses.create({
  model: 'local-ai',
  input: 'Кратко перескажи письмо: ...',
  max_output_tokens: 128,
  store: false,
});
console.log(response.output_text);
```

## Node.js

Node.js 24+; дополнительные npm-зависимости не требуются. Ключ передаётся через переменную окружения `AI_API_KEY`.

```javascript
const response = await fetch('https://ai.example.com/v1/chat/completions', {
  method: 'POST',
  headers: {
    Authorization: 'Bearer ' + process.env.AI_API_KEY,
    'Content-Type': 'application/json',
  },
  signal: AbortSignal.timeout(600000),
  body: JSON.stringify({
    model: 'local-ai',
    messages: [{ role: 'user', content: 'Составь три вопроса по тексту: ...' }],
    max_tokens: 128,
  }),
});
const data = await response.json();
if (!response.ok) throw new Error(data.error?.message ?? 'Ошибка API');
console.log(data.choices[0].message.content);
console.log(data.usage);
```

## PHP

PHP 8+ с расширением cURL.

```php
<?php
$ch = curl_init('https://ai.example.com/v1/chat/completions');
curl_setopt_array($ch, [
    CURLOPT_POST => true,
    CURLOPT_RETURNTRANSFER => true,
    CURLOPT_TIMEOUT => 600,
    CURLOPT_HTTPHEADER => [
        'Authorization: Bearer ' . getenv('AI_API_KEY'),
        'Content-Type: application/json',
    ],
    CURLOPT_POSTFIELDS => json_encode([
        'model' => 'local-ai',
        'messages' => [['role'=>'user','content'=>'Перескажи письмо: ...']],
        'max_tokens' => 128,
    ], JSON_UNESCAPED_UNICODE | JSON_THROW_ON_ERROR),
]);
$result = curl_exec($ch);
if ($result === false) {
    throw new RuntimeException(curl_error($ch));
}
$status = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);
$data = json_decode($result, true, 512, JSON_THROW_ON_ERROR);
if ($status !== 200) {
    throw new RuntimeException($data['error']['message'] ?? 'Ошибка API');
}
echo $data['choices'][0]['message']['content'];
```

## Go

Go 1.21+; используется стандартная библиотека.

```go
package main

import (
    "bytes"
    "encoding/json"
    "fmt"
    "io"
    "log"
    "net/http"
    "os"
    "time"
)

func main() {
    payload := map[string]any{
        "model": "local-ai",
        "messages": []map[string]string{
            {"role": "user", "content": "Перескажи письмо: ..."},
        },
        "max_tokens": 128,
    }
    body, err := json.Marshal(payload)
    if err != nil { log.Fatal(err) }

    req, err := http.NewRequest(http.MethodPost,
        "https://ai.example.com/v1/chat/completions", bytes.NewReader(body))
    if err != nil { log.Fatal(err) }
    req.Header.Set("Authorization", "Bearer "+os.Getenv("AI_API_KEY"))
    req.Header.Set("Content-Type", "application/json")

    client := &http.Client{Timeout: 10 * time.Minute}
    res, err := client.Do(req)
    if err != nil { log.Fatal(err) }
    defer res.Body.Close()

    if res.StatusCode != http.StatusOK {
        raw, _ := io.ReadAll(res.Body)
        log.Fatalf("HTTP %d: %s", res.StatusCode, raw)
    }
    var data struct {
        Choices []struct {
            Message struct {
                Content string `json:"content"`
            } `json:"message"`
        } `json:"choices"`
    }
    if err := json.NewDecoder(res.Body).Decode(&data); err != nil {
        log.Fatal(err)
    }
    if len(data.Choices) == 0 { log.Fatal("Пустой ответ") }
    fmt.Println(data.Choices[0].Message.Content)
}
```

## Java

Java 17+; стандартный HTTP-клиент, для разбора JSON используется Jackson (`com.fasterxml.jackson.core:jackson-databind`). Добавьте актуальную совместимую версию зависимости в Maven или Gradle.

```java
import java.net.URI;
import java.net.http.*;
import java.time.Duration;
import java.util.Map;
import java.util.List;
import com.fasterxml.jackson.databind.ObjectMapper;

public class Main {
    public static void main(String[] args) throws Exception {
        var mapper = new ObjectMapper();
        var payload = Map.of(
            "model", "local-ai",
            "messages", List.of(Map.of(
                "role", "user", "content", "Перескажи письмо: ..."
            )),
            "max_tokens", 128
        );

        var request = HttpRequest.newBuilder()
            .uri(URI.create("https://ai.example.com/v1/chat/completions"))
            .header("Authorization", "Bearer " + System.getenv("AI_API_KEY"))
            .header("Content-Type", "application/json")
            .timeout(Duration.ofMinutes(10))
            .POST(HttpRequest.BodyPublishers.ofString(mapper.writeValueAsString(payload)))
            .build();

        var response = HttpClient.newHttpClient()
            .send(request, HttpResponse.BodyHandlers.ofString());
        var data = mapper.readTree(response.body());
        if (response.statusCode() != 200) {
            throw new IllegalStateException(data.path("error").path("message").asText());
        }
        System.out.println(data.path("choices").get(0).path("message").path("content").asText());
    }
}
```

## C#

.NET 8+; стандартные библиотеки System.Net.Http и System.Text.Json.

```csharp
using System;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;

using var client = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };
client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue(
    "Bearer", Environment.GetEnvironmentVariable("AI_API_KEY")
        ?? throw new InvalidOperationException("Укажите AI_API_KEY"));

using var response = await client.PostAsJsonAsync(
    "https://ai.example.com/v1/chat/completions",
    new {
        model = "local-ai",
        messages = new[] { new { role = "user", content = "Перескажи письмо: ..." } },
        max_tokens = 128
    });

using var data = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
if (!response.IsSuccessStatusCode)
    throw new Exception(data.RootElement.GetProperty("error").GetProperty("message").GetString());

Console.WriteLine(data.RootElement.GetProperty("choices")[0]
    .GetProperty("message").GetProperty("content").GetString());
```

## Фоновая генерация

Для длинной очереди предпочтительнее фоновая задача. Пример Linux/macOS с jq.

```bash
JOB_ID=$(curl -fsS 'https://ai.example.com/v1/jobs' \
  -H "Authorization: Bearer $AI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"local-ai","messages":[{"role":"user","content":"Составь конспект"}],"max_tokens":128}' \
  | jq -r '.id')

curl -fsS "https://ai.example.com/v1/jobs/$JOB_ID" \
  -H "Authorization: Bearer $AI_API_KEY"
```

Повторяйте запрос статуса с задержкой, пока задача не перейдёт в `completed` или `failed`. Результат доступен как `result.choices[0].message.content`. При ошибке проверяйте `error.code`. Не отправляйте новую задачу для каждого запроса статуса.

---

Связь с разработчиком: [help@romanich237.dev](mailto:help@romanich237.dev).
