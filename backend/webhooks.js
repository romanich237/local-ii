import { createHmac } from 'node:crypto';

// Адрес задан только администратором в .env. Клиент не может указать URL.
// Уведомляем о состоянии, не отправляем текст запроса, ответа или API-ключ.
export function createWebhookDispatcher(cfg) {
  let active=0;
  return async function dispatch(id,job) {
    if (!cfg.webhookUrl || active>=8) {job.webhook='failed';return;}
    active++;
    job.webhook='pending';
    const payload=JSON.stringify({event:'job.'+job.status,id,status:job.status});
    try {
      const timestamp=String(Math.floor(Date.now()/1000));
      const signature=createHmac('sha256',cfg.webhookSecret).update(timestamp+'.'+payload).digest('hex');
      const response=await fetch(cfg.webhookUrl,{
        method:'POST',headers:{'Content-Type':'application/json','X-Webhook-Timestamp':timestamp,'X-Webhook-Signature':'sha256='+signature},
        body:payload,redirect:'error',signal:AbortSignal.timeout(5000),
      });
      await response.body?.cancel().catch(()=>{});
      job.webhook=response.ok?'delivered':'failed';
    } catch {job.webhook='failed';}
    finally {active--;}
  };
}
