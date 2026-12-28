import { describe, it, expect, vi } from 'vitest';
import { QUOTE_MISSING_NOTE } from '../features/chat-record.ts';
import type { ResolvedQuote } from '@tencent-connect/qqbot-nodejs';
import { buildAgentBody, buildQuotePart, buildQuotesPart, buildUserMessage, renderMediaLine, sanitizeNotesQuery } from './inbound.ts';
import { resolveMediaRef } from '../media/media-ref-store.ts';
import { extractExactTerms, EXACT_STRONG_SCORE } from '../features/exact-match.ts';
import { mergeWithSenders, quoteSenderFill } from '../gateway/middleware-setup.ts';
import type { MiddlewareContext } from '@tencent-connect/qqbot-nodejs';
import { makeSenderLabeler } from '../features/message-format.ts';
import { SELF_SENDER_ID, SelfSentIndex } from './self-sent.ts';

const ALIASES: Record<string, string> = { u1: 'U1', u2: 'U2', u3: 'U3' };
const label = makeSenderLabeler((id) => ALIASES[id] ?? 'U9');
const group = { tag: label('u1', '甲'), isGroup: true, wasMentioned: true, senderTagged: false, time: '21:05' };

describe('buildUserMessage', () => {
  it('群聊：[Current message] 起头，下一行是 [昵称 #别名] 和 (@you)', () => {
    expect(buildUserMessage('你好', '', group)).toBe('[Current message] 21:05\n[甲 #U1] 你好 (@you)');
  });

  it('群聊没被 @（随机冒泡）时不带 (@you)，没有时间就不写', () => {
    expect(buildUserMessage('你好', '', { ...group, wasMentioned: false, time: '' })).toBe('[Current message]\n[甲 #U1] 你好');
  });

  it('多人合并的内容已按行带标签，不再整体加', () => {
    const content = '[甲 #U1] 一 (@you)\n[乙 #U2] 二';
    expect(buildUserMessage(content, '', { ...group, senderTagged: true })).toBe(`[Current message] 21:05\n${content}`);
  });

  it('引用块带被引用人的别名，在 [Current message] 之前，只出现一次 [Current message]', () => {
    const quote = buildQuotePart({ refKey: 'r', source: 'store', text: '原话', entry: { messageId: 'm', senderId: 'u2', senderName: '乙', content: '原话', timestamp: '' } }, label);
    const body = buildUserMessage('说得对', quote, group);
    expect(body).toBe('[Quoted message from [乙 #U2]]\n原话\n[Quoted message ends]\n[Current message] 21:05\n[甲 #U1] 说得对 (@you)');
    expect(body.match(/\[Current message\]/g)).toHaveLength(1);
  });

  it('仅 @ + 上下文：上下文放在引用块外面；没原文时说看不到，ref 索引里有就用索引的', () => {
    const text = '=== 消息 1 ===\n[消息类型] 引用消息\n\n=== 消息 2 ===\n[消息内容] 我写的是十条\n';
    const missing = buildQuotePart({ refKey: 'r', source: 'msg_elements', text }, label);
    expect(missing).toBe(`[Platform context begins]\n1. 我写的是十条\n[Platform context ends]\n[Quoted message from 未知发送者]\n${QUOTE_MISSING_NOTE}\n[Quoted message ends]\n`);
    const known = buildQuotePart({ refKey: 'r', source: 'msg_elements', text, entry: { messageId: 'm', senderId: 'u2', senderName: '乙', content: '原话', timestamp: '' } }, label);
    expect(known).toContain('[Quoted message from [乙 #U2]]\n原话\n[Quoted message ends]');
  });

  it('引用内容或 entry.content 里残留的 QQ CDN 图片长 URL 自动折叠为 qqref，普通链接保留', () => {
    const qqUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=QUOTED&rkey=secret_key';
    const normalUrl = 'https://example.com/docs';
    const fromText = buildQuotePart(
      { refKey: 'r1', source: 'store', text: `看这张 ${qqUrl} 和 ${normalUrl}`, entry: { messageId: 'm1', senderId: 'u2', senderName: '乙', content: `看这张 ${qqUrl}`, timestamp: '' } },
      label,
    );
    expect(fromText).not.toContain('multimedia.nt.qq.com.cn');
    expect(fromText).toContain(normalUrl);
    const matched = /qqref:[0-9a-f]{10}/.exec(fromText);
    expect(matched).not.toBeNull();
    expect(resolveMediaRef(matched![0])?.url).toBe(qqUrl);

    const fromEntryFallback = buildQuotePart(
      {
        refKey: 'r2',
        source: 'msg_elements',
        text: '=== 消息 1 ===\n[消息类型] 引用消息\n',
        entry: { messageId: 'm2', senderId: 'u2', senderName: '乙', content: `原图 ${qqUrl}`, timestamp: '' },
      },
      label,
    );
    expect(fromEntryFallback).not.toContain('multimedia.nt.qq.com.cn');
    expect(fromEntryFallback).toMatch(/qqref:[0-9a-f]{10}/);
  });

  it('私聊不加发送者标签，只在有引用时分隔', () => {
    const c2c = { ...group, tag: '', isGroup: false };
    expect(buildUserMessage('你好', '', c2c)).toBe('你好');
    expect(buildUserMessage('你好', buildQuotePart({ refKey: 'r', source: 'msg_elements', text: '上一句' }, () => '对方'), c2c))
      .toBe('[Quoted message from 未知发送者]\n上一句\n[Quoted message ends]\n[Current message]\n你好');
  });
});

