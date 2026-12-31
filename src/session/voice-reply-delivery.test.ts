import { describe, expect, it, vi } from 'vitest';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';

interface Execution {
  name: string;
  arguments: unknown;
  agent?: unknown;
  signal: AbortSignal;
  concludeTurn?: () => void;
}
type Result = { isError?: boolean; error?: unknown };
type Handler = (exec: Execution, next: () => Promise<Result>) => Promise<Result>;

function setup() {
  const agent = {};
  const record: { sessionKey: string; replyTarget: { scope: string; targetId: string }; voiceReplySentAt?: number } = {
    sessionKey: 'qqbot:group:g', replyTarget: { scope: 'group', targetId: 'g' },
  };
  let handler!: Handler;
  const manager = createSessionManagerHarness({
    ctx: { on: (event: string, callback: Handler) => { expect(event).toBe('tools/execute'); handler = callback; } },
    logger: { info: vi.fn(), warn: vi.fn() },
    findByAgent: (value: unknown) => value === agent ? record : undefined,
  });
  manager['services'].prompts.registerVoiceReplyDelivery();
  const exec: Execution = { name: 'qqbot_speak', arguments: { text: '你好' }, agent,
    signal: new AbortController().signal, concludeTurn: vi.fn() };
  return { handler, exec, manager, record };
}

