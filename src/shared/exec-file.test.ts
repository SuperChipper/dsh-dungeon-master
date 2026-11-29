import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { execFileAsync } from './exec-file.ts';

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  // 模拟第三方补丁：包了一层 windowsHide 但漏掉 [util.promisify.custom]
  const patchedExecFile = function patchedExecFile(
    file: string,
    args: unknown,
    options: unknown,
    callback?: unknown,
  ) {
    if (typeof options === 'function') {
      return original.execFile(file, args as readonly string[], { windowsHide: true }, options as never);
    }
    const merged = options && typeof options === 'object'
      ? { ...(options as Record<string, unknown>), windowsHide: true }
      : { windowsHide: true };
    return original.execFile(file, args as readonly string[], merged as never, callback as never);
  };
  return { ...original, execFile: patchedExecFile };
});

describe('execFileAsync', () => {
  it('即使 execFile 被丢掉 util.promisify.custom 的补丁包装，仍返回 { stdout, stderr }', async () => {
    const script = 'process.stdout.write(JSON.stringify({ ok: 1 })); process.stderr.write("warn-msg");';

    // 先验证原生 promisify(execFile) 在该 monkey-patch 下确实会退化为字符串（解构 stdout 得到 undefined）
    const broken = await (promisify(execFile) as unknown as (
      file: string,
      args: string[],
    ) => Promise<unknown>)(process.execPath, ['-e', script]);
    expect(typeof broken).toBe('string');
    expect((broken as { stdout?: string }).stdout).toBeUndefined();

    // 共享封装直接走回调，解构 { stdout, stderr } 稳定可用
    const { stdout, stderr } = await execFileAsync(process.execPath, ['-e', script]);
    expect(JSON.parse(stdout)).toEqual({ ok: 1 });
    expect(stderr).toBe('warn-msg');
  });

  it('子进程非零退出时 reject 并附带 stdout / stderr', async () => {
    const script = 'process.stdout.write("partial-out"); process.stderr.write("boom-err"); process.exit(2);';
    let caught: (Error & { code?: number | string; stdout?: string; stderr?: string }) | undefined;
    try {
      await execFileAsync(process.execPath, ['-e', script]);
    } catch (err) {
      caught = err as Error & { code?: number | string; stdout?: string; stderr?: string };
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught?.code).toBe(2);
    expect(caught?.stdout).toBe('partial-out');
    expect(caught?.stderr).toBe('boom-err');
  });

  it('支持已中止的 AbortSignal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      execFileAsync(process.execPath, ['-e', 'process.stdout.write("nope")'], { signal: controller.signal }),
    ).rejects.toThrow();
  });
});
