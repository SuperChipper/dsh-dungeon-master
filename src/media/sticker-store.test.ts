import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { StickerStore } from './sticker-store.ts';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function setup(options: { maxBytes?: number; maxAutoEntries?: number; sensitivePaths?: string[] } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'qqbot-stickies-'));
  tempDirs.push(base);
  const media = join(base, 'media');
  const root = join(base, 'stickers');
  mkdirSync(media);
  mkdirSync(root);
  const store = new StickerStore({
    root,
    allowedRoots: [media],
    sensitivePaths: options.sensitivePaths,
    maxBytes: options.maxBytes ?? 1024,
    maxAutoEntries: options.maxAutoEntries ?? 10,
  });
  return { base, media, root, store };
}

function writeImage(dir: string, name: string, content = 'fake-image'): string {
  const path = join(dir, name);
  writeFileSync(path, Buffer.from(content));
  return path;
}

describe('StickerStore', () => {
  it('收藏图片、写索引并生成动态 prompt 清单', () => {
    const { media, root, store } = setup();
    const source = writeImage(media, 'cat.png', 'cat-bytes-1');

    const result = store.save({ source, emotion: '被萌到', note: '这张很适合撒娇' });

    expect(result.saved).toBe(true);
    expect(result.duplicate).toBe(false);
    expect(result.file).toBe('default_被萌到.png');
    expect(existsSync(join(root, 'default_被萌到.png'))).toBe(true);

    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as Array<Record<string, unknown>>;
    expect(index).toHaveLength(1);
    expect(index[0]).toMatchObject({ emotion: '被萌到', file: 'default_被萌到.png', auto: true, note: '这张很适合撒娇' });
    expect(String(index[0]!.sha256)).toHaveLength(64);

    const sections = store.promptSections();
    expect(sections.map((section) => section.name)).toEqual(['qqbot:sticker-capture', 'qqbot:sticker-catalog']);
    expect(sections[1]?.text).toContain('被萌到=default_被萌到.png');
    expect(sections[1]?.text).toContain(root);
  });

  it('锁住的清单之外，新收藏的表情列在 catalogAdditions 里', () => {
    const { media, store } = setup();
    expect(store.catalogAdditions('')).toBe('');
    store.save({ source: writeImage(media, 'a.png', 'bytes-a'), emotion: '开心', note: '' });
    const catalog = store.promptSections()[1]!.text;
    expect(store.catalogAdditions(catalog)).toBe('');

    store.save({ source: writeImage(media, 'b.png', 'bytes-b'), emotion: '无语', note: '' });
    const added = store.catalogAdditions(catalog);
    expect(added).toContain('无语=default_无语.png');
    expect(added).not.toContain('开心=');
  });

  it('清单带上 look，note 不进清单；超长描述被截断', () => {
    const { media, root, store } = setup();
    store.save({ source: writeImage(media, 'a.png', 'bytes-a'), emotion: '开心', look: '蓝鲸娘\n握拳笑', note: '收到好消息时用' });
    const text = store.promptSections()[1]!.text;
    expect(text).toContain('开心=default_开心.png（蓝鲸娘 握拳笑）');
    expect(text).not.toContain('收到好消息时用');

    store.save({ source: writeImage(media, 'b.png', 'bytes-b'), emotion: '无语', look: '长'.repeat(100) });
    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as Array<{ look?: string }>;
    expect(index[1]?.look).toHaveLength(40);
  });

  it('清单只讲用法，什么时候发留给人设', () => {
    const { media, store } = setup();
    store.save({ source: writeImage(media, 'a.png', 'bytes-a'), emotion: '开心' });
    const text = store.promptSections().map((section) => section.text).join('\n');
    expect(text).toContain('一次最多发 1 张');
    expect(text).not.toContain('连着两轮');
    expect(text).not.toContain('才用 qqbot_send_file');
  });

  it('给旧条目补 look 后，不会被 catalogAdditions 当成新收藏', () => {
    const { media, root, store } = setup();
    store.save({ source: writeImage(media, 'a.png', 'bytes-a'), emotion: '开心' });
    const catalog = store.promptSections()[1]!.text;
    const indexPath = join(root, 'index.json');
    const index = JSON.parse(readFileSync(indexPath, 'utf8')) as Array<Record<string, unknown>>;
    index[0]!.look = '蓝鲸娘握拳笑';
    writeFileSync(indexPath, JSON.stringify(index));
    expect(store.catalogAdditions(catalog)).toBe('');
  });

  it('扩展名撒谎时按文件头命名（.png 里装 GIF）', () => {
    const { media, root, store } = setup();
    const gifBytes = Buffer.concat([Buffer.from('GIF89a', 'ascii'), Buffer.alloc(16, 0x20)]);
    const source = join(media, 'meme.png');
    writeFileSync(source, gifBytes);

    const result = store.save({ source, emotion: '杂鱼' });

    expect(result.file).toBe('default_杂鱼.gif');
    expect(existsSync(join(root, 'default_杂鱼.gif'))).toBe(true);
    expect(readFileSync(join(root, 'default_杂鱼.gif'))).toEqual(gifBytes);
  });

  it('显式文件名和情绪都加人设前缀，去掉重复前缀，按实际文件头决定后缀', () => {
    const { media, store } = setup();
    const input = { emotion: '蓝猫_发呆', stickerPrefix: '蓝猫_' };
    const source = writeImage(media, 'source.png', 'GIF89a-meme');
    expect(store.save({ ...input, source, file: '蓝猫_蓝猫_发呆.jpg' }).file).toBe('蓝猫_发呆.gif');
    expect(store.save({ ...input, source: writeImage(media, 'other.gif') }).file).toBe('蓝猫_发呆_2.gif');
    expect(store.save({ ...input, source: writeImage(media, 'new.png', 'new'), file: '惊喜.png' }).file)
      .toBe('蓝猫_惊喜.png');
  });

  it('无效前缀回退到默认，清理文件主干中的控制符和不安全字符', () => {
    const { media, store } = setup();
    const source = writeImage(media, 'img.png');
    const saved = store.save({ source, emotion: '测试', stickerPrefix: '../bad', file: '..开心\u0000💬!回家.png' });
    expect(saved.file).toBe('default_开心_回家.png');
  });

  it('跨人设相同内容按 SHA-256 去重，不重复写索引', () => {
    const { media, root, store } = setup();
    const source = writeImage(media, 'cat.png', 'same-bytes');

    expect(store.save({ source, emotion: '开心' }).saved).toBe(true);
    const second = store.save({ source, emotion: '另一个标签', stickerPrefix: 'other' });

    expect(second.saved).toBe(false);
    expect(second.duplicate).toBe(true);
    expect(second.file).toBe('default_开心.png');
    expect(second.total).toBe(1);
    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as unknown[];
    expect(index).toHaveLength(1);
  });

  it('按 SHA-256 匹配表情库：命中返回情绪，未命中返回 undefined', () => {
    const { media, store } = setup();
    const source = writeImage(media, 'cat.png', 'match-me-bytes');
    store.save({ source, emotion: '被压扁', note: '躺平专用' });

    const matched = store.match(source);
    expect(matched).toMatchObject({ matched: true, emotion: '被压扁', file: 'default_被压扁.png', note: '躺平专用', total: 1 });

    const other = writeImage(media, 'other.png', 'different-bytes');
    expect(store.match(other)).toBeUndefined();
  });

  it('匹配同样限制来源目录，不允许的路径直接拒绝', () => {
    const { store } = setup();
    expect(() => store.match('C:/outside/cat.png')).toThrow(/不存在|不在允许的目录内/);
  });

  it('同名文件不会被覆盖，自动追加序号', () => {
    const { media, root, store } = setup();
    writeFileSync(join(root, 'default_无语.png'), Buffer.from('existing'));
    const source = writeImage(media, 'other.png', 'different-bytes');

    const result = store.save({ source, emotion: '无语' });

    expect(result.file).toBe('default_无语_2.png');
    expect(readFileSync(join(root, 'default_无语.png'), 'utf8')).toBe('existing');
  });

  it('拒绝媒体目录之外的来源', () => {
    const { base, media, store } = setup();
    const outside = writeImage(base, 'outside.png');
    writeImage(media, 'inside.png');

    expect(() => store.save({ source: outside, emotion: '测试' })).toThrow(/允许的目录/);
  });

  it('主人私聊可收藏和匹配目录外的图片，保存仍需图片头且受大小限制', () => {
    const { base, store } = setup({ maxBytes: 12 });
    const source = writeImage(base, 'outside.png', 'GIF89a-meme');
    expect(() => store.match(source)).toThrow(/允许的目录/);
    const saved = store.save({ source, emotion: '测试' }, true);
    expect(saved.file).toBe('default_测试.gif');
    expect(store.match(source, true)?.file).toBe(saved.file);
    const fake = writeImage(base, 'fake.png', 'plain-text');
    expect(() => store.save({ source: fake, emotion: '测试' }, true)).toThrow(/图片格式/);
    expect(() => store.match(fake, true)).toThrow(/图片格式/);
    const large = writeImage(base, 'large.gif', 'GIF89a-very-large');
    expect(() => store.save({ source: large, emotion: '测试' }, true)).toThrow(/过大/);
    expect(() => store.match(large, true)).toThrow(/过大/);
  });

  it.each([true, false])('无后缀真图可收藏和匹配，主人放宽目录 = %s', (owner) => {
    const { store, media, base } = setup();
    const source = writeImage(owner ? base : media, 'upload', 'GIF89a-meme');
    const saved = store.save({ source, emotion: '测试' }, owner);
    expect(saved.file).toMatch(/\.gif$/);
    expect(store.match(source, owner)?.file).toBe(saved.file);
  });

  it('主人私聊不能通过收藏或匹配读取凭据文件', () => {
    const { base, store } = setup();
    const source = writeImage(base, '.env', 'GIF89a-meme');
    expect(() => store.save({ source, emotion: '测试' }, true)).toThrow(/凭据/);
    expect(() => store.match(source, true)).toThrow(/凭据/);
  });

  it('主人私聊也不能通过目录链接收藏或匹配凭据目录内的图片', () => {
    const { base, media, store } = setup();
    const hidden = join(base, '.ssh');
    mkdirSync(hidden);
    writeImage(hidden, 'picture.png', 'GIF89a-meme');
    symlinkSync(hidden, join(media, 'alias'), 'junction');
    const source = join(media, 'alias', 'picture.png');
    expect(() => store.save({ source, emotion: '测试' }, true)).toThrow(/凭据/);
    expect(() => store.match(source, true)).toThrow(/凭据/);
  });

  it('media 里指到外面的目录链接不算在允许目录内', () => {
    const { base, media, store } = setup();
    const outside = join(base, 'outside');
    mkdirSync(outside);
    writeImage(outside, 'secret.png');
    // junction 在 Windows 上不需要管理员权限；其它平台这个参数被忽略，就是普通符号链接
    symlinkSync(outside, join(media, 'link'), 'junction');

    expect(() => store.save({ source: join(media, 'link', 'secret.png'), emotion: '测试' })).toThrow(/允许的目录/);
    expect(() => store.match(join(media, 'link', 'secret.png'))).toThrow(/允许的目录/);
  });

  it('允许目录本身是链接时，真实路径和链接路径都认', () => {
    const { base, root } = setup();
    const real = join(base, 'real-media');
    mkdirSync(real);
    const linked = join(base, 'media-link');
    symlinkSync(real, linked, 'junction');
    const store = new StickerStore({ root, allowedRoots: [linked], maxBytes: 1024, maxAutoEntries: 10 });

    expect(store.save({ source: writeImage(real, 'a.png', 'bytes-a'), emotion: '开心' }).saved).toBe(true);
    writeImage(real, 'b.png', 'bytes-b');
    expect(store.save({ source: join(linked, 'b.png'), emotion: '开心' }).saved).toBe(true);
  });

  it('经链接绕进敏感目录的也拒绝', () => {
    const { media, root } = setup();
    const hidden = join(media, 'private');
    mkdirSync(hidden);
    writeImage(hidden, 'secret.png');
    symlinkSync(hidden, join(media, 'alias'), 'junction');
    const store = new StickerStore({ root, allowedRoots: [media], sensitivePaths: [hidden], maxBytes: 1024, maxAutoEntries: 10 });

    expect(() => store.save({ source: join(media, 'alias', 'secret.png'), emotion: '测试' })).toThrow(/敏感目录/);
    const source = join(media, 'alias', 'secret.png');
    expect(() => store.save({ source, emotion: '测试' }, true)).toThrow(/敏感目录/);
    expect(() => store.match(source, true)).toThrow(/敏感目录/);
  });

  it('拒绝敏感路径', () => {
    const { media, root } = setup();
    const store = new StickerStore({
      root,
      allowedRoots: [media],
      sensitivePaths: [join(media, 'private')],
      maxBytes: 1024,
      maxAutoEntries: 10,
    });
    mkdirSync(join(media, 'private'));
    const source = writeImage(join(media, 'private'), 'secret.png');

    expect(() => store.save({ source, emotion: '测试' })).toThrow(/敏感目录/);
  });

  it('拒绝超过大小上限的图片', () => {
    const { media, store } = setup({ maxBytes: 4 });
    const source = writeImage(media, 'big.png', 'too-large');

    expect(() => store.save({ source, emotion: '测试' })).toThrow(/过大/);
  });

  it('达到自动收藏上限后拒绝新增', () => {
    const { media, store } = setup({ maxAutoEntries: 1 });
    const first = writeImage(media, 'one.png', 'one');
    const second = writeImage(media, 'two.png', 'two');

    expect(store.save({ source: first, emotion: '一' }).saved).toBe(true);
    expect(() => store.save({ source: second, emotion: '二' })).toThrow(/上限/);
  });

  it('手动条目和 auto 条目都进清单，手动的排前面', () => {
    const { media, root, store } = setup();
    writeFileSync(join(root, 'fish_旧图.png'), Buffer.from('old'));
    writeFileSync(join(root, 'index.json'), JSON.stringify([
      { emotion: '旧图', file: 'fish_旧图.png', bytes: 3 },
    ], null, 2));

    const source = writeImage(media, 'new.png', 'new-bytes');
    store.save({ source, emotion: '新图' });

    const sections = store.promptSections();
    expect(sections[1]?.text).toContain('旧图=fish_旧图.png 新图=default_新图.png');

    const index = JSON.parse(readFileSync(join(root, 'index.json'), 'utf8')) as Array<Record<string, unknown>>;
    expect(index).toHaveLength(2);
    expect(index[0]?.sha256).toBeTypeOf('string');
  });

  it('超出上限时先保留手动条目，自动收藏只留最新的', () => {
    const { root } = setup();
    const entries = ['手1', '手2', '自1', '自2', '自3'].map((emotion) => {
      writeFileSync(join(root, `fish_${emotion}.png`), Buffer.from(emotion));
      return { emotion, file: `fish_${emotion}.png`, bytes: 1, ...(emotion.startsWith('自') ? { auto: true } : {}) };
    });
    writeFileSync(join(root, 'index.json'), JSON.stringify(entries));
    const capped = new StickerStore({ root, allowedRoots: [], maxBytes: 1024, maxAutoEntries: 10, maxPromptEntries: 3 });
    const text = capped.promptSections()[1]?.text ?? '';
    expect(text).toContain('手1=fish_手1.png 手2=fish_手2.png 自3=fish_自3.png');
    expect(text).not.toContain('自1=');
  });

  it('按内容 MD5 认出收藏里的表情，区分自带包和自动收藏，收藏新图后能马上认出', () => {
    const { media, root, store } = setup();
    writeFileSync(join(root, 'fish_投稿.png'), Buffer.from('pack-bytes'));
    writeFileSync(join(root, 'index.json'), JSON.stringify([{ emotion: '投稿', file: 'fish_投稿.png', bytes: 10 }]));
    const md5 = (text: string): string => createHash('md5').update(text).digest('hex');

    expect(store.collectionKind(md5('pack-bytes'))).toBe('pack');
    expect(store.collectionKind(md5('pack-bytes').toUpperCase())).toBe('pack');
    expect(store.collectionKind(md5('new-bytes'))).toBeUndefined();

    store.save({ source: writeImage(media, 'new.png', 'new-bytes'), emotion: '新图' });
    expect(store.collectionKind(md5('new-bytes'))).toBe('auto');
  });

  it('拒绝含路径分隔符的 file 参数', () => {
    const { media, store } = setup();
    const source = writeImage(media, 'cat.png');

    expect(() => store.save({ source, emotion: '测试', file: 'fish_坏/名.png' })).toThrow(/非法字符/);
  });
});
