import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ImQQBotConfig } from '../config.ts';
import { collectLegacyConfigWarnings, renderBotDoctorReport, runBotDoctor, type BotDoctorManagerLike } from './bot-doctor.ts';
import { doctorCommand } from '../commands/doctor.ts';

function makeManager(overrides: Partial<BotDoctorManagerLike> = {}): BotDoctorManagerLike {
  return {
    size: 2,
    notesStore: {},
    personaStore: {
      list: () => [{ id: 'dragon', name: '肥龙', names: ['肥龙'], prompt: 'p' }],
      defaultPersona: (scope) => ({
        id: 'default',
        name: '默认',
        names: ['大肥鱼'],
        prompt: scope === 'group' ? 'g' : 'd',
      }),
      currentId: () => 'default',
      handoffs: { read: () => ({ schemaVersion: 1, chatKey: 'qqbot:app:group:g1', received: {}, covered: {} }) },
    },
    sessionKey: (scope, peerId) => `qqbot:app:${scope}:${peerId}`,
    sessionIdFor: () => '12345678-aaaa-bbbb-cccc-1234567890ab',
    getEffectiveModel: () => ({ provider: 'opencode-go', model: 'deepseek-v4.1-flash' }),
    getSessionRecord: () => ({ sessionKey: 'qqbot:app:group:g1' } as never),
    getPersonaSwitchState: () => 'idle',
    getContextLockStatus: () => ({ locked: false, reasons: [] }),
    ...overrides,
  };
}

