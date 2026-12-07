/**
 * 双链路健康监测的测试。
 *
 * 关键行为：
 * - 只看目标模型，不被同服务其他模型带偏
 * - unknown（接口没回话 / 模型不在套餐）一律不触发切换
 * - 备用未验证时不切；备用自己坏了而主用健康时立刻回主用
 * - 恢复要连续够次数
 */
import { describe, expect, it, vi } from 'vitest';
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm';
import {
  ModelWatch,
  isWatchedProvider,
  probeKindOf,
  probeLlmStream,
  probeRequest,
  probeStatus,
  type Health,
  type ProbeLlmStreamLike,
} from './status-watch.ts';

function reply(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

const healthyPayload = {
  components: [{
    service: 'go',
    breakdown: [{ id: 'deepseek-v4.1-flash', status: 'operational', reason: 'none', speed: { ttft: 900, tps: 200 } }],
  }],
};

const degradedPayload = {
  status: 'degraded',
  components: [{
    service: 'go',
    breakdown: [
      { id: 'glm-5.3-flash', status: 'operational', reason: 'none', speed: { ttft: 1600, tps: 85 } },
      { id: 'deepseek-v4.1-flash', status: 'degraded', reason: 'upstream', speed: { ttft: 3100, tps: 140 } },
    ],
  }],
};

describe('provider 归属', () => {
  it('opencode 走状态接口，commandcode 走请求探测', () => {
    expect(isWatchedProvider('opencode-go')).toBe(true);
    expect(isWatchedProvider('commandcode')).toBe(true);
    expect(isWatchedProvider('deepseek-max')).toBe(false);
    expect(probeKindOf({ provider: 'opencode-go', model: 'x' })).toBe('status');
    expect(probeKindOf({ provider: 'commandcode', model: 'x' })).toBe('request');
  });
});

describe('probeStatus', () => {
  it('只看目标模型，同服务其他模型正常不影响判定', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => reply(degradedPayload)) as typeof fetch;
    try {
      const bad = await probeStatus({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
      expect(bad.state).toBe('degraded');
      expect(bad.reason).toBe('upstream');
      expect(bad.ttftMs).toBe(3100);

      const other = await probeStatus({ provider: 'opencode-go', model: 'glm-5.3-flash' });
      expect(other.state).toBe('operational');
    } finally { globalThis.fetch = original; }
  });

  it('模型不在明细里判 unknown', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => reply(healthyPayload)) as typeof fetch;
    try {
      const verdict = await probeStatus({ provider: 'opencode-go', model: 'nope' });
      expect(verdict.state).toBe('unknown');
      expect(verdict.reason).toBe('missing-model');
    } finally { globalThis.fetch = original; }
  });

  it('网络失败判 unknown 而不是 outage', async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => { throw new Error('boom'); }) as typeof fetch;
    try {
      const verdict = await probeStatus({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' });
      expect(verdict.state).toBe('unknown');
      expect(verdict.reason).toBe('network');
    } finally { globalThis.fetch = original; }
  });
});

