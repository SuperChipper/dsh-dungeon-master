import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished, vi } from 'vitest';
import type { RawAttachment } from '../src/types.ts';

/** 一个刚释放、没人监听的本机端口（连上去必然 ECONNREFUSED） */
export async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/v1`;
}

/** 假下载器：每个 URL 写一个临时文件，返回本地路径 */
export function fakeDownloader(fail: Set<string> = new Set()) {
  const dir = mkdtempSync(join(tmpdir(), 'qqbot-test-img-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return vi.fn(async (atts: RawAttachment[]) => atts
    .filter((a) => !fail.has(a.url))
    .map((a) => {
      const localPath = join(dir, a.filename);
      writeFileSync(localPath, 'x');
      return { filename: a.filename, contentType: 'image' as const, localPath };
    }));
}
