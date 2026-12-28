/**
 * 设置面板共享宿主模型目录状态与搜索/排序纯工具。
 *
 * - 整个 ConfigPanel 仅发起一次 `GET /qqbot/im-qqbot/models`（所有模型选择器共用）；
 * - 支持宿主目录变更事件（`llm/*` / `settings/*` / `credentials/*` / 重连）自动无感重拉；
 * - 所有排序、模糊匹配与推理档位和解均为纯函数，可直接 Vitest 单测。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BIND_MODELS_PATH,
  type ModelCatalogGroupWire,
  type ModelCatalogModelWire,
  type ModelCatalogReasoningWire,
  type ModelsCatalogResponse,
} from '../../shared/bind-protocol.ts';

export type ModelCatalogLoadStatus = 'idle' | 'loading' | 'ready' | 'error';

export interface ModelCatalogState {
  status: ModelCatalogLoadStatus;
  data: ModelsCatalogResponse | null;
  error: string | null;
  reload: () => void;
}

const invalidationListeners = new Set<() => void>();

/** 由浏览器端插件入口在收到宿主模型目录失效事件时调用，通知所有已挂载设置面板重拉。 */
export function notifyHostModelCatalogInvalidated(): void {
  for (const listener of [...invalidationListeners]) {
    try {
      listener();
    } catch {
      /* 单个面板监听异常不中断广播 */
    }
  }
}

export function subscribeModelCatalogInvalidation(listener: () => void): () => void {
  invalidationListeners.add(listener);
  return () => { invalidationListeners.delete(listener); };
}

function providerPriority(id: string): number {
  if (id === 'deepseek-account') return 0;
  if (id === 'deepseek-official') return 1;
  return 2;
}

/** 对齐宿主 `orderModelProviders`：DeepSeek 账号第一、DeepSeek 官方第二，其余保持原序。 */
export function orderCatalogGroups<T extends { readonly id: string }>(groups: readonly T[]): T[] {
  return groups
    .map((group, index) => ({ group, index }))
    .sort((a, b) => {
      const diff = providerPriority(a.group.id) - providerPriority(b.group.id);
      return diff !== 0 ? diff : a.index - b.index;
    })
    .map((item) => item.group);
}

/**
 * 计算单个候选字符串与查询词的匹配分（越小越靠前，null 表示未命中）。
 *
 * 对齐宿主 `rankByName` 体验：
 * 1. 前缀命中优先（tier 0）；
 * 2. 连续子串命中次之（tier 1）；
 * 3. 不连续顺序子序列命中再次之（tier 2），按匹配跨度与起始位置排序。
 */
export function scoreTextMatch(candidate: string, normalizedQuery: string): number | null {
  if (normalizedQuery === '') return 0;
  const text = candidate.toLowerCase();
  if (text === normalizedQuery) return 0;
  if (text.startsWith(normalizedQuery)) return 10 + (text.length - normalizedQuery.length) * 0.01;
  const subIndex = text.indexOf(normalizedQuery);
  if (subIndex >= 0) return 1000 + subIndex * 2 + (text.length - normalizedQuery.length) * 0.01;

  // 顺序子序列匹配
  let qi = 0;
  let firstMatch = -1;
  let lastMatch = -1;
  let gaps = 0;
  for (let i = 0; i < text.length && qi < normalizedQuery.length; i += 1) {
    if (text[i] === normalizedQuery[qi]) {
      if (firstMatch === -1) firstMatch = i;
      if (lastMatch !== -1 && i > lastMatch + 1) gaps += i - lastMatch - 1;
      lastMatch = i;
      qi += 1;
    }
  }
  if (qi < normalizedQuery.length) return null;
  return 10_000 + gaps * 10 + firstMatch * 2 + (lastMatch - firstMatch);
}

/**
 * 在按 Provider 分组的目录内按查询词过滤与排序。
 * - 普通查询：模型名 / 模型 ID 支持前缀 > 子串 > 子序列匹配（对齐宿主 `rankByName`）；
 *   Provider 名称 / ID 仅做前缀与连续子串匹配，避免跨字段稀疏子序列误命中。
 * - 含 `/` 的路径查询（如 `deepseek/r1`）：按首斜杠拆分并同时匹配 Provider 与模型。
 */
