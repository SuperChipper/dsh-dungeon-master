import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ImQQBotConfig } from '../config.ts';
import {
  collectLegacyConfigWarnings,
  renderBotDoctorReport,
  runBotDoctor,
  runBotDoctorFixSchedules,
  type BotDoctorManagerLike,
} from './bot-doctor.ts';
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

  it('兼容 v2 target.sessionId 与 rrule 修复 scheduleCount=0，并集成全局定时任务审计摘要与告警', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bot-doctor-sched-'));
    try {
      mkdirSync(join(dir, 'storages'), { recursive: true });
      writeFileSync(join(dir, 'storages', 'schedule.json'), JSON.stringify({
        tables: {
          tasks: {
            t1: {
              target: { kind: 'session', sessionId: '12345678-aaaa-bbbb-cccc-1234567890ab' },
              record: {
                id: 't1',
                kind: 'rrule',
                title: '当前群早报',
                prompt: '发早报',
                rrule: 'DTSTART;TZID=Asia/Shanghai:20261204T080000\nRRULE:FREQ=DAILY',
              },
            },
            t2: {
              target: { kind: 'session', sessionId: 'sess-old-dragon' },
              record: {
                id: 't2',
                kind: 'rrule',
                title: '旧人设提醒',
                prompt: '提醒',
                rrule: 'DTSTART;TZID=Asia/Shanghai:20261204T090000\nRRULE:FREQ=DAILY',
              },
            },
            t3: {
              target: { kind: 'session', sessionId: 'sess-corrupt' },
              record: {
                id: 't3',
                kind: 'rrule',
                title: '损坏任务',
                prompt: '视频学习',
                rrule: 'DTSTART;TZID=Asia/Shanghai:20261204T100000\nRRULE:FREQ=DAILY',
              },
            },
          },
        },
      }), 'utf8');

      const manager = makeManager({
        listPeerScheduleBindings: () => [
          {
            scope: 'group',
            peerId: 'g1',
            activeSessionId: '12345678-aaaa-bbbb-cccc-1234567890ab',
            activePersonaId: 'default',
            otherPersonaSessions: [{ personaId: 'dragon', sessionId: 'sess-old-dragon' }],
          },
        ],
        probeSessionHealth: async (sid) => (sid === 'sess-corrupt' ? 'corrupt' : 'ok'),
      });

      const report = await runBotDoctor({
        manager,
        config: { groupTriggerMode: 'desire' },
        scope: 'group',
        peerId: 'g1',
        dshHome: dir,
        env: {},
        envFiles: [],
      });

      expect(report.scheduleCount).toBe(1);
      expect(report.scheduleAudit?.counts).toEqual({
        mounted: 1,
        stale_persona: 1,
        orphan_unbound: 0,
        corrupt_session: 1,
        duplicate: 0,
        non_session: 0,
      });

      const text = renderBotDoctorReport(report);
      expect(text).toContain('本会话定时任务=1');
      expect(text).toContain('定时自检: 全局活跃=3 · 正常挂载=1 · 旧人设待改绑=1 · 损坏/缺失=1');
      expect(text).toContain('/bot-doctor fix-schedules');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runBotDoctorFixSchedules 与 /bot-doctor fix-schedules 安全改绑旧人设并保留孤儿/损坏任务', async () => {
    const edit = vi.fn(async (req: { id: string; patch: { target: { sessionId: string } } }) => ({
      id: req.id,
      target: req.patch.target,
    }));
    const manager = makeManager({
      getScheduleServiceForAudit: () => ({
        edit: edit as never,
        catalog: async () => [
          {
            id: 't-stale-ok',
            kind: 'rrule',
            title: '旧人设早报',
            prompt: 'p',
            rrule: 'DTSTART;TZID=Asia/Shanghai:20261204T080000\nRRULE:FREQ=DAILY',
            target: { kind: 'session', sessionId: 'sess-old-g1' },
          },
          {
            id: 't-stale-skip',
            kind: 'rrule',
            title: '新会话未落盘',
            prompt: 'p2',
            rrule: 'DTSTART;TZID=Asia/Shanghai:20261204T090000\nRRULE:FREQ=DAILY',
            target: { kind: 'session', sessionId: 'sess-old-c2c' },
          },
          {
            id: 't-orphan',
            kind: 'rrule',
            title: '未绑定孤儿',
            prompt: 'p3',
            rrule: 'DTSTART;TZID=Asia/Shanghai:20261204T100000\nRRULE:FREQ=DAILY',
            target: { kind: 'session', sessionId: 'sess-unbound' },
          },
          {
            id: 't-corrupt',
            kind: 'rrule',
            title: '损坏会话任务',
            prompt: 'p4',
            rrule: 'DTSTART;TZID=Asia/Shanghai:20261204T110000\nRRULE:FREQ=DAILY',
            target: { kind: 'session', sessionId: 'sess-broken' },
          },
        ],
      }),
      listPeerScheduleBindings: () => [
        {
          scope: 'group',
          peerId: 'g1',
          activeSessionId: 'sess-active-g1',
          activePersonaId: 'default',
          otherPersonaSessions: [{ personaId: 'dragon', sessionId: 'sess-old-g1' }],
        },
        {
          scope: 'c2c',
          peerId: 'u1',
          activeSessionId: 'sess-missing-c2c',
          activePersonaId: 'hakimi',
          otherPersonaSessions: [{ personaId: 'default', sessionId: 'sess-old-c2c' }],
        },
      ],
      probeSessionHealth: async (sid) => {
        if (sid === 'sess-missing-c2c') return 'missing';
        if (sid === 'sess-broken') return 'corrupt';
        return 'ok';
      },
    });

    const dryRes = await runBotDoctorFixSchedules({ manager, dryRun: true });
    expect(edit).not.toHaveBeenCalled();
    expect(dryRes.wouldRetarget).toHaveLength(1);
    expect(dryRes.skipped).toHaveLength(1);

    const fixRes = await runBotDoctorFixSchedules({ manager });
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledWith({
      id: 't-stale-ok',
      action: 'update',
      patch: { target: { kind: 'session', sessionId: 'sess-active-g1' } },
    });
    expect(fixRes.retargeted).toHaveLength(1);
    expect(fixRes.skipped).toHaveLength(1);

    // 验证命令路由：/bot-doctor fix-schedules 与 dry 与非法参数
    const cmd = doctorCommand({
      manager: manager as never,
      config: { ownerOpenid: 'owner' } as unknown as ImQQBotConfig,
    });
    const outDry = await cmd.handler({
      message: { senderId: 'owner', groupId: 'g1', chatType: 'group' },
      command: { raw: 'fix-schedules dry' },
    } as never);
    expect(typeof outDry === 'string' ? outDry : '').toContain('试跑预计改绑 1 条');

    const outRun = await cmd.handler({
      message: { senderId: 'owner', groupId: 'g1', chatType: 'group' },
      command: { raw: 'fix-schedules' },
    } as never);
    const outText = typeof outRun === 'string' ? outRun : '';
    expect(outText).toContain('已安全改绑 1 条旧人设任务');
    expect(outText).toContain('taskId=t-orphan');
    expect(outText).toContain('sessionId=sess-unbound');
    expect(outText).toContain('taskId=t-corrupt');
    expect(outText).toContain('sessionId=sess-broken');
    expect(outText).toContain('未自动删除');

    const outBad = await cmd.handler({
      message: { senderId: 'owner', groupId: 'g1', chatType: 'group' },
      command: { raw: 'unknown-sub' },
    } as never);
    expect(outBad).toBe('用法：/bot-doctor [fix-schedules [dry]]');
  });
});
