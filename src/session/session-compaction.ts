import type { Context } from '@deepseek-ai/cordis';
import { getHostService } from '../host-adapter/index.ts';
import type { Logger } from '../types.ts';
import type { ModelRoute } from '../model/types.ts';
import type { AgentPresetsLike, CompactOutcome, CompactionServiceLike, DshAgent } from './types.ts';

/** ManualCompactionError 各 code 的友好提示 */
const COMPACTION_ERROR_HINTS: Record<string, string> = {
  busy: '压缩服务忙，请稍后重试',
  cancelled: '压缩已取消',
  changed: '历史在压缩过程中发生变化，请重试',
  commit: '压缩提交失败',
  persistence: '压缩完成但保存失败',
};

function extractCompactionCause(err: unknown): { message: string; isNotSmaller: boolean } {
  const seen = new Set<unknown>();
  const causes: string[] = [];
  let cursor = err instanceof Error
    ? err.cause
    : (err !== null && typeof err === 'object' && 'cause' in err ? (err as { cause?: unknown }).cause : undefined);
  while (cursor !== null && cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    const msg = cursor instanceof Error ? cursor.message : typeof cursor === 'string' ? cursor : String(cursor);
    if (msg) causes.push(msg);
    cursor = cursor instanceof Error
      ? cursor.cause
      : (typeof cursor === 'object' && 'cause' in cursor ? (cursor as { cause?: unknown }).cause : undefined);
  }
  const message = causes[causes.length - 1] ?? '';
  const isNotSmaller = causes.length === 0 || /not smaller|no compactable/i.test(causes.join(' | '));
  return { message, isNotSmaller };
}

function compactionService(ctx: Context, agent: DshAgent): CompactionServiceLike | undefined {
  try {
    const presets = getHostService<AgentPresetsLike>(ctx, 'agentPresets');
    const service = presets?.serviceFor(agent, 'compaction') as CompactionServiceLike | undefined;
    if (service) return service;
  } catch { /* 预设尚未装载，继续查 agent 和根上下文。 */ }
  return getHostService<CompactionServiceLike>(agent.ctx, 'compaction') ?? getHostService(ctx, 'compaction');
}

/** 优先传递宿主 agent 本身，仅对缺少 options 或路由的旧会话补齐压缩所需字段。 */
function compactionTarget(agent: DshAgent, fallback: () => ModelRoute | undefined) {
  const header = agent.session.requestHeader?.()?.config;
  const options = agent.options;
  const hasRoute = (header?.provider && header.model) || (options?.provider && options.model);
  const route = hasRoute ? undefined : fallback();
  if (options && (!route?.provider || !route.model)) return agent;
  return {
    id: agent.id,
    ctx: agent.ctx,
    session: agent.session,
    options: { provider: route?.provider ?? options?.provider, model: route?.model ?? options?.model },
    runMaintenance: agent.runMaintenance.bind(agent),
  };
}

export async function compactAgent(
  ctx: Context, logger: Logger, key: string, agent: DshAgent, fallback: () => ModelRoute | undefined,
): Promise<CompactOutcome> {
  const service = compactionService(ctx, agent);
  if (!service) return { ok: false, reason: 'unavailable' };
  const target = compactionTarget(agent, fallback);
  try {
    const result = await service.compactNow(target, new AbortController().signal);
    return { ok: true, shadowed: result?.shadowedSeqs.length ?? 0, tokens: result?.shadowedTokenCount ?? 0 };
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    const { message: causeDetail, isNotSmaller } = extractCompactionCause(err);
    if (code === 'summary') {
      if (isNotSmaller) {
        logger.debug(`compact skipped (summary not smaller): key=${key}`);
        return { ok: true, shadowed: 0, tokens: 0 };
      }
      const summaryErr = causeDetail || (err instanceof Error ? err.message : String(err));
      logger.warn(`compact summary failed: key=${key} cause=${summaryErr}`);
      return { ok: false, reason: 'failed', message: `摘要生成失败: ${summaryErr.slice(0, 200)}` };
    }
    // 其他 ManualCompactionError 预期失败，给友好文案（除 cancelled 外记 warn 以便排查）
    if (code !== undefined && Object.hasOwn(COMPACTION_ERROR_HINTS, code)) {
      const logDetail = `compact declined: key=${key} code=${code}${causeDetail ? ` cause=${causeDetail}` : ''}`;
      if (code === 'cancelled') logger.debug(logDetail);
      else logger.warn(logDetail);
      const hint = COMPACTION_ERROR_HINTS[code];
      return {
        ok: false,
        reason: 'failed',
        message: causeDetail ? `${hint}（${causeDetail.slice(0, 160)}）` : hint,
      };
    }
    const message = causeDetail || (err instanceof Error ? err.message : String(err));
    logger.warn(`compact failed: key=${key} err=${message}`);
    return { ok: false, reason: 'failed', message };
  }
}
