PHP (расширение cURL)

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
        'model' => 'gemma-3-270m',
        'messages' => [['role'=>'user','content'=>'Перескажи письмо: ...']],
        'max_tokens' => 128
    ])
]);
$result = curl_exec($ch);
$code = curl_getinfo($ch, CURLINFO_HTTP_CODE);
curl_close($ch);
if ($code !== 200) throw new RuntimeException('Ошибка API: ' . $code);
echo json_decode($result, true)['choices'][0]['message']['content'];
