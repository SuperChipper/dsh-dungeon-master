/**
 * 显式回调包装 `node:child_process.execFile`，不依赖 `[util.promisify.custom]`。
 *
 * Node 内置 `execFile` 通过 `[util.promisify.custom]` 让 `promisify(execFile)` resolve 为
 * `{ stdout, stderr }`；若宿主或其他插件对 `child_process.execFile` 做了不保留该 symbol 的
 * monkey-patch（例如 Windows 下统一补 `windowsHide: true` 的补丁），`promisify(execFile)`
 * 会退化成只 resolve 第一个回调参数 `stdout` 字符串，导致调用方解构 `const { stdout }` 得到
 * `undefined`。此处直接传回调构造 Promise，彻底免疫该类破坏。
 */
import { execFile, type ExecFileOptions } from 'node:child_process';

export interface ExecFileTextResult {
  stdout: string;
  stderr: string;
}

export type ExecFileTextOptions = Omit<ExecFileOptions, 'encoding'> & {
  encoding?: BufferEncoding;
};

function toText(value: string | Buffer | null | undefined): string {
  if (typeof value === 'string') return value;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return value == null ? '' : String(value);
}

/**
 * 异步执行外部可执行文件并始终返回 `{ stdout, stderr }` 字符串。
 * 失败时保留原始错误对象并在缺失时补充 `stdout` / `stderr` 字段。
 */
export function execFileAsync(
  file: string,
  args: readonly string[] = [],
  options: ExecFileTextOptions = {},
): Promise<ExecFileTextResult> {
  return new Promise<ExecFileTextResult>((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      const stdoutText = toText(stdout);
      const stderrText = toText(stderr);
      if (error !== null && error !== undefined) {
        if (typeof error === 'object' && Object.isExtensible(error)) {
          const enriched = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
          if (enriched.stdout === undefined) enriched.stdout = stdoutText;
          if (enriched.stderr === undefined) enriched.stderr = stderrText;
        }
        reject(error);
        return;
      }
      resolve({ stdout: stdoutText, stderr: stderrText });
    });
  });
}
