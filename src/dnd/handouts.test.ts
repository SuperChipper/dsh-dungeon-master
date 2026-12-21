import { validateFixture } from '../../tests/adventure-cli.ts';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import * as sharpLoader from '../shared/sharp.ts';
import { adventureImageWarnings, adventureWarnings, loadAdventureFromDir, validateAdventure } from './adventure.ts';
import { type Handout, renderHandout } from './handouts.ts';

const sheet: Handout = { id: 'letter', title: '信纸', image: 'letter.webp' };
const book = (handouts: unknown) => ({
  id: 'demo', name: '样书', start: 'hall', handouts,
  flags: [{ id: 'read' }, { id: 'turned' }],
  npcs: [{ id: 'guide', name: '向导', role: '领路人', home: { room: 'hall' }, knows: [], attitude: 'friendly' }],
  sites: [{ id: 'castle', name: '城堡', entry: 'hall', rooms: [{
    id: 'hall', name: '厅', playerView: '', dmNotes: '', x: 0, y: 0, w: 1, h: 1, exits: [],
    triggers: [{ id: 'open', when: '拆信', then: '读信', set: ['read'] }],
  }] }],
});

function fixture(h: Handout = sheet) {
  const root = mkdtempSync(join(tmpdir(), 'dnd-handout-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'demo');
  const base = join(root, 'origin');
  mkdirSync(dir);
  mkdirSync(base);
  const adv = validateAdventure(book([h]));
  adv.dir = dir;
  adv.baseDirs = { origin: base };
  return { root, dir, base, adv, out: join(root, 'result.png') };
}

describe('讲义白名单校验', () => {
  it('允许手动发放和单点绑定，变体 flag 纳入来源巡检', () => {
    const list = [sheet, { ...sheet, id: 'a', room: 'hall', auto: true },
      { ...sheet, id: 'b', trigger: 'open' }, { ...sheet, id: 'c', npc: 'guide', variants: [{ image: 'b.jpg', flag: 'turned' }] }];
    const adv = validateAdventure(book(list));
    expect(adv.handouts).toEqual(list);
    expect(adventureWarnings(adv)).toContainEqual(expect.stringContaining('flag「turned」'));
    const room = adv.sites[0]!.rooms[0]!;
    room.mechanism = { actions: [{ id: 'turn', label: '翻页', outcomes: [{ requires: 'read', set: ['turned'], feedback: '已翻页' }] }] };
    expect(adventureWarnings(validateAdventure(adv))).toEqual([]);
    room.mechanism.actions[0]!.outcomes[0]!.requires = 'unknown';
    expect(() => validateAdventure(adv)).toThrow(/没声明的 flag/);
  });

  it.each([
    [{ id: '../bad' }, /讲义 id/], [{ id: '' }, /讲义 id/], [{ title: ' ' }, /title/], [{ image: '' }, /image/],
    [{ auto: 1 }, /auto/], [{ room: 'missing' }, /房间/], [{ npc: 'missing' }, /NPC/], [{ trigger: 'missing' }, /触发器/],
    [{ room: 'hall', trigger: 'open' }, /最多绑定/], [{ crop: [0, 0, 2, 0] }, /crop/], [{ crop: [-1, 0, 2, 2] }, /crop/],
    [{ crop: [0, 0, 2] }, /crop/], [{ grid: { rows: 0, cols: 1 } }, /grid/], [{ grid: { rows: 2, cols: 1.1 } }, /grid/],
    [{ variants: [{ flag: 'typo', image: 'y.png' }] }, /flag/], [{ variants: [{ flag: 'read' }] }, /image/],
    [{ variants: [{ flag: 'read', image: 'a.png', crop: [0, 0, 1.5, 2] }] }, /crop/],
    [{ variants: [{ flag: 'read', image: 'a.png' }, { flag: 'read', image: 'b.png' }] }, /重复/],
  ] as const)('拒绝 %j', (change, reason) => {
    expect(() => validateAdventure(book([{ ...sheet, ...change }]))).toThrow(reason);
  });

  it('校验数组、唯一 id 和文件内伪造的根目录，不影响正常挂载', () => {
    expect(() => validateAdventure(book(sheet))).toThrow(/handouts/);
    expect(() => validateAdventure(book([sheet, sheet]))).toThrow(/重复/);
    const { root, dir, base } = fixture();
    const file = join(root, 'single.json');
    writeFileSync(file, JSON.stringify({ ...book([sheet]), dir: base }));
    expect(() => loadAdventureFromDir(file)).toThrow(/dir/);
    writeFileSync(join(dir, 'adventure.json'), JSON.stringify({ ...book([sheet]), baseDirs: { origin: base } }));
    expect(() => loadAdventureFromDir(dir)).toThrow(/baseDirs/);
    expect(adventureImageWarnings(validateAdventure(book([sheet])), false)).toContainEqual(expect.stringContaining('单文件'));
  });
});

describe('路径巡检和发放同样拒绝不安全的图片', () => {
  it.each([
    ['../x.png', /越出/], ['origin:..\\x.png', /越出/], ['C:\\x.png', /越出/], ['origin:/x.png', /越出/],
    ['other:x.png', /未挂载/], ['constructor:x.png', /未挂载/], ['missing.png', /不存在/],
    ['cave-DM-player.png', /DM/], ['origin:DM/map.png', /DM/], ['map.png', /玩家版/],
  ] as const)('拦截 %s，变体失败不改发主图', async (image, reason) => {
    const h = { ...sheet, variants: [{ image, flag: 'read' }] };
    const { adv, dir, out } = fixture(h);
    for (const name of [sheet.image, 'map.png', 'map_Player.webp']) writeFileSync(join(dir, name), 'stub');
    expect(adventureImageWarnings(adv, true)).toEqual([expect.stringMatching(/讲义 letter 变体 read/)]);
    await expect(renderHandout(adv, h, ['read'], out)).rejects.toThrow(reason);
    expect(existsSync(out)).toBe(false);
  });

  it('拒绝目录链接逃出底座，也拒绝用目录内的别名隐藏 DM 标记', async () => {
    const h = { ...sheet, image: 'origin:art/letter.png', variants: [{ flag: 'read', image: 'alias/letter.png' }] };
    const { adv, dir, base, out } = fixture(h);
    const hidden = join(dir, 'DM');
    mkdirSync(hidden);
    writeFileSync(join(hidden, 'letter.png'), 'stub');
    symlinkSync(hidden, join(base, 'art'), 'junction');
    symlinkSync(hidden, join(dir, 'alias'), 'junction');
    expect(adventureImageWarnings(adv, true)).toHaveLength(2);
    await expect(renderHandout(adv, h, [], out)).rejects.toThrow(/越出/);
    await expect(renderHandout(adv, h, ['read'], out)).rejects.toThrow(/符号链接/);
    expect(existsSync(out)).toBe(false);
  });

  it('伪造同 id 讲义或缺少 sharp 均失败，不返回源文件', async () => {
    const { adv, dir, out } = fixture();
    writeFileSync(join(dir, sheet.image), 'stub');
    await expect(renderHandout(adv, { ...sheet, image: 'secret.png' }, [], out)).rejects.toThrow(/白名单/);
    await expect(renderHandout(adv, sheet, [], out, true)).rejects.toThrow(/grid/);
    const mock = vi.spyOn(sharpLoader, 'loadSharp').mockResolvedValue(undefined);
    onTestFinished(() => mock.mockRestore());
    await expect(renderHandout(adv, sheet, [], out)).rejects.toThrow(/sharp/);
    expect(existsSync(out)).toBe(false);
  });
});

const sharp = await import('sharp').then((m) => m.default).catch(() => undefined);
describe.skipIf(!sharp)('真实图片和 CLI 像素巡检', () => {
  const card: Handout = {
    ...sheet, crop: [12, 14, 240, 120], grid: { rows: 2, cols: 3 },
    variants: [
      { flag: 'read', image: 'origin:reveal.webp' },
      { flag: 'turned', image: 'origin:back.webp', crop: [0, 0, 40, 60] },
    ],
  };
  async function draw(file: string, background: string) {
    await sharp!({ create: { width: 252, height: 134, channels: 3, background: '#ff0000' } })
      .composite([{ input: { create: { width: 240, height: 120, channels: 3, background } }, left: 12, top: 14 }])
      .webp({ lossless: true }).toFile(file);
  }

  it('裁去红色页边并默认标网格，关闭后每个像素都只含正文', async () => {
    const { adv, dir, root, out } = fixture(card);
    await draw(join(dir, sheet.image), '#112233');
    expect(await renderHandout(adv, card, [], out)).toBe(out);
    const rendered = sharp!(readFileSync(out));
    expect(await rendered.metadata()).toMatchObject({ format: 'png', width: 240, height: 120 });
    const rgb = await rendered.removeAlpha().raw().toBuffer();
    const pixel = (x: number, y: number) => rgb.readUIntBE(3 * (y * 240 + x), 3);
    expect(pixel(40, 40)).toBe(0x112233);
    for (const [x, y] of [[80, 30], [160, 30], [120, 60]] as const) expect(pixel(x, y)).not.toBe(0x112233);
    const plain = await renderHandout(adv, card, [], join(root, 'subdir', 'plain.png'), false);
    const body = await sharp!(readFileSync(plain)).removeAlpha().raw().toBuffer();
    expect(body.equals(Buffer.alloc(240 * 120 * 3, Buffer.from([17, 34, 51])))).toBe(true);
  });

  it('首个命中变体优先且继承裁剪，另一变体单独裁剪并转 JPEG', async () => {
    const { adv, base, root, out } = fixture(card);
    await draw(join(base, 'reveal.webp'), '#226644');
    await draw(join(base, 'back.webp'), '#442266');
    await renderHandout(adv, card, ['turned', 'read'], out, false);
    const rendered = sharp!(readFileSync(out));
    expect(await rendered.metadata()).toMatchObject({ width: 240, height: 120 });
    expect((await rendered.removeAlpha().raw().toBuffer()).readUIntBE(0, 3)).toBe(0x226644);
    const jpg = await renderHandout(adv, card, ['turned'], join(root, 'out.jpg'), false);
    expect(await sharp!(readFileSync(jpg)).metadata()).toMatchObject({ format: 'jpeg', width: 40, height: 60 });
  });

  it('越界 1px、图片损坏时均不产出文件', async () => {
    const h: Handout = { ...sheet, crop: [13, 14, 240, 120], variants: [{ flag: 'read', image: 'broken.webp' }] };
    const { adv, dir, out } = fixture(h);
    await draw(join(dir, sheet.image), '#112233');
    writeFileSync(join(dir, 'broken.webp'), 'broken');
    await expect(renderHandout(adv, h, [], out)).rejects.toThrow(/超出原图/);
    await expect(renderHandout(adv, h, ['read'], out)).rejects.toThrow();
    expect(existsSync(out)).toBe(false);
  });

  it.skipIf(!process.features.typescript)('CLI --strict 校验主图及未触发的变体，精确报出错误来源', async () => {
    const { root, dir } = fixture();
    const main = join(dir, 'adventure.json');
    await draw(join(dir, sheet.image), '#112233');
    writeFileSync(main, JSON.stringify(book([sheet])));
    const ok = validateFixture(root);
    expect(ok.status, ok.output).toBe(0);
    expect(ok.output).toContain('[OK] demo');
    writeFileSync(join(dir, 'broken.webp'), 'broken');
    writeFileSync(main, JSON.stringify(book([
      { ...sheet, variants: [{ flag: 'read', image: sheet.image, crop: [12, 14, 240, 121] }] },
      { ...sheet, id: 'burnt', image: 'broken.webp' },
    ])));
    const bad = validateFixture(root);
    expect(bad.status).toBe(1);
    expect(bad.output).toMatch(/讲义 letter 变体 read.*超出原图 252×134/);
    expect(bad.output).toMatch(/讲义 burnt.*不是可读位图/);
  });
});
