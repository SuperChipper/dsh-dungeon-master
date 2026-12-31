import { describe, it, expect, vi } from 'vitest';
import { ApprovalChannel, type ApprovalOutcome, type ApprovalRequest, type ApprovalChannelContext } from './approval-channel.ts';
import { buildApprovalKeyboard, buildApprovalText } from './approval-renderer.ts';
import { channelFixture, makeRecord, makeEvent, sessionKey, type SentMessage } from '../../tests/interaction-channel.ts';

function makeRequest(opts?: {
  id?: string;
  toolName?: string;
  callId?: string;
  reason?: string;
  events?: NonNullable<ApprovalRequest['agent']['session']>['events'];
  signal?: AbortSignal;
  /** 模拟拿不到 live session 的审批上下文（跨进程/投影后的 Agent）。 */
  noSession?: boolean;
}): ApprovalRequest {
  return {
    agent: opts?.noSession === true
      ? { id: opts?.id ?? 'sess-qq' }
      : { id: opts?.id ?? 'sess-qq', session: { events: opts?.events ?? [] } },
    toolName: opts?.toolName ?? 'bash',
    ...(opts?.callId !== undefined ? { callId: opts.callId } : {}),
    ...(opts?.reason !== undefined ? { reason: opts.reason } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  };
}

function approval(
  record = makeRecord(sessionKey('c2c', 'peer-qq')),
  isPrivileged?: (id: string | undefined) => boolean,
  sendMarkdown?: Parameters<typeof channelFixture>[1],
) {
  const { manager, sender, sent, logger } = channelFixture({
    findBySessionId: id => id === 'sess-qq' ? record : undefined,
    getSessionRecord: (scope, peer) => sessionKey(scope, peer) === record.sessionKey ? record : undefined,
  }, sendMarkdown);
  const ch = new ApprovalChannel(manager, sender, logger, isPrivileged);
  const on = vi.fn<ApprovalChannelContext['on']>(() => () => true);
  ch.install({ on });
  const [, handler, options] = on.mock.calls.find(([event]) => event === 'approval/request')!;
  return { ch, handler, options, sent, logger, sender };
}

/** 最新一张审批卡片上按钮的 data */
function cardData(sent: SentMessage[], decision: string): string {
  const card = sent.filter((item) => item.opts?.keyboard !== undefined).at(-1)!;
  const buttons = card.opts!.keyboard!.content.rows[0]!.buttons;
  return buttons.map((button) => button.action.data).find((data) => (JSON.parse(data) as { d: string }).d === decision)!;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

describe('buildApprovalKeyboard', () => {
  it('builds two mutually-exclusive buttons with type-tagged data', () => {
    const kb = buildApprovalKeyboard('abc');
    const buttons = kb.content.rows[0]?.buttons ?? [];
    expect(buttons).toHaveLength(2);

    const allow = buttons[0]!;
    expect(allow.group_id).toBe('approval');
    expect(allow.action.type).toBe(1);
    expect(allow.action.click_limit).toBe(1);
    expect(JSON.parse(allow.action.data)).toEqual({ t: 'approval', d: 'allow', n: 'abc' });

    const deny = buttons[1]!;
    expect(deny.group_id).toBe('approval');
    expect(JSON.parse(deny.action.data)).toEqual({ t: 'approval', d: 'deny', n: 'abc' });
  });
});

describe('buildApprovalText', () => {
  it('renders tool name, gated command and reason', () => {
    const req = makeRequest({ toolName: 'bash', reason: '用户要求列出文件' });
    const text = buildApprovalText(req, 'ls -la');
    expect(text).toContain('bash');
    expect(text).toContain('ls -la');
    expect(text).toContain('用户要求列出文件');
  });
});

describe('ApprovalChannel.install', () => {
  it('routes QQ sessions to park and delegates others to next', async () => {
    const { ch, sent, handler } = approval();

    // 非 QQ 会话 → 委托 next
    const delegated = await handler(makeRequest({ id: 'sess-web' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(delegated).toBe('unavailable');
    expect(sent).toHaveLength(0);

    // QQ 会话 → park（发消息 + 挂起）
    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.opts?.keyboard).toBeDefined();

    // 点击 allow → resolve allowed-once
    expect(ch.handleInteraction(makeEvent(cardData(sent, 'allow'), { user: 'peer-qq' }))).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });

  it('recovers the gated command from the session log', async () => {
    const { ch, sent, handler } = approval();

    const events = [{ type: 'tool/call', data: { callId: 'c1', arguments: JSON.stringify({ command: 'ls -la' }) } }];
    const p = handler(makeRequest({ id: 'sess-qq', callId: 'c1', events }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(sent[0]!.text).toContain('ls -la');

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('registers a global waterfall listener without probing the approval service', () => {
    const { handler, options } = approval();
    expect(handler).toBeTypeOf('function');
    expect(options).toEqual({ global: true, prepend: true });
  });

  it('still sends the prompt when the session log is unavailable', async () => {
    const { ch, sent, handler } = approval();

    const p = handler(makeRequest({ id: 'sess-qq', noSession: true }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('bash');

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });
});

describe('ApprovalChannel.handleInteraction', () => {
  it.each([
    { member: 'owner', decision: 'allow', outcome: 'allowed-once' },
    { member: 'admin', decision: 'allow', outcome: 'allowed-once' },
    { member: 'owner', decision: 'deny', outcome: 'rejected' },
  ])('真实群回调只含 group_member_openid：$member 点击 $decision', async ({ member, decision, outcome }) => {
    const rec = makeRecord(sessionKey('group', 'group-1'), 'group');
    const { ch, sent, handler, logger } = approval(rec, (id) => id === 'owner' || id === 'admin');
    const pending = handler(makeRequest(), () => Promise.resolve('unavailable'));
    const event = makeEvent(cardData(sent, decision), { group: 'group-1', member });
    expect(event.user_openid).toBeUndefined();
    expect(ch.handleInteraction(event)).toBe(true);
    await expect(pending).resolves.toBe(outcome);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    { member: 'stranger' },
    {},
    { member: 'stranger', user: 'owner' },
  ])('普通成员、无身份和字段冲突不放行：%j', async (peer) => {
    const rec = makeRecord(sessionKey('group', 'group-1'), 'group');
    const { ch, sent, handler, logger } = approval(rec, (id) => id === 'owner');
    const pending = handler(makeRequest(), () => Promise.resolve('unavailable'));
    const settle = vi.fn();
    void Promise.resolve(pending).then(settle);
    const data = cardData(sent, 'allow');
    expect(ch.handleInteraction(makeEvent(data, { group: 'group-1', ...peer }))).toBe(true);
    await Promise.resolve();
    expect(settle).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining(`sender=${peer.member ?? 'unknown'}`));
    expect(sent.at(-1)?.text).toContain('只有 bot 主人或管理员');
    ch.handleInteraction(makeEvent(data, { group: 'group-1', member: 'owner' }));
    await expect(pending).resolves.toBe('allowed-once');
  });

  it('settles deny as rejected and ignores unknown buttons', async () => {
    const { ch, sent, handler } = approval();

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));

    // 非审批按钮 → false，不消费
    expect(ch.handleInteraction(makeEvent(JSON.stringify({ t: 'question', q: 'x', i: 0 }), { user: 'peer-qq' }))).toBe(false);
    // 拒绝 → rejected
    expect(ch.handleInteraction(makeEvent(cardData(sent, 'deny'), { user: 'peer-qq' }))).toBe(true);
    await expect(p).resolves.toBe('rejected');
  });

  it('stale approval card without pending is acknowledged with a notice', async () => {
    const { ch, sent } = approval();
    expect(ch.handleInteraction(
      makeEvent(JSON.stringify({ t: 'approval', d: 'allow' }), { user: 'peer-qq' }),
    )).toBe(true);
    await sleep(10);
    expect(sent.some((item) => item.text.includes('已失效'))).toBe(true);
  });

  it('旧卡片不能结算当前等待的审批', async () => {
    const { ch, sent, handler } = approval();

    const first = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    const oldCard = cardData(sent, 'allow');
    expect(ch.handleInteraction(makeEvent(cardData(sent, 'deny'), { user: 'peer-qq' }))).toBe(true);
    await expect(first).resolves.toBe('rejected');

    const second = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    const settled = vi.fn();
    void Promise.resolve(second).then(settled);
    expect(ch.handleInteraction(makeEvent(oldCard, { user: 'peer-qq' }))).toBe(true);
    await sleep(10);
    expect(settled).not.toHaveBeenCalled();
    expect(sent.at(-1)?.text).toContain('已过期');

    expect(ch.handleInteraction(makeEvent(cardData(sent, 'allow'), { user: 'peer-qq' }))).toBe(true);
    await expect(second).resolves.toBe('allowed-once');
  });

  it('allows the c2c session user to approve their own operation', async () => {
    const record = makeRecord(sessionKey('c2c', 'peer-qq'), 'c2c', 'peer-qq');
    const { ch, sent, handler } = approval(record, id => id === 'owner');
    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(ch.handleInteraction(makeEvent(cardData(sent, 'allow'), { user: 'peer-qq' }))).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });

  it('ignores clicks from non-privileged senders and keeps the approval pending', async () => {
    const groupKey = sessionKey('group', 'group-1');
    const { ch, sent, handler } = approval(makeRecord(groupKey, 'group'), id => id === 'owner');
    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));

    // 非主人点击：消费事件但不结算，审批仍等待
    expect(ch.handleInteraction(
      makeEvent(cardData(sent, 'allow'), { group: 'group-1', user: 'stranger' }),
    )).toBe(true);

    // 主人点击：正常放行
    expect(ch.handleInteraction(
      makeEvent(cardData(sent, 'allow'), { group: 'group-1', user: 'owner' }),
    )).toBe(true);
    await expect(p).resolves.toBe('allowed-once');
  });
});

describe('ApprovalChannel.cancelPending', () => {
  it('同一会话换卡时取消旧审批，迟到的发送失败不影响新卡', async () => {
    const { ch, handler, sender, sent, logger } = approval();
    let fail!: (err: Error) => void;
    sender.sendMarkdown.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const old = new AbortController();
    const first = handler(makeRequest({ signal: old.signal }), vi.fn());
    const second = handler(makeRequest(), vi.fn());

    fail(new Error('late delivery failure'));
    await expect(first).resolves.toBe('cancelled');
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('late delivery failure'));
    old.abort();
    expect(ch.hasPending(sessionKey('c2c', 'peer-qq'))).toBe(true);
    ch.handleInteraction(makeEvent(cardData(sent, 'allow'), { user: 'peer-qq' }));
    await expect(second).resolves.toBe('allowed-once');
  });

  it('cancels a pending approval on session eviction', async () => {
    const { ch, handler } = approval();

    const p = handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome));

    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });

  it('fails closed as unavailable when sending fails', async () => {
    const { handler } = approval(undefined, undefined, async () => { throw new Error('network down'); });

    await expect(handler(makeRequest({ id: 'sess-qq' }), () => Promise.resolve('unavailable' as ApprovalOutcome)))
      .resolves.toBe('unavailable');
  });

  it('extracts command from dsh snapshotEvents() when agent.session.events is absent', async () => {
    const { ch, sent, handler } = approval();

    const req: ApprovalRequest = {
      agent: {
        id: 'sess-qq',
        session: {
          snapshotEvents: () => [
            { type: 'tool/call', data: { callId: 'call-v4', arguments: JSON.stringify({ command: 'ls -la /tmp' }) } },
          ],
        },
      },
      toolName: 'bash',
      callId: 'call-v4',
    };

    const p = handler(req, () => Promise.resolve('unavailable' as ApprovalOutcome));
    expect(sent.at(-1)?.text).toContain('ls -la /tmp');
    ch.cancelPending(sessionKey('c2c', 'peer-qq'));
    await expect(p).resolves.toBe('cancelled');
  });
});
