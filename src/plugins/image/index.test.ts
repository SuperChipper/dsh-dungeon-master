import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Context, Service, type Fiber } from '@deepseek-ai/cordis';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createSessionManagerHarness } from '../../../tests/session-manager-harness.ts';
import { ConfigSchema } from '../../config.ts';
import { createToolHost } from '../../gateway/tool-host.ts';
import { FanartSeenStore } from './fanart/seen.ts';
import { createImagePlugin } from './index.ts';

const names = { fanart: 'qqbot_fanart', imageGen: 'qqbot_image_gen', reverseImage: 'qqbot_reverse_image' };
type Feature = keyof typeof names;

function setup(enabled: readonly Feature[]) {
  const root = new Context();
  const cwd = mkdtempSync(join(tmpdir(), 'qqbot-image-'));
  onTestFinished(async () => {
    await root.fiber.dispose();
    rmSync(cwd, { recursive: true, force: true });
  });
  const overrides = Object.fromEntries(enabled.map(key => [key, { enabled: true }]));
  const config = ConfigSchema({ cwd, ...overrides } as never);
  config.fanart = { ...config.fanart, proxy: 'http://localhost:8888' };
  const manager = createSessionManagerHarness({ config });
  const { host, fileDelivered } = createToolHost(config, manager);
  const paths = { ...host, mediaDir: join(cwd, 'media') };
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const image = createImagePlugin(paths, config, logger);

  // 与宿主一样，注册项挂在调用插件的作用域，而非提供 tools 服务的作用域。
  const active = new Set<string>();
  const register = vi.fn((name: string) => {
    if (active.has(name)) throw new Error(`重复注册 ${name}`);
    active.add(name);
    return () => { active.delete(name); };
  });
  class Tools extends Service {
    constructor(ctx: Context) { super(ctx, 'tools'); }
    register({ name }: { name: string }) {
      this.ctx.effect(() => register(name));
    }
  }
  return { root, image, active, paths, fileDelivered, register, provide: () => root.plugin(Tools) };
}

describe('qqbot-image 子插件', () => {
  const combinations: Feature[][] = [
    [], ['fanart'], ['imageGen'], ['reverseImage'], ['fanart', 'imageGen'],
    ['fanart', 'reverseImage'], ['imageGen', 'reverseImage'], ['fanart', 'imageGen', 'reverseImage'],
  ];
  it.each(combinations.map(enabled => ({ enabled })))('只注册已开启的工具 $enabled', async ({ enabled }) => {
    const { root, provide, image, active, register } = setup(enabled);
    await provide();
    if (!enabled.length) {
      expect(image).toBeUndefined();
      expect(register).not.toHaveBeenCalled();
      return;
    }
    const child = await root.plugin(image!);
    expect(active).toEqual(new Set(enabled.map(key => names[key])));
    expect(register).toHaveBeenCalledTimes(enabled.length);
    await child.dispose();
    expect(active.size).toBe(0);
  });

  it('tools 晚于网关启动时，不在权限守卫缺席时自动启用，重装父插件后生效', async () => {
    const { root, provide, image, active, register } = setup(['fanart', 'imageGen', 'reverseImage']);
    let child!: Fiber;
    const parent = await root.plugin(async ctx => { child = await ctx.plugin(image!); });
    await provide();
    await child.await();
    expect(register).not.toHaveBeenCalled();
    await parent.restart();
    expect(active).toEqual(new Set(Object.values(names)));
    await child.restart();
    await parent.restart();
    expect(register).toHaveBeenCalledTimes(9);
    expect(active).toEqual(new Set(Object.values(names)));
    await parent.dispose();
    expect(active.size).toBe(0);
  });

  it('候选投递后才记为已发，重载后只记录一次，卸载后不再写入', async () => {
    const { root, provide, image, paths, fileDelivered } = setup(['fanart']);
    const seen = new FanartSeenStore(join(paths.mediaDir, 'fanart'));
    const candidates = join(paths.tmpDir, 'fanart');
    mkdirSync(candidates, { recursive: true });
    const first = join(candidates, 'yuri-123.jpg');
    const next = join(candidates, 'yuri-456.jpg');
    writeFileSync(first, 'candidate');
    writeFileSync(next, 'candidate');
    await provide();
    const child = await root.plugin(image!);
    expect(seen.load('booru')).toEqual(new Set());
    await child.restart();
    const mark = vi.spyOn(FanartSeenStore.prototype, 'mark');
    onTestFinished(() => { mark.mockRestore(); });
    fileDelivered(first);
    expect(mark).toHaveBeenCalledOnce();
    expect(seen.load('booru')).toEqual(new Set(['123']));
    await child.dispose();
    fileDelivered(next);
    expect(seen.load('booru')).toEqual(new Set(['123']));
  });
});
