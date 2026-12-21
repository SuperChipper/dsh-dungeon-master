#!/usr/bin/env node
/**
 * 模组拆书交付自检 CLI：
 *   npm run validate:adventures -- ../dnd/adventures [--id <advId>] [--strict]
 *
 * 校验内容：
 * 1. loadAdventureFromDir + validateAdventure 结构、多底座合并与跨本实体冲突拦截、引用、怪物数值与体型、场地图边界与门指向校验（失败直接返回非零退出码）；
 * 2. adventureWarnings 逻辑与空间巡检（不可达房间、缺线索、未设 flag、大体型塞不下/漏写 size、缺 outside 等；outline 占位场景免报误警）；
 * 3. adventureImageWarnings 地图、战斗底图及讲义（含变体）路径、存在性、防误用 DM 版原图校验；
 * 4. 若安装 sharp，额外做像素级校验：核对 site.maps 房间框、battlemap.art 和讲义的裁剪框及网格尺寸。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';

async function loadModules() {
  try {
    const advMod = await import('../src/dnd/adventure.ts');
    const adaptMod = await import('../src/dnd/adaptation.ts');
    const handoutMod = await import('../src/dnd/handouts.ts');
    const sizeMod = await import('../src/dnd/size.ts');
    return { ...advMod, ...adaptMod, ...handoutMod, ...sizeMod };
  } catch {
    const advMod = await import('../dist/dnd/adventure.js');
    const adaptMod = await import('../dist/dnd/adaptation.js');
    const handoutMod = await import('../dist/dnd/handouts.js');
    const sizeMod = await import('../dist/dnd/size.js');
    return { ...advMod, ...adaptMod, ...handoutMod, ...sizeMod };
  }
}

async function loadSharpSafe() {
  try {
    const mod = await import('sharp');
    return mod.default ?? mod;
  } catch {
    return undefined;
  }
}

function parseArgs(argv) {
  let dir = '../dnd/adventures';
  let filterId;
  let strict = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--strict') strict = true;
    else if (a === '--id' && argv[i + 1]) filterId = argv[++i];
    else if (!a.startsWith('-')) dir = a;
  }
  return { dir: resolve(dir), filterId, strict };
}

function peekCandidateId(entryPath, name, isDir) {
  const candidates = isDir
    ? [join(entryPath, 'adaptation.json'), join(entryPath, 'adventure.json')]
    : [entryPath];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      if (typeof parsed?.id === 'string' && parsed.id.trim().length > 0) return parsed.id.trim();
    } catch {
      /* ignore; full load will report syntax error */
    }
  }
  return name.replace(/\.json$/i, '');
}

