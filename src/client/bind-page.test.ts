import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BIND_CONFIG_PATH, BIND_MANUAL_PATH } from '../shared/bind-protocol.ts';
import {
  OpenPrivateChatConfirmDialog,
  fetchPrivateChatMode,
  needsOpenPrivateChatConfirm,
  requestManualCredentialsSave,
  submitManualCredentials,
} from './bind-page.ts';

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

describe('bind-page', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('fetchPrivateChatMode', () => {
    it.each(['open', 'allowlist', 'disabled'] as const)(
      '读取有效 c2cMode=%s（使用 no-store 缓存策略）',
      async (mode) => {
        const fetchMock = vi.fn(async () => new Response(
          JSON.stringify({ config: { access: { c2cMode: mode } } }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ));
        vi.stubGlobal('fetch', fetchMock);

        await expect(fetchPrivateChatMode()).resolves.toBe(mode);
        expect(fetchMock).toHaveBeenCalledWith(BIND_CONFIG_PATH, { cache: 'no-store' });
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

  describe('OpenPrivateChatConfirmDialog', () => {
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
  });
});
