import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { createSessionManagerHarness } from '../../tests/session-manager-harness.ts';
import { ConfigSchema } from '../config.ts';
import { createToolGuard, hasFullToolAccess, type ToolGuardSession } from '../shared/tool-guard.ts';
import { registerSendFileTool, resetRecentSends } from './send-file-tool.ts';

interface SendTool {
  execute(args: { file_path: string; target?: string }, exec: { agent: object; signal: AbortSignal }): Promise<unknown>;
}

function setup(allowPrivate = true) {
  const root = mkdtempSync(join(tmpdir(), 'qqbot-owner-path-'));
  onTestFinished(() => {
    resetRecentSends();
    rmSync(root, { recursive: true, force: true });
  });
  const cwd = join(root, 'workspace');
  const project = join(root, 'project');
  mkdirSync(cwd);
  mkdirSync(project);
  const report = join(project, 'report.txt');
  writeFileSync(report, 'fixture');
  const config = ConfigSchema({
    cwd, ownerOpenid: 'owner',
    toolAccess: { enabled: true, fullAccessGroups: ['trusted'], fullAccessUsers: ['admin'],
      ...(allowPrivate ? { ownerPrivateFiles: true } : {}) },
    fileAccess: { sensitivePaths: [join(project, 'keys')] },
    sendFile: { restrictPaths: true, extraRoots: [] },
  } as never);
  const isFullAccess = (s: ToolGuardSession) => hasFullToolAccess(s, config);
  const sessions = new Map();
  const manager = createSessionManagerHarness({ config, sessions, toolAccess: { isFullAccess } });
  const chat = (scope: 'c2c' | 'group', peerId: string) => {
    const agent = {};
    sessions.set(scope + ':' + peerId, { scope, peerId, agent, replyTarget: { scope, targetId: peerId } });
    return agent;
  };
  const owner = chat('c2c', 'owner');
  const tools: SendTool[] = [];
  const ctx = { get: () => ({ register: (tool: SendTool) => tools.push(tool) }) } as unknown as Context;
  const sent = vi.fn(async () => ({ upload: { file_uuid: 'mock' } }));
  registerSendFileTool(ctx, { sendFile: sent, sendImage: sent, sendVoice: sent, sendVideo: sent }, manager, config,
    { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() });
  const send = (agent: object, file_path: string, target?: string) =>
    tools[0]!.execute({ file_path, target }, { agent, signal: new AbortController().signal });
  return { config, isFullAccess, cwd, project, report, owner, chat, send, sent };
}

describe('qqbot_send_file 主人私聊的额外项目路径', () => {
  it('未显式授权时主人私聊也要遵守发送目录限制', async () => {
    const { send, owner, report, sent } = setup(false);
    await expect(send(owner, report)).rejects.toThrow(/不在允许的目录/);
    expect(sent).not.toHaveBeenCalled();
  });

  it.each([undefined, 'c2c:owner'])('只允许发给原主人本人，target=%s', async (target) => {
    const { send, owner, report, sent } = setup();
    await expect(send(owner, '../project/report.txt', target)).resolves.toMatchObject({ target: 'c2c:owner' });
    expect(sent).toHaveBeenCalledExactlyOnceWith({ scope: 'c2c', targetId: 'owner' },
      { localPath: report }, { fileName: 'report.txt' }, expect.any(AbortSignal));
  });

  it('显式指定他人或群、普通私聊、白名单和无绑定调用均不能借用额外目录', async () => {
    const { send, owner, report, chat, sent } = setup();
    for (const target of ['c2c:other', 'group:owner', 'group:trusted']) {
      await expect(send(owner, report, target)).rejects.toThrow(/不在允许的目录/);
    }
    for (const agent of [chat('group', 'owner'), chat('group', 'ordinary'), chat('group', 'trusted'),
      chat('c2c', 'ordinary'), chat('c2c', 'admin')]) {
      await expect(send(agent, report)).rejects.toThrow(/不在允许的目录/);
      await expect(send(agent, report, 'c2c:owner')).rejects.toThrow(/不在允许的目录|仅可发回当前会话/);
    }
    await expect(send({}, report, 'c2c:owner')).rejects.toThrow(/不在允许的目录/);
    expect(sent).not.toHaveBeenCalled();
  });

  it('受限会话即使使用合法文件也不能投递到别的会话', async () => {
    const { send, cwd, chat, sent } = setup();
    const path = join(cwd, 'ok.txt');
    writeFileSync(path, 'fixture');
    await expect(send(chat('group', 'ordinary'), path, 'c2c:owner')).rejects.toThrow(/仅可发回当前会话/);
    expect(sent).not.toHaveBeenCalled();
  });

  it('私聊发送不能越过已配置的敏感目录', async () => {
    const { send, owner, project, sent } = setup();
    const path = join(project, 'keys', 'backup.txt');
    mkdirSync(dirname(path));
    writeFileSync(path, 'fixture');
    await expect(send(owner, path)).rejects.toThrow(/敏感目录/);
    expect(sent).not.toHaveBeenCalled();
  });

  it('凭据与目录链接在工具拦截和发送端均被拒绝，包括正常允许的工作区', async () => {
    const { config, isFullAccess, cwd, project, owner, send, sent } = setup();
    const guard = createToolGuard({ config, isFullAccess, cwd, roots: [cwd],
      findSession: agent => agent === owner ? { scope: 'c2c', peerId: 'owner' } : undefined });
    const blocked = [join(cwd, '.credentials.yaml'), join(project, '.env'), join(project, '.ssh', 'config'),
      join(project, 'sops', 'data.yaml')];
    for (const path of blocked) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, 'fixture');
    }
    symlinkSync(join(project, '.ssh'), join(cwd, 'linked'), 'junction');
    blocked.push(join(cwd, 'linked', 'config'));
    for (const file_path of blocked) {
      expect(guard({ name: 'read', arguments: { file_path }, agent: owner })).toMatch(/凭据/);
      await expect(send(owner, file_path)).rejects.toThrow(/凭据/);
    }
    expect(sent).not.toHaveBeenCalled();
  });
});
