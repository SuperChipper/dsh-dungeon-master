/**
 * BindingService 状态机测试
 *
 * 用可控的假 connector 驱动，覆盖：
 * waiting 相位与呈现通知、refresh 重建任务、扫码成功收敛为凭据、
 * 失败终结、dispose 静默退出、陈旧 generation 丢弃。
 */
import { describe, expect, it, vi } from 'vitest';
import type { QrConnectCallbacks, QrConnectOptions } from '@tencent-connect/qqbot-connector';
import { BindingService } from './binding-service.ts';
import type { QrPresenter } from './presenters.ts';

/** 测试用假 connector：捕获每次连接的回调与 signal，允许手动驱动 */
class FakeConnect {
  readonly sessions: Array<{
    callbacks: QrConnectCallbacks;
    options: QrConnectOptions | undefined;
    abort: () => void;
  }> = [];

  readonly connect = (callbacks: QrConnectCallbacks, options?: QrConnectOptions): (() => void) => {
    const controller = new AbortController();
    // 模拟真实 connector：signal abort 后触发 onFailure('已取消')
    options?.signal?.addEventListener('abort', () => {
      callbacks.onFailure(new Error('已取消'));
    }, { once: true });
    this.sessions.push({ callbacks, options, abort: () => controller.abort() });
    return () => controller.abort();
  };

  get latest(): { callbacks: QrConnectCallbacks; options: QrConnectOptions | undefined; abort: () => void } {
    const session = this.sessions.at(-1);
    if (session === undefined) throw new Error('no connect session');
    return session;
  }
}

function createService(fake: FakeConnect, options: Partial<ConstructorParameters<typeof BindingService>[0]> = {}) {
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  const service = new BindingService({
    source: 'test',
    logger,
    connect: fake.connect as unknown as typeof import('@tencent-connect/qqbot-connector').startQrConnect,
    renderQr: async () => 'data:image/svg+xml;base64,TEST',
    ...options,
  });
  return { service, logger };
}

function flush(microtasks = 3): Promise<void> {
  let chain = Promise.resolve();
  for (let i = 0; i < microtasks; i++) chain = chain.then(() => new Promise((r) => { setTimeout(r, 0); }));
  return chain;
}

