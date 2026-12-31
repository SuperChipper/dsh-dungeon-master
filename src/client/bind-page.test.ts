import { isValidElement, type FormEvent, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BIND_CONFIG_PATH, BIND_CONFIRM_PATH, BIND_MANUAL_PATH, BIND_MODELS_PATH,
  BIND_REFRESH_PATH, BIND_RETRY_PATH, BIND_STATE_PATH, BIND_UNBIND_PATH,
} from '../shared/bind-protocol.ts';

vi.mock('react-dom', () => ({ createPortal: vi.fn() }));

const hookRuntime = vi.hoisted(() => ({
  active: null as null | {
    states: unknown[];
    refs: Array<{ current: unknown }>;
    effects: Array<{ deps?: unknown[]; cleanup?: () => void }>;
    pendingEffects: Array<() => void>;
    stateIdx: number;
    refIdx: number;
    effectIdx: number;
    scheduleRerender: () => void;
  },
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (init: unknown) => {
      const rt = hookRuntime.active;
      if (!rt) return actual.useState(init as never);
      const idx = rt.stateIdx++;
      if (!(idx in rt.states)) {
        rt.states[idx] = typeof init === 'function' ? (init as () => unknown)() : init;
      }
      const setState = (next: unknown) => {
        const prev = rt.states[idx];
        const value = typeof next === 'function' ? (next as (p: unknown) => unknown)(prev) : next;
        if (!Object.is(prev, value)) {
          rt.states[idx] = value;
          rt.scheduleRerender();
        }
      };
      return [rt.states[idx], setState];
    },
    useRef: (init: unknown) => {
      const rt = hookRuntime.active;
      if (!rt) return actual.useRef(init);
      const idx = rt.refIdx++;
      if (!(idx in rt.refs)) rt.refs[idx] = { current: init };
      return rt.refs[idx];
    },
    useCallback: (fn: unknown, deps: unknown[]) => {
      const rt = hookRuntime.active;
      if (!rt) return actual.useCallback(fn as never, deps);
      const idx = rt.refIdx++;
      const previous = rt.refs[idx]?.current as { fn: unknown; deps: unknown[] } | undefined;
      if (previous && previous.deps.length === deps.length && deps.every((d, i) => Object.is(previous.deps[i], d))) {
        return previous.fn;
      }
      rt.refs[idx] = { current: { fn, deps } };
      return fn;
    },
    useEffect: (effect: () => (() => void) | void, deps?: unknown[]) => {
      const rt = hookRuntime.active;
      if (!rt) return actual.useEffect(effect, deps);
      const idx = rt.effectIdx++;
      const prev = rt.effects[idx];
      const changed = !prev
        || deps === undefined
        || prev.deps === undefined
        || deps.length !== prev.deps.length
        || deps.some((d, i) => !Object.is(d, prev.deps![i]));
      if (changed) {
        rt.pendingEffects.push(() => {
          prev?.cleanup?.();
          const cleanup = effect();
          rt.effects[idx] = { deps, cleanup: typeof cleanup === 'function' ? cleanup : undefined };
        });
      }
    },
  };
});

import {
  BindFailureView,
  BindPanelBody,
  BoundView,
  ConfirmOwnerView,
  ManualForm,
  OpenPrivateChatConfirmDialog,
  fetchPrivateChatMode,
  needsOpenPrivateChatConfirm,
  pollIntervalForState,
  readNavigatorOffline,
  requestManualCredentialsSave,
  submitManualCredentials,
  useBindState,
} from './bind-page.ts';
import { ConfigPanel } from './config-panel.ts';
import { QuickStartCoreSection } from './config-panel/sections-core.ts';
import type { ConfigWire, PatchFn } from './config-panel/types.ts';

function collectElements(node: ReactNode, out: ReactElement[] = []): ReactElement[] {
  if (Array.isArray(node)) {
    for (const child of node) collectElements(child, out);
    return out;
  }
  if (!isValidElement(node)) return out;
  out.push(node);
  const props = node.props as { children?: ReactNode };
  if (props.children !== undefined) collectElements(props.children, out);
  return out;
}

function mountHookComponent<T>(render: () => T): {
  current: () => T;
  rerender: () => void;
  unmount: () => void;
} {
  let latest!: T;
  let unmounted = false;
  let rendering = false;
  let needsRerender = false;
  const rt = {
    states: [] as unknown[],
    refs: [] as Array<{ current: unknown }>,
    effects: [] as Array<{ deps?: unknown[]; cleanup?: () => void }>,
    pendingEffects: [] as Array<() => void>,
    stateIdx: 0,
    refIdx: 0,
    effectIdx: 0,
    scheduleRerender: () => {
      if (unmounted) return;
      if (rendering) {
        needsRerender = true;
        return;
      }
      runRender();
    },
  };
  const runRender = (): void => {
    if (unmounted) return;
    do {
      needsRerender = false;
      rendering = true;
      rt.stateIdx = 0;
      rt.refIdx = 0;
      rt.effectIdx = 0;
      rt.pendingEffects = [];
      hookRuntime.active = rt;
      try {
        latest = render();
        const effects = rt.pendingEffects.splice(0);
        for (const run of effects) run();
      } finally {
        hookRuntime.active = null;
        rendering = false;
      }
    } while (needsRerender && !unmounted);
  };
  runRender();
  return {
    current: () => latest,
    rerender: () => { runRender(); },
    unmount: () => {
      unmounted = true;
      for (const eff of rt.effects) eff.cleanup?.();
    },
  };
}

