import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { HttpError } from './http.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const validToken = token => typeof token==='string' && /^(?:sk-|cyx_)[a-f0-9]{64}$/.test(token);
const newToken = () => 'sk-' + randomBytes(32).toString('hex');
const date = () => new Date().toISOString().slice(0, 10);
export class Store {
  constructor(file, secret) {
    this.encryptionKey = secret ? Buffer.from(hkdfSync('sha256', Buffer.from(secret,'hex'), 'cyxapuk-ai', 'api-key-storage-v1', 32)) : null;
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS keys(id INTEGER PRIMARY KEY, label TEXT NOT NULL,
        digest TEXT NOT NULL UNIQUE, prefix TEXT NOT NULL, owner TEXT NOT NULL,
        daily INTEGER NOT NULL, active INTEGER NOT NULL DEFAULT 1, created TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage(key_id INTEGER NOT NULL, day TEXT NOT NULL,
        requests INTEGER DEFAULT 0, prompt_tokens INTEGER DEFAULT 0, completion_tokens INTEGER DEFAULT 0,
        errors INTEGER DEFAULT 0, PRIMARY KEY(key_id,day));
      CREATE TABLE IF NOT EXISTS settings(name TEXT PRIMARY KEY, value TEXT NOT NULL);
    `);
    if (!this.db.prepare("PRAGMA table_info(keys)").all().some(column=>column.name==='encrypted')) {
      this.db.exec('ALTER TABLE keys ADD COLUMN encrypted TEXT');
    }
    if (!this.db.prepare("PRAGMA table_info(keys)").all().some(column=>column.name==='allowed_models')) {
      this.db.exec('ALTER TABLE keys ADD COLUMN allowed_models TEXT');
    }
    this.statements = {
      auth: this.db.prepare('SELECT id,daily,digest,allowed_models FROM keys WHERE digest=? AND active=1'),
      current: this.db.prepare('SELECT daily,active,digest FROM keys WHERE id=?'),
      usage: this.db.prepare('SELECT requests,prompt_tokens,completion_tokens,errors FROM usage WHERE key_id=? AND day=?'),
      reserve: this.db.prepare('INSERT INTO usage(key_id,day,requests) VALUES(?,?,1) ON CONFLICT(key_id,day) DO UPDATE SET requests=requests+1'),
      finish: this.db.prepare('UPDATE usage SET prompt_tokens=prompt_tokens+?,completion_tokens=completion_tokens+?,errors=errors+? WHERE key_id=? AND day=?'),
      paused: this.db.prepare("SELECT value FROM settings WHERE name='paused'"),
      active: this.db.prepare("SELECT value FROM settings WHERE name='active_model'")
    };
  }
  encrypt(token) {
    if (!this.encryptionKey) return null;
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.encryptionKey, iv);
    const encrypted = Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
    return Buffer.concat([iv,cipher.getAuthTag(),encrypted]).toString('base64');
  }
  secret(id, owner) {
    const row = this.db.prepare('SELECT digest,encrypted FROM keys WHERE id=? AND owner=? AND active=1').get(id,String(owner));
    if (!row?.encrypted || !this.encryptionKey) return null;
    try {
      const data = Buffer.from(row.encrypted,'base64');
      const decipher = createDecipheriv('aes-256-gcm', this.encryptionKey, data.subarray(0,12));
      decipher.setAuthTag(data.subarray(12,28));
      const token = Buffer.concat([decipher.update(data.subarray(28)),decipher.final()]).toString('utf8');
      return hash(token) === row.digest ? token : null;
    } catch { return null; }
  }
  get(id, owner) {
    return this.db.prepare('SELECT id,label,prefix,daily,active,created,allowed_models FROM keys WHERE id=? AND owner=?').get(id,String(owner));
  }
  restoreSecret(id, owner, token) {
    if (!this.encryptionKey || !validToken(token)) return false;
    return this.db.prepare('UPDATE keys SET encrypted=? WHERE id=? AND owner=? AND active=1 AND digest=?')
      .run(this.encrypt(token),id,String(owner),hash(token)).changes > 0;
  }
  activeCount(owner) {
    return this.db.prepare('SELECT count(*) AS count FROM keys WHERE owner=? AND active=1').get(String(owner)).count;
  }
  create(label, owner, daily) {
    const token = newToken();
    const result = this.db.prepare('INSERT INTO keys(label,digest,prefix,owner,daily,created,encrypted) VALUES(?,?,?,?,?,?,?)')
      .run(label, hash(token), token.slice(0, 12), String(owner), daily, new Date().toISOString(), this.encrypt(token));
    return { id: Number(result.lastInsertRowid), token };
  }
  authenticate(token) {
    if (!validToken(token)) throw new HttpError(401, 'Недействительный API-ключ', 'unauthorized');
    return this.authenticateDigest(hash(token));
  }
  authenticateDigest(digest) {
    const key = this.statements.auth.get(digest);
    if (!key) throw new HttpError(401, 'Недействительный API-ключ', 'unauthorized');
    return key;
  }
  rotate(id, owner) {
    const token = newToken();
    const result = this.db.prepare('UPDATE keys SET digest=?,prefix=?,encrypted=? WHERE id=? AND owner=? AND active=1')
      .run(hash(token),token.slice(0,12),this.encrypt(token),id,String(owner));
    return result.changes ? token : null;
  }
  list(owner) {
    return this.db.prepare('SELECT id,label,prefix,daily,active FROM keys WHERE owner=? AND active=1 ORDER BY id DESC LIMIT 100').all(String(owner));
  }
  revoke(id, owner) {
    return this.db.prepare('UPDATE keys SET active=0,encrypted=NULL WHERE id=? AND owner=? AND active=1').run(id, String(owner)).changes > 0;
  }
  limit(id, owner, daily) {
    return this.db.prepare('UPDATE keys SET daily=? WHERE id=? AND owner=? AND active=1').run(daily, id, String(owner)).changes > 0;
  }
  modelAccess(id,owner,models) {
    if (models!==null && (!Array.isArray(models)||models.length>100||models.some(model=>typeof model!=='string'||!(/^[a-z0-9][a-z0-9._-]{0,47}$/.test(model))))) return false;
    const value=models===null?null:JSON.stringify([...new Set(models)]);
    return this.db.prepare('UPDATE keys SET allowed_models=? WHERE id=? AND owner=? AND active=1').run(value,id,String(owner)).changes>0;
  }
  usage(id) {
    return this.statements.usage.get(id, date())
      || {requests:0,prompt_tokens:0,completion_tokens:0,errors:0};
  }
  reserve(key) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.statements.current.get(key.id);
      if (!current?.active || current.digest!==key.digest) throw new HttpError(401, 'Ключ отозван', 'unauthorized');
      const day = date();
      if ((this.statements.usage.get(key.id,day)?.requests??0) >= current.daily) throw new HttpError(429, 'Суточный лимит исчерпан', 'quota_exceeded');
      this.statements.reserve.run(key.id,day);
      this.db.exec('COMMIT');
      return day;
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  finish(id, day, result, failed) {
    const u = result?.usage || {};
    const safe = val => Number.isSafeInteger(val) && val >= 0 ? val : 0;
    this.statements.finish.run(safe(u.prompt_tokens), safe(u.completion_tokens), failed ? 1 : 0, id, day);
  }
  paused() { return this.statements.paused.get()?.value === '1'; }
  pause(value) { this.db.prepare("INSERT INTO settings(name,value) VALUES('paused',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value").run(value ? '1' : '0'); }
  activeModelId() { return this.statements.active.get()?.value; }
  setActiveModelId(id) { if (!id) { this.db.prepare("DELETE FROM settings WHERE name='active_model'").run(); return; } this.db.prepare("INSERT INTO settings(name,value) VALUES('active_model',?) ON CONFLICT(name) DO UPDATE SET value=excluded.value").run(id); }
  close() { this.db.close(); }
}
