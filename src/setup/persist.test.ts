import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';
import * as atomic from '../shared/atomic-fs.ts';
import {
  confirmedOwnerPatch,
  persistCredentialsToProfile,
  removeCredentialsFromProfile,
  saveCredentialsToProfile,
  scannerOpenid,
  updateProfileConfig,
} from './persist.ts';

const credentials = { appId: 'example-app', appSecret: 'fixture-only' };
const confirmed = { ...credentials, confirmedOwnerOpenid: 'SCANNER' };
const bot = (config: Record<string, unknown>) => ({ id: 'im-qqbot', config });

describe('绑定时的主人和私聊授权', () => {
  let dir: string, path: string;
  const log = { info: vi.fn(), warn: vi.fn() };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'qqbot-binding-'));
    path = join(dir, 'cordis.patch.yml');
    vi.clearAllMocks();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const contents = () => yaml.load(readFileSync(path, 'utf8'));

  it('设置页重写含凭据的 patch 时保留密钥，临时文件仅所有者可读写并禁止非原子降级', () => {
    writeFileSync(path, yaml.dump([bot(credentials)]), { mode: 0o600 });
    const writer = vi.spyOn(atomic, 'writeTextAtomic');
    try {
      expect(updateProfileConfig({ debug: true, appId: 'ignored', appSecret: 'ignored' }, dir, log)).toBe(true);
      expect(writer).toHaveBeenCalledExactlyOnceWith(path, expect.any(String), { mode: 0o600, exclusive: true });
      if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(contents()).toEqual([bot({ ...credentials, debug: true })]);
    } finally { writer.mockRestore(); }
  });

  it('首次确认后将凭据、主人和私聊白名单一起写入，不固化宿主的默认值', () => {
    const effective = { access: { c2cMode: 'open', c2cAllow: [], groupMode: 'open', groupAllow: [] }, historyLimit: 10 };
    expect(persistCredentialsToProfile(confirmed, dir, log, effective)).toBe(true);
    expect(contents()).toEqual([bot({
      ...credentials, ownerOpenid: 'SCANNER', access: { c2cMode: 'allowlist', c2cAllow: ['SCANNER'] },
    })]);
    expect(readdirSync(dir)).toEqual(['cordis.patch.yml']);
    expect(effective.access.c2cAllow).toEqual([]);
  });

  it('只改私聊字段，使用磁盘上的新名单，保留群设置、既有通配符、隐藏字段和其他操作', () => {
    const extra = { insert: [{ id: 'other-plugin' }] };
    const access = { c2cMode: 'allowlist', c2cAllow: ['A', 'A', '*'], groupMode: 'allowlist', groupAllow: ['G'] };
    const rest = { adminOpenids: ['EXAMPLE_ADMIN'], asr: { apiKey: 'unrelated-fixture' }, extra: true };
    writeFileSync(path, yaml.dump([extra, bot({ ...rest, access }), { id: 'other' }]));
    const effective = { access: { ...access, c2cAllow: ['OLDER'] } };
    expect(persistCredentialsToProfile(confirmed, dir, log, effective)).toBe(true);
    expect(contents()).toEqual([extra, bot({
      ...rest, ...credentials, ownerOpenid: 'SCANNER', access: { ...access, c2cAllow: ['A', '*', 'SCANNER'] },
    }), { id: 'other' }]);
  });

  it('私聊禁用时保持禁用，继承已有的私聊名单，不重复添加', () => {
    const effective = { access: { c2cMode: 'disabled', c2cAllow: ['SCANNER', 'A'] } };
    expect(persistCredentialsToProfile(confirmed, dir, log, effective)).toBe(true);
    expect(contents()).toEqual([bot({ ...credentials, ownerOpenid: 'SCANNER', access: effective.access })]);
  });

  it('解绑后换人扫码和手动重绑均保留原主人、白名单及其模式', () => {
    const saved = { ownerOpenid: 'ORIGINAL', access: { c2cMode: 'open', c2cAllow: ['A'], groupAllow: ['G'] } };
    writeFileSync(path, yaml.dump([bot({ ...saved, ...credentials })]));
    expect(removeCredentialsFromProfile(dir, log)).toBe(true);
    expect(contents()).toEqual([bot(saved)]);
    // 即使弹出确认框后另一个设置页刚写入主人，磁盘上的变更仍然优先。
    expect(persistCredentialsToProfile(confirmed, dir, log, {})).toBe(true);
    expect(contents()).toEqual([bot({ ...saved, ...credentials })]);
    const manual = { ...credentials, appId: 'replacement' };
    expect(persistCredentialsToProfile(manual, dir, log)).toBe(true);
    expect(contents()).toEqual([bot({ ...saved, ...manual })]);
  });

  it('首次追加整个 config 时保留下层主人、管理员和访问策略，不携带下层其他字段', () => {
    const inherited = {
      ownerOpenid: 'INHERITED', adminOpenids: ['ADMIN'],
      access: { c2cMode: 'allowlist', c2cAllow: ['A'], groupMode: 'disabled' },
    };
    const effective = { ...inherited, asr: { apiKey: 'unrelated-fixture' } };
    expect(persistCredentialsToProfile(confirmed, dir, log, effective)).toBe(true);
    expect(contents()).toEqual([bot({ ...credentials, ...inherited })]);
  });

  it('新设主人时保留下层群限制，保留已有私聊名单', () => {
    const effective = { access: { c2cMode: 'open', c2cAllow: ['A'], groupMode: 'allowlist', groupAllow: ['G'] } };
    expect(persistCredentialsToProfile(confirmed, dir, log, effective)).toBe(true);
    expect(contents()).toEqual([bot({
      ...credentials, ownerOpenid: 'SCANNER',
      access: { ...effective.access, c2cMode: 'allowlist', c2cAllow: ['A', 'SCANNER'] },
    })]);
  });

  it('临时启动复用相同规则，保留原有的群访问模式', () => {
    const effective = { access: { groupMode: 'disabled', c2cAllow: ['A'] } };
    expect(confirmedOwnerPatch(' SCANNER ', effective)).toEqual({
      ownerOpenid: 'SCANNER',
      access: { groupMode: 'disabled', c2cMode: 'allowlist', c2cAllow: ['A', 'SCANNER'] },
    });
    expect(confirmedOwnerPatch('SCANNER', { ...effective, ownerOpenid: 'A' })).toEqual({});
    expect(effective.access.c2cAllow).toEqual(['A']);
  });

  it.each([undefined, '', '   ', ' * ', 'multi\nline', 'A B', 'A'.repeat(257), 123, ['A']])(
    '未确认、缺少身份或无效身份时不新增任何权限 %#', (value) => {
      expect(scannerOpenid(value)).toBeUndefined();
      expect(persistCredentialsToProfile({ ...credentials, confirmedOwnerOpenid: value as string }, dir, log)).toBe(true);
      expect(contents()).toEqual([bot(credentials)]);
    },
  );

  it.each([
    '- id: im-qqbot\n  config: [do-not-log',
    '- id: im-qqbot\n- id: im-qqbot\n',
    '- id: im-qqbot\n  config: [bad]\n',
    '- id: im-qqbot\n  config: {access: false}\n',
    '- id: im-qqbot\n  config: {access: {c2cAllow: [123]}}\n',
    '- id: im-qqbot\n  config: {access: {c2cMode: unexpected}}\n',
  ])('不替换无法安全合并的文件，不打印解析片段或凭据 %#', (input) => {
    writeFileSync(path, input);
    expect(persistCredentialsToProfile(confirmed, dir, log)).toBe(false);
    expect(readFileSync(path, 'utf8')).toEqual(input);
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/fixture-only|do-not-log|SCANNER/);
  });

  it('没有 profile 时只提示环境变量名', () => {
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(persistCredentialsToProfile(confirmed, undefined, log)).toBe(false);
      const messages = JSON.stringify([log.warn.mock.calls, output.mock.calls]);
      expect(messages).toContain('QQBOT_SECRET');
      expect(messages).not.toMatch(/fixture-only|SCANNER/);
    } finally {
      output.mockRestore();
    }
  });

  it('目录被文件占用时报告路径错误，不显示实际路径、文件内容或凭据', () => {
    writeFileSync(path, 'private-fixture');
    const result = saveCredentialsToProfile(confirmed, path, log);
    expect(result).toEqual({ persisted: false, error: expect.stringMatching(/cordis\.patch\.yml.*路径/) });
    expect(JSON.stringify(result)).not.toContain(dir);
    expect(JSON.stringify(result)).not.toMatch(/private-fixture|fixture-only|SCANNER/);
    expect(readFileSync(path, 'utf8')).toBe('private-fixture');
  });
});
