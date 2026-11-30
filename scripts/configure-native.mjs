// 从 GitHub 安装后的包执行；只变更 CASA 的 Gemini 端点及该插件 options。
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { magpieConfigDir } from '../lib/config.mjs';
import { DEFAULT_PORT } from '../lib/bridge.mjs';
import { BRIDGE_VERSION } from '../lib/bridge.mjs';

const mode = process.argv[2];
if (!['enable', 'restore', 'restore-managed'].includes(mode)) throw new Error('用法：node scripts/configure-native.mjs enable|restore|restore-managed [备份目录或地址状态目录]');
const root = magpieConfigDir(), spec = 'github:alanbulan/magpie-casa-gemini-compat';
const read = async name => { const raw = await readFile(`${root}/${name}`, 'utf8'); return { raw, data: JSON.parse(raw) }; };
const p = await read('providers.json'), s = await read('settings.json'), plugins = await read('plugins.json');
const source = p.data.providers.find(v => v.id === 'casa');
const entry = plugins.data.plugins.find(v => (v.spec === spec || v.spec.startsWith(`${spec}#`)));
if (!source || !entry) throw new Error('请先保留 CASA 供应商，并通过 GitHub 安装本插件');
const endpoint = `http://127.0.0.1:${DEFAULT_PORT}/v1beta`;
let backupDir;
if (mode === 'enable') {
  const health = await fetch(`http://127.0.0.1:${DEFAULT_PORT}/health`, { signal: AbortSignal.timeout(2000) }).then(r => r.json()).catch(() => null);
  if (!entry.options?.nativeBridge || health?.plugin !== 'magpie-casa-gemini-compat' || health.version !== BRIDGE_VERSION) throw new Error('兼容桥尚未就绪，保持原端点。请先在 MagPie 前端保存 nativeBridge:true、bridgePort:41327，再确认插件加载成功');
  if (source.gemini === endpoint && entry.options?.nativeBridge) { console.log('原 CASA 统计模式已启用，无需重复变更'); process.exit(0); }
  if (!source.chat || !source.keys?.some(k => k.name === 'gemini' && k.key && !k.off)) throw new Error('CASA 缺少 Chat 地址或启用的 gemini 密钥');
  const models = source.models.filter(m => m.startsWith('gemini-'));
  if (!models.some(m => s.data.modelAPIs?.[`casa/${m}`] === 'gemini')) throw new Error('请先在 MagPie 把需要接桥的 CASA Gemini 模型 API 设为 gemini；其他 Gemini 模型可保留 Chat 旁路');
  // 确认 GPT、Claude 等模型没有被固定到 Gemini 端点，避免扩大范围。
  if (Object.entries(s.data.modelAPIs ?? {}).some(([m, api]) => m.startsWith('casa/') && !m.startsWith('casa/gemini-') && api === 'gemini')) throw new Error('存在非 Gemini 模型使用 Gemini 端点，拒绝修改');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  backupDir = resolve(process.argv[3] ?? `${homedir()}/Documents/Mac配置资料/${stamp.slice(0, 10)}-MagPie工具调用兼容/统计修复备份-${stamp}`);
  await mkdir(backupDir, { recursive: true, mode: 0o700 });
  for (const [name, value] of [['providers.json', p], ['plugins.json', plugins]]) await writeFile(`${backupDir}/${name}`, value.raw, { mode: 0o600, flag: 'wx' });
  await writeFile(`${backupDir}/变更说明.json`, JSON.stringify({ 日期: new Date().toISOString(), 原Gemini端点: source.gemini, 新Gemini端点: endpoint, 模型: models }, null, 2), { mode: 0o600 });
  source.gemini = endpoint;
  entry.options = { ...entry.options, nativeBridge: true, bridgePort: DEFAULT_PORT, legacyProvider: false };
} else if (mode === 'restore-managed') {
  backupDir = resolve(process.argv[3] ?? entry.options?.runtimeDir ?? `${root}/plugin-work/casa-gemini-compat`);
  const state = JSON.parse(await readFile(`${backupDir}/native-endpoint.json`, 'utf8'));
  const original = new URL(state.originalEndpoint);
  if (state.version !== 1 || state.spec !== spec || state.sourceId !== source.id
      || state.bridgeEndpoint !== `http://127.0.0.1:${entry.options?.bridgePort ?? DEFAULT_PORT}/v1beta`
      || original.protocol !== 'https:' || original.username || original.password || original.search || original.hash
      || ![state.bridgeEndpoint, state.originalEndpoint].includes(source.gemini)) throw new Error('地址状态或当前端点不匹配，保留配置');
  source.gemini = state.originalEndpoint;
  entry.options ??= {};
  entry.options.nativeBridge = false;
} else {
  if (!process.argv[3]) throw new Error('恢复必须指定启用时输出的备份目录');
  backupDir = resolve(process.argv[3]);
  const oldP = JSON.parse(await readFile(`${backupDir}/providers.json`, 'utf8')), oldPlugins = JSON.parse(await readFile(`${backupDir}/plugins.json`, 'utf8'));
  const oldSource = oldP.providers.find(v => v.id === 'casa'), oldEntry = oldPlugins.plugins.find(v => (v.spec === spec || v.spec.startsWith(`${spec}#`)));
  if (!oldSource || !oldEntry || source.gemini !== endpoint) throw new Error('当前端点或备份不匹配，保留配置');
  source.gemini = oldSource.gemini;
  // 只恢复本次改过的字段，保留其后的其他用户设置。
  entry.options ??= {};
  for (const k of ['nativeBridge', 'bridgePort', 'legacyProvider']) if (oldEntry.options?.[k] !== undefined) entry.options[k] = oldEntry.options[k]; else delete entry.options[k];
  // 0.3.4 的启用宿主会自动接管地址；恢复直连必须同时明确关闭桥模式。
  entry.options.nativeBridge = false;
}
// 检查读取后的并发变更；临时文件同目录原子替换，权限不开放给其他用户。
for (const [name, value] of [['providers.json', p], ['plugins.json', plugins], ['settings.json', s]]) if (await readFile(`${root}/${name}`, 'utf8') !== value.raw) throw new Error('MagPie 配置刚刚发生变化，请重新运行');
const ordered = mode === 'enable' ? [['plugins.json', plugins], ['providers.json', p]] : [['providers.json', p], ['plugins.json', plugins]];
for (const [name, value] of ordered) { const tmp = `${root}/${name}.casa-${process.pid}.tmp`; await writeFile(tmp, JSON.stringify(value.data, null, 2) + '\n', { mode: 0o600, flag: 'wx' }); await rename(tmp, `${root}/${name}`); }
console.log(JSON.stringify({ 模式: mode, 备份目录: backupDir, Gemini端点: source.gemini, 说明: '未改其他模型、密钥、历史账本或 MagPie 进程' }));