describe('buildAgentBody', () => {
  const now = new Date(2026, 9, 29, 21, 30).getTime();
  const history = [
    { messageId: 'm1', senderId: 'u2', senderName: '乙', content: '昨天的', timestamp: new Date(2026, 9, 28, 22, 0).getTime() },
    { messageId: 'm2', senderId: 'u3', content: '没昵称', timestamp: new Date(2026, 9, 29, 21, 1).getTime() },
  ];

  it('历史行带时间和 [昵称 #别名]，不出现 openid；[Current message] 由当前消息自己给出，不重复', () => {
    const base = buildUserMessage('在吗', '', group);
    const body = buildAgentBody(base, history, true, true, label, [], now);
    expect(body).toContain('10-28 22:00 [乙 #U2] 昨天的');
    expect(body).toContain('21:01 [#U3] 没昵称');
    expect(body).not.toMatch(/\(u\d\)/);
    expect(body.match(/^\[Current message\]/gm)).toHaveLength(1);
    expect(body.endsWith('[Current message] 21:05\n[甲 #U1] 在吗 (@you)')).toBe(true);
  });

  it('bot 历史发言标为 [你自己]，不给 __self__ 分配群内别名', () => {
    const spyLabel = vi.fn(label);
    const withBot = [
      history[0]!,
      { messageId: 'b1', senderId: SELF_SENDER_ID, senderName: '大肥鱼', role: 'assistant' as const, content: '昨天回过你了', timestamp: new Date(2026, 9, 29, 21, 0).getTime() },
      history[1]!,
    ];
    const base = buildUserMessage('在吗', '', group);
    const body = buildAgentBody(base, withBot, true, true, spyLabel, [], now);
    expect(body).toContain('21:00 [你自己] 昨天回过你了');
    expect(spyLabel).toHaveBeenCalledTimes(2);
    expect(spyLabel).not.toHaveBeenCalledWith(SELF_SENDER_ID, expect.anything());
  });
});

describe('quoteSenderFill', () => {
  it('msg_elements 解析出的引用补回 store 里的发送者，原文不变', async () => {
    const entry = { messageId: 'm', senderId: 'u2', senderName: '乙', content: '截断的原话', timestamp: '' };
    const ctx = { state: { quote: { refKey: 'r', source: 'msg_elements', text: '完整原话' } as ResolvedQuote } };
    await quoteSenderFill({ get: () => entry, set: () => {} })(ctx as never, async () => {});
    expect(ctx.state.quote.entry).toEqual(entry);
    expect(ctx.state.quote.text).toBe('完整原话');
  });

  it('引用 bot 自己发的话：按 ref_idx 认回来，标「你自己」', async () => {
    const selfSent = new SelfSentIndex();
    selfSent.record('REFIDX_bot', '💭 给我也批发一把');
    const ctx = { state: { quote: { refKey: 'REFIDX_bot', source: 'msg_elements', text: '💭 给我也批发一把' } as ResolvedQuote } };
    await quoteSenderFill({ get: () => undefined, set: () => {} }, selfSent)(ctx as never, async () => {});
    expect(ctx.state.quote.entry?.senderId).toBe(SELF_SENDER_ID);
    expect(buildQuotePart(ctx.state.quote, makeSenderLabeler(() => undefined)))
      .toBe('[Quoted message from 你自己]\n💭 给我也批发一把\n[Quoted message ends]\n');
  });

  it('store 里没有时保持原样', async () => {
    const quote = { refKey: 'r', source: 'msg_elements', text: 'x' } as ResolvedQuote;
    const ctx = { state: { quote } };
    await quoteSenderFill({ get: () => undefined, set: () => {} })(ctx as never, async () => {});
    expect(ctx.state.quote).toBe(quote);
  });
});