export function filterAndRankCatalogGroups(
  groups: readonly ModelCatalogGroupWire[],
  rawQuery: string,
): ModelCatalogGroupWire[] {
  const ordered = orderCatalogGroups(groups);
  const query = rawQuery.trim().toLowerCase();
  if (query === '') return ordered.filter((group) => group.models.length > 0);

  const slashIdx = query.indexOf('/');
  const hasSlash = slashIdx >= 0;
  const providerQuery = hasSlash ? query.slice(0, slashIdx).trim() : '';
  const modelQuery = hasSlash ? query.slice(slashIdx + 1).trim() : query;

  const matchSubstringOnly = (text: string, needle: string): number | null => {
    if (needle === '') return 0;
    const lower = text.toLowerCase();
    if (lower === needle) return 0;
    if (lower.startsWith(needle)) return 20 + (lower.length - needle.length) * 0.01;
    const idx = lower.indexOf(needle);
    return idx >= 0 ? 1500 + idx * 2 + (lower.length - needle.length) * 0.01 : null;
  };

  const result: ModelCatalogGroupWire[] = [];
  for (const group of ordered) {
    if (hasSlash) {
      const pScore = Math.min(
        matchSubstringOnly(group.id, providerQuery) ?? Infinity,
        matchSubstringOnly(group.name, providerQuery) ?? Infinity,
      );
      if (!Number.isFinite(pScore)) continue;
      const ranked: Array<{ model: ModelCatalogModelWire; score: number; index: number }> = [];
      for (let index = 0; index < group.models.length; index += 1) {
        const model = group.models[index]!;
        if (modelQuery === '') {
          ranked.push({ model, score: pScore, index });
          continue;
        }
        const mScore = Math.min(
          scoreTextMatch(model.name, modelQuery) ?? Infinity,
          scoreTextMatch(model.id, modelQuery) ?? Infinity,
        );
        if (Number.isFinite(mScore)) ranked.push({ model, score: pScore + mScore, index });
      }
      if (ranked.length === 0) continue;
      ranked.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.index - b.index));
      result.push({ ...group, models: ranked.map((item) => item.model) });
      continue;
    }

    const groupMatchScore = Math.min(
      matchSubstringOnly(group.name, query) ?? Infinity,
      matchSubstringOnly(group.id, query) ?? Infinity,
    );
    const ranked: Array<{ model: ModelCatalogModelWire; score: number; index: number }> = [];
    for (let index = 0; index < group.models.length; index += 1) {
      const model = group.models[index]!;
      const candidates = [
        scoreTextMatch(model.name, query),
        scoreTextMatch(model.id, query),
        Number.isFinite(groupMatchScore) ? groupMatchScore + 5000 : null,
      ];
      let best: number | null = null;
      for (const score of candidates) {
        if (score !== null && (best === null || score < best)) best = score;
      }
      if (best !== null) ranked.push({ model, score: best, index });
    }
    if (ranked.length === 0) continue;
    ranked.sort((a, b) => (a.score !== b.score ? a.score - b.score : a.index - b.index));
    result.push({ ...group, models: ranked.map((item) => item.model) });
  }
  return result;
}

export interface MatchedCatalogEntry {
  group: ModelCatalogGroupWire;
  model: ModelCatalogModelWire;
}

/** 在目录中精确查找 `(provider, model)` 对应分组与模型条目。 */
export function findCatalogModel(
  catalog: ModelsCatalogResponse | null,
  provider: string,
  model: string,
): MatchedCatalogEntry | undefined {
  const p = provider.trim();
  const m = model.trim();
  if (catalog === null || p === '' || m === '') return undefined;
  const group = catalog.groups.find((item) => item.id === p);
  if (group === undefined) return undefined;
  const entry = group.models.find((item) => item.id === m);
  return entry === undefined ? undefined : { group, model: entry };
}

