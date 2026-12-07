/**
 * DSH 浏览器端宿主契约适配层（供 `src/client/` 下严格 DOM 编译使用，不依赖 Node 模块）。
 */
import type { Context } from '@deepseek-ai/cordis';

/** ui-sidebar-right 的 Tab 注册表服务（局部投影） */
export interface TabRegistryLike {
  register(definition: {
    id: string;
    kind: string;
    title: (address: string) => string;
    guide?: ReadonlyArray<{
      id: string;
      order: number;
      title: () => string;
      description: () => string;
      icon: unknown;
    }>;
  }): () => void;
}

/** ui-sidebar-right 的导航控制器服务（局部投影） */
export interface SidebarRightLike {
  openTab(kind: string, options?: Record<string, unknown>): unknown;
}

/** ui-slots 的席位系统服务（局部投影） */
export interface SlotsLike {
  inject(slotName: string, register: () => (() => void)): () => void;
  register(spec: Record<string, unknown>, component: unknown): () => void;
}

/** 读取浏览器宿主注入的右侧栏与席位服务。 */
export function readClientHostServices(ctx: Context): {
  tabs?: TabRegistryLike;
  right?: SidebarRightLike;
  slots?: SlotsLike;
} {
  const bag = ctx as unknown as {
    sidebarRightTabs?: TabRegistryLike;
    sidebarRight?: SidebarRightLike;
    slots?: SlotsLike;
  };
  return {
    tabs: bag.sidebarRightTabs,
    right: bag.sidebarRight,
    slots: bag.slots,
  };
}

/** 在浏览器插件 Context 上登记卸载清理函数。 */
export function registerClientEffect(ctx: Context, fn: () => () => void, name?: string): void {
  (ctx as unknown as { effect?(cb: () => () => void, label?: string): void }).effect?.(fn, name);
}

const HOST_MODEL_CATALOG_EVENTS = [
  'llm/adapters-updated',
  'llm/models-updated',
  'settings/document-updated',
  'credentials/record-updated',
  'credentials/reference-updated',
] as const;

interface HostClientRemoteLike {
  $on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void;
  $off?(event: string, listener: (...args: unknown[]) => void): void;
}

interface HostClientEventsLike {
  on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void;
  inject?(
    deps: readonly string[],
    cb: (scoped: Context & { remote?: HostClientRemoteLike }) => void,
  ): { dispose?(): unknown } | void;
  get?(name: string): unknown;
  remote?: HostClientRemoteLike;
}

/**
 * 可选订阅浏览器宿主模型目录失效事件（Provider 增删、模型目录变更、凭证更新、重连）。
 *
 * 不要求硬性声明 `remote` 依赖：在旧版宿主或无 `remote` 服务环境下静默降级，
 * 返回标准清理函数，供插件卸载时释放监听。
 */
export function subscribeHostModelCatalogInvalidation(ctx: Context, onInvalidate: () => void): () => void {
  const disposers: Array<() => void> = [];
  const bag = ctx as unknown as HostClientEventsLike;

  const safeNotify = (): void => {
    try {
      onInvalidate();
    } catch {
      /* 单次订阅者异常不得向上穿透宿主事件总线 */
    }
  };

  if (typeof bag.on === 'function') {
    try {
      const off = bag.on('connection/reset', safeNotify);
      if (typeof off === 'function') disposers.push(off);
    } catch {
      /* 宿主不支持该事件时静默跳过 */
    }
  }

  const bindRemote = (remote: HostClientRemoteLike | undefined): (() => void) => {
    if (remote === undefined || typeof remote.$on !== 'function') return () => {};
    const remoteDisposers: Array<() => void> = [];
    for (const event of HOST_MODEL_CATALOG_EVENTS) {
      try {
        const listener = (): void => { safeNotify(); };
        const off = remote.$on(event, listener);
        if (typeof off === 'function') {
          remoteDisposers.push(off);
        } else if (typeof remote.$off === 'function') {
          const offFn = remote.$off;
          remoteDisposers.push(() => { offFn.call(remote, event, listener); });
        }
      } catch {
        /* 单个事件未暴露时跳过 */
      }
    }
    return () => {
      for (const dispose of remoteDisposers.splice(0).reverse()) {
        try { dispose(); } catch { /* ignore */ }
      }
    };
  };

  if (typeof bag.inject === 'function') {
    try {
      const fork = bag.inject(['remote'], (scoped) => {
        const scopedBag = scoped as unknown as HostClientEventsLike;
        const remote = typeof scopedBag.get === 'function'
          ? (scopedBag.get('remote') as HostClientRemoteLike | undefined) ?? scopedBag.remote
          : scopedBag.remote;
        const cleanup = bindRemote(remote);
        registerClientEffect(scoped, () => cleanup, 'im-qqbot-client.model-catalog-events');
      });
      if (fork && typeof fork.dispose === 'function') {
        disposers.push(() => { void fork.dispose?.(); });
      }
    } catch {
      /* 宿主不支持子作用域 inject 时回退直接读取 */
      disposers.push(bindRemote(bag.remote));
    }
  } else {
    disposers.push(bindRemote(bag.remote));
  }

  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      try { dispose(); } catch { /* ignore */ }
    }
  };
}
