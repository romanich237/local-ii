import { config, version } from './config.js';
import { Store } from './database.js';
import { Queue } from './queue.js';
import { createApi } from './api.js';
import { startBot } from './telegram.js';
process.umask(0o077);
const cfg = config();
const store = new Store(cfg.dbPath, cfg.secret);
const queue = new Queue(cfg.maxQueue);
const server = createApi({cfg,store,queue});
const controller = new AbortController();
server.listen(cfg.apiPort,'127.0.0.1',() => console.log('Сухарик AI v' + version + ' запущен: 127.0.0.1:' + cfg.apiPort));
if (cfg.botToken && cfg.adminIds.length) {
  startBot({cfg,store,queue,signal:controller.signal}).catch(() => console.error('Telegram-бот остановлен'));
} else console.warn('Telegram-бот выключен: проверьте BOT_TOKEN и ADMIN_IDS');
for (const signal of ['SIGTERM','SIGINT']) process.once(signal, () => {
  controller.abort();
  server.close(() => { store.close(); process.exit(0); });
  setTimeout(()=>process.exit(0),10000).unref();
});