async function checkImagePixels(adv, sharp, { resolveAdventureImagePath, inspectHandoutImages, handoutRegion }) {
  const warnings = [];
  if (!sharp || (!adv.dir && !adv.baseDirs)) return warnings;
  const dimCache = new Map();
  const getMeta = async (full) => {
    if (!full || !existsSync(full)) return undefined;
    if (!dimCache.has(full)) {
      try {
        const meta = await sharp(full).metadata();
        dimCache.set(full, meta.width && meta.height ? meta : undefined);
      } catch {
        dimCache.set(full, undefined);
      }
    }
    return dimCache.get(full);
  };
  const getDim = async (image) => {
    const meta = await getMeta(resolveAdventureImagePath(adv, image));
    return meta && { w: meta.width, h: meta.height };
  };

  for (const source of inspectHandoutImages(adv, true).images) {
    try {
      handoutRegion(source, await getMeta(source.file) ?? {});
    } catch (err) {
      warnings.push(`${source.owner}（${source.image}）：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const site of adv.sites) {
    for (const map of site.maps ?? []) {
      const dim = await getDim(map.image);
      if (!dim) continue;
      for (const [roomId, raw] of Object.entries(map.rooms)) {
        const rects = Array.isArray(raw[0]) ? raw : [raw];
        for (const [x, y, w, h] of rects) {
          if (x + w > dim.w + 1 || y + h > dim.h + 1) {
            warnings.push(`场景 ${site.id} 地图 ${map.image} 的房间 ${roomId} 像素框 [${x},${y},${w},${h}] 超出原图 ${dim.w}×${dim.h}`);
          }
        }
      }
    }
    for (const room of site.rooms) {
      const bm = room.battlemap;
      if (!bm?.art) continue;
      const dim = await getDim(bm.art.image);
      if (!dim) continue;
      const right = bm.art.left + bm.width * bm.art.cell;
      const bottom = bm.art.top + bm.height * bm.art.cell;
      if (right > dim.w + 2 || bottom > dim.h + 2) {
        warnings.push(
          `房间 ${room.id} 的 battlemap.art 裁剪框（右下 ${Math.round(right)}×${Math.round(bottom)}）超出原图 ${bm.art.image}（${dim.w}×${dim.h}），请检查 width/height 或是否忘了把 10/20 尺图的 art.cell 减半`,
        );
      }
    }
  }
  return warnings;
}

async function main() {
  const { dir, filterId, strict } = parseArgs(process.argv.slice(2));
  if (!existsSync(dir)) {
    console.error(`模组目录不存在：${dir}`);
    process.exit(1);
  }
  const modules = await loadModules();
  const {
    loadAdventureFromDir,
    adventureWarnings,
    adventureImageWarnings,
    defaultSpanForSize,
  } = modules;
  const sharp = await loadSharpSafe();

  let totalLoaded = 0;
  let totalErrors = 0;
  let totalWarnings = 0;

  for (const name of readdirSync(dir).sort()) {
    const entryPath = join(dir, name);
    const isDir = statSync(entryPath).isDirectory();
    if (!isDir && extname(name).toLowerCase() !== '.json') continue;
    if (isDir && !existsSync(join(entryPath, 'adventure.json')) && !existsSync(join(entryPath, 'adaptation.json'))) {
      continue;
    }

    const candidateId = peekCandidateId(entryPath, name, isDir);
    if (filterId && candidateId !== filterId && name !== filterId && name !== `${filterId}.json`) continue;

    try {
      const adv = loadAdventureFromDir(entryPath, { adventuresRoot: dir });
      if (filterId && adv.id !== filterId && name !== filterId) continue;

      const warnings = [
        ...adventureWarnings(adv),
        ...adventureImageWarnings(adv, isDir),
        ...(await checkImagePixels(adv, sharp, modules)),
      ];

      let rooms = 0;
      let bmSquare = 0;
      let bmHex = 0;
      let verified = 0, drafts = 0;
      let largeMonsters = 0;
      let outlineSites = 0;
      for (const site of adv.sites) {
        if (site.status === 'outline') outlineSites++;
        rooms += site.rooms.length;
        for (const room of site.rooms) {
          if (room.battlemap) {
            if (room.battlemap.review === 'verified') verified++;
            if (room.battlemap.review === 'draft') drafts++;
            if (room.battlemap.grid === 'hex') bmHex++;
            else bmSquare++;
          }
          for (const m of [...(room.encounter ?? []), ...(room.triggers ?? []).flatMap((t) => t.spawn ?? [])]) {
            if ((m.footprint ?? defaultSpanForSize(m.size ?? 'medium')) >= 2) largeMonsters++;
          }
        }
      }
      for (const npc of adv.npcs) {
        if (npc.stat && 'hp' in npc.stat && (npc.stat.footprint ?? defaultSpanForSize(npc.stat.size ?? 'medium')) >= 2) largeMonsters++;
        for (const m of npc.escort ?? []) {
          if ((m.footprint ?? defaultSpanForSize(m.size ?? 'medium')) >= 2) largeMonsters++;
        }
      }

      totalLoaded++;
      totalWarnings += warnings.length;
      const status = warnings.length === 0 ? 'OK' : `WARN(${warnings.length})`;
      const adaptTag = adv.adaptation ? `, bases=${adv.adaptation.bases.length}` : '';
      const outlineTag = outlineSites > 0 ? `, outline=${outlineSites}` : '';
      console.log(
        `[${status}] ${adv.id} (${adv.name}) — sites=${adv.sites.length}${outlineTag}, rooms=${rooms}, battlemaps=${bmSquare + bmHex} (square:${bmSquare}/hex:${bmHex}), large+=${largeMonsters}${adaptTag}`,
      );
      if (verified + drafts) console.log('  战场验收：verified=' + verified + '，draft=' + drafts + '（草稿不自动布阵）');
      for (const w of warnings) console.log(`  ⚠ ${w}`);
    } catch (err) {
      if (filterId && candidateId !== filterId && name !== filterId && name !== `${filterId}.json`) continue;
      totalErrors++;
      console.error(`[FAIL] ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`\n汇总：已校验 ${totalLoaded} 个模组，错误 ${totalErrors}，警告 ${totalWarnings}${sharp ? '（已含像素边界校验）' : '（未装 sharp，跳过像素边界校验）'}`);
  if (totalErrors > 0 || (strict && totalWarnings > 0)) process.exit(1);
}

await main();
