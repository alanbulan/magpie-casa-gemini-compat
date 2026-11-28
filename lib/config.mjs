import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import Ajv from 'ajv';
import { GatewayError, hash } from './util.mjs';

const schema = JSON.parse(await readFile(new URL('../config.schema.json', import.meta.url), 'utf8'));
const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
export const magpieConfigDir = () => `${process.env.XDG_CONFIG_HOME ?? `${homedir()}/.config`}/magpie`;
export function validateConfig(config) {
  if (!validate(config)) throw new Error(`配置无效： ${JSON.stringify(validate.errors)}`);
  if (config.cache.minK > config.cache.maxK) throw new Error('cache.minK 不能大于 cache.maxK');
  const ids = new Set();
  for (const channel of config.channels) {
    if (ids.has(channel.id)) throw new Error('通道 ID 必须唯一'); ids.add(channel.id);
    if (channel.track === 'stream' && !channel.streamVerified) throw new Error('轨道 B 必须先通过 A/B 验收，再设置 streamVerified=true');
    if (channel.model && !channel.model.startsWith('gemini-')) throw new Error('备用通道也必须使用 Gemini 系列模型');
    for (const rule of [...(channel.bodyRules ?? []), ...(channel.tailTrimRules ?? []), ...(channel.keyNameByModel ?? [])]) new RegExp(rule.pattern, rule.flags ?? '');
  }
  for (const rule of config.toolProfiles ?? []) new RegExp(rule.pattern, rule.flags ?? 'g');
  return config;
}
export async function loadConfig(path = new URL('../config.json', import.meta.url)) { return validateConfig(JSON.parse(await readFile(path, 'utf8'))); }
export async function sourceProvider(id, configDir = magpieConfigDir()) {
  const data = JSON.parse(await readFile(`${configDir}/providers.json`, 'utf8'));
  const p = data.providers.find(p => p.id === id);
  if (!p) throw new GatewayError(503, '配置中的源供应商不存在');
  return p;
}
export function makeCredentialResolver(configDir = magpieConfigDir(), { ttlMs = 7200000, maxBindings = 1024 } = {}) {
  const bindings = new Map();
  return async (channel, model, sessionKey, preferred) => {
    const source = await sourceProvider(channel.sourceProvider ?? 'casa', configDir);
    const name = channel.keyName ?? channel.keyNameByModel?.find(r => new RegExp(r.pattern).test(model))?.name;
    const entries = [{ key: source.key, name: source.keyName ?? '' }, ...(source.keys ?? [])].filter(k => k.key && !k.off && (name === undefined ? k.key === source.key : k.name === name));
    if (!entries.length) throw new GatewayError(503, '没有匹配该模型系列的供应商密钥');
    const bindingKey = `${channel.id}:${sessionKey}`;
    const binding = bindings.get(bindingKey);
    let entry = preferred?.sourceId === (channel.sourceProvider ?? 'casa') ? entries.find(e => e.key === preferred.key) : null;
    if (preferred?.sourceId === (channel.sourceProvider ?? 'casa') && !entry) throw new GatewayError(401, '所选 Gemini 账户已经停用或删除');
    entry ??= binding?.until > Date.now() ? entries.find(e => hash(e.key) === binding.keyHash) : null;
    // 最高随机权重哈希：新会话在密钥集合变化时尽量维持原有分布。
    entry ??= entries.reduce((best, e) => !best || hash([sessionKey, e.key]) > hash([sessionKey, best.key]) ? e : best, null);
    if (!binding || binding.until <= Date.now() || binding.keyHash !== hash(entry.key)) {
      bindings.delete(bindingKey); bindings.set(bindingKey, { keyHash: hash(entry.key), until: Date.now() + ttlMs });
      while (bindings.size > maxBindings) bindings.delete(bindings.keys().next().value);
    }
    const baseURL = channel.baseURL ?? source.chat;
    if (!baseURL) throw new GatewayError(503, '源供应商没有 Chat Completions 地址');
    const url = new URL(baseURL);
    if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw new GatewayError(503, '上游必须使用 HTTPS 或本机回环地址');
    return { baseURL: baseURL.replace(/\/$/, ''), key: entry.key, identity: hash([channel.id, entry.key]) };
  };
}
