import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../types.ts';

/** 只保留注册所需的能力。必须从调用方的 ctx 读取，缓存到其他作用域会破坏卸载清理。 */
export interface ToolRegistrar {
  register(definition: unknown): unknown;
}

export function getToolRegistrar(ctx: Context, logger: Logger, label: string): ToolRegistrar | undefined {
  const tools = ctx.get('tools') as ToolRegistrar | undefined;
  if (tools?.register) return tools;
  logger.warn(`im-qqbot: tools 服务不可用，${label} 未注册`);
}
