import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Context } from '@deepseek-ai/cordis';
import { describe, expect, it } from 'vitest';
import { createTempDshHome } from '../../tests/dsh-home.ts';
import { ConfigSchema } from '../config.ts';
import { ModelResolver } from './model-resolver.ts';
import { readStoredPrefsSnapshot } from './prefs-store.ts';

const chat = 'qqbot:test:c2c:peer';
const group = 'qqbot:test:group:peer';
const primary = { provider: 'p', model: 'primary' };
const backup = { provider: 'p', model: 'backup' };
const chosen = { provider: 'p', model: 'chosen', reasoningEffort: 'high' };

function fixture(data: object, current?: (key: string) => string) {
  const path = join(createTempDshHome(), 'model-prefs.json');
  writeFileSync(path, JSON.stringify(data));
  const config = ConfigSchema({ ...primary, groupProvider: 'g', groupModel: 'shared' } as never);
  const open = () => new ModelResolver(new Context(), config, undefined, current, path);
  return { path, open, disk: () => JSON.parse(readFileSync(path, 'utf8')) };
}

describe('分人设模型偏好', () => {
  it('咨询首次读取另一人设时，旧偏好只迁给当前人设；未访问的聊天不提前迁移', () => {
    let active = 'default';
    const data = {
      overrides: { [chat]: chosen, [group]: primary }, failover: backup,
      sessionIds: { [group]: 'sid' }, presets: { [group]: 'preset' },
    };
    const { open, path, disk } = fixture(data, () => active);
    const resolver = open();
    expect(readStoredPrefsSnapshot(path).knownKeys).toContain(chat);
    expect(resolver.hasOverride(chat)).toBe(true);
    expect(disk()).toEqual(data);
    active = 'author';
    expect(resolver.getEffectiveRoute(chat, 'guest')).toEqual(backup);
    expect(disk()).toEqual({
      ...data, overrides: { [group]: primary }, personaOverrides: { [chat]: { author: chosen } },
    });
    active = 'guest';
    const resumed = open();
    expect(resumed.getOverride(chat)).toBeUndefined();
    expect(resumed.getResumeRoute(chat, 'author')).toEqual(chosen);
    expect(resumed.listKnownSessionKeys('qqbot:test:c2c:')).toEqual([chat]);
    expect(readStoredPrefsSnapshot(path).knownKeys).toContain(chat);
  });

  it('新表优先，重置后不复活旧值；本聊天的其他人设与全局故障转移保持独立', () => {
    const { open, disk } = fixture({
      overrides: { [group]: primary }, personaOverrides: { [group]: { default: chosen } },
    });
    const resolver = open();
    expect(resolver.getOverride(group)).toEqual(chosen);
    resolver.setFailover(backup);
    resolver.setOverride(group, { ...primary, reasoningEffort: ' ' }, 'guest');
    expect(resolver.clearOverride(group)).toBe(true);
    expect(disk().overrides).toBeUndefined();
    const resumed = open();
    expect(resumed.hasOverride(group)).toBe(false);
    expect(resumed.getExplicitRoute(group)).toEqual(backup);
    expect(resumed.getEffectiveRoute(group, 'guest')).toEqual(primary);
    resumed.clearFailover();
    expect(resumed.getResumeRoute(group)).toEqual({ provider: 'g', model: 'shared' });
    expect(resumed.getResumeRoute(chat)).toEqual(primary);
    expect(resumed.clearOverride(group, 'guest')).toBe(true);
    expect(open().listKnownSessionKeys()).toEqual([]);
  });
});