describe('BindingService', () => {
  const sample = { appId: 'test-app', appSecret: 'fixture' };
  const scanned = { ...sample, userOpenid: 'test-scanner' };
  it.each([{ hasOwner: true, id: 'test-scanner' }, { hasOwner: false, id: '*' }, { hasOwner: false, id: ' ' }])(
    '已有主人或缺少有效 ID 时不请求授权 $id', async ({ hasOwner, id }) => {
      const fake = new FakeConnect();
      const { service } = createService(fake, { hasOwner });
      const result = service.start();
      fake.latest.callbacks.onSuccess([{ ...sample, userOpenid: id }]);
      expect(await result).toEqual(sample);
    },
  );

  it('确认前不保存，允许取消重扫，旧确认无效，跳过时不附加授权', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake, { privateDisabled: true });
    const promise = service.start();
    fake.latest.callbacks.onSuccess([scanned]);
    await flush();
    const first = service.wireState();
    if (first.phase !== 'confirm-owner') throw new Error('no prompt');
    expect(first.restricted).toBe(true);
    expect(service.refresh(first.requestId)).toBe(true);
    await flush();
    fake.latest.callbacks.onSuccess([{ ...scanned, userOpenid: 'another-scanner' }]);
    await flush();
    const second = service.wireState();
    if (second.phase !== 'confirm-owner') throw new Error('no new prompt');
    expect(service.refresh(first.requestId)).toBe(false);
    expect(service.confirmOwner(first.requestId, 'confirm')).toBe(false);
    expect(service.confirmOwner(second.requestId, 'skip')).toBe(true);
    expect(await promise).toEqual(sample);
  });

  it('确认超时重新扫码，HMR 卸载不会保存待确认账号', async () => {
    const fake = new FakeConnect();
    const timeout = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
    try {
      const { service } = createService(fake);
      const result = service.start();
      fake.latest.callbacks.onSuccess([scanned]);
      await flush();
      expect(service.wireState().phase).toBe('confirm-owner');
      timeout.abort();
      await flush();
      expect(fake.sessions.length).toBe(2);
      fake.latest.callbacks.onSuccess([scanned]);
      await flush();
      service.dispose();
      expect(await result).toBeNull();
    } finally { spy.mockRestore(); }
  });

  it('纯终端也需要确认才能带入主人，提示不含完整身份', async () => {
    const fake = new FakeConnect();
    const terminalPrompt = vi.fn(async () => 'confirm' as const);
    const { service } = createService(fake, { terminalPrompt });
    const promise = service.start();
    fake.latest.callbacks.onSuccess([scanned]);
    expect(await promise).toEqual({ ...sample, confirmedOwnerOpenid: scanned.userOpenid });
    expect(JSON.stringify(terminalPrompt.mock.calls)).not.toContain(scanned.userOpenid);
  });

  it('二维码就绪后进入 waiting 相位并通知呈现策略', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake);
    const presenter: QrPresenter = {
      id: 'test',
      printQrToConsole: true,
      onQrDisplayed: vi.fn(),
      onQrExpired: vi.fn(),
    };
    service.attach(presenter);
    void service.start();
    await flush();

    fake.latest.callbacks.onQrDisplayed?.('https://q.qq.com/connect?task_id=t1');
    await flush();

    expect(service.wireState()).toEqual({
      phase: 'waiting',
      url: 'https://q.qq.com/connect?task_id=t1',
      qrSvg: 'data:image/svg+xml;base64,TEST',
      issuedAt: expect.any(Number),
    });
    expect(fake.latest.options?.displayQrCodeToConsole).toBe(true);
    expect(presenter.onQrDisplayed).toHaveBeenCalledWith('https://q.qq.com/connect?task_id=t1');
    service.dispose();
  });

  it('无终端呈现时不在控制台打印二维码', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake);
    void service.start();
    await flush();
    expect(fake.latest.options?.displayQrCodeToConsole).toBe(false);
    service.dispose();
  });

  it('无 profile 时仅使用临时凭据，不显示持久化成功', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake);
    const promise = service.start();
    await flush();

    fake.latest.callbacks.onSuccess([{ appId: 'app-1', appSecret: 'secret-1' }]);
    await expect(promise).resolves.toEqual({ appId: 'app-1', appSecret: 'secret-1' });
    expect(service.wireState()).toEqual({ phase: 'temporary' });
  });

  it('多次保存失败仅允许当前请求继续，不延长凭据有效期，过期后重新扫码', async () => {
    const fake = new FakeConnect();
    const timeout = new AbortController();
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal);
    const save = vi.fn(() => ({ persisted: false as const, error: '写入失败' }));
    const { service } = createService(fake, { save, hasPanel: () => true });
    try {
      const result = service.start();
      fake.latest.callbacks.onSuccess([sample]);
      await flush();
      const first = service.wireState();
      if (first.phase !== 'save-failed') throw new Error('expected save failure');
      expect(service.retrySave(first.requestId)).toBe(true);
      expect(service.retrySave(first.requestId)).toBe(false);
      await flush();
      const second = service.wireState();
      if (second.phase !== 'save-failed') throw new Error('expected another failure');
      expect(second.requestId).not.toEqual(first.requestId);
      expect(service.retrySave(first.requestId)).toBe(false);
      expect(service.refresh(first.requestId)).toBe(false);
      expect(save).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenCalledExactlyOnceWith(300_000);
      timeout.abort();
      await flush();
      expect(service.retrySave(second.requestId)).toBe(false);
      expect(fake.sessions).toHaveLength(2);
      expect(service.wireState()).toEqual({ phase: 'starting' });
      service.dispose();
      await expect(result).resolves.toBeNull();
    } finally { spy.mockRestore(); service.dispose(); }
  });

  it('写入失败后可以重新扫码，卸载清除旧授权且不再写入', async () => {
    const fake = new FakeConnect();
    const save = vi.fn(() => ({ persisted: false as const, error: '写入失败' }));
    const { service } = createService(fake, { save, hasPanel: () => true });
    const result = service.start();
    fake.latest.callbacks.onSuccess([sample]);
    await flush();
    const state = service.wireState();
    if (state.phase !== 'save-failed') throw new Error('expected save failure');
    expect(service.refresh()).toBe(false);
    expect(service.refresh(state.requestId)).toBe(true);
    await flush();
    expect(fake.sessions).toHaveLength(2);
    fake.latest.callbacks.onSuccess([sample]);
    await flush();
    const latest = service.wireState();
    if (latest.phase !== 'save-failed') throw new Error('expected new save failure');
    service.dispose();
    expect(service.retrySave(latest.requestId)).toBe(false);
    await expect(result).resolves.toBeNull();
    expect(save).toHaveBeenCalledTimes(2);
  });

  it('纯终端写入失败立即报错并退出，不空等、不自动重扫', async () => {
    const fake = new FakeConnect();
    const save = vi.fn(() => ({ persisted: false as const, error: '写入失败' }));
    const { service } = createService(fake, { save, hasPanel: () => false });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const result = service.start();
      fake.latest.callbacks.onSuccess([sample]);
      await expect(result).resolves.toBeNull();
      expect(service.wireState()).toEqual({ phase: 'failed', reason: '写入失败' });
      expect(error).toHaveBeenCalledWith(expect.stringContaining('写入失败'));
      expect(service.start()).toBe(result);
      expect(save).toHaveBeenCalledOnce();
      expect(fake.sessions).toHaveLength(1);
    } finally { error.mockRestore(); service.dispose(); }
  });

  it('面板晚到后仅重启一个扫码任务，已保存或卸载不得重启', async () => {
    const fake = new FakeConnect();
    let panel = false;
    const save = vi.fn(() => ({ persisted: true as const }));
    const { service } = createService(fake, { save, hasPanel: () => panel });
    const old = service.start();
    fake.latest.callbacks.onFailure(new Error('连接失败'));
    await expect(old).resolves.toBeNull();
    panel = true;
    expect(service.refresh('stale')).toBe(false);
    expect(service.refresh()).toBe(true);
    expect(service.refresh()).toBe(false);
    const restarted = service.start();
    expect(restarted).not.toBe(old);
    await flush();
    expect(fake.sessions).toHaveLength(2);
    fake.latest.callbacks.onSuccess([sample]);
    await expect(restarted).resolves.toBeNull();
    expect(save).toHaveBeenCalledExactlyOnceWith(sample);
    expect(service.refresh()).toBe(false);
    service.dispose();
    expect(service.refresh()).toBe(false);
  });

  it('晚到重扫的同一时刻卸载，待启动的任务不再连接', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake);
    const old = service.start();
    fake.latest.callbacks.onFailure(new Error('连接失败'));
    await old;
    expect(service.refresh()).toBe(true);
    service.dispose();
    await expect(service.start()).resolves.toBeNull();
    expect(fake.sessions).toHaveLength(1);
  });

  it('无 profile 时原网关仍能拿到晚到面板重试得到的临时凭据', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake, { hasPanel: () => false });
    const result = service.start(true);
    fake.latest.callbacks.onFailure(new Error('连接失败'));
    await flush();
    expect(service.refresh()).toBe(true);
    await flush();
    fake.latest.callbacks.onSuccess([sample]);
    await expect(result).resolves.toEqual(sample);
    expect(service.refresh()).toBe(false);
  });

  it('普通扫码失败后通过绑定页重新取码，无需刷新浏览器或重载插件', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake, { hasPanel: () => true, save: () => ({ persisted: true }) });
    const result = service.start();
    fake.latest.callbacks.onFailure(new Error('扫码失败'));
    await flush();
    expect(service.wireState().phase).toBe('failed');
    expect(service.refresh()).toBe(true);
    await flush();
    expect(fake.sessions).toHaveLength(2);
    fake.latest.callbacks.onSuccess([sample]);
    expect(await result).toBeNull();
    expect(service.wireState()).toEqual({ phase: 'saved' });
    expect(service.refresh()).toBe(false);
  });

  it('refresh：abort 当前任务并重建（新二维码 URL）', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake);
    void service.start();
    await flush();
    fake.latest.callbacks.onQrDisplayed?.('https://q.qq.com/t1');
    await flush();
    expect(fake.sessions.length).toBe(1);

    service.refresh();
    await flush();
    // 旧任务 abort 后 onFailure('已取消') → 循环重建
    expect(fake.sessions.length).toBe(2);

    fake.latest.callbacks.onQrDisplayed?.('https://q.qq.com/t2');
    await flush();
    expect(service.wireState()).toMatchObject({ phase: 'waiting', url: 'https://q.qq.com/t2' });
    service.dispose();
  });

  it('连接失败：进入 failed 相位且 start() 解析 null', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake);
    const promise = service.start();
    await flush();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    fake.latest.callbacks.onFailure(new Error('获取绑定任务失败'));
    await expect(promise).resolves.toBeNull();
    expect(service.wireState()).toEqual({ phase: 'failed', reason: '获取绑定任务失败' });
    expect(errorSpy).toHaveBeenCalledOnce();
    errorSpy.mockRestore();
  });

  it('空凭据：软失败终结（不进入无限 refresh 循环）', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake);
    const promise = service.start();
    await flush();

    fake.latest.callbacks.onSuccess([]);
    await expect(promise).resolves.toBeNull();
    expect(service.wireState()).toEqual({ phase: 'failed', reason: '扫码未返回有效凭据' });
  });

  it('dispose：静默退出，start() 解析 null 且不再重建任务', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake);
    const promise = service.start();
    await flush();

    service.dispose();
    fake.latest.callbacks.onFailure(new Error('已取消'));
    await expect(promise).resolves.toBeNull();

    const sessionCount = fake.sessions.length;
    await flush();
    expect(fake.sessions.length).toBe(sessionCount);
  });

  it('陈旧 generation 的二维码事件被丢弃（refresh 竞态防护）', async () => {
    const fake = new FakeConnect();
    const { service } = createService(fake);
    void service.start();
    await flush();

    const stale = fake.latest.callbacks;
    service.refresh();
    await flush();
    expect(fake.sessions.length).toBe(2);

    // 旧任务的 onQrDisplayed 迟到，不得覆盖新任务状态
    stale.onQrDisplayed?.('https://q.qq.com/stale');
    await flush();
    expect(service.wireState()).toEqual({ phase: 'starting' });

    fake.latest.callbacks.onQrDisplayed?.('https://q.qq.com/fresh');
    await flush();
    expect(service.wireState()).toMatchObject({ phase: 'waiting', url: 'https://q.qq.com/fresh' });
    service.dispose();
  });
});
