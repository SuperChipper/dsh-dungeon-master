import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.ts';
import type { SessionManager } from '../session/index.ts';
import type { Logger, ReplyTarget } from '../types.ts';
import { execFileAsync } from '../shared/exec-file.ts';
import { registerSendFileTool, resetRecentSends, type MediaSenderLike } from './send-file-tool.ts';

vi.mock('../shared/exec-file.ts', () => ({ execFileAsync: vi.fn() }));

interface Definition {
  name: string;
  output: { render(args: unknown, value: unknown): Array<{ type: string; text?: string }> };
  execute(args: unknown, exec: unknown): Promise<Record<string, unknown>>;
}

function setup() {
  const definitions: Definition[] = [];
  const ctx = {
    get: () => ({ register: (definition: Definition) => definitions.push(definition) }),
  } as unknown as Context;
  const config = {
    cwd: dir,
    sendFile: { restrictPaths: false, extraRoots: [] },
  } as unknown as ImQQBotConfig;
  const logger = { info: () => {}, warn: () => {} } as unknown as Logger;

  const sent: string[] = [];
  const bot = {
    sendImage: async (_target: ReplyTarget, source: { localPath?: string }) => {
      sent.push(source.localPath ?? '');
      return { upload: { file_uuid: 'u1' }, message: { id: 'm1' } };
    },
  } as unknown as MediaSenderLike;

  const manager = {
    findByAgent: () => ({ sessionId: 's', replyTarget: { scope: 'group', targetId: 'g1' } }),
  } as unknown as SessionManager;

  const onSent = vi.fn();
  registerSendFileTool(ctx, bot, manager, config, logger, onSent);
  const definition = definitions.find((d) => d.name === 'qqbot_send_file')!;
  return { definition, sent, onSent, bot };
}

const dir = mkdtempSync(join(tmpdir(), 'qqbot-sendfile-'));
const imagePath = join(dir, 'amiya.jpg');
writeFileSync(imagePath, 'x');

const exec = { agent: { id: 'a1' }, signal: new AbortController().signal };

