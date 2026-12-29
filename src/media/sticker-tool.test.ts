import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { Logger } from '../types.ts';
import { StickerStore } from './sticker-store.ts';
import { registerStickerTool, STICKER_TOOL_NAME, type StickerIdentityFor } from './sticker-tool.ts';
import { registerSaveStickerTool } from './save-sticker-tool.ts';
import { registerMatchStickerTool } from './match-sticker-tool.ts';

const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(identityFor?: StickerIdentityFor) {
  const root = mkdtempSync(join(tmpdir(), 'sticker-tool-'));
  tempDirs.push(root);
  const store = new StickerStore({
    root: join(root, 'stickers'),
    allowedRoots: [root],
    maxBytes: 1024 * 1024,
    maxAutoEntries: 20,
  });
  const srcImg = join(root, 'meme.png');
  writeFileSync(srcImg, PNG_1X1);
  let definition: {
    name: string;
    parameters: { properties: Record<string, unknown> };
    execute(args: unknown, exec?: { agent?: unknown }): Promise<Record<string, unknown>>;
  } | undefined;
  const ctx = { get: () => ({ register: (d: typeof definition) => { definition = d; } }) } as unknown as Context;
  const logger = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() } as unknown as Logger;
  registerStickerTool(ctx, store, logger, identityFor);
  const tool = definition!;
  registerSaveStickerTool(ctx, store, logger, identityFor);
  const save = definition!;
  registerMatchStickerTool(ctx, store, logger, identityFor);
  return { tool, save, match: definition!, srcImg };
}

describe('qqbot_sticker', () => {
  it('action="save" 校验参数并写入，重复图再 match 命中情绪和文件', async () => {
    const { tool, srcImg } = setup();
    expect(tool.name).toBe(STICKER_TOOL_NAME);

    await expect(tool.execute({ action: 'save', image: srcImg, emotion: '开心' })).rejects.toThrow(/look/);
    await expect(tool.execute({ action: 'save', image: srcImg, look: '图里' })).rejects.toThrow(/emotion/);

    const missed = await tool.execute({ action: 'match', image: srcImg });
    expect(missed.matched).toBe(false);

    const saved = await tool.execute({
      action: 'save',
      image: srcImg,
      emotion: '开心',
      look: '白鱼微笑',
      note: '可爱',
    });
    expect(saved.saved).toBe(true);
    expect(saved.file).toBe('default_开心.png');

    const hit = await tool.execute({ action: 'match', image: srcImg });
    expect(hit).toMatchObject({ matched: true, emotion: '开心', note: '可爱' });
    expect(String(hit.message)).toContain('qqbot_send_file');
  });

  it('按每次执行的 agent 选择人设，忽略参数中冒充的身份和前缀', async () => {
    const agent = {};
    const { tool, srcImg } = setup((caller) => ({
      privateOwner: false, stickerPrefix: caller === agent ? 'cat' : 'other',
    }));
    const saved = await tool.execute({
      action: 'save', image: srcImg, emotion: '开心', look: '猫在笑',
      file: 'CAT_开心.jpg', stickerPrefix: 'fake', privateOwner: true,
    }, { agent });
    expect(saved.file).toBe('cat_开心.png');
  });

  it.each(['统一工具', '旧工具'])('%s 只给真实主人私聊开放目录外图片，缺少执行身份时拒绝', async (entry) => {
    const agent = {};
    const owner = setup((caller) => ({ privateOwner: caller === agent, stickerPrefix: 'cat' }));
    const external = setup().srcImg;
    const save = entry === '统一工具' ? owner.tool : owner.save;
    const match = entry === '统一工具' ? owner.tool : owner.match;
    for (const tool of [save, match]) {
      expect(tool.parameters.properties).not.toHaveProperty('privateOwner');
      expect(tool.parameters.properties).not.toHaveProperty('stickerPrefix');
    }
    const args = { image: external, privateOwner: true, agent, stickerPrefix: 'fake' };
    const saveArgs = { ...args, action: 'save', emotion: '开心', look: '猫在笑' };
    const matchArgs = { ...args, action: 'match' };
    await expect(save.execute(saveArgs)).rejects.toThrow(/允许的目录/);
    await expect(match.execute(matchArgs, { agent: {} })).rejects.toThrow(/允许的目录/);
    await expect(save.execute(saveArgs, { agent })).resolves.toMatchObject({ file: 'cat_开心.png' });
    await expect(match.execute(matchArgs, { agent })).resolves.toMatchObject({ matched: true, file: 'cat_开心.png' });
  });

  it('非法 action 或空 image 抛明确错误', async () => {
    const { tool } = setup();
    await expect(tool.execute({ action: 'delete', image: 'a.png' })).rejects.toThrow(/action/);
    await expect(tool.execute({ action: 'match', image: '  ' })).rejects.toThrow(/image/);
  });
});
