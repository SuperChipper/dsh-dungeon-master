import { describe, expect, it } from 'vitest';
import type { ImQQBotConfig } from '../config.ts';
import { modelCommand } from './model.ts';
import { presetCommand } from './preset.ts';
import { effortCommand } from './effort.ts';

const config = {
  ownerOpenid: 'owner',
  adminOpenids: ['admin'],
} as unknown as ImQQBotConfig;

function ctx(senderId: string, raw: string) {
  return {
    command: { name: 'x', args: raw ? raw.split(/\s+/) : [], raw },
    message: { senderId },
  } as never;
}

describe('config command authorization', () => {
  const model = 'deepseek-official/deepseek-flash';
  const cases = [
    { title: '/model 无参数可查看，修改仅 owner/admin', command: modelCommand,
      denied: [model], admin: model, owner: model },
    { title: '/preset 无参数可查看，切换/重置仅 owner/admin', command: presetCommand,
      denied: ['reset'], admin: 'standard', owner: 'standard' },
    { title: '/effort 无参数可查看，切换/重置仅 owner/admin', command: effortCommand,
      denied: ['high', 'reset'], admin: 'high', owner: 'reset' },
  ];
  for (const { title, command, denied, admin, owner } of cases) {
    it(title, () => {
      const { authorized } = command({ manager: {} as never, config });
      expect(authorized?.(ctx('stranger', ''))).toBe(true);
      for (const arg of denied) expect(authorized?.(ctx('stranger', arg))).toMatch(/只有/);
      expect(authorized?.(ctx('admin', admin))).toBe(true);
      expect(authorized?.(ctx('owner', owner))).toBe(true);
    });
  }
});
