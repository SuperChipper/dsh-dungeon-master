import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import type { Context } from '@deepseek-ai/cordis';
import { startQrConnect } from '@tencent-connect/qqbot-connector';
import yaml from 'js-yaml';
import { expect, it, onTestFinished, vi } from 'vitest';
import { bootstrapGateway } from '../gateway/index.ts';
import { apply, Config } from '../index.ts';
import { BIND_CONFIRM_PATH, BIND_RETRY_PATH, BIND_STATE_PATH } from '../shared/bind-protocol.ts';
import type { WebRoute } from './bind-routes.ts';

vi.mock('@tencent-connect/qqbot-connector', () => ({ startQrConnect: vi.fn() }));
vi.mock('../gateway/index.ts', () => ({ bootstrapGateway: vi.fn(async () => {}), createConnectionStatus: vi.fn() }));

it.each(['confirm', 'skip'])('扫码 %s 后 YAML 写入失败，修复文件可直接重试，原实例不启动网关', async (decision) => {
  const dir = mkdtempSync(join(tmpdir(), 'qq-retry-'));
  const disposers: Array<() => void> = [];
  onTestFinished(() => {
    for (const dispose of disposers.reverse()) dispose();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  vi.stubEnv('QQBOT_APPID', '');
  vi.stubEnv('QQBOT_SECRET', '');
  vi.stubEnv('QQBOT_BIND_OPEN_BROWSER', '0');
  vi.stubEnv('DSH_PROFILE_DIR', dir);
  writeFileSync(join(dir, 'package.json'), '{"name":"dsh-profile-test"}');
  const patch = join(dir, 'cordis.patch.yml');
  const broken = '- id: im-qqbot\n  config: [private-fragment\n';
  writeFileSync(patch, broken);

  // 只替换宿主挂载点和 QQ 网络边界，路由、凭据保存与文件读写走真实实现。
  const routes = new Map<string, WebRoute>();
  const log = vi.fn();
  const host = {
    baseUrl: dir,
    logger: { info: log, warn: log, error: log, debug: log },
    effect(install: () => () => void) { disposers.push(install()); },
    inject(_: string[], invoke: (scope: unknown) => void) { invoke(this); },
    webServer: {
      register(route: WebRoute) {
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    },
  };
  async function request(path: string, body?: object) {
    const req = Object.assign(Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []), {
      method: body ? 'POST' : 'GET', headers: { host: 'localhost', origin: 'http://localhost' },
    });
    const res = { writeHead: vi.fn(), end: vi.fn() };
    await routes.get(path)!.handler(req as IncomingMessage, res as unknown as ServerResponse);
    expect(res.writeHead.mock.calls[0]?.[0]).toBe(200);
    const payload = res.end.mock.calls[0]![0];
    expect(payload).not.toMatch(/private-fragment|fixture-secret|fixture-scanner/);
    return JSON.parse(payload);
  }
  const credentials = { appId: 'test-app', appSecret: 'fixture-secret' };
  vi.mocked(startQrConnect).mockImplementation(callbacks => {
    callbacks.onSuccess([{ ...credentials, userOpenid: 'fixture-scanner' }]);
    return () => {};
  });
  await apply(host as unknown as Context, Config({} as never));
  const prompt = await request(BIND_STATE_PATH);
  expect(prompt.phase).toBe('confirm-owner');
  await request(BIND_CONFIRM_PATH, { requestId: prompt.requestId, decision });
  await vi.waitFor(async () => expect((await request(BIND_STATE_PATH)).phase).toBe('save-failed'));
  const failure = await request(BIND_STATE_PATH);
  expect(failure.reason).toMatch(/cordis\.patch\.yml.*YAML/);
  expect(readFileSync(patch, 'utf8')).toBe(broken);
  expect(bootstrapGateway).not.toHaveBeenCalled();
  expect(JSON.stringify(log.mock.calls)).not.toMatch(/private-fragment|fixture-secret|fixture-scanner/);

  const other = { id: 'another-plugin', config: { enabled: true } };
  const access = { c2cMode: 'allowlist', c2cAllow: ['existing'], groupMode: 'disabled' };
  writeFileSync(patch, yaml.dump([other, { id: 'im-qqbot', config: { access } }]));
  await request(BIND_RETRY_PATH, { requestId: failure.requestId });
  await vi.waitFor(async () => expect((await request(BIND_STATE_PATH)).phase).toBe('saved'));
  const identity = decision === 'confirm'
    ? { ownerOpenid: 'fixture-scanner', access: { ...access, c2cAllow: ['existing', 'fixture-scanner'] } }
    : { access };
  expect(yaml.load(readFileSync(patch, 'utf8'))).toEqual([other, { id: 'im-qqbot', config: { ...credentials, ...identity } }]);
  expect(startQrConnect).toHaveBeenCalledOnce();
  expect(bootstrapGateway).not.toHaveBeenCalled();
});
