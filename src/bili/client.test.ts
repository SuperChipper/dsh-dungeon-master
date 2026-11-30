import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BiliClient,
  cookieFromLoginUrl,
  mixinKey,
  signWbi,
} from './client.ts';
import { isBiliVideoInput, parseBiliVideoInput } from './url.ts';
import { registerBiliAuthTool } from './tools.ts';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'bili-client-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('parseBiliVideoInput', () => {
  it('识别 BVID、完整 B 站视频链接（含分P）、av 号与 b23 短链', () => {
    expect(parseBiliVideoInput('BV1qbn16kEFh')).toEqual({ kind: 'bvid', bvid: 'BV1qbn16kEFh' });
    expect(parseBiliVideoInput('https://www.bilibili.com/video/BV1qbn16kEFh/?p=3&spm_id_from=1')).toEqual({
      kind: 'bvid', bvid: 'BV1qbn16kEFh', page: 3,
    });
    expect(parseBiliVideoInput('m.bilibili.com/video/BV1qbn16kEFh?p=2')).toEqual({
      kind: 'bvid', bvid: 'BV1qbn16kEFh', page: 2,
    });
    expect(parseBiliVideoInput('https://www.bilibili.com/video/av170001?p=4')).toEqual({
      kind: 'aid', aid: 170001, page: 4,
    });
    expect(parseBiliVideoInput('https://b23.tv/abc1234')).toEqual({
      kind: 'short', url: 'https://b23.tv/abc1234',
    });
    expect(parseBiliVideoInput('b23.tv/abc1234')).toEqual({
      kind: 'short', url: 'https://b23.tv/abc1234',
    });
  });

  it('绝不把含 BV 号的本地路径、相对路径或无关 URL 误判为 B 站输入', () => {
    for (const nonBili of [
      '',
      'C:\\Users\\demo\\media\\video\\BV1qbn16kEFh-p1.mp4',
      '/tmp/media/video/BV1qbn16kEFh-p1.mp4',
      './BV1qbn16kEFh.mp4',
      '../BV1qbn16kEFh.mp4',
      '~/BV1qbn16kEFh.mp4',
      'media\\BV1qbn16kEFh.mp4',
      'https://evil.example.com/video/BV1qbn16kEFh',
      'https://b23.tv/',
      'file:///C:/BV1qbn16kEFh.mp4',
      'https://www.bilibili.com/opus/123456',
    ]) {
      expect(isBiliVideoInput(nonBili), nonBili).toBe(false);
    }
  });
});

describe('WBI signing', () => {
  it('mixinKey 固定取 32 位，签名包含 wts/w_rid', () => {
    const mixin = mixinKey('7cd084941338484aae1ad9425b84077c', '4932caff0ff746eab6f01bf08b70ac45');
    expect(mixin).toHaveLength(32);
    const query = signWbi({ bvid: 'BV1qbn16kEFh', cid: 42 }, mixin, 1792947000);
    expect(query).toContain('wts=1792947000');
    expect(query).toMatch(/w_rid=[0-9a-f]{32}/);
    expect(query).toContain('bvid=BV1qbn16kEFh');
  });
});

describe('cookieFromLoginUrl', () => {
  it('只提取登录需要的字段', () => {
    const cookie = cookieFromLoginUrl(
      'https://passport.bilibili.com/x/passport-login/web/crossDomain?SESSDATA=a%2Cb&bili_jct=jct&DedeUserID=42&DedeUserID__ckMd5=ck&sid=sid&other=x',
    );
    expect(cookie).toBe('SESSDATA=a,b; bili_jct=jct; DedeUserID=42; DedeUserID__ckMd5=ck; sid=sid');
    expect(cookieFromLoginUrl('not a url')).toBeUndefined();
  });
});

