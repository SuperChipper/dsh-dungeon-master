#!/usr/bin/env node
/**
 * 模组拆书交付自检 CLI：
 *   npm run validate:adventures -- ../dnd/adventures [--id <advId>] [--strict]
 *
 * 校验内容：
 * 1. validateAdventure 结构、引用、怪物数值与体型、场地图边界与门指向校验（失败直接返回非零退出码）；
 * 2. adventureWarnings 逻辑与空间巡检（不可达房间、缺线索、未设 flag、大体型塞不下/漏写 size、缺 outside 等）；
 * 3. adventureImageWarnings 地图与战斗底图路径、存在性、防误用 DM 版原图校验；
 * 4. 若安装 sharp，额外做像素级校验：核对 site.maps 房间框与 battlemap.art 裁剪框是否越出原图尺寸（防 10/20 尺比例尺忘除 cell）。
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';

async function loadModules() {
  try {
    const advMod = await import('../src/dnd/adventure.ts');
    const sizeMod = await import('../src/dnd/size.ts');
    return { ...advMod, ...sizeMod };
  } catch {
    const advMod = await import('../dist/dnd/adventure.js');
    const sizeMod = await import('../dist/dnd/size.js');
    return { ...advMod, ...sizeMod };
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

async function checkImagePixels(adv, sharp) {
  const warnings = [];
  if (!sharp || !adv.dir) return warnings;
  const dimCache = new Map();
  const getDim = async (relImage) => {
    const full = resolve(adv.dir, relImage);
    const rel = relative(adv.dir, full);
    if (rel.startsWith('..') || isAbsolute(rel) || !existsSync(full)) return undefined;
    if (!dimCache.has(full)) {
      try {
        const meta = await sharp(full).metadata();
        dimCache.set(full, meta.width && meta.height ? { w: meta.width, h: meta.height } : undefined);
      } catch {
        dimCache.set(full, undefined);
      }
    }
    return dimCache.get(full);
  };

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
  const { validateAdventure, adventureWarnings, adventureImageWarnings, defaultSpanForSize } = await loadModules();
  const sharp = await loadSharpSafe();

  let totalLoaded = 0;
  let totalErrors = 0;
  let totalWarnings = 0;

  for (const name of readdirSync(dir).sort()) {
    const entryPath = join(dir, name);
    const isDir = statSync(entryPath).isDirectory();
    if (!isDir && extname(name).toLowerCase() !== '.json') continue;
    const mainFile = isDir ? join(entryPath, 'adventure.json') : entryPath;
    if (!existsSync(mainFile)) continue;

    try {
      const data = JSON.parse(readFileSync(mainFile, 'utf8'));
      const candidateId = data.id ?? name.replace(/\.json$/i, '');
      if (filterId && candidateId !== filterId && name !== filterId) continue;

      const siteDir = join(entryPath, 'sites');
      const siteFiles = isDir && existsSync(siteDir)
        ? readdirSync(siteDir).filter((f) => extname(f).toLowerCase() === '.json').sort().map((f) => join(siteDir, f))
        : [];
      const sites = [...(data.sites ?? []), ...siteFiles.map((f) => JSON.parse(readFileSync(f, 'utf8')))];
      const adv = validateAdventure({ ...data, sites });
      if (isDir) adv.dir = entryPath;

      const warnings = [
        ...adventureWarnings(adv),
        ...adventureImageWarnings(adv, isDir),
        ...(await checkImagePixels(adv, sharp)),
      ];

      let rooms = 0;
      let bmSquare = 0;
      let bmHex = 0;
      let largeMonsters = 0;
      for (const site of adv.sites) {
        rooms += site.rooms.length;
        for (const room of site.rooms) {
          if (room.battlemap) {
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
      console.log(
        `[${status}] ${adv.id} (${adv.name}) — sites=${adv.sites.length}, rooms=${rooms}, battlemaps=${bmSquare + bmHex} (square:${bmSquare}/hex:${bmHex}), large+=${largeMonsters}`,
      );
      for (const w of warnings) console.log(`  ⚠ ${w}`);
    } catch (err) {
      if (filterId && name !== filterId && name !== `${filterId}.json`) continue;
      totalErrors++;
      console.error(`[FAIL] ${name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  console.log(`\n汇总：已校验 ${totalLoaded} 个模组，错误 ${totalErrors}，警告 ${totalWarnings}${sharp ? '（已含像素边界校验）' : '（未装 sharp，跳过像素边界校验）'}`);
  if (totalErrors > 0 || (strict && totalWarnings > 0)) process.exit(1);
}

await main();