function hasClass(el: ReactElement, cls: string): boolean {
  const className = (el.props as { className?: string }).className ?? '';
  return className.split(/\s+/).includes(cls);
}

function button(node: ReactNode, label: string) {
  const button = collectElements(node).find(el => el.type === 'button' && (el.props as { children?: string }).children === label);
  return button!.props as { onClick: () => void; disabled: boolean };
}

describe('bind-page', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('fetchPrivateChatMode', () => {
    it.each(['open', 'allowlist', 'disabled'] as const)(
      '读取有效 c2cMode=%s（使用 no-store 缓存策略并附带 signal）',
      async (mode) => {
        const fetchMock = vi.fn(async () => new Response(
          JSON.stringify({ config: { access: { c2cMode: mode } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ));
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchPrivateChatMode()).resolves.toBe(mode);
        expect(fetchMock).toHaveBeenCalledWith(BIND_CONFIG_PATH, {
          cache: 'no-store',
          signal: expect.any(AbortSignal),
        });
      },
    );

    it('HTTP 非 2xx、非法 JSON、字段缺失或网络异常时均降级为 unknown', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('not found', { status: 404 })));
      await expect(fetchPrivateChatMode()).resolves.toBe('unknown');

      vi.stubGlobal('fetch', vi.fn(async () => new Response('{bad json', { status: 200 })));
      await expect(fetchPrivateChatMode()).resolves.toBe('unknown');

      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ config: { access: { c2cMode: 'other' } } }), { status: 200 })));
      await expect(fetchPrivateChatMode()).resolves.toBe('unknown');

      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ config: {} }), { status: 200 })));
      await expect(fetchPrivateChatMode()).resolves.toBe('unknown');

      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));
      await expect(fetchPrivateChatMode()).resolves.toBe('unknown');
    });

    it('请求超时时中止 fetch 并降级返回 unknown，正常返回时清理定时器', async () => {
      vi.useFakeTimers();
      vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('The operation was aborted', 'AbortError'));
        });
      })));

      const pending = fetchPrivateChatMode(50);
      await vi.advanceTimersByTimeAsync(50);
      await expect(pending).resolves.toBe('unknown');
      expect(vi.getTimerCount()).toBe(0);

      // 快速响应路径：finally 必须清理未触发的超时定时器
      vi.stubGlobal('fetch', vi.fn(async () => new Response(
        JSON.stringify({ config: { access: { c2cMode: 'allowlist' } } }),
        { status: 200 },
      )));
      await expect(fetchPrivateChatMode(5000)).resolves.toBe('allowlist');
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('needsOpenPrivateChatConfirm & requestManualCredentialsSave', () => {
    it('仅 open 与 unknown 需要二次确认，allowlist 与 disabled 直接保存', () => {
      expect(needsOpenPrivateChatConfirm('open')).toBe(true);
      expect(needsOpenPrivateChatConfirm('unknown')).toBe(true);
      expect(needsOpenPrivateChatConfirm('allowlist')).toBe(false);
      expect(needsOpenPrivateChatConfirm('disabled')).toBe(false);
    });

    it.each(['open', 'unknown'] as const)(
      '私聊模式为 %s 时返回 confirm，不提前提交凭据',
      async (mode) => {
        const submitCredentials = vi.fn(async () => ({ ok: true }));
        const step = await requestManualCredentialsSave('app-1', 'sec-1', {
          fetchMode: async () => mode,
          submitCredentials,
        });
        expect(step).toEqual({ status: 'confirm' });
        expect(submitCredentials).not.toHaveBeenCalled();
      },
    );

    it.each(['allowlist', 'disabled'] as const)(
      '私聊模式为 %s 时跳过确认直接调用提交保存',
      async (mode) => {
        const submitCredentials = vi.fn(async () => ({ ok: true, message: 'ok' }));
        const step = await requestManualCredentialsSave('app-1', 'sec-1', {
          fetchMode: async () => mode,
          submitCredentials,
        });
        expect(step).toEqual({ status: 'saved', result: { ok: true, message: 'ok' } });
        expect(submitCredentials).toHaveBeenCalledWith('app-1', 'sec-1');
      },
    );
  });

  describe('submitManualCredentials', () => {
    it('成功、服务端报错与网络异常均返回结构化 ManualResult', async () => {
      const fetchOk = vi.fn(async () => new Response(JSON.stringify({ ok: true, message: '已保存' }), { status: 200 }));
      vi.stubGlobal('fetch', fetchOk);
      await expect(submitManualCredentials('id1', 'sec1')).resolves.toEqual({ ok: true, message: '已保存' });
      expect(fetchOk).toHaveBeenCalledWith(BIND_MANUAL_PATH, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ appId: 'id1', appSecret: 'sec1' }),
      });

      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: false, error: '无效凭据' }), { status: 400 })));
      await expect(submitManualCredentials('id1', 'sec1')).resolves.toEqual({ ok: false, error: '无效凭据' });

      vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 500 })));
      await expect(submitManualCredentials('id1', 'sec1')).resolves.toEqual({ ok: false, error: '保存失败（HTTP 500）' });

      vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
      await expect(submitManualCredentials('id1', 'sec1')).resolves.toEqual({ ok: false, error: 'offline' });
    });
  });

  describe('OpenPrivateChatConfirmDialog & ManualForm', () => {
    it('open=false 时不渲染弹层', () => {
      expect(OpenPrivateChatConfirmDialog({
        open: false,
        busy: false,
        onCancel: vi.fn(),
        onConfirm: vi.fn(),
      })).toBeNull();
    });

    it('open=true 时渲染确认文案与取消/继续保存按钮，并正确响应点击与 busy 防连点', () => {
      const onCancel = vi.fn();
      const onConfirm = vi.fn();
      const tree = OpenPrivateChatConfirmDialog({ open: true, busy: false, onCancel, onConfirm });
      const elements = collectElements(tree);

      const dialog = elements.find((el) => (el.props as { role?: string }).role === 'dialog');
      expect(dialog).toBeDefined();

      const buttons = elements.filter((el) => el.type === 'button');
      const cancelBtn = buttons.find((btn) => (btn.props as { children?: unknown }).children === '取消');
      const confirmBtn = buttons.find((btn) => (btn.props as { children?: unknown }).children === '继续保存');
      const closeBtn = buttons.find((btn) => (btn.props as { 'aria-label'?: string })['aria-label'] === '关闭');

      expect(cancelBtn).toBeDefined();
      expect(confirmBtn).toBeDefined();
      expect(closeBtn).toBeDefined();
      expect((cancelBtn!.props as { disabled?: boolean }).disabled).toBe(false);
      expect((confirmBtn!.props as { disabled?: boolean }).disabled).toBe(false);

      (cancelBtn!.props as { onClick: () => void }).onClick();
      expect(onCancel).toHaveBeenCalledTimes(1);

      (closeBtn!.props as { onClick: () => void }).onClick();
      expect(onCancel).toHaveBeenCalledTimes(2);

      (confirmBtn!.props as { onClick: () => void }).onClick();
      expect(onConfirm).toHaveBeenCalledTimes(1);

      // busy=true 时按钮禁用且点击不再触发回调
      const busyTree = OpenPrivateChatConfirmDialog({ open: true, busy: true, onCancel, onConfirm });
      const busyButtons = collectElements(busyTree).filter((el) => el.type === 'button');
      const busyCancel = busyButtons.find((btn) => (btn.props as { children?: unknown }).children === '取消');
      const busyConfirm = busyButtons.find((btn) => (btn.props as { children?: unknown }).children === '正在保存…');
      expect(busyCancel).toBeDefined();
      expect(busyConfirm).toBeDefined();
      expect((busyCancel!.props as { disabled?: boolean }).disabled).toBe(true);
      expect((busyConfirm!.props as { disabled?: boolean }).disabled).toBe(true);

      (busyCancel!.props as { onClick: () => void }).onClick();
      (busyConfirm!.props as { onClick: () => void }).onClick();
      expect(onCancel).toHaveBeenCalledTimes(2);
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });

    it('点击继续保存后保持弹层并显示正在保存…，直至 submitManualCredentials 返回后关闭弹层', async () => {
      let resolveSave!: (value: Response) => void;
      const fetchMock = vi.fn((url: string) => {
        if (url === BIND_CONFIG_PATH) {
          return Promise.resolve(new Response(JSON.stringify({ config: { access: { c2cMode: 'open' } } }), { status: 200 }));
        }
        if (url === BIND_MANUAL_PATH) {
          return new Promise<Response>((resolve) => { resolveSave = resolve; });
        }
        return Promise.reject(new Error(`unexpected url ${url}`));
      });
      vi.stubGlobal('fetch', fetchMock);

      const mounted = mountHookComponent(() => ManualForm({}));
      try {
        const inputs = collectElements(mounted.current()).filter((el) => el.type === 'input');
        // 空/纯空白提交被共享校验拦截，不发网络请求
        (inputs[0]!.props as { onChange: (e: { currentTarget: { value: string } }) => void }).onChange({ currentTarget: { value: '  ' } });
        (inputs[1]!.props as { onChange: (e: { currentTarget: { value: string } }) => void }).onChange({ currentTarget: { value: 'sec' } });
        const form0 = collectElements(mounted.current()).find((el) => el.type === 'form')!;
        (form0.props as { onSubmit: (e: FormEvent) => void }).onSubmit({ preventDefault: vi.fn() } as unknown as FormEvent);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(collectElements(mounted.current()).some((el) => hasClass(el, 'imqb-error'))).toBe(true);

        // 填写有效凭据并提交 -> 打开二次确认弹层
        const inputs1 = collectElements(mounted.current()).filter((el) => el.type === 'input');
        (inputs1[0]!.props as { onChange: (e: { currentTarget: { value: string } }) => void }).onChange({ currentTarget: { value: ' 12345 ' } });
        (inputs1[1]!.props as { onChange: (e: { currentTarget: { value: string } }) => void }).onChange({ currentTarget: { value: ' secret ' } });
        const form1 = collectElements(mounted.current()).find((el) => el.type === 'form')!;
        (form1.props as { onSubmit: (e: FormEvent) => void }).onSubmit({ preventDefault: vi.fn() } as unknown as FormEvent);

        await vi.waitFor(() => {
          const dlg = collectElements(mounted.current()).find((el) => el.type === OpenPrivateChatConfirmDialog);
          expect((dlg?.props as { open?: boolean }).open).toBe(true);
        });

        // 点击「继续保存」：弹层保持 open=true 且 busy=true（显示「正在保存…」）
        const dlgBefore = collectElements(mounted.current()).find((el) => el.type === OpenPrivateChatConfirmDialog)!;
        (dlgBefore.props as { onConfirm: () => void }).onConfirm();

        const dlgDuring = collectElements(mounted.current()).find((el) => el.type === OpenPrivateChatConfirmDialog)!;
        expect((dlgDuring.props as { open?: boolean; busy?: boolean }).open).toBe(true);
        expect((dlgDuring.props as { open?: boolean; busy?: boolean }).busy).toBe(true);
        const dialogButtonsDuring = collectElements(OpenPrivateChatConfirmDialog(dlgDuring.props as Parameters<typeof OpenPrivateChatConfirmDialog>[0]))
          .filter((el) => el.type === 'button');
        expect(dialogButtonsDuring.some((btn) => (btn.props as { children?: unknown }).children === '正在保存…')).toBe(true);

        // 服务端返回成功 -> 关闭弹层并切换到成功视图
        resolveSave(new Response(JSON.stringify({ ok: true, message: '凭据已保存' }), { status: 200 }));
        await vi.waitFor(() => {
          const titles = collectElements(mounted.current()).filter((el) => hasClass(el, 'imqb-status-title'));
          expect(titles.some((el) => (el.props as { children?: unknown }).children === '凭据已保存')).toBe(true);
        });
      } finally {
        mounted.unmount();
      }
    });
  });

  describe('首次扫码确认主人', () => {
    const state = { phase: 'confirm-owner', requestId: 'scan-1', scannerHint: 'A***9', restricted: false } as const;

    it.each([
      ['确认设为主人', BIND_CONFIRM_PATH, { requestId: state.requestId, decision: 'confirm' }],
      ['仅绑定机器人', BIND_CONFIRM_PATH, { requestId: state.requestId, decision: 'skip' }],
      ['取消并重新扫码', BIND_REFRESH_PATH, { requestId: state.requestId }],
    ] as const)('「%s」仅发送本次请求和选择，成功后等候新状态', async (label, path, expected) => {
      const recheck = vi.fn();
      const post = vi.fn(async () => Response.json(path === BIND_REFRESH_PATH ? { phase: 'starting' } : { ok: true }));
      vi.stubGlobal('fetch', post);
      const mounted = mountHookComponent(() => ConfirmOwnerView({ state, recheck }));
      try {
        const rendered = JSON.stringify(mounted.current());
        expect(rendered).toContain(state.scannerHint);
        expect(rendered).toContain('终端命令');
        expect(rendered).toContain('原白名单');
        expect(rendered).not.toContain(state.requestId);
        expect(post).not.toHaveBeenCalled();
        const click = button(mounted.current(), label).onClick;
        click();
        click();
        button(mounted.current(), '仅绑定机器人').onClick();
        expect(post).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledWith(path, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(expected),
        });
        await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
        expect(button(mounted.current(), '确认设为主人').disabled).toBe(true);
      } finally {
        mounted.unmount();
      }
    });

    it('禁用私聊时提示仍保持关闭。过期或网络异常不回显服务端原文、不自动重试', async () => {
      const recheck = vi.fn();
      const post = vi.fn()
        .mockResolvedValueOnce(Response.json({ ok: false, error: 'PRIVATE_TEST_MARKER' }, { status: 409 }))
        .mockRejectedValueOnce(new Error('PRIVATE_TEST_MARKER'));
      vi.stubGlobal('fetch', post);
      const mounted = mountHookComponent(() => ConfirmOwnerView({ state: { ...state, restricted: true }, recheck }));
      try {
        expect(JSON.stringify(mounted.current())).toContain('私聊仍保持关闭');
        button(mounted.current(), '确认设为主人').onClick();
        await vi.waitFor(() => expect(JSON.stringify(mounted.current())).toContain('本次扫码已失效'));
        expect(JSON.stringify(mounted.current())).not.toContain('PRIVATE_TEST_MARKER');
        expect(post).toHaveBeenCalledTimes(1);
        button(mounted.current(), '取消并重新扫码').onClick();
        await vi.waitFor(() => expect(JSON.stringify(mounted.current())).toContain('未收到确认结果'));
        expect(JSON.stringify(mounted.current())).not.toContain('PRIVATE_TEST_MARKER');
        expect(recheck).toHaveBeenCalledTimes(2);
        expect(post).toHaveBeenCalledTimes(2);
      } finally {
        mounted.unmount();
      }
    });

    it('不同扫码请求切换卡片，进入已绑定时只通知一次，未设置主人时传递提示标志', async () => {
      vi.useFakeTimers();
      const onBound = vi.fn();
      const fetchMock = vi.fn()
        .mockResolvedValueOnce(Response.json(state))
        .mockResolvedValueOnce(Response.json({ ...state, requestId: 'scan-2' }))
        .mockImplementation(async () => Response.json({ phase: 'bound', appId: 'app', ownerMissing: true }));
      vi.stubGlobal('fetch', fetchMock);
      const mounted = mountHookComponent(() => BindPanelBody({ onBound }));
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(mounted.current()).toMatchObject({ type: ConfirmOwnerView, key: 'scan-1' });
        await vi.advanceTimersByTimeAsync(2000);
        expect(mounted.current()).toMatchObject({ type: ConfirmOwnerView, key: 'scan-2' });
        expect(onBound).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(2000);
        expect(mounted.current()).toMatchObject({ type: BoundView, props: { ownerMissing: true } });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(onBound).toHaveBeenCalledTimes(1);
      } finally {
        mounted.unmount();
      }
    });

    it.each([undefined, false, true])('只有明确未设主人时提示 /bot-me，ownerMissing=%s', ownerMissing => {
      const mounted = mountHookComponent(() => BoundView({ appId: 'app', ownerMissing, offline: false, recheck: vi.fn() }));
      try {
        expect(JSON.stringify(mounted.current()).includes('/bot-me')).toBe(ownerMissing === true);
      } finally {
        mounted.unmount();
      }
    });

    it('同步扫码后的主人和私聊白名单，保留群权限等草稿，保存时不回写旧值', async () => {
      const access = { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] } as const;
      const bound = { ...access, c2cMode: 'allowlist', c2cAllow: ['scanner'] };
      let revision = 0;
      let failOnce = true;
      const submitted: unknown[] = [];
      vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (url === BIND_MODELS_PATH) return Response.json({ groups: [] });
        if (url !== BIND_CONFIG_PATH) throw new Error('unexpected URL');
        if (init?.method === 'POST') {
          submitted.push(JSON.parse(String(init.body)));
          return Response.json({ ok: true });
        }
        if (revision && failOnce) {
          failOnce = false;
          return new Response(null, { status: 503 });
        }
        return Response.json({ config: revision === 0 ? { access } : { ownerOpenid: 'scanner', access: bound } });
      }));
      const mounted = mountHookComponent(() => ConfigPanel({ bindingRevision: revision }));
      const section = () => collectElements(mounted.current()).find(el => el.type === QuickStartCoreSection)?.props as
        { form: ConfigWire; patch: PatchFn } | undefined;
      try {
        await vi.waitFor(() => expect(section()).toBeDefined());
        section()!.patch('access', { ...section()!.form.access!, groupMode: 'allowlist', groupAllow: ['group'] });
        section()!.patch('debug', true);
        revision += 1;
        mounted.rerender();
        // 绑定更新尚未返回时，保持同一棵表单及折叠面板挂载，阻止保存旧身份。
        const pending = collectElements(mounted.current());
        expect(pending.find(el => el.type === 'form')).toBeDefined();
        expect(pending.find(el => el.type === 'button' && (el.props as { type?: string }).type === 'submit')?.props)
          .toMatchObject({ disabled: true });
        expect(section()?.form.debug).toBe(true);
        const retry = () => collectElements(mounted.current()).find(el =>
          el.type === 'button' && (el.props as { children?: string }).children === '重新加载');
        await vi.waitFor(() => expect(retry()).toBeDefined());
        expect(section()?.form.debug).toBe(true);
        section()!.patch('streaming', true);
        (retry()!.props as { onClick: () => void }).onClick();
        await vi.waitFor(() => expect(section()?.form.ownerOpenid).toBe('scanner'));
        const expected = { ...bound, groupMode: 'allowlist', groupAllow: ['group'] };
        expect(section()?.form.access).toEqual(expected);
        const form = collectElements(mounted.current()).find(el => el.type === 'form')!;
        (form.props as { onSubmit: (event: FormEvent) => void }).onSubmit({ preventDefault: vi.fn() } as unknown as FormEvent);
        expect(submitted).toEqual([{ access: expected, debug: true, streaming: true }]);
      } finally {
        mounted.unmount();
      }
    });
  });

  describe('扫码配置写入结果与重试', () => {
    const state = { phase: 'save-failed', reason: '无法写入 cordis.patch.yml，请检查写入权限。', requestId: 'failure-1' } as const;

    it.each([false, true])('仅写入成功后显示已保存，连续失败时更换重试卡片，临时绑定单独提示（扫码图片 %s）', async hasQr => {
      vi.useFakeTimers();
      const onBound = vi.fn();
      const mock = vi.fn()
        .mockResolvedValueOnce(Response.json({ phase: 'waiting', url: '/qr', ...(hasQr ? { qrSvg: 'qr-data' } : {}) }))
        .mockResolvedValueOnce(Response.json({ phase: 'saving' }))
        .mockResolvedValueOnce(Response.json(state))
        .mockResolvedValueOnce(Response.json({ ...state, requestId: 'failure-2' }))
        .mockResolvedValueOnce(Response.json({ phase: 'saved' }))
        .mockResolvedValueOnce(Response.json({ phase: 'temporary' }));
      vi.stubGlobal('fetch', mock);
      const mounted = mountHookComponent(() => BindPanelBody({ onBound }));
      try {
        await vi.advanceTimersByTimeAsync(2000);
        expect(JSON.stringify(mounted.current())).toContain('正在保存');
        expect(JSON.stringify(mounted.current())).not.toMatch(/已保存|扫码成功|正在连接机器人/);
        await vi.advanceTimersByTimeAsync(500);
        expect(mounted.current()).toMatchObject({ type: BindFailureView, key: 'failure-1', props: { state } });
        await vi.advanceTimersByTimeAsync(2000);
        expect(mounted.current()).toMatchObject({ type: BindFailureView, key: 'failure-2' });
        await vi.advanceTimersByTimeAsync(2000);
        expect(JSON.stringify(mounted.current())).toContain('已保存');
        expect(JSON.stringify(mounted.current())).toContain('等待插件重载');
        await vi.advanceTimersByTimeAsync(500);
        expect(JSON.stringify(mounted.current())).toContain('临时绑定');
        expect(JSON.stringify(mounted.current())).not.toContain('已保存');
        expect(onBound).not.toHaveBeenCalled();
      } finally {
        mounted.unmount();
      }
    });

    it.each([['重试保存', BIND_RETRY_PATH], ['重新扫码', BIND_REFRESH_PATH]])('「%s」只提交当次请求 ID，等待宿主返回写入结果', async (label, path) => {
      const recheck = vi.fn();
      const post = vi.fn(async () => Response.json(path === BIND_REFRESH_PATH ? { phase: 'starting' } : { ok: true }));
      vi.stubGlobal('fetch', post);
      const mounted = mountHookComponent(() => BindFailureView({ state, recheck }));
      try {
        const text = JSON.stringify(mounted.current());
        expect(text).toContain('绑定配置保存失败');
        expect(text).toContain(state.reason);
        expect(text).toContain('5 分钟');
        expect(post).not.toHaveBeenCalled();
        const click = button(mounted.current(), label).onClick;
        click();
        click();
        expect(post).toHaveBeenCalledTimes(1);
        expect(post).toHaveBeenCalledWith(path, {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestId: state.requestId }),
        });
        await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
        expect(button(mounted.current(), '重试保存').disabled).toBe(true);
        expect(button(mounted.current(), '重新扫码').disabled).toBe(true);
        expect(JSON.stringify(mounted.current())).not.toContain('已保存');
      } finally {
        mounted.unmount();
      }
    });

    it('网络失败后可重试，过期请求刷新状态，不显示原始报错', async () => {
      const recheck = vi.fn();
      const post = vi.fn()
        .mockRejectedValueOnce(new Error('PRIVATE_MARKER'))
        .mockResolvedValueOnce(Response.json({ ok: false, error: 'PRIVATE_MARKER' }, { status: 409 }));
      vi.stubGlobal('fetch', post);
      const mounted = mountHookComponent(() => BindFailureView({ state, recheck }));
      try {
        button(mounted.current(), '重试保存').onClick();
        await vi.waitFor(() => expect(JSON.stringify(mounted.current())).toContain('未收到保存结果'));
        expect(button(mounted.current(), '重试保存').disabled).toBe(false);
        expect(JSON.stringify(mounted.current())).not.toContain('PRIVATE_MARKER');
        button(mounted.current(), '重试保存').onClick();
        await vi.waitFor(() => expect(JSON.stringify(mounted.current())).toContain('本次扫码已失效'));
        expect(JSON.stringify(mounted.current())).not.toContain('PRIVATE_MARKER');
        expect(post).toHaveBeenCalledTimes(2);
        expect(recheck).toHaveBeenCalledTimes(2);
      } finally {
        mounted.unmount();
      }
    });

    it('普通扫码失败时只能重新获取二维码', async () => {
      const recheck = vi.fn();
      const post = vi.fn(async () => Response.json({ phase: 'starting' }));
      vi.stubGlobal('fetch', post);
      const mounted = mountHookComponent(() => BindFailureView({ state: { phase: 'failed', reason: '扫码失败' }, recheck }));
      try {
        expect(JSON.stringify(mounted.current())).not.toContain('重试保存');
        button(mounted.current(), '重新扫码').onClick();
        await vi.waitFor(() => expect(recheck).toHaveBeenCalledTimes(1));
        expect(post).toHaveBeenCalledWith(BIND_REFRESH_PATH, expect.objectContaining({ method: 'POST', body: undefined }));
        expect(button(mounted.current(), '重新扫码').disabled).toBe(false);
      } finally {
        mounted.unmount();
      }
    });
  });

  describe('useBindState polling & offline tracking', () => {
    it('按 connection.state 调整 bound 轮询间隔（未连接 2s，在线或无字段 10s）', () => {
      expect(pollIntervalForState({ phase: 'saving' })).toBe(500);
      expect(pollIntervalForState({ phase: 'starting' })).toBe(2000);
      expect(pollIntervalForState({ phase: 'bound', appId: 'a' })).toBe(10_000);
      expect(pollIntervalForState({ phase: 'bound', appId: 'a', connection: { state: 'connected', since: 1 } })).toBe(10_000);
      expect(pollIntervalForState({ phase: 'bound', appId: 'a', connection: { state: 'connecting', since: 1 } })).toBe(2000);
      expect(pollIntervalForState({ phase: 'bound', appId: 'a', connection: { state: 'resuming', since: 1 } })).toBe(2000);
      expect(pollIntervalForState({ phase: 'bound', appId: 'a', connection: { state: 'disconnected', since: 1 } })).toBe(2000);
    });

    it('无 navigator 时安全兜底 offline=false', () => {
      vi.stubGlobal('navigator', undefined);
      expect(readNavigatorOffline()).toBe(false);

      vi.stubGlobal('navigator', { onLine: false });
      expect(readNavigatorOffline()).toBe(true);

      vi.stubGlobal('navigator', { onLine: true });
      expect(readNavigatorOffline()).toBe(false);
    });

    it('监听 online/offline 事件并在卸载时清理监听与轮询定时器', async () => {
      vi.useFakeTimers();
      const listeners = new Map<string, Set<() => void>>();
      const addEventListener = vi.fn((event: string, cb: () => void) => {
        if (!listeners.has(event)) listeners.set(event, new Set());
        listeners.get(event)!.add(cb);
      });
      const removeEventListener = vi.fn((event: string, cb: () => void) => {
        listeners.get(event)?.delete(cb);
      });
      vi.stubGlobal('window', { addEventListener, removeEventListener });
      vi.stubGlobal('navigator', { onLine: true });

      let callCount = 0;
      const fetchMock = vi.fn(async (url: string) => {
        expect(url).toBe(BIND_STATE_PATH);
        callCount += 1;
        return new Response(JSON.stringify(
          callCount === 1
            ? { phase: 'bound', appId: 'bot-1', connection: { state: 'connecting', since: 1 } }
            : { phase: 'bound', appId: 'bot-1', connection: { state: 'connected', since: 2, ping: 25 } },
        ), { status: 200 });
      });
      vi.stubGlobal('fetch', fetchMock);

      const mounted = mountHookComponent(() => useBindState());
      // 让初始 fetch + res.json() 微任务链完成
      await vi.advanceTimersByTimeAsync(0);
      expect(mounted.current().state?.phase).toBe('bound');
      expect(mounted.current().offline).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // connecting -> 2000ms 后发起第二次轮询
      await vi.advanceTimersByTimeAsync(1999);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // 让第二次 res.json() 完成并调度 10_000ms
      await vi.advanceTimersByTimeAsync(0);
      expect(mounted.current().state).toEqual({
        phase: 'bound',
        appId: 'bot-1',
        connection: { state: 'connected', since: 2, ping: 25 },
      });

      // connected -> 降频为 10_000ms
      await vi.advanceTimersByTimeAsync(9999);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);

      // offline / online 事件即时更新 offline 状态
      for (const cb of listeners.get('offline') ?? []) cb();
      expect(mounted.current().offline).toBe(true);
      for (const cb of listeners.get('online') ?? []) cb();
      expect(mounted.current().offline).toBe(false);

      // 卸载：注销监听并清除待执行定时器
      mounted.unmount();
      expect(removeEventListener).toHaveBeenCalledWith('online', expect.any(Function));
      expect(removeEventListener).toHaveBeenCalledWith('offline', expect.any(Function));
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe('BoundView', () => {
    it('旧服务端未带 connection 时不展示状态点，保持正常解绑入口', () => {
      const mounted = mountHookComponent(() => BoundView({ appId: '1001', offline: false, recheck: vi.fn() }));
      try {
        const els = collectElements(mounted.current());
        expect(els.some((el) => hasClass(el, 'imqb-conn'))).toBe(false);
        expect(els.some((el) => hasClass(el, 'imqb-conn-reason'))).toBe(false);
        const unbindBtn = els.find((el) => el.type === 'button' && (el.props as { children?: unknown }).children === '解绑');
        expect(unbindBtn).toBeDefined();
        expect(hasClass(unbindBtn!, 'imqb-btn--danger')).toBe(true);
      } finally {
        mounted.unmount();
      }
    });

    it('在线时状态词包在 role="status" 内，ping 放其外且不渲染原因行', () => {
      const mounted = mountHookComponent(() => BoundView({
        appId: '1001',
        connection: { state: 'connected', since: 1, ping: 42 },
        offline: false,
        recheck: vi.fn(),
      }));
      try {
        const els = collectElements(mounted.current());
        const conn = els.find((el) => hasClass(el, 'imqb-conn'));
        expect(conn).toBeDefined();
        expect(hasClass(conn!, 'imqb-conn--connected')).toBe(true);

        const status = els.find((el) => (el.props as { role?: string }).role === 'status');
        expect(status).toBeDefined();
        expect((status!.props as { children?: unknown }).children).toBe('在线');

        const detail = els.find((el) => hasClass(el, 'imqb-conn-detail'));
        expect(detail).toBeDefined();
        expect((detail!.props as { children?: unknown }).children).toBe('42ms');
        // ping 不在 role="status" 内
        expect(collectElements(status!).some((el) => hasClass(el, 'imqb-conn-detail'))).toBe(false);
        expect(els.some((el) => hasClass(el, 'imqb-conn-reason'))).toBe(false);
      } finally {
        mounted.unmount();
      }
    });

    it('异常状态渲染 .imqb-conn-reason 行，本机断网立即显「网络已断开」但不覆盖终态 disconnected', () => {
      const reconnecting = mountHookComponent(() => BoundView({
        appId: '1001',
        connection: { state: 'connecting', since: 1, attempts: 3, reason: '连接已断开' },
        offline: false,
        recheck: vi.fn(),
      }));
      try {
        const els = collectElements(reconnecting.current());
        expect(hasClass(els.find((el) => hasClass(el, 'imqb-conn'))!, 'imqb-conn--connecting')).toBe(true);
        expect((els.find((el) => (el.props as { role?: string }).role === 'status')!.props as { children?: unknown }).children).toBe('重连中');
        const reason = els.find((el) => hasClass(el, 'imqb-conn-reason'));
        expect(reason).toBeDefined();
        expect((reason!.props as { children?: unknown }).children).toBe('第 3 次重连，连接已断开');
      } finally {
        reconnecting.unmount();
      }

      const localOffline = mountHookComponent(() => BoundView({
        appId: '1001',
        connection: { state: 'connected', since: 1, ping: 12 },
        offline: true,
        recheck: vi.fn(),
      }));
      try {
        const els = collectElements(localOffline.current());
        expect((els.find((el) => (el.props as { role?: string }).role === 'status')!.props as { children?: unknown }).children).toBe('网络已断开');
      } finally {
        localOffline.unmount();
      }

      const terminalOffline = mountHookComponent(() => BoundView({
        appId: '1001',
        connection: { state: 'disconnected', since: 1, reason: 'AppID 或 AppSecret 不正确', action: 'rebind' },
        offline: true,
        recheck: vi.fn(),
      }));
      try {
        const els = collectElements(terminalOffline.current());
        expect((els.find((el) => (el.props as { role?: string }).role === 'status')!.props as { children?: unknown }).children).toBe('离线');
        const reason = els.find((el) => hasClass(el, 'imqb-conn-reason'));
        expect((reason!.props as { children?: unknown }).children).toBe('AppID 或 AppSecret 不正确');
      } finally {
        terminalOffline.unmount();
      }
    });

    it('rebind=true 时升级为主按钮「解绑并重新扫码」（免 confirm，busy 防连点，成功立即 recheck）', async () => {
      let resolveUnbind!: (value: Response) => void;
      const fetchMock = vi.fn((url: string) => {
        expect(url).toBe(BIND_UNBIND_PATH);
        return new Promise<Response>((resolve) => { resolveUnbind = resolve; });
      });
      const confirmMock = vi.fn(() => true);
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('window', { confirm: confirmMock });
      const recheck = vi.fn();

      const mounted = mountHookComponent(() => BoundView({
        appId: '1001',
        connection: { state: 'disconnected', since: 1, reason: 'AppID 或 AppSecret 不正确', action: 'rebind' },
        offline: false,
        recheck,
      }));
      try {
        const els0 = collectElements(mounted.current());
        const rebindBtn = els0.find((el) => el.type === 'button' && (el.props as { children?: unknown }).children === '解绑并重新扫码');
        expect(rebindBtn).toBeDefined();
        expect(hasClass(rebindBtn!, 'imqb-btn--primary')).toBe(true);

        // 点击触发解绑：跳过 confirm，置 busy 防连点
        (rebindBtn!.props as { onClick: () => void }).onClick();
        expect(confirmMock).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        const elsBusy = collectElements(mounted.current());
        const busyBtn = elsBusy.find((el) => el.type === 'button' && (el.props as { children?: unknown }).children === '正在解绑…');
        expect(busyBtn).toBeDefined();
        expect((busyBtn!.props as { disabled?: boolean }).disabled).toBe(true);
        // 连点不会重复发请求
        (busyBtn!.props as { onClick: () => void }).onClick();
        expect(fetchMock).toHaveBeenCalledTimes(1);

        resolveUnbind(new Response(JSON.stringify({ ok: true, message: '已解绑' }), { status: 200 }));
        await vi.waitFor(() => {
          expect(recheck).toHaveBeenCalledTimes(1);
        });
      } finally {
        mounted.unmount();
      }
    });

    it('普通解绑经 window.confirm 确认，取消时不发请求，确认后带 busy 防连点', async () => {
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
      const confirmMock = vi.fn(() => false);
      vi.stubGlobal('fetch', fetchMock);
      vi.stubGlobal('window', { confirm: confirmMock });
      const recheck = vi.fn();

      const mounted = mountHookComponent(() => BoundView({
        appId: '1001',
        connection: { state: 'connected', since: 1 },
        offline: false,
        recheck,
      }));
      try {
        const unbindBtn = collectElements(mounted.current())
          .find((el) => el.type === 'button' && (el.props as { children?: unknown }).children === '解绑')!;
        (unbindBtn.props as { onClick: () => void }).onClick();
        expect(confirmMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).not.toHaveBeenCalled();

        confirmMock.mockReturnValue(true);
        (unbindBtn.props as { onClick: () => void }).onClick();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await vi.waitFor(() => {
          expect(recheck).toHaveBeenCalledTimes(1);
        });
      } finally {
        mounted.unmount();
      }
    });
  });
});