describe('bot-doctor', () => {
  it('健康配置、Webhook 在线与外部 Cordis TTS 插件生成无告警报告', async () => {
    const report = await runBotDoctor({
      manager: makeManager({
        qqbotService: {
          listTtsProviders: () => [{ id: 'voice-extras', priority: 100 }],
        },
      }),
      config: {
        groupTriggerMode: 'desire',
        speak: { mode: 'webhook', endpoint: 'http://127.0.0.1:8765/tts' } as never,
      },
      scope: 'group',
      peerId: 'g1',
      probeUrl: vi.fn(async () => 'reachable'),
      readScheduleCount: () => 1,
      env: {},
    });

    expect(report.warnings).toEqual([]);
    expect(report.triggerMode).toBe('desire');
    expect(report.tts.mode).toBe('webhook');
    expect(report.tts.status).toBe('reachable');
    expect(report.tts.externalProviders).toEqual(['voice-extras(p=100)']);
    const text = renderBotDoctorReport(report);
    expect(text).toContain('未发现异常或配置漂移');
    expect(text).toContain('groupTriggerMode=desire');
    expect(text).toContain('webhook 在线 (http://127.0.0.1:8765/tts)');
    expect(text).toContain('外部插件=voice-extras(p=100)');
  });

  it('识别内嵌 prompt 残留、恢复中状态机、压缩锁与离线 Webhook TTS 告警', async () => {
    const manager = makeManager({
      getPersonaSwitchState: () => 'recovering',
      getContextLockStatus: () => ({ locked: true, reasons: ['pending-question', 'background-job'] }),
      personaStore: {
        list: () => [],
        defaultPersona: () => undefined,
        currentId: () => 'dragon',
        handoffs: {
          read: () => ({
            schemaVersion: 1,
            chatKey: 'k',
            received: {},
            covered: {},
            pending: {
              id: 'p1',
              fromPersona: 'default',
              at: '2026-11-18T00:00:00Z',
              status: 'failed',
              cursor: { sessionId: 's0', event: 1 },
              transcript: 't',
              recent: 'r',
            },
          }),
        },
      },
    });
    const report = await runBotDoctor({
      manager,
      config: {
        groupTriggerMode: 'mention',
        replyDesire: { enabled: true } as never,
        groupPrompt: 'legacy prompt',
        notes: { semantic: { enabled: true, apiKey: '' } } as never,
        speak: { mode: 'webhook', endpoint: 'http://127.0.0.1:8765/tts' } as never,
      },
      scope: 'group',
      peerId: 'g1',
      probeUrl: vi.fn(async () => 'offline'),
      readScheduleCount: () => 0,
      env: {},
    });

    expect(report.warnings.length).toBeGreaterThanOrEqual(6);
    const text = renderBotDoctorReport(report);
    expect(text).toContain('状态机=recovering');
    expect(text).toContain('压缩锁=锁定 (pending-question、background-job)');
    expect(text).toContain('webhook 离线 (http://127.0.0.1:8765/tts)');
  });

  it('检查统一 OpenAI TTS 模式缺失 endpoint/密钥（含 envFiles）及就绪展示', async () => {
    const missingReport = await runBotDoctor({
      manager: makeManager(),
      config: {
        groupTriggerMode: 'desire',
        speak: {
          enabled: true,
          mode: 'openai',
          endpoint: '',
          apiKey: '',
          apiKeyEnv: 'TTS_OPENAI_KEY',
          defaultVoice: '',
          roleVoices: {},
        } as never,
      },
      scope: 'group',
      peerId: 'g1',
      readScheduleCount: () => 0,
      env: {},
    });
    expect(missingReport.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('speak.mode=openai 但未配置 speak.endpoint'),
      expect.stringContaining('TTS_OPENAI_KEY'),
    ]));
    expect(renderBotDoctorReport(missingReport)).toContain('TTS=openai (待补齐配置)');

    const dir = mkdtempSync(join(tmpdir(), 'bot-doctor-tts-'));
    try {
      const envPath = join(dir, '.env.local');
      writeFileSync(envPath, 'TTS_OPENAI_KEY="sk-tts-test"\n', 'utf8');
      const okReport = await runBotDoctor({
        manager: makeManager(),
        config: {
          groupTriggerMode: 'desire',
          speak: {
            enabled: true,
            mode: 'openai',
            endpoint: 'https://api.openai.com/v1',
            apiKeyEnv: 'TTS_OPENAI_KEY',
            roleVoices: { dragon: 'nova' },
          } as never,
        },
        scope: 'group',
        peerId: 'g1',
        readScheduleCount: () => 0,
        env: {},
        envFiles: [envPath],
      });
      expect(okReport.warnings).toEqual([]);
      expect(renderBotDoctorReport(okReport)).toContain('TTS=openai (1 个音色配置)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('检测旧版迁移漂移（browser/bili/sing 残留、旧 speak 私有厂商字段、清空的默认网关）', async () => {
    const report = await runBotDoctor({
      manager: makeManager(),
      config: {
        groupTriggerMode: 'mention',
        browser: { enabled: true, mode: 'local' },
        bili: { enabled: true },
        sing: { enabled: true, baseUrl: 'http://127.0.0.1:8766' },
        speak: {
          enabled: true,
          gsvUrl: 'http://127.0.0.1:8765',
          elevenlabs: { enabled: true, apiKey: 'old' },
          deepseek: { enabled: true, apiKey: 'old' },
        },
        asr: { enabled: true, mode: 'chat', chatBaseUrl: '' },
        modelFailover: { enabled: true, backupProvider: '', backupModel: '' },
        dnd: { enabled: true, combatAgent: { enabled: true, provider: '', model: '' } },
        fanart: { enabled: false, proxy: 'http://127.0.0.1:7890', poolDir: '' },
      } as never,
      scope: 'group',
      peerId: 'g1',
      readScheduleCount: () => 0,
      env: {},
      envFiles: [],
    });

    expect(report.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('browser 字段'),
      expect.stringContaining('bili 字段'),
      expect.stringContaining('已迁出的 sing 字段'),
      expect.stringContaining('elevenlabs / deepseek / gsvUrl'),
      expect.stringContaining('asr 已启用（chat 模式）'),
      expect.stringContaining('modelFailover 已启用'),
      expect.stringContaining('dnd.combatAgent 已启用'),
      expect.stringContaining('fanart.enabled'),
    ]));

    // 启动日志共用同一检测函数，确保公共包告警不包含本地私有插件名
    const startupWarnings = collectLegacyConfigWarnings({
      sing: { enabled: true },
      speak: { elevenlabs: { enabled: true }, gsvUrl: 'http://127.0.0.1:8765' },
    } as never);
    expect(startupWarnings).toHaveLength(2);
    expect(startupWarnings.join('\n')).toContain('ctx.qqbot');
    expect(startupWarnings.join('\n')).not.toContain('dsh-qqbot-voice-extras');
  });

  it('检测 idleCompactMinutes 不小于 sessionIdleTimeout 的配置冲突', async () => {
    const report = await runBotDoctor({
      manager: makeManager(),
      config: {
        groupTriggerMode: 'mention',
        idleCompactMinutes: 30,
        sessionIdleTimeout: 30 * 60_000,
      },
      scope: 'group',
      peerId: 'g1',
      readScheduleCount: () => 0,
      env: {},
      envFiles: [],
    });
    expect(report.warnings).toEqual(expect.arrayContaining([
      expect.stringContaining('idleCompactMinutes (30 分钟) 不小于 sessionIdleTimeout (30 分钟)'),
    ]));
  });

  it('/bot-doctor 仅允许 owner / admin 执行', () => {
    const cmd = doctorCommand({
      manager: makeManager() as never,
      config: { ownerOpenid: 'owner', adminOpenids: ['admin'] } as unknown as ImQQBotConfig,
    });
    expect(cmd.authorized?.({ message: { senderId: 'stranger' } } as never)).toMatch(/只有/);
    expect(cmd.authorized?.({ message: { senderId: 'admin' } } as never)).toBe(true);
    expect(cmd.authorized?.({ message: { senderId: 'owner' } } as never)).toBe(true);
  });
});
