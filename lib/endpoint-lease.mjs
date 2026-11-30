import { readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, watch } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DEFAULT_PORT } from './bridge.mjs';

export const PLUGIN_SPEC = 'github:alanbulan/magpie-casa-gemini-compat';
const belongs = entry => entry?.spec === PLUGIN_SPEC || entry?.spec?.startsWith(`${PLUGIN_SPEC}#`);
const read = file => { const raw = readFileSync(file, 'utf8'); return { raw, data: JSON.parse(raw) }; };
let serial = 0;
function replace(file, data, expected, canCommit) {
  const temporary = `${file}.casa-${process.pid}-${++serial}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    if (canCommit && !canCommit()) return false;
    if (expected !== undefined && readFileSync(file, 'utf8') !== expected) throw Error('配置已发生并发变更，保留当前设置');
    renameSync(temporary, file);
    return true;
  } finally { try { unlinkSync(temporary); } catch {} }
}

function directEndpoint(value, bridge) {
  if (typeof value !== 'string' || value === bridge) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

// 只管理原供应商的一个地址字段。监听器属于已有插件宿主，停用后不保留后台桥。
// MagPie 正常停用会关闭 Bun stdin；exit 同步清理覆盖尚未来得及送达的文件事件。
// SIGKILL/断电无法执行 JS，恢复命令仍是这类异常退出的必要兜底。
export class EndpointLease {
  constructor({ configDir, logDir, sourceId = 'casa', port = DEFAULT_PORT, originalGeminiEndpoint }) {
    Object.assign(this, { configDir, logDir, sourceId, originalGeminiEndpoint });
    this.endpoint = `http://127.0.0.1:${port}/v1beta`;
    this.port = port;
    this.file = join(configDir, 'providers.json');
    this.stateFile = join(logDir, 'native-endpoint.json');
    this.status = 'unmanaged';
    this.owner = randomUUID();
  }
  entry() {
    const entries = read(join(this.configDir, 'plugins.json')).data.plugins;
    if (!Array.isArray(entries)) throw Error('插件配置格式无效');
    const found = entries.filter(belongs);
    if (found.length > 1) throw Error('插件条目重复，拒绝自动修改地址');
    return found[0];
  }
  active(entry) {
    return !!entry && !entry.off && entry.options?.nativeBridge === true
      && (entry.options.sourceProvider ?? 'casa') === this.sourceId
      && (entry.options.bridgePort ?? DEFAULT_PORT) === this.port;
  }
  savedRecord() {
    try {
      const record = read(this.stateFile), data = record.data;
      if (data.version === 1 && data.sourceId === this.sourceId && data.spec === PLUGIN_SPEC
          && typeof data.owner === 'string' && data.owner.length > 0
          && data.bridgeEndpoint === this.endpoint && directEndpoint(data.originalEndpoint, this.endpoint)) return record;
    } catch {}
    return null;
  }
  saved() { return this.savedRecord()?.data ?? null; }
  prepareStandby() {
    this.status = 'standby';
    // 兼容旧桥仍在排空的升级窗口：只观察已有记录，不抢端口、接管地址或改写持有者。
    // 更老的安装没有记录时，仅允许显式迁移原址建立首份状态，不推测原站。
    if (!this.active(this.entry()) || this.saved() || !directEndpoint(this.originalGeminiEndpoint, this.endpoint)) return;
    const value = read(this.file), matches = value.data.providers?.filter(p => p.id === this.sourceId);
    if (matches?.length !== 1 || matches[0].gemini !== this.endpoint) return;
    mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(this.stateFile, `${JSON.stringify({ version: 1, spec: PLUGIN_SPEC, sourceId: this.sourceId, owner: this.owner, originalEndpoint: this.originalGeminiEndpoint, bridgeEndpoint: this.endpoint }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  bind() {
    if (!this.active(this.entry())) return false;
    const value = read(this.file), providers = value.data.providers;
    const matches = providers?.filter(p => p.id === this.sourceId);
    if (matches?.length !== 1) throw Error('源供应商缺失或重复，拒绝自动修改地址');
    const provider = matches[0], previous = this.saved();
    const settings = read(join(this.configDir, 'settings.json')).data;
    if (Object.entries(settings.modelAPIs ?? {}).some(([model, api]) => model.startsWith(`${this.sourceId}/`) && !model.startsWith(`${this.sourceId}/gemini-`) && api === 'gemini')) {
      this.status = 'non_gemini_scope_conflict'; return false;
    }
    // 首次接管读真实原地址。旧版遗留回环地址必须由备份提供原地址，不能按 Chat 地址猜测。
    let original = previous?.originalEndpoint;
    if (!original) original = provider.gemini === this.endpoint ? this.originalGeminiEndpoint : provider.gemini;
    if (!directEndpoint(original, this.endpoint)) { this.status = 'original_endpoint_missing'; return false; }
    // 用户在停用期间换过地址时，以新地址为准；启用中的其他手动地址不在监听器内反复接管。
    if (provider.gemini !== this.endpoint) {
      if (!directEndpoint(provider.gemini, this.endpoint)) { this.status = 'endpoint_not_supported'; return false; }
      const keys = [{ name: provider.keyName, key: provider.key }, ...(provider.keys ?? [])];
      if (!provider.chat || !keys.some(k => k.name === 'gemini' && k.key && !k.off)) { this.status = 'upstream_not_configured'; return false; }
      original = provider.gemini;
    }
    mkdirSync(this.logDir, { recursive: true, mode: 0o700 });
    replace(this.stateFile, { version: 1, spec: PLUGIN_SPEC, sourceId: this.sourceId, owner: this.owner, originalEndpoint: original, bridgeEndpoint: this.endpoint });
    this.original = original;
    if (provider.gemini !== this.endpoint) {
      provider.gemini = this.endpoint;
      // 不把已停用插件的延迟初始化变成一次重新启用。
      if (!this.active(this.entry())) return false;
      replace(this.file, value.data, value.raw);
    }
    this.status = 'managed';
    this.standby = false;
    return true;
  }
  restoreIfInactive() {
    // 配置损坏或半写入时不得猜测停用状态，更不能覆盖其他地址。
    if (this.active(this.entry())) return false;
    const record = this.savedRecord(), saved = record?.data;
    if (!saved) return false;
    // 已接管实例仍须匹配 owner；尚未取得端口的备用观察器只按磁盘最新记录协助恢复。
    if (!this.standby && saved.owner !== this.owner) return false;
    const original = saved.originalEndpoint;
    if (!directEndpoint(original, this.endpoint)) return false;
    const value = read(this.file), matches = value.data.providers?.filter(p => p.id === this.sourceId);
    if (matches?.length !== 1 || matches[0].gemini !== this.endpoint) return false;
    matches[0].gemini = original;
    if (!replace(this.file, value.data, value.raw, () => !this.active(this.entry())
        && readFileSync(this.stateFile, 'utf8') === record.raw)) return false;
    this.status = 'restored';
    return true;
  }
  start({ lifecycle = process, watchChanges = true, bind = true } = {}) {
    if (this.onExit) return this;
    this.standby = !bind;
    const cleanup = () => { try { this.restoreIfInactive(); } catch { this.status = 'restore_failed'; } };
    this.lifecycle = lifecycle;
    this.onExit = cleanup;
    lifecycle.on('exit', cleanup);
    try {
      if (watchChanges) this.watcher = watch(this.configDir, { persistent: false }, (_event, name) => {
        if (name && String(name) !== 'plugins.json') return;
        cleanup();
      });
      this.watcher?.on('error', () => { this.status = 'watch_failed'; });
      if (bind) {
        if (!this.bind()) {
          // 初始化进行中用户已停用时，也可按已保存原址清理旧版遗留桥。
          this.standby = true;
          this.restoreIfInactive();
          this.close();
        }
      }
      else { this.prepareStandby(); this.restoreIfInactive(); }
    } catch {
      this.close();
      this.status = 'watch_failed';
      throw Error('无法监测插件停用，拒绝启动自动地址管理');
    }
    return this;
  }
  close() {
    this.watcher?.close();
    if (this.onExit) this.lifecycle.removeListener('exit', this.onExit);
    this.watcher = null;
    this.onExit = null;
  }
}