describe('probeRequest 凭证解析', () => {
  it('优先从 resolveKey（宿主凭证库）读取密钥，再回退到环境变量', async () => {
    const originalFetch = globalThis.fetch;
    let seenAuth = '';
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      seenAuth = headers?.authorization ?? '';
      return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n', { status: 200 });
    }) as typeof fetch;
    try {
      const health = await probeRequest(
        { provider: 'commandcode', model: 'm', apiKeyEnv: 'CRED_ONLY_KEY' },
        { resolveKey: async (ref) => (ref === 'CRED_ONLY_KEY' ? 'cred-secret' : undefined) },
      );
      expect(health.state).toBe('operational');
      expect(seenAuth).toBe('Bearer cred-secret');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('probeLlmStream / 宿主 ctx.llm 流式探测', () => {
  it('收到首个 text-delta 或 reasoning-delta 立即 abort 停流，并自动选最低推理档位', async () => {
    let seenOptions: GenerateOptions | undefined;
    let abortedOnFirstDelta = false;
    let yieldedAfterFirst = false;

    const llm: ProbeLlmStreamLike = {
      resolveModelInfo: async () => ({
        reasoning: { efforts: [{ id: 'low' }, { id: 'medium' }, { id: 'high' }] },
      }),
      stream: async function* (options: GenerateOptions): AsyncIterable<StreamChunk> {
        seenOptions = options;
        try {
          yield { type: 'reasoning-delta', index: 0, text: 't' };
          yieldedAfterFirst = true;
          yield { type: 'text-delta', index: 1, text: 'never' };
        } finally {
          abortedOnFirstDelta = options.signal?.aborted === true;
        }
      },
    };

    const health = await probeRequest(
      { provider: 'any-host-provider', model: 'deepseek-r1' },
      { llm, thresholdMs: 5_000 },
    );
    expect(health.state).toBe('operational');
    expect(health.reason).toBe('ok');
    expect(health.ttftMs).toBeTypeOf('number');
    expect(seenOptions?.provider).toBe('any-host-provider');
    expect(seenOptions?.model).toBe('deepseek-r1');
    expect(seenOptions?.reasoningEffort).toBe('low');
    expect(seenOptions?.maxTokens).toBe(16);
    expect(abortedOnFirstDelta).toBe(true);
    expect(yieldedAfterFirst).toBe(false);
  });

  it('首 token 超过阈值时判 degraded(ttft)', async () => {
    const llm: ProbeLlmStreamLike = {
      stream: async function* (): AsyncIterable<StreamChunk> {
        await new Promise((resolve) => setTimeout(resolve, 35));
        yield { type: 'text-delta', index: 0, text: 'hi' };
      },
    };
    const health = await probeLlmStream(
      { provider: 'custom', model: 'slow-model' },
      { llm, thresholdMs: 5 },
    );
    expect(health.state).toBe('degraded');
    expect(health.reason).toBe('ttft');
  });

  it('准确分类 429/5xx(outage)、鉴权或套餐缺失(unknown)、超时(degraded) 与无输出(no-output)', async () => {
    const rateLimitLlm: ProbeLlmStreamLike = {
      stream: async function* (): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'too many requests', status: 429 } } };
      },
    };
    expect((await probeLlmStream({ provider: 'p', model: 'm' }, { llm: rateLimitLlm })).state).toBe('outage');

    const authLlm: ProbeLlmStreamLike = {
      stream: async function* (): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNAUTHORIZED', message: 'missing api key', status: 401 } } };
      },
    };
    expect((await probeLlmStream({ provider: 'p', model: 'm' }, { llm: authLlm })).state).toBe('unknown');

    const planLlm: ProbeLlmStreamLike = {
      stream: async function* (): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'MODEL_NOT_IN_PLAN', message: 'MODEL_NOT_IN_PLAN', status: 403 } } };
      },
    };
    expect((await probeLlmStream({ provider: 'p', model: 'm' }, { llm: planLlm }))).toMatchObject({
      state: 'unknown',
      reason: 'not-in-plan',
    });

    const emptyLlm: ProbeLlmStreamLike = {
      stream: async function* (): AsyncIterable<StreamChunk> {
        yield { type: 'finish', reason: { kind: 'stop' } };
      },
    };
    expect((await probeLlmStream({ provider: 'p', model: 'm' }, { llm: emptyLlm }))).toMatchObject({
      state: 'degraded',
      reason: 'no-output',
    });

    const timeoutLlm: ProbeLlmStreamLike = {
      stream: async function* (options: GenerateOptions): AsyncIterable<StreamChunk> {
        await new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        });
      },
    };
    expect((await probeLlmStream({ provider: 'p', model: 'm' }, { llm: timeoutLlm, timeoutMs: 25 }))).toMatchObject({
      state: 'degraded',
      reason: 'timeout',
    });

    // ModelWatch 透传 llm 给 probe
    const switchTo = vi.fn(async () => {});
    const switchBack = vi.fn(async () => {});
    const spyStream = vi.fn(async function* (options: GenerateOptions): AsyncIterable<StreamChunk> {
      if (options.provider === 'primary-custom') {
        yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER_ERROR', message: 'down', status: 503 } } };
      } else {
        yield { type: 'text-delta', index: 0, text: 'ok' };
      }
    });
    const watch = new ModelWatch({
      primary: { provider: 'primary-custom', model: 'm1' },
      backup: { provider: 'backup-custom', model: 'm2' },
      llm: { stream: spyStream },
      failThreshold: 1,
      recoverThreshold: 2,
      switchTo,
      switchBack,
      log: () => {},
    });
    await watch.tick();
    expect(spyStream).toHaveBeenCalledTimes(2);
    expect(switchTo).toHaveBeenCalledTimes(1);
    expect(watch.state.usingBackup).toBe(true);
  });
});

