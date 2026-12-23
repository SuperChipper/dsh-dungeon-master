import type { Context } from '@deepseek-ai/cordis';
import { getHostService, readSessionEvents } from '../host-adapter/index.ts';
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

function agentService<T>(ctx: Context, agent: DshAgent, name: string): T | undefined {
  try {
    const presets = getHostService<AgentPresetsLike>(ctx, 'agentPresets');
    const service = presets?.serviceFor(agent, name) as T | undefined;
    if (service) return service;
  } catch { /* 预设尚未装载，继续查 agent 和根上下文。 */ }
  return getHostService<T>(agent.ctx, name) ?? getHostService<T>(ctx, name);
}

interface TokenMeterLike {
  measure(session: DshAgent['session']): { nodes: readonly { seq: number; tokens: number }[] };
}

/** 只选前缀；工具配对、摘要、并发校验和写回都由宿主处理。失败不退回全量 compactNow。 */
export async function compactGroupPrefix(
  ctx: Context, agent: DshAgent, threshold: number, signal: AbortSignal,
): Promise<CompactOutcome> {
  const service = agentService<CompactionServiceLike>(ctx, agent, 'compaction');
  const meter = agentService<TokenMeterLike>(ctx, agent, 'tokenMeter');
  if (!service?.compactRegion || !meter) return { ok: false, reason: 'unavailable' };
  const { nodes } = meter.measure(agent.session);
  if (nodes.length < 2) return { ok: false, reason: 'no-range' };
  const events = readSessionEvents(agent.session);
  const first = events[nodes[0]!.seq]?.type === 'system/message' ? 1 : 0;
  // 小阈值部署给旧历史留出压缩空间。按表面顺序回退到用户消息，不能按 seq 排序（摘要会置换旧节点）。
  const retain = Math.min(50_000, Math.ceil(threshold / 2));
  let kept = 0;
  for (let i = nodes.length - 1; i > first; i -= 1) {
    const node = nodes[i]!;
    kept += node.tokens;
    if (kept < retain || events[node.seq]?.type !== 'user/message') continue;
    const result = await service.compactRegion(nodes[first]!.seq, nodes[i - 1]!.seq, agent, signal);
    return { ok: true, shadowed: result.shadowedSeqs.length, tokens: result.shadowedTokenCount };
  }
  return { ok: false, reason: 'no-range' };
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
  const service = agentService<CompactionServiceLike>(ctx, agent, 'compaction');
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
