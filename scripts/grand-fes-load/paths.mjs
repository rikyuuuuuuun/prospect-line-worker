import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const worker = new URL('../../', import.meta.url);
function directory(setting, fallback) {
  return setting ? pathToFileURL(resolve(setting) + '/') : new URL(fallback, worker);
}
export const gas = directory(process.env.FES_GAS_DIR, '../gas/');
export const bundle = directory(process.env.FES_BUNDLE_DIR, '../bundle/');
export const modulesRoot = fileURLToPath(bundle);
