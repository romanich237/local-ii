import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, open, readFile, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { version } from './config.js';

const exec=promisify(execFile);
const directory='/var/lib/cyxapuk-ai-update';
const pending=directory+'/requests/pending';
const packageUrl='https://raw.githubusercontent.com/romanich237/local-ii/main/package.json';
const validVersion=value=>typeof value==='string'&&/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value);
function compare(a,b) {
  const x=a.split('.').map(Number), y=b.split('.').map(Number);
  for (let i=0;i<3;i++) if (x[i]!==y[i]) return x[i]-y[i];
  return 0;
}

export async function checkUpdate() {
  try {
    const response=await fetch(packageUrl,{headers:{'Cache-Control':'no-cache'},signal:AbortSignal.timeout(8000),redirect:'error'});
    if (!response.ok) throw new Error('GitHub недоступен');
    // Ограничиваем чтение метаданных даже при неожиданном ответе CDN.
    let bytes=0;
    const chunks=[];
    for await (const chunk of response.body) {
      bytes+=chunk.length;
      if (bytes>65536) throw new Error('Слишком большой package.json');
      chunks.push(Buffer.from(chunk));
    }
    const latest=JSON.parse(Buffer.concat(chunks).toString('utf8')).version;
    if (!validVersion(latest)||!validVersion(version)) throw new Error('Некорректная версия');
    return {current:version,latest,available:compare(latest,version)>0};
  } catch {
    throw new Error('Не удалось проверить версию в GitHub. Попробуйте позже.');
  }
}

async function serviceState(unit) {
  try {
    const {stdout}=await exec('systemctl',['show','--property=ActiveState','--value',unit],{timeout:2000,maxBuffer:1024});
    return stdout.trim();
  } catch { return 'unknown'; }
}

export async function updateState() {
  let enabled=false, requested=false, state=null;
  try {
    await access(directory+'/requests',constants.W_OK);
    enabled=await serviceState('cyxapuk-ai-update.path')==='active';
  } catch {}
  try { requested=(await stat(pending)).isFile(); } catch {}
  try {
    if ((await stat(directory+'/status.json')).size<=4096) {
      const result=JSON.parse(await readFile(directory+'/status.json','utf8'));
      if (['running','installed','up-to-date','failed'].includes(result.state)) state=result;
    }
  } catch {}
  const service=enabled?await serviceState('cyxapuk-ai-update.service'):'unknown';
  const running=['activating','active','reloading'].includes(service);
  return {enabled,requested,running,state};
}

export async function requestUpdate() {
  const state=await updateState();
  if (!state.enabled) throw new Error('Управление обновлениями не настроено. На сервере выполните sudo bash scripts/enable-bot-updates.sh.');
  if (state.running||state.requested) throw new Error('Обновление уже выполняется или ожидает запуска.');
  try {
    // Только пустой маркер для systemd. Без команд, путей или аргументов от Telegram.
    const handle=await open(pending,'wx',0o600);
    await handle.close();
  } catch(error) {
    if (error.code==='EEXIST') throw new Error('Обновление уже запрошено.');
    throw new Error('Не удалось передать запрос системному сервису.');
  }
}