describe('sanitizeNotesQuery', () => {
  it('剥除转发图片本地路径、原始附件标签、表情框与合并发送者标签，不触发假阳性强命中', () => {
    const noisy = [
      '[甲 #U3] 哈哈哈笑死 【表情: 狗头】 (@you)',
      '[聊天记录，共 2 条]',
      '1. 路人：看这张图 <attachmentType="image/png",name="a.png">',
      '   [附件1] [图片#1: C:/Users/alice/Desktop/dsh-qqbot/media/9f0a.png] 尺寸:240x240',
      '[图片]',
    ].join('\n');
    const cleaned = sanitizeNotesQuery(noisy);
    expect(cleaned).toBe('哈哈哈笑死\n1. 路人：看这张图');
    const { terms } = extractExactTerms(cleaned);
    const strong = terms.filter((t) => t.weight >= EXACT_STRONG_SCORE);
    expect(strong).toEqual([]);
  });

  it('保留用户正文主动写的 #U3、语音转写正文，以及粘贴路径的末尾文件名（去掉本机目录前缀）', () => {
    const raw = [
      '[Voice message (4s)] 记一下 #U3 的外号',
      '顺便看下 c:\\Users\\alice\\.gemini\\antigravity\\brain\\00df\\dnd_live_test_checklist.md',
    ].join('\n');
    const cleaned = sanitizeNotesQuery(raw);
    expect(cleaned).toContain('记一下 #U3 的外号');
    expect(cleaned).toContain('dnd_live_test_checklist.md');
    expect(cleaned).not.toContain('alice');
    expect(cleaned).not.toContain('Users');
    expect(cleaned).not.toContain('Voice message');
  });

  it('纯图片/表情占位与 qqref 短引用清洗后为空串，不拿无意义占位去搜笔记', () => {
    expect(sanitizeNotesQuery('[图片] 【表情: 捂脸】 [表情包] qqref:0123abcd89')).toBe('');
  });
});

describe('renderMediaLine', () => {
  it('已下载图片输出本地路径；未下载图片映射为 qqref 短引用而不是原 URL', () => {
    expect(renderMediaLine('image', 'a.png', 'C:/media/a.png', 'https://q/a.png', undefined)).toBe('Image: C:/media/a.png');

    const longUrl = 'https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=XYZ&rkey=r_secret';
    const line = renderMediaLine('image', 'pic.png', undefined, longUrl, undefined);
    expect(line).toMatch(/^Image: qqref:[0-9a-f]{10} \(pic\.png, 未下载\)$/);
    expect(line).not.toContain('multimedia.nt.qq.com.cn');
    const ref = /^Image: (qqref:[0-9a-f]{10})/.exec(line)![1]!;
    expect(resolveMediaRef(ref)?.url).toBe(longUrl);
  });
});

