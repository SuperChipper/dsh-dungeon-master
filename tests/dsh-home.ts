import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';

/** 路径解析优先读 DSH_HOME。每个用例直接指定独立目录，避免继承宿主的真实存储。 */
export function createTempDshHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-dsh-'));
  vi.stubEnv('DSH_HOME', dir);
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
