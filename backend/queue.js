import { HttpError } from './http.js';
export class Queue {
  constructor(max) { this.max = max; this.running = false; this.pending = []; }
  get size() { return this.pending.length + Number(this.running); }
  assertSpace() { if (this.size >= this.max) throw new HttpError(429, 'Очередь заполнена, попробуйте позже', 'queue_full'); }
  add(task, signal) {
    this.assertSpace();
    if (signal?.aborted) return Promise.reject(new HttpError(499, 'Запрос отменён', 'cancelled'));
    return new Promise((resolve, reject) => {
      const item = { task, resolve, reject, signal };
      this.pending.push(item);
      this.drain();
    });
  }
  async drain() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending.length) {
        const item = this.pending.shift();
        try {
          if (item.signal?.aborted) throw new HttpError(499, 'Запрос отменён', 'cancelled');
          item.resolve(await item.task());
        } catch (e) { item.reject(e); }
      }
    } finally { this.running = false; }
  }
}
