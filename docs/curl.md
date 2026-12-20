cURL

curl --max-time 600 -fsS https://ai.example.com/v1/chat/completions \
  -H "Authorization: Bearer $AI_API_KEY" \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemma-3-270m","messages":[{"role":"user","content":"Кратко перескажи текст: ..."}],"max_tokens":128}'