/** 只标记宿主目录明确声明的输入能力，不根据模型名推断。 */
export function modelInputLabel(model: ModelCatalogModelWire | undefined, input?: 'image' | 'audio'): string | undefined {
  if (!input || !Array.isArray(model?.inputModalities) || !model.inputModalities.includes(input)) return undefined;
  return input === 'image' ? '支持看图' : '支持音频';
}

/** 模型是否明确声明了输入模态且不包含图像（未声明模态视为未知，不误报）。 */
export function modelExplicitlyLacksImage(model: ModelCatalogModelWire | undefined): boolean {
  return Array.isArray(model?.inputModalities)
    && model.inputModalities.length > 0
    && !model.inputModalities.includes('image');
}

/** 解析当前推理强度的可读显示文本。 */
export function formatEffortDisplay(
  effortId: string | undefined,
  reasoning: ModelCatalogReasoningWire | undefined,
  emptyEffortLabel: string,
): string {
  const trimmed = (effortId ?? '').trim();
  if (trimmed === '') {
    if (reasoning?.defaultEffort !== undefined) {
      const def = reasoning.efforts.find((item) => item.id === reasoning.defaultEffort);
      return def !== undefined ? `${emptyEffortLabel} (${def.name})` : emptyEffortLabel;
    }
    return emptyEffortLabel;
  }
  const matched = reasoning?.efforts.find((item) => item.id === trimmed);
  return matched !== undefined ? matched.name : trimmed;
}

/**
 * 切换模型时自动和解推理强度：
 * - 原来留空则保持留空；
 * - 原档位在新模型的 `reasoning.efforts` 内则保留；
 * - 目标模型不支持原档位或无推理能力时自动清为空字符串，避免提交非法档位。
 */
export function reconcileEffortForModel(
  currentEffort: string | undefined,
  targetModel: ModelCatalogModelWire | undefined,
): string {
  const trimmed = (currentEffort ?? '').trim();
  if (trimmed === '') return '';
  const efforts = targetModel?.reasoning?.efforts;
  if (efforts === undefined || efforts.length === 0) return '';
  return efforts.some((item) => item.id === trimmed) ? trimmed : '';
}

function formatCatalogHttpError(status: number, serverError?: string): string {
  if (status === 404) {
    return '后端尚未加载到模型目录接口，请重载或重启一次 DSH 进程（当前仍可点击下方手动填写）';
  }
  return serverError ?? `HTTP ${status}`;
}

/** 拉取并订阅宿主可用模型目录（含代次保护与宿主事件自动刷新）。 */
export function useModelCatalog(): ModelCatalogState {
  const [status, setStatus] = useState<ModelCatalogLoadStatus>('idle');
  const [data, setData] = useState<ModelsCatalogResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const generationRef = useRef(0);
  const mountedRef = useRef(true);

  const load = useCallback(() => {
    const gen = ++generationRef.current;
    setStatus('loading');
    setError(null);
    void fetch(BIND_MODELS_PATH, { cache: 'no-store' })
      .then(async (res) => {
        if (!res.ok) {
          const errBody = (await res.json().catch(() => ({}))) as { error?: string };
          throw new Error(formatCatalogHttpError(res.status, errBody.error));
        }
        const body = (await res.json()) as ModelsCatalogResponse;
        if (!mountedRef.current || gen !== generationRef.current) return;
        setData({
          ...body,
          groups: orderCatalogGroups(body.groups ?? []),
          failures: body.failures ?? [],
        });
        setStatus('ready');
        setError(null);
      })
      .catch((err: unknown) => {
        if (!mountedRef.current || gen !== generationRef.current) return;
        setStatus('error');
        setError(err instanceof Error ? err.message : String(err));
      });
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const unsubscribe = subscribeModelCatalogInvalidation(() => {
      if (timer !== undefined) clearTimeout(timer);
      // 合并宿主同一次设置保存触发的连续事件（settings + credentials + llm）
      timer = setTimeout(() => {
        timer = undefined;
        if (mountedRef.current) load();
      }, 180);
    });
    return () => {
      mountedRef.current = false;
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe();
    };
  }, [load]);

  return { status, data, error, reload: load };
}
