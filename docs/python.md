Python (requests)

import os, requests
r = requests.post(
    "https://ai.example.com/v1/chat/completions",
    headers={"Authorization": "Bearer " + os.environ["AI_API_KEY"]},
    json={"model": "gemma-3-270m", "messages": [{"role": "user", "content": "Перескажи письмо: ..."}], "max_tokens": 128},
    timeout=600
)
r.raise_for_status()
print(r.json()["choices"][0]["message"]["content"])
