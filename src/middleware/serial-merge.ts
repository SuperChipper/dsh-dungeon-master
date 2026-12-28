import type { Middleware, MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { shouldSteerTurn, type TurnMessageMode } from '../features/turn-message.ts';
import { setTurnSlot, type SteerableTurn } from '../transport/turn-steer.ts';

interface Waiter {
  ctx: MiddlewareContext;
  admit: (run: boolean) => void;
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function createDeferred(): Deferred {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

interface TargetQueue {
  pending: Waiter[];
  windowAnchorAt: number;
  submitChain: Promise<void>;
  activeTurn?: SteerableTurn;
  inFlightSteers: Set<MiddlewareContext>;
  closing: boolean;
  extraRuns: Promise<void>[];
  refreshTimeout?: () => void;
}

export interface ExternalTurn {
  isRunning(): boolean;
  whenIdle(): Promise<void>;
}

export interface SerialMergeOptions {
  maxQueue: number;
  maxProcessingMs: number;
  onMerge: (buffered: MiddlewareContext[]) => MiddlewareContext;
  /** 轮中新消息的默认处理方式，缺省保留短时插话 */
  turnMessageMode?: TurnMessageMode;
  /** 仅在真正确认入队或队满拒绝时通知，空闲直接开轮不通知 */
  onQueue?: (ctx: MiddlewareContext, status: 'queued' | 'full') => void;
  /** 短时自动 steer 时间窗（毫秒，支持函数动态读取最新配置；<=0 关闭） */
  steerWindowMs?: number | (() => number);
  /** 判断当前入站消息是否允许触发自动 steer（群聊显式 @bot / 私聊连发） */
  canSteer?: (ctx: MiddlewareContext) => boolean;
  /**
   * 查询目标会话当前是否存在“队列外正在运行的回合”（如 Web 端输入、/dnd end 后台备团、按钮唤醒）。
   * 命中时先等待外部回合收敛，并将等待期间到达的所有入站消息合并为一轮后再执行。
   */
  getExternalTurn?: (target: { scope: string; targetId: string }) => ExternalTurn | undefined;
}

export interface SerialMergeHandle {
  middleware: Middleware;
  /** 该 peer 当前是否正被队列回合（含排队交接与外部活跃回合等待期）占用 */
  isBusy(scope: string, targetId: string): boolean;
}

function resolveSteerWindowMs(value: SerialMergeOptions['steerWindowMs']): number {
  if (typeof value === 'function') return value();
  return value ?? 0;
}

async function waitExternalTurns(
  initial: ExternalTurn,
  target: { scope: string; targetId: string },
  getExternalTurn: SerialMergeOptions['getExternalTurn'],
): Promise<void> {
  let current: ExternalTurn | undefined = initial;
  while (current !== undefined && current.isRunning()) {
    await current.whenIdle().catch(() => {});
    const next = getExternalTurn?.(target);
    // 防止异常替身在 whenIdle() 返回后仍保持 isRunning()=true 导致死循环
    if (next === undefined || next === current || !next.isRunning()) break;
    current = next;
  }
}

async function drainSteers(queue: TargetQueue): Promise<void> {
  while (true) {
    const chain = queue.submitChain;
    const extras = queue.extraRuns.splice(0);
    await chain;
    if (extras.length > 0) await Promise.allSettled(extras);
    if (queue.activeTurn?.isRunning()) {
      await queue.activeTurn.whenIdle().catch(() => {});
    }
    if (
      queue.submitChain === chain
      && queue.extraRuns.length === 0
      && !queue.activeTurn?.isRunning()
      && queue.inFlightSteers.size === 0
    ) {
      break;
    }
  }
  queue.closing = true;
}

/**
 * SDK 1.0.5 的 merge 分支在唤醒 survivor 后就释放锁，survivor 也没有 watchdog。
 * 把同一把锁直接交给下一批，直到它自己的下游链收敛，避免慢工具期间并发 followup；
 * 同时支持显式 @bot / 私聊补充消息通过 submitChain 有序打断并 steer 当前回合，
 * 并在检测到队列外活跃回合时先等其收敛再把期间新增消息合并为一轮。
 */
export function createSerialMerge(options: SerialMergeOptions): SerialMergeHandle {
  const queues = new Map<string, TargetQueue>();

  function handoff(key: string, queue: TargetQueue): void {
    const batch = queue.pending.splice(0);
    const ready = batch.filter((w) => !w.ctx.signal.aborted);
    let survivor: MiddlewareContext | undefined;
    try {
      if (ready.length > 0) {
        const contexts = ready.map((w) => w.ctx);
        const merged = options.onMerge(contexts);
        survivor = contexts.includes(merged) ? merged : contexts[0];
      }
    } catch (error) {
      // 合并失败仍逐条保留消息，不能让所有等待者悬空。
      ready[0]?.ctx.log.error?.(`[concurrency:merge] ${String(error)}`);
      survivor = ready[0]?.ctx;
      queue.pending.unshift(...ready.slice(1));
    }
    if (survivor === undefined) queues.delete(key);
    // 存在 survivor 时保留 Map 中的占用；新消息必须等它完成，不能越过交接窗口。
    for (const waiter of batch) {
      if (!queue.pending.includes(waiter)) waiter.admit(waiter.ctx === survivor);
    }
  }

  function enqueueWaiter(waitingQueue: TargetQueue, ctx: MiddlewareContext, onEnqueued?: () => void): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const abort = () => {
        const index = waitingQueue.pending.indexOf(waiter);
        if (index >= 0) waitingQueue.pending.splice(index, 1);
        waiter.admit(false);
      };
      const waiter: Waiter = {
        ctx,
        admit: (run) => {
          ctx.signal.removeEventListener('abort', abort);
          resolve(run);
        },
      };
      waitingQueue.pending.push(waiter);
      ctx.signal.addEventListener('abort', abort, { once: true });
      onEnqueued?.();
      options.onQueue?.(ctx, 'queued');
    });
  }

  const middleware: Middleware = async (ctx, next) => {
    if (ctx.signal.aborted) return;
    const target = ctx.message.replyTarget;
    const key = `${target.scope}:${target.targetId}`;
    // 群记忆在入队之前已写入。等附件下载完再读队列，排除尚待独立处理的后续输入。
    const pendingMessageIds = () => {
      const current = queues.get(key);
      return current ? [
        ...current.pending.map(waiter => waiter.ctx.message.messageId),
        ...Array.from(current.inFlightSteers, item => item.message.messageId),
      ] : [];
    };
    let queue = queues.get(key);
    if (queue === undefined) {
      const external = options.getExternalTurn?.({ scope: target.scope, targetId: target.targetId });
      if (external !== undefined && external.isRunning()) {
        // 外部回合（如 Web 端对话、/dnd end 备团）尚未结束：占位并等待其收敛，期间新增消息一律入队合并
        queue = {
          pending: [],
          windowAnchorAt: Date.now(),
          submitChain: Promise.resolve(),
          inFlightSteers: new Set(),
          closing: true,
          extraRuns: [],
        };
        queues.set(key, queue);
        const waitingQueue = queue;
        const admitted = await enqueueWaiter(waitingQueue, ctx, () => {
          void waitExternalTurns(external, { scope: target.scope, targetId: target.targetId }, options.getExternalTurn)
            .finally(() => handoff(key, waitingQueue));
        });
        if (!admitted) return;
      } else {
        queue = {
          pending: [],
          windowAnchorAt: Date.now(),
          submitChain: Promise.resolve(),
          inFlightSteers: new Set(),
          closing: false,
          extraRuns: [],
        };
        queues.set(key, queue);
      }
    } else {
      if (queue.pending.length + queue.inFlightSteers.size >= options.maxQueue) {
        ctx.log.warn?.(`[concurrency:merge] queue full for ${key}`);
        ctx.stop('concurrency:merge-full');
        options.onQueue?.(ctx, 'full');
        return;
      }
      const steerable = !queue.closing
        && shouldSteerTurn(options.turnMessageMode, resolveSteerWindowMs(options.steerWindowMs), Date.now() - queue.windowAnchorAt)
        && (options.canSteer?.(ctx) ?? false);

      if (steerable) {
        const activeQueue = queue;
        activeQueue.inFlightSteers.add(ctx);
        const prevSubmit = activeQueue.submitChain;
        const currentSubmit = createDeferred();
        activeQueue.submitChain = currentSubmit.promise;
        try {
          await prevSubmit;
          if (ctx.signal.aborted) return;
          if (activeQueue.activeTurn !== undefined && activeQueue.activeTurn.isRunning()) {
            activeQueue.windowAnchorAt = Date.now();
            activeQueue.refreshTimeout?.();
            setTurnSlot(ctx, { role: 'steer', target: activeQueue.activeTurn, pendingMessageIds });
            await next();
          } else {
            // 前序消息未进入 agent 回合（如空消息提前返回）或刚巧结束：升级为当前锁内的 owner 执行
            activeQueue.windowAnchorAt = Date.now();
            activeQueue.refreshTimeout?.();
            setTurnSlot(ctx, {
              role: 'owner',
              pendingMessageIds,
              attach(turn) {
                activeQueue.activeTurn = turn;
                activeQueue.windowAnchorAt = Date.now();
                currentSubmit.resolve();
              },
            });
            const run = next();
            activeQueue.extraRuns.push(run);
            await run;
          }
        } finally {
          activeQueue.inFlightSteers.delete(ctx);
          currentSubmit.resolve();
        }
        return;
      }

      const admitted = await enqueueWaiter(queue, ctx);
      if (!admitted) return;
    }

    const activeQueue = queue;
    const ownerSubmit = createDeferred();
    activeQueue.windowAnchorAt = Date.now();
    activeQueue.submitChain = ownerSubmit.promise;
    activeQueue.activeTurn = undefined;
    activeQueue.closing = false;
    activeQueue.extraRuns = [];
    setTurnSlot(ctx, {
      role: 'owner',
      pendingMessageIds,
      attach(turn) {
        activeQueue.activeTurn = turn;
        activeQueue.windowAnchorAt = Date.now();
        ownerSubmit.resolve();
      },
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };
    const resetTimer = () => {
      clearTimer();
      if (options.maxProcessingMs > 0) {
        timer = setTimeout(() => {
          ctx.log.warn?.(`[concurrency] aborting ${key} after ${options.maxProcessingMs}ms`);
          ctx.abort('concurrency:processing-timeout');
        }, options.maxProcessingMs);
        timer.unref?.();
      }
    };
    activeQueue.refreshTimeout = resetTimer;

    try {
      if (ctx.signal.aborted) return;
      resetTimer();
      await next();
    } finally {
      ownerSubmit.resolve();
      await drainSteers(activeQueue);
      clearTimer();
      activeQueue.refreshTimeout = undefined;
      activeQueue.activeTurn = undefined;
      // abort 只是请求取消；等下游完成清理再交接，避免旧回合取消新回合。
      handoff(key, activeQueue);
    }
  };

  return {
    middleware,
    isBusy: (scope: string, targetId: string) => queues.has(`${scope}:${targetId}`),
  };
}

export function serialMerge(options: SerialMergeOptions): Middleware {
  return createSerialMerge(options).middleware;
}
