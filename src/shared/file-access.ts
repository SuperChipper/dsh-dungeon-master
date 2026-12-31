/**
 * 敏感路径（fileAccess.sensitivePaths）判断。对哪些会话生效见 tool-guard.ts 的 sensitivePathsApply。
 */
import { resolve } from 'node:path';
import type { ImQQBotConfig } from '../config.ts';
import { inSensitiveRoots, resolveSensitiveRoots } from './tool-guard.ts';

/** 与工具执行保持一致，相对路径和敏感目录都按 Agent 工作目录解析。 */
export function isSensitivePath(path: string, config: ImQQBotConfig): boolean {
  const abs = resolve(config.cwd || process.cwd(), path);
  return inSensitiveRoots(abs, resolveSensitiveRoots(config));
}