describe('qqbot_send_file 重复发送', () => {
  beforeEach(() => resetRecentSends());

  it('二十秒内同一张图只发一次，第二次只回说明', async () => {
    const { definition, sent } = setup();

    const first = await definition.execute({ file_path: imagePath, caption: '今日阿米娅' }, exec);
    const second = await definition.execute(
      { file_path: imagePath, caption: '今日阿米娅 · 画师未知 https://example.com/x' },
      exec,
    );

    expect(sent).toHaveLength(1);
    expect(first.deduped).toBeUndefined();
    expect(second.deduped).toBe(true);
    expect(first).toMatchObject({ status: 'sent', captionSent: true, sentAsVoice: false, messageId: 'm1' });
    expect(second).toMatchObject({ status: 'duplicate', captionSent: false, sentAsVoice: false });
    expect(second).not.toHaveProperty('fileUuid');
    expect(second).not.toHaveProperty('messageId');

    const text = definition.output.render({}, second)[0]!.text!;
    expect(text).toContain('没有重复发送');
    expect(text).toContain('发一条文字');
  });

  it('两个代理同时提交同一张图时共享结果，省略 as_voice 与显式 false 等效', async () => {
    const { definition, onSent, bot } = setup();
    const send = vi.spyOn(bot, 'sendImage').mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 25));
      return { upload: { file_uuid: 'f' } };
    });
    const receipts = await Promise.all([
      definition.execute({ file_path: imagePath, caption: '第一条' }, exec),
      definition.execute({ file_path: imagePath, as_voice: false, caption: '第二条' }, { ...exec, agent: {} }),
    ]);
    expect(receipts.map(r => r.status).sort()).toEqual(['duplicate', 'sent']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledWith(imagePath, { sessionId: 's', caption: receipts[0]!.status === 'sent' ? '第一条' : '第二条' });
  });

  it('取消等待者不会中断另一轮正在进行的投递', async () => {
    const { definition, onSent, bot } = setup();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const send = vi.spyOn(bot, 'sendImage').mockImplementation(async () => {
      await gate;
      return { upload: { file_uuid: 'f' } };
    });
    const args = { file_path: imagePath };
    const original = definition.execute(args, exec);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const controller = new AbortController();
    const pending = definition.execute(args, { ...exec, signal: controller.signal });
    try {
      await new Promise(resolve => setTimeout(resolve, 20));
      controller.abort(new Error('stop waiting'));
      await expect(pending).rejects.toThrow('stop waiting');
    } finally {
      release();
    }
    await expect(original).resolves.toMatchObject({ status: 'sent' });
    expect(send).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('首个发送者转码时取消，两个活跃等待者中仅一个接手发送', async () => {
    const { definition, bot, onSent } = setup();
    const args = { file_path: join(dir, 'test.wav'), as_voice: true };
    writeFileSync(args.file_path, 'wav');
    const ffmpeg = vi.mocked(execFileAsync)
      .mockImplementationOnce((_, __, opts) => new Promise((_, reject) => {
        opts!.signal!.addEventListener('abort', () => reject(new Error('killed')), { once: true });
      }))
      .mockImplementationOnce(async (_, args) => {
        writeFileSync(args!.at(-1)!, 'mp3');
        return { stdout: '', stderr: '' };
      });
    bot.sendVoice = vi.fn(async () => ({ upload: { file_uuid: 'voice' } }));
    const owner = new AbortController();
    const first = definition.execute(args, { ...exec, signal: owner.signal });
    await vi.waitFor(() => expect(ffmpeg).toHaveBeenCalledTimes(1));
    const signal = new AbortController().signal;
    const listen = vi.spyOn(signal, 'addEventListener');
    const waiting = [1, 2].map(() => definition.execute(args, { ...exec, signal }));
    await vi.waitFor(() => expect(listen).toHaveBeenCalledTimes(2));
    owner.abort(new Error('cancel owner'));
    await expect(first).rejects.toThrow('cancel owner');
    expect((await Promise.all(waiting)).map(r => r.status).sort()).toEqual(['duplicate', 'sent']);
    expect(ffmpeg).toHaveBeenCalledTimes(2);
    expect(bot.sendVoice).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it('已经提交 QQ 后原调用取消，等待者和后续调用只收到待核对状态', async () => {
    const { definition, bot, onSent } = setup();
    const owner = new AbortController();
    const send = vi.spyOn(bot, 'sendImage').mockImplementation(() => new Promise((_, reject) => {
      owner.signal.addEventListener('abort', () => reject(owner.signal.reason), { once: true });
    }));
    const args = { file_path: imagePath };
    const first = definition.execute(args, { ...exec, signal: owner.signal });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    const signal = new AbortController().signal;
    const listen = vi.spyOn(signal, 'addEventListener');
    const waiting = definition.execute(args, { ...exec, signal });
    await vi.waitFor(() => expect(listen).toHaveBeenCalled());
    owner.abort(new Error('stop sending'));
    await expect(first).rejects.toThrow('stop sending');
    for (const result of [await waiting, await definition.execute(args, exec)]) {
      expect(result).toMatchObject({ status: 'unknown', nextAction: 'verify_delivery' });
    }
    expect(send).toHaveBeenCalledTimes(1);
    expect(onSent).not.toHaveBeenCalled();
  });

  it('不同目标及同路径新版本可分别发送，外发配文不登记到来源会话', async () => {
    const { definition, onSent, sent } = setup();
    const args = { file_path: join(dir, 'revision.png'), caption: '送达' };
    writeFileSync(args.file_path, 'original');
    await definition.execute({ ...args, target: 'group:g2' }, exec);
    await definition.execute(args, exec);
    writeFileSync(args.file_path, 'new version');
    await definition.execute(args, exec);
    expect(sent).toHaveLength(3);
    expect(onSent.mock.calls[0]![1]).toBeUndefined();
    expect(onSent.mock.calls[1]![1]).toMatchObject({ sessionId: 's', caption: args.caption });
  });

  it('超时后先核对送达，窗口内不会二次发送或登记配文', async () => {
    const { definition, onSent, bot } = setup();
    const send = vi.spyOn(bot, 'sendImage').mockRejectedValue(Error('transport timeout'));
    const args = { file_path: imagePath, caption: '等确认' };
    const result = await definition.execute(args, exec);
    expect(result).toMatchObject({ status: 'unknown', nextAction: 'verify_delivery' });
    expect(result).not.toHaveProperty('fileUuid');
    expect(definition.output.render(args, result)[0]!.text).toContain('先核对');
    await expect(definition.execute(args, exec)).resolves.toEqual(result);
    expect(send).toHaveBeenCalledTimes(1);
    expect(onSent).not.toHaveBeenCalled();
  });

  it('明确失败时释放占位，取消时不进入发送器', async () => {
    const { definition, bot } = setup();
    const send = vi.spyOn(bot, 'sendImage').mockRejectedValueOnce(Error('rejected'));
    const args = { file_path: imagePath };
    await expect(definition.execute(args, { ...exec, signal: AbortSignal.abort() })).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    await expect(definition.execute(args, exec)).rejects.toThrow('rejected');
    await expect(definition.execute(args, exec)).resolves.toMatchObject({ status: 'sent' });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('窗口过期后可以再发（用户明确要求重发）', async () => {
    const { definition, sent } = setup();

    await definition.execute({ file_path: imagePath }, exec);
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_100);
    const again = await definition.execute({ file_path: imagePath }, exec).finally(() => now.mockRestore());

    expect(sent).toHaveLength(2);
    expect(again.deduped).toBeUndefined();
  });

  it('不同文件互不影响', async () => {
    const { definition, sent } = setup();
    const other = join(dir, 'other.jpg');
    writeFileSync(other, 'y');

    await definition.execute({ file_path: imagePath }, exec);
    await definition.execute({ file_path: other }, exec);

    expect(sent).toHaveLength(2);
  });
});

describe('qqbot_send_file 路径白名单', () => {
  beforeEach(() => resetRecentSends());

  function restricted(cwd: string) {
    const definitions: Definition[] = [];
    const ctx = { get: () => ({ register: (definition: Definition) => definitions.push(definition) }) } as unknown as Context;
    const config = { cwd, sendFile: { restrictPaths: true, extraRoots: [] } } as unknown as ImQQBotConfig;
    const logger = { info: () => {}, warn: () => {} } as unknown as Logger;
    const sent: string[] = [];
    const bot = {
      sendImage: async (_target: ReplyTarget, source: { localPath?: string }) => {
        sent.push(source.localPath ?? '');
        return { upload: { file_uuid: 'u1' }, message: { id: 'm1' } };
      },
    } as unknown as MediaSenderLike;
    const manager = { findByAgent: () => ({ replyTarget: { scope: 'group', targetId: 'g1' } }) } as unknown as SessionManager;
    registerSendFileTool(ctx, bot, manager, config, logger);
    return { definition: definitions.find((d) => d.name === 'qqbot_send_file')!, sent };
  }

  it('工作目录里指向外部的链接不算在目录内，目录里的真实文件照常发', async () => {
    const base = mkdtempSync(join(tmpdir(), 'qqbot-sendfile-root-'));
    const cwd = join(base, 'cwd');
    const outside = join(base, 'outside');
    mkdirSync(cwd);
    mkdirSync(outside);
    writeFileSync(join(outside, 'secret.jpg'), 'x');
    writeFileSync(join(cwd, 'ok.jpg'), 'x');
    // junction 在 Windows 上不需要管理员权限
    symlinkSync(outside, join(cwd, 'link'), 'junction');

    const { definition, sent } = restricted(cwd);
    await expect(definition.execute({ file_path: join(cwd, 'link', 'secret.jpg') }, exec)).rejects.toThrow(/不在允许的目录内/);
    expect(sent).toHaveLength(0);
    await definition.execute({ file_path: join(cwd, 'ok.jpg') }, exec);
    expect(sent).toHaveLength(1);
  });
});
