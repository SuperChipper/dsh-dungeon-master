import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from '@deepseek-ai/cordis';
import type { ImQQBotConfig } from '../config.ts';
import type { SessionManager } from '../session/index.ts';
import type { Logger } from '../types.ts';
import { registerSendFileTool, resetRecentSends, type MediaSenderLike } from './send-file-tool.ts';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));

interface ToolDefinition {
  name: string;
  execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<Record<string, unknown>>;
  output: { render(args: unknown, value: unknown): Array<{ type: string; text?: string }> };
}

describe('qqbot_send_file as_voice', () => {
  let root: string;
  const execFileMock = vi.mocked(execFile);

  beforeEach(() => {
    resetRecentSends();
    root = mkdtempSync(join(tmpdir(), 'send-file-voice-'));
    execFileMock.mockImplementation(((_file: string, args: string[], _options: unknown, callback: Function) => {
      writeFileSync(args.at(-1)!, Buffer.alloc(1024));
      callback(null, '', '');
    }) as never);
  });

  afterEach(() => {
    vi.resetAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  function setup() {
    let tool!: ToolDefinition;
    const ctx = { get: () => ({ register: (def: ToolDefinition) => { tool = def; } }) } as unknown as Context;
    const bot: MediaSenderLike = {
      sendImage: vi.fn(async () => ({ upload: { file_uuid: 'img' }, message: { id: 'm1' } })),
      sendVideo: vi.fn(async () => ({ upload: { file_uuid: 'vid' }, message: { id: 'm2' } })),
      sendVoice: vi.fn(async () => ({ upload: { file_uuid: 'voc' }, message: { id: 'm3' } })),
      sendFile: vi.fn(async () => ({ upload: { file_uuid: 'fil' }, message: { id: 'm4' } })),
    };
    const agent = {};
    const manager = {
      findByAgent: (a: unknown) => (a === agent ? { scope: 'group', peerId: 'g1', replyTarget: { scope: 'group', targetId: 'g1' } } : undefined),
      ffmpegPath: 'ffmpeg',
    } as unknown as SessionManager;
    const config = {
      cwd: root,
      tmpDir: root,
      sendFile: { restrictPaths: true, extraRoots: [] },
    } as unknown as ImQQBotConfig;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;
    registerSendFileTool(ctx, bot, manager, config, logger);
    return { tool, bot, agent };
  }

  it('as_voice=true 对非 MP3 音频自动经 ffmpeg 转 MP3 并按语音泡发送，随后清理临时文件', async () => {
    const { tool, bot, agent } = setup();
    const oggPath = join(root, 'clip.ogg');
    writeFileSync(oggPath, Buffer.alloc(512));

    let sentVoicePath = '';
    vi.mocked(bot.sendVoice).mockImplementationOnce(async (_t, src) => {
      sentVoicePath = src.localPath ?? '';
      expect(sentVoicePath.endsWith('.mp3')).toBe(true);
      expect(existsSync(sentVoicePath)).toBe(true);
      return { upload: { file_uuid: 'voc-ogg' }, message: { id: 'm-ogg' } };
    });

    const args = { file_path: oggPath, as_voice: true, caption: '忽略配文' };
    const result = await tool.execute(args, { signal: new AbortController().signal, agent });

    expect(result).toMatchObject({ status: 'sent', fileName: 'clip.ogg', fileUuid: 'voc-ogg', sentAsVoice: true, captionSent: false });
    await expect(tool.execute(args, { signal: new AbortController().signal, agent }))
      .resolves.toMatchObject({ status: 'duplicate', sentAsVoice: false, captionSent: false });
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(bot.sendVoice).toHaveBeenCalledTimes(1);
    expect(bot.sendFile).not.toHaveBeenCalled();
    expect(existsSync(sentVoicePath)).toBe(false);
    expect(tool.output.render(args, result)[0]!.text).toContain('本次 caption 未发送');
  });

  it('as_voice=false 将 .mp3 强制按文件附件发送并保留 caption', async () => {
    const { tool, bot, agent } = setup();
    const mp3Path = join(root, 'song.mp3');
    writeFileSync(mp3Path, Buffer.alloc(1024));

    const args = { file_path: mp3Path, as_voice: false, caption: '整首歌附件' };
    const result = await tool.execute(args, { signal: new AbortController().signal, agent });

    expect(result).toMatchObject({ fileName: 'song.mp3', fileUuid: 'fil', sentAsVoice: false, captionSent: true });
    expect(bot.sendVoice).not.toHaveBeenCalled();
    expect(bot.sendFile).toHaveBeenCalledWith(
      { scope: 'group', targetId: 'g1' },
      { localPath: mp3Path },
      { fileName: 'song.mp3', content: '整首歌附件' },
      expect.any(AbortSignal),
    );
    const rendered = tool.output.render(args, result)[0]!.text!;
    expect(rendered).toContain('已发送 song.mp3');
    expect(rendered).not.toContain('本次 caption 未发送');
  });

  it('默认语音和显式 true 去重，按附件发送独立计数', async () => {
    const { tool, bot, agent } = setup();
    const path = join(root, 'voice.mp3');
    writeFileSync(path, 'voice');
    const exec = { agent, signal: new AbortController().signal };
    await tool.execute({ file_path: path }, exec);
    await expect(tool.execute({ file_path: path, as_voice: true }, exec)).resolves.toMatchObject({ status: 'duplicate' });
    await expect(tool.execute({ file_path: path, as_voice: false }, exec)).resolves.toMatchObject({ status: 'sent', sentAsVoice: false });
    expect(bot.sendVoice).toHaveBeenCalledTimes(1);
    expect(bot.sendFile).toHaveBeenCalledTimes(1);
  });

  it('as_voice=true 拒绝图片与视频文件', async () => {
    const { tool, agent } = setup();
    const imgPath = join(root, 'pic.png');
    const vidPath = join(root, 'mv.mp4');
    writeFileSync(imgPath, Buffer.alloc(128));
    writeFileSync(vidPath, Buffer.alloc(128));

    await expect(tool.execute({ file_path: imgPath, as_voice: true }, { signal: new AbortController().signal, agent }))
      .rejects.toThrow('不适用于图片或视频文件');
    await expect(tool.execute({ file_path: vidPath, as_voice: true }, { signal: new AbortController().signal, agent }))
      .rejects.toThrow('不适用于图片或视频文件');
  });
});
