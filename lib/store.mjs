import { readFile, mkdir, writeFile, rename } from 'node:fs/promises';
import { dirname } from 'node:path';
import { GatewayError } from './util.mjs';
import { visitProviderState } from './provider-metadata.mjs';

export class SessionStore {
  constructor(config) { this.config = config; this.slots = new Map(); this.responses = new Map(); this.providerStates = new Map(); this.locks = new Map(); this.pending = 0; }
  async load() {
    if (!this.config.statePath) return;
    try {
      const data = JSON.parse(await readFile(this.config.statePath, 'utf8'));
      if (data.version === 1) { this.slots = new Map(data.slots); this.responses = new Map(data.responses); this.providerStates = new Map(data.providerStates ?? []); this.prune(); }
    } catch (e) { if (e.code !== 'ENOENT') throw e; }
  }
  prune() {
    const before = Date.now() - this.config.ttlMs;
    for (const map of [this.slots, this.responses, this.providerStates]) {
      for (const [key, v] of map) if (v.touched < before) map.delete(key);
      while (map.size > this.config.maxSessions) map.delete(map.keys().next().value);
    }
    let bytes = 0;
    const entries = [this.slots, this.responses, this.providerStates].flatMap(map => [...map].map(([key, value]) => ({ map, key, value }))).sort((a, b) => b.value.touched - a.value.touched);
    for (const { map, key, value } of entries) { bytes += Buffer.byteLength(JSON.stringify(value)); if (bytes > this.config.maxStateBytes) map.delete(key); }
  }
  get(key) { this.prune(); return this.slots.get(key); }
  set(key, value) { this.slots.delete(key); this.slots.set(key, { ...value, touched: Date.now() }); this.prune(); }
  remember(id, value) { this.responses.set(id, { ...value, touched: Date.now() }); this.prune(); }
  recall(id, owner) { this.prune(); const v = this.responses.get(id); if (!v || v.owner !== owner) throw new GatewayError(400, 'previous_response_id 不存在、已过期或属于其他会话', 'previous_response_not_found'); return v; }
  restoreProviderState(messages, scope) {
    this.prune();
    visitProviderState(messages, scope, (key, _metadata, restore) => { const saved = this.providerStates.get(key); if (saved) restore(saved); });
  }
  rememberProviderState(messages, scope) {
    visitProviderState(messages, scope, (key, metadata) => {
      if (metadata) { this.providerStates.delete(key); this.providerStates.set(key, { ...metadata, touched: Date.now() }); }
    });
    this.prune();
  }
  async locked(key, signal, fn) {
    if (this.pending >= this.config.maxPending) throw new GatewayError(429, '等待中的请求数量超限');
    this.pending++;
    const prior = this.locks.get(key) ?? Promise.resolve();
    let release;
    const turn = new Promise(resolve => { release = resolve; });
    const chain = prior.catch(() => {}).then(() => turn);
    this.locks.set(key, chain);
    let onAbort;
    try {
      if (signal) await Promise.race([prior.catch(() => {}), new Promise((_, reject) => {
        onAbort = () => reject(signal.reason ?? new Error('请求已取消'));
        if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
      })]);
      else await prior.catch(() => {});
      signal?.throwIfAborted(); return await fn();
    } finally {
      signal?.removeEventListener('abort', onAbort);
      this.pending--; release();
      if (this.locks.get(key) === chain) {
        if (this.pending === 0) this.locks.delete(key);
        else chain.then(() => { if (this.locks.get(key) === chain) this.locks.delete(key); });
      }
    }
  }
  async save() {
    if (!this.config.statePath) return;
    // 串行落盘，防止并发会话用旧快照覆盖新快照。
    this.saving = (this.saving ?? Promise.resolve()).catch(() => {}).then(async () => {
      const path = this.config.statePath;
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(`${path}.tmp`, JSON.stringify({ version: 1, slots: [...this.slots], responses: [...this.responses], providerStates: [...this.providerStates] }), { mode: 0o600 });
      await rename(`${path}.tmp`, path);
    });
    return this.saving;
  }
}