describe('ModelWatch 双链路互备', () => {
  /** 用脚本化结果替换 probe（避免真打网络） */
  function harness(script: { primary: Health[]; backup: Health[] }, extra: { initialUsingBackup?: boolean; immediate?: boolean } = {}) {
    const calls: string[] = [];
    const pi = { n: 0 };
    const bi = { n: 0 };
    const watch = new ModelWatch({
      primary: { provider: 'opencode-go', model: 'a' },
      backup: { provider: 'commandcode', model: 'b' },
      failThreshold: 1,
      recoverThreshold: 2,
      ...extra,
      switchTo: async (target) => { calls.push(`to:${target.provider}/${target.model}`); },
      switchBack: async (target) => { calls.push(`back:${target.provider}/${target.model}`); },
      log: () => {},
      // 测试注入：绕过真实探测
      __probe: async (spec: { provider: string }) => {
        if (spec.provider === 'opencode-go') {
          const value = script.primary[Math.min(pi.n, script.primary.length - 1)]!;
          pi.n += 1;
          return value;
        }
        const value = script.backup[Math.min(bi.n, script.backup.length - 1)]!;
        bi.n += 1;
        return value;
      },
    } as never);
    return { watch, calls };
  }

  const ok: Health = { state: 'operational', reason: 'ok', detail: 'ok' };
  const bad: Health = { state: 'degraded', reason: 'upstream', detail: 'bad' };
  const down: Health = { state: 'outage', reason: 'network', detail: 'down' };
  const unknown: Health = { state: 'unknown', reason: 'network', detail: 'unknown' };

  it('主用降级且备用健康 → 切到备用', async () => {
    const { watch, calls } = harness({ primary: [bad], backup: [ok] });
    await watch.tick();
    expect(calls).toEqual(['to:commandcode/b']);
    expect(watch.state.usingBackup).toBe(true);
  });

  it('主用降级但备用未验证 → 不切', async () => {
    const { watch, calls } = harness({ primary: [bad], backup: [unknown] });
    await watch.tick();
    expect(calls).toEqual([]);
    expect(watch.state.usingBackup).toBe(false);
  });

  it('备用态下主用连续正常够次数才切回', async () => {
    const { watch, calls } = harness({
      primary: [bad, ok, ok, ok],
      backup: [ok, ok, ok, ok],
    });
    await watch.tick();
    expect(calls).toEqual(['to:commandcode/b']);
    await watch.tick();
    expect(calls).toHaveLength(1);
    await watch.tick();
    expect(calls).toEqual(['to:commandcode/b', 'back:opencode-go/a']);
  });

  it('备用自己挂掉而主用健康 → 立刻回主用', async () => {
    const { watch, calls } = harness({
      primary: [bad, ok],
      backup: [ok, down],
    });
    await watch.tick();
    await watch.tick();
    expect(calls).toEqual(['to:commandcode/b', 'back:opencode-go/a']);
  });

  it('两侧都 unknown 时不动', async () => {
    const { watch, calls } = harness({ primary: [unknown], backup: [unknown] });
    await watch.tick();
    expect(calls).toEqual([]);
  });

  it('重启前磁盘已有 failover（initialUsingBackup=true）：主用恢复满阈值后正常触发 switchBack 清锁', async () => {
    const { watch, calls } = harness({ primary: [ok, ok], backup: [ok, ok] }, { initialUsingBackup: true });
    expect(watch.state.usingBackup).toBe(true);
    await watch.tick();
    expect(calls).toEqual([]);
    await watch.tick();
    expect(calls).toEqual(['back:opencode-go/a']);
    expect(watch.state.usingBackup).toBe(false);
  });
});
