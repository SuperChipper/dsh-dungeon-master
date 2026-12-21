import { spawnSync } from 'node:child_process';
import { closeSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Real CLI and diagnostics, including Windows runners where child stdio pipes are unavailable. */
export function validateFixture(root: string, id?: string) {
  const path = join(root, 'check.log');
  const log = openSync(path, 'w');
  try {
    const args = ['scripts/validate-adventures.mjs', root, '--strict', ...(id ? ['--id', id] : [])];
    const result = spawnSync(process.execPath, args, { stdio: ['ignore', log, log] });
    if (result.error) throw result.error;
    return { status: result.status, output: readFileSync(path, 'utf8') };
  } finally {
    closeSync(log);
  }
}