describe('SessionManager voice reply delivery', () => {
  it('实际发送成功后标记独立文字投递，保留模型继续说话的机会', async () => {
    const { handler, exec, record } = setup();
    let resolve!: (value: Result) => void;
    const next = new Promise<Result>((done) => { resolve = done; });
    const pending = handler(exec, () => next);
    expect(exec.concludeTurn).not.toHaveBeenCalled();
    expect(record.voiceReplySentAt).toBeUndefined();
    const result = { isError: false };
    resolve(result);
    expect(await pending).toBe(result);
    expect(record.voiceReplySentAt).toEqual(expect.any(Number));
    expect(exec.concludeTurn).not.toHaveBeenCalled();
  });

  it.each(['voice.mp3', 'VOICE.WAV', 'record.silk'])('send_file 发语音 %s 后同样保留文字补充', async (file) => {
    const { handler, exec, record } = setup();
    exec.name = 'qqbot_send_file';
    exec.arguments = { file_path: 'C:/tmp/' + file };
    await handler(exec, async () => ({}));
    expect(record.voiceReplySentAt).toEqual(expect.any(Number));
    expect(exec.concludeTurn).not.toHaveBeenCalled();
  });

  it('send_file 显式 as_voice=true 标记语音回复，as_voice=false 强制走文件不标记语音', async () => {
    const first = setup();
    first.exec.name = 'qqbot_send_file';
    first.exec.arguments = { file_path: 'C:/tmp/line.ogg', as_voice: true };
    await first.handler(first.exec, async () => ({}));
    expect(first.record.voiceReplySentAt).toEqual(expect.any(Number));

    const second = setup();
    second.exec.name = 'qqbot_send_file';
    second.exec.arguments = { file_path: 'C:/tmp/song.mp3', as_voice: false };
    await second.handler(second.exec, async () => ({}));
    expect(second.record.voiceReplySentAt).toBeUndefined();
  });

  it.each([{ isError: true }, { error: { message: 'send failed' } }])('发送失败允许模型继续处理：%j', async (failure) => {
    const { handler, exec, record } = setup();
    await handler(exec, async () => failure);
    expect(exec.concludeTurn).not.toHaveBeenCalled();
    expect(record.voiceReplySentAt).toBeUndefined();
  });

  it.each([{ status: 'duplicate' }, { status: 'unknown' }, { deduped: true }, { sentAsVoice: false }])(
    '未实际送达的语音不改变后续文字投递方式：%j', async value => {
      const { handler, exec, record } = setup();
      await handler({ ...exec, name: 'qqbot_send_file', arguments: { file_path: 'x.mp3' } }, async () => ({ isError: false, value }));
      expect(record.voiceReplySentAt).toBeUndefined();
    },
  );

  it('抛错、取消都不把回合误报成语音成功', async () => {
    const { handler, exec, record } = setup();
    await expect(handler(exec, async () => { throw Error('network'); })).rejects.toThrow('network');
    exec.signal = AbortSignal.abort();
    await handler(exec, async () => ({}));
    expect(exec.concludeTurn).not.toHaveBeenCalled();
    expect(record.voiceReplySentAt).toBeUndefined();
  });

  it('只标记向当前 QQ 会话成功发送的语音', async () => {
    const { handler, exec, record } = setup();
    await handler({ ...exec, agent: {} }, async () => ({}));
    await handler({ ...exec, arguments: { target: 'group:other' } }, async () => ({}));
    for (const file_path of ['C:/image.png', 'C:/document.pdf']) {
      await handler({ ...exec, name: 'qqbot_send_file', arguments: { file_path } }, async () => ({}));
    }
    expect(exec.concludeTurn).not.toHaveBeenCalled();
    expect(record.voiceReplySentAt).toBeUndefined();
    await handler({ ...exec, arguments: { target: 'group:g' } }, async () => ({}));
    expect(record.voiceReplySentAt).toEqual(expect.any(Number));
    expect(exec.concludeTurn).not.toHaveBeenCalled();
  });

  it('发送语音后仍允许模型继续执行普通工具', async () => {
    const { handler, exec } = setup();
    await handler(exec, async () => ({}));
    const nextExec = { ...exec, name: 'read', concludeTurn: vi.fn() };
    const next = vi.fn(async () => ({}));
    await handler(nextExec, next);
    expect(next).toHaveBeenCalledTimes(1);
    expect(nextExec.concludeTurn).not.toHaveBeenCalled();
  });

  it('注入 qqbot:voice-routing 触发指引，并在 speak.enabled=false 时跳过', async () => {
    type AssembleHandler = (
      assembly: unknown,
      context: { agent?: unknown },
      next: () => Promise<{ sections?: Array<{ name: string; order?: number; text: string }> }>,
    ) => Promise<{ sections?: Array<{ name: string; order?: number; text: string }> }>;

    const runAssemble = async (speakEnabled: boolean) => {
      const agent = { session: { id: 's1' } };
      const record = { sessionKey: 'qqbot:group:g', scope: 'group', peerId: 'g', agent };
      let assemble!: AssembleHandler;
      const manager = createSessionManagerHarness({
        ctx: { on: (event: string, callback: AssembleHandler) => { expect(event).toBe('system-prompt/assemble'); assemble = callback; } },
        logger: { info: vi.fn(), warn: vi.fn() },
        config: { cwd: '/tmp', speak: { enabled: speakEnabled } },
        findByAgent: (value: unknown) => (value === agent ? record : undefined),
      });
      manager['services'].prompts.registerScopePromptInjection();
      return assemble({}, { agent }, async () => ({ sections: [] }));
    };

    const enabled = await runAssemble(true);
    const voiceSection = enabled.sections?.find((s) => s.name === 'qqbot:voice-routing');
    expect(voiceSection).toBeDefined();
    expect(voiceSection?.text).toContain('大喊一声');
    expect(voiceSection?.text).toContain('念一下');
    expect(voiceSection?.text).toContain('qqbot_speak');
    expect(voiceSection?.text).toContain('（大声喊）');
    expect(voiceSection?.text).toContain('qqbot_sing');

    const captionSection = enabled.sections?.find((s) => s.name === 'qqbot:media-caption');
    expect(captionSection?.text).toContain('不发媒体也不发语音时正常文字回复');

    const disabled = await runAssemble(false);
    expect(disabled.sections?.find((s) => s.name === 'qqbot:voice-routing')).toBeUndefined();
  });
});