describe('BiliClient credential store and login-state routing', () => {
  it('读取、保存、清除本机凭证', () => {
    const path = join(tempDir(), 'credential.json');
    const client = new BiliClient(path);
    expect(client.hasCredential()).toBe(false);

    writeFileSync(path, JSON.stringify({ cookie: 'SESSDATA=test', savedAt: 1 }), 'utf8');
    const loaded = new BiliClient(path);
    expect(loaded.hasCredential()).toBe(true);

    loaded.clearCredential();
    expect(loaded.hasCredential()).toBe(false);
    expect(() => readFileSync(path, 'utf8')).toThrow();
  });

  it('已登录时合并 SESSDATA 与 buvid3 减少风控，并在 -101 过期时自动回退游客态', async () => {
    const path = join(tempDir(), 'credential.json');
    writeFileSync(path, JSON.stringify({ cookie: 'SESSDATA=expired-sess', savedAt: 1 }), 'utf8');
    const client = new BiliClient(path);

    const seenCookies: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/finger/spi')) {
        return new Response(JSON.stringify({ code: 0, data: { b_3: 'B3_TEST', b_4: 'B4_TEST' } }));
      }
      if (url.includes('/web-interface/view')) {
        const cookie = String((init?.headers as Record<string, string>)?.cookie ?? '');
        seenCookies.push(cookie);
        if (cookie.includes('SESSDATA=expired-sess')) {
          return new Response(JSON.stringify({ code: -101, message: '账号未登录' }));
        }
        return new Response(JSON.stringify({
          code: 0,
          data: { bvid: 'BV1qbn16kEFh', aid: 1, cid: 2, title: '标题', owner: { name: 'UP', mid: 9 }, duration: 10 },
        }));
      }
      throw new Error(`unexpected url ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const info = await client.video('BV1qbn16kEFh');
    expect(info.title).toBe('标题');
    expect(seenCookies).toEqual([
      'SESSDATA=expired-sess; buvid3=B3_TEST; buvid4=B4_TEST',
      'buvid3=B3_TEST; buvid4=B4_TEST',
    ]);
  });

  it('resolveShortUrl 跟踪 b23.tv 到视频链接并拦截跳出 B 站域名的重定向', async () => {
    const client = new BiliClient(join(tempDir(), 'credential.json'));
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url === 'https://b23.tv/ok123') {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://www.bilibili.com/video/BV1qbn16kEFh/?p=2' },
        });
      }
      if (url === 'https://b23.tv/evil') {
        return new Response(null, {
          status: 302,
          headers: { location: 'http://127.0.0.1:8080/internal' },
        });
      }
      throw new Error(`unexpected ${url}`);
    }));

    expect(await client.resolveShortUrl('https://b23.tv/ok123')).toEqual({
      kind: 'bvid', bvid: 'BV1qbn16kEFh', page: 2,
    });
    await expect(client.resolveShortUrl('https://b23.tv/evil')).rejects.toThrow('不被允许');
  });

  it('subtitle 支持按时间窗截取带时间戳字幕，不传区间时保持纯文本兼容', async () => {
    const client = new BiliClient(join(tempDir(), 'credential.json'));
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/finger/spi')) {
        return new Response(JSON.stringify({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }));
      }
      if (url.includes('/web-interface/nav')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        }));
      }
      if (url.includes('/x/player/wbi/v2')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { subtitle: { subtitles: [{ lan: 'ai-zh', subtitle_url: '//aisub.hdslb.com/sub.json' }] } },
        }));
      }
      if (url.includes('aisub.hdslb.com/sub.json')) {
        return new Response(JSON.stringify({
          body: [
            { from: 5, to: 10, content: '开场白' },
            { from: 3605, to: 3612, content: '一小时处的重点观点' },
            { from: 7200, to: 7210, content: '结尾总结' },
          ],
        }));
      }
      throw new Error(`unexpected url ${url}`);
    }));

    const full = await client.subtitle('BV1UPyEztEnH', 100);
    expect(full).toEqual({
      lan: 'ai-zh',
      lines: 3,
      text: '开场白\n一小时处的重点观点\n结尾总结',
      truncated: false,
    });

    const sliced = await client.subtitle('BV1UPyEztEnH', 100, undefined, { startSeconds: 3600, endSeconds: 3700 });
    expect(sliced).toEqual({
      lan: 'ai-zh',
      lines: 1,
      text: '[1:00:05] 一小时处的重点观点',
      truncated: false,
    });
  });

  it('subtitle 在未登录且 B 站返回 need_login_subtitle 时给出明确扫码登录提示', async () => {
    const client = new BiliClient(join(tempDir(), 'credential.json'));
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.includes('/finger/spi')) {
        return new Response(JSON.stringify({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }));
      }
      if (url.includes('/web-interface/nav')) {
        return new Response(JSON.stringify({
          code: 0,
          data: {
            wbi_img: {
              img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
              sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
            },
          },
        }));
      }
      if (url.includes('/x/player/wbi/v2')) {
        return new Response(JSON.stringify({
          code: 0,
          data: { need_login_subtitle: true, subtitle: { subtitles: [] } },
        }));
      }
      throw new Error(`unexpected url ${url}`);
    }));

    await expect(client.subtitle('BV1NeedLogin1', 100)).rejects.toThrow('qqbot_bili_auth');
  });

  it('comments 读取置顶与热评并按 rpid 去重，支持传入 aid 避免重复查 view 且 -101 回退游客态', async () => {
    const path = join(tempDir(), 'credential.json');
    writeFileSync(path, JSON.stringify({ cookie: 'SESSDATA=expired', savedAt: 1 }), 'utf8');
    const client = new BiliClient(path);

    let viewCalls = 0;
    const seenCookies: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/finger/spi')) {
        return new Response(JSON.stringify({ code: 0, data: { b_3: 'B3', b_4: 'B4' } }));
      }
      if (url.includes('/web-interface/view')) {
        viewCalls++;
        return new Response(JSON.stringify({ code: 0, data: { bvid: 'BV1Comment123', aid: 555, cid: 1 } }));
      }
      if (url.includes('/x/v2/reply?oid=555')) {
        const cookie = String((init?.headers as Record<string, string>)?.cookie ?? '');
        seenCookies.push(cookie);
        if (cookie.includes('SESSDATA=expired')) {
          return new Response(JSON.stringify({ code: -101, message: '账号未登录' }));
        }
        return new Response(JSON.stringify({
          code: 0,
          data: {
            top_replies: [
              { rpid: 10, member: { uname: 'UP主' }, content: { message: '勘误：3:20 处写错了' }, like: 888, ctime: 100, rcount: 12 },
            ],
            replies: [
              { rpid: 10, member: { uname: 'UP主' }, content: { message: '勘误：3:20 处写错了' }, like: 888, ctime: 100, rcount: 12 },
              { rpid: 11, member: { uname: '热评一号' }, content: { message: '讲得非常清楚' }, like: 320, ctime: 101, rcount: 4 },
              { rpid: 12, member: { uname: '热评二号' }, content: { message: '超出 limit 应被截断' }, like: 100, ctime: 102, rcount: 0 },
            ],
          },
        }));
      }
      throw new Error(`unexpected url ${url}`);
    }));

    const list = await client.comments({ bvid: 'BV1Comment123', aid: 555 }, 2);
    expect(viewCalls).toBe(0);
    expect(seenCookies).toEqual(['SESSDATA=expired; buvid3=B3; buvid4=B4', 'buvid3=B3; buvid4=B4']);
    expect(list).toEqual([
      { rpid: 10, author: 'UP主', message: '勘误：3:20 处写错了', like: 888, ctime: 100, replyCount: 12, pinned: true },
      { rpid: 11, author: '热评一号', message: '讲得非常清楚', like: 320, ctime: 101, replyCount: 4 },
    ]);
  });
});

describe('registerBiliAuthTool', () => {
  it('仅注册扫码认证工具 qqbot_bili_auth，不再注册 qqbot_bili / 评论 / 搜索等冗余工具', () => {
    const names: string[] = [];
    registerBiliAuthTool(
      { register: (definition: unknown) => { names.push((definition as { name: string }).name); } },
      { client: {} as BiliClient, logger: { info: () => {}, warn: () => {} } },
    );
    expect(names).toEqual(['qqbot_bili_auth']);
    expect(names.some((name) => /comment|search|reply|send|upload|favorite|message/i.test(name))).toBe(false);
  });

  it('权限门拒绝时不会生成登录二维码', async () => {
    const defs = new Map<string, { execute(args: unknown, exec: { signal: AbortSignal; agent?: unknown }): Promise<unknown> }>();
    registerBiliAuthTool(
      { register: (definition: unknown) => { const tool = definition as { name: string } & { execute: (args: unknown, exec: { signal: AbortSignal; agent?: unknown }) => Promise<unknown> }; defs.set(tool.name, tool); } },
      {
        client: {} as BiliClient,
        logger: { info: () => {}, warn: () => {} },
        permission: () => ({ allowed: false, reason: '只有主人可以登录 B 站' }),
      },
    );
    const auth = defs.get('qqbot_bili_auth');
    expect(auth).toBeDefined();
    await expect(auth!.execute({ action: 'login' }, { signal: new AbortController().signal, agent: {} })).rejects.toThrow('只有主人可以登录 B 站');
  });
});