describe('mergeWithSenders 与多引用组装', () => {
  function mkCtx(
    id: string,
    senderId: string,
    senderName: string,
    content: string,
    extra?: {
      timestamp?: string;
      attachments?: Array<{ content_type: string; filename?: string; url?: string; size?: number }>;
      mention?: { wasMentioned?: boolean; implicit?: boolean };
      quote?: ResolvedQuote;
      mentions?: Array<{ id: string; is_you?: boolean }>;
      replyDesire?: { mode?: string };
    },
  ): MiddlewareContext {
    return {
      message: {
        messageId: id,
        senderId,
        senderName,
        content,
        timestamp: extra?.timestamp ?? `2026-11-28T12:0${id.slice(-1)}:00Z`,
        replyTarget: { scope: 'group', targetId: 'g1', msgId: id },
        ...(extra?.attachments ? { attachments: extra.attachments } : {}),
        ...(extra?.mentions ? { mentions: extra.mentions } : {}),
      },
      replyTarget: { scope: 'group', targetId: 'g1', msgId: id },
      state: {
        ...(extra?.mention ? { mention: extra.mention } : {}),
        ...(extra?.quote ? { quote: extra.quote } : {}),
        ...(extra?.replyDesire ? { replyDesire: extra.replyDesire } : {}),
      },
    } as unknown as MiddlewareContext;
  }

  it('纯图消息 + 另一人文字消息：以最新一条为 survivor、不串发送者、不丢图片且记录全部 mergedMessageIds', () => {
    const imgAtt = { content_type: 'image/jpeg', filename: 'a.jpg', url: 'https://img/a.jpg', size: 120 };
    const m1 = mkCtx('m1', 'u1', '甲', '', { attachments: [imgAtt], mention: { implicit: true }, replyDesire: { mode: 'sticker' } });
    const m2 = mkCtx('m2', 'u2', '乙', '猫猫雷霆思考中', { mention: { wasMentioned: true } });

    const merged = mergeWithSenders([m1, m2], label);
    expect(merged).toBe(m2);
    expect(merged.message.messageId).toBe('m2');
    expect(merged.replyTarget.msgId).toBe('m2');
    expect(merged.message.content).toBe('[甲 #U1] [图片]\n[乙 #U2] 猫猫雷霆思考中 (@you)');
    expect(merged.state.senderTagged).toBe(true);
    expect(merged.state.mergedSenders).toEqual(['u1', 'u2']);
    expect(merged.state.mergedMessageIds).toEqual(['m1', 'm2']);
    expect((merged.message as { attachments?: unknown[] }).attachments).toEqual([imgAtt]);
    expect(merged.state.mention).toMatchObject({ wasMentioned: true, implicit: true, shouldAnswer: true });
    // 含显式 @ / 混合文字时清除单条 sticker 风格提示，防止误导回复方式
    expect(merged.state.replyDesire).toBeUndefined();
  });

  it('多人排队的同名语音按附件顺序编号，保留每条语音的说话人', () => {
    const voice = { content_type: 'voice', filename: 'voice.amr' };
    const m1 = mkCtx('m1', 'u1', '甲', '', { attachments: [voice, voice] });
    const m2 = mkCtx('m2', 'u2', '乙', '我也试试', { attachments: [{ ...voice, content_type: 'audio/silk' }] });
    const merged = mergeWithSenders([m1, m2], label);
    expect(merged.message.content).toBe('[甲 #U1] [语音#1] [语音#2]\n[乙 #U2] 我也试试 [语音#3]');
    expect(merged.message.attachments).toHaveLength(3);
    expect(sanitizeNotesQuery(merged.message.content)).toBe('我也试试');
  });

  it('同人先文字后纯图：不丢后一条纯图附件，且保留前面消息的 @bot 标记与最新 msgId', () => {
    const imgAtt = { content_type: 'image/png', filename: 'b.png', url: 'https://img/b.png', size: 99 };
    const m1 = mkCtx('m1', 'u1', '甲', '帮我看下这张图', { mention: { wasMentioned: true }, mentions: [{ id: 'bot', is_you: true }] });
    const m2 = mkCtx('m2', 'u1', '甲', '', { attachments: [imgAtt], mention: { implicit: true } });

    const merged = mergeWithSenders([m1, m2], label);
    expect(merged).toBe(m2);
    expect(merged.message.content).toBe('帮我看下这张图');
    expect(merged.state.senderTagged).toBeUndefined();
    expect((merged.message as { attachments?: unknown[] }).attachments).toEqual([imgAtt]);
    expect((merged.message as { mentions?: unknown[] }).mentions).toEqual([{ id: 'bot', is_you: true }]);
    expect(merged.state.mention).toMatchObject({ wasMentioned: true, implicit: true });
  });

  it('排队批里非首条带引用、或多条带不同引用时均完整保留，同 refKey 自动去重', () => {
    const q1: ResolvedQuote = { refKey: 'r1', source: 'store', text: '旧方案', entry: { messageId: 'x1', senderId: 'u3', senderName: '丙', content: '旧方案', timestamp: '' } };
    const q2: ResolvedQuote = { refKey: 'r2', source: 'store', text: '新方案', entry: { messageId: 'x2', senderId: SELF_SENDER_ID, content: '新方案', timestamp: '' } };

    // 只有第 2 条带引用
    const singleQuote = mergeWithSenders([
      mkCtx('m1', 'u1', '甲', '先问一句'),
      mkCtx('m2', 'u2', '乙', '顺便加到白名单', { quote: q2 }),
    ], label);
    expect(singleQuote.state.quote).toBe(q2);
    expect(singleQuote.state.mergedQuotes).toBeUndefined();

    // 两条分别引用不同消息
    const multiQuote = mergeWithSenders([
      mkCtx('m1', 'u1', '甲', '改这个', { quote: q1 }),
      mkCtx('m2', 'u2', '乙', '加这个', { quote: q2 }),
      mkCtx('m3', 'u3', '丙', '同上', { quote: { refKey: 'r1', source: 'msg_elements', text: '旧方案' } }),
    ], label);
    expect(multiQuote.state.mergedQuotes).toHaveLength(2);
    const rendered = buildQuotesPart(multiQuote.state as never, label, true);
    expect(rendered).toContain('（[甲 #U1] 引用）\n[Quoted message from [丙 #U3]]\n旧方案\n[Quoted message ends]');
    expect(rendered).toContain('（[乙 #U2] 引用）\n[Quoted message from 你自己]\n新方案\n[Quoted message ends]');
  });
});
