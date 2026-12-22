import { readFileSync } from 'node:fs';
import { HttpError } from './http.js';

export function updatePending() {
  try {
    const until=Number(readFileSync('/run/cyxapuk-ai-update-drain','utf8').trim());
    return Number.isFinite(until) && until>Date.now()/1000;
  } catch { return false; }
}

export class Queue {
  constructor(max,isUpdating=updatePending) {
    this.max=max;
    this.running=false;
    this.pending=[];
    this.maintenance=false;
    this.isUpdating=isUpdating;
    this.deliveries=0;
  }
  get size() { return this.pending.length+Number(this.running); }
  get updateReady() { return this.isUpdating() && !this.size && !this.deliveries && !this.maintenance; }
  holdDelivery() {
    this.deliveries++;
    let released=false;
    return ()=>{ if (!released) { released=true; this.deliveries--; } };
  }
  assertSpace() {
    if (this.isUpdating()) throw new HttpError(503,'Выполняется обновление. Повторите запрос после завершения','updating',{'Retry-After':'10'});
    if (this.maintenance) throw new HttpError(503,'Обслуживание моделей, повторите запрос позже','maintenance');
    if (this.size>=this.max) throw new HttpError(429,'Очередь заполнена, попробуйте позже','queue_full');
  }
  beginMaintenance() {
    if (this.isUpdating() || this.maintenance || this.size) throw new HttpError(409,'Дождитесь завершения всех запросов','model_busy');
    this.maintenance=true;
  }
  endMaintenance() { this.maintenance=false; }
  add(task,signal) {
    this.assertSpace();
    if (signal?.aborted) return Promise.reject(new HttpError(499,'Запрос отменён','cancelled'));
    return new Promise((resolve,reject)=>{
      const item={task,resolve,reject,signal};
      item.cancel=()=>{
        const index=this.pending.indexOf(item);
        if (index!==-1) {
          this.pending.splice(index,1);
          signal?.removeEventListener('abort',item.cancel);
          reject(new HttpError(499,'Запрос отменён','cancelled'));
        }
      };
      signal?.addEventListener('abort',item.cancel,{once:true});
      this.pending.push(item);
      void this.drain();
    });
  }
  async drain() {
    if (this.running) return;
    this.running=true;
    try {
      while (this.pending.length) {
        const item=this.pending.shift();
        item.signal?.removeEventListener('abort',item.cancel);
        try {
          if (item.signal?.aborted) throw new HttpError(499,'Запрос отменён','cancelled');
          item.resolve(await item.task());
        } catch (error) { item.reject(error); }
      }
    } finally { this.running=false; }
  }
}
