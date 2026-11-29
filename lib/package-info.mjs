import { readFile } from 'node:fs/promises';

export const PLUGIN_VERSION = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;
