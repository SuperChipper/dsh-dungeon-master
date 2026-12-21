/** 离线验收图；左侧保留原图（可能含邻室），绝不可用作玩家图。 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import sharp from 'sharp';
import { areaAt } from '../src/dnd/terrain.ts';

const colors = { wall: '#070d19', door: '#ffd45c', outside: '#a597ff', object: '#f97456', difficult: '#eea547',
  deep: '#0061d9', shallow: '#1cc5e6', pit: '#aa4596', lava: '#ff5111', slime: '#cef12d', floor: '#42df9b' };
const xml = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const svg = (w, h, body) => Buffer.from(`<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg"><g font-family="Microsoft YaHei, sans-serif">${body}</g></svg>`);
const label = (x,y,s,size,fill='#eaf3fc',align='start') => `<text x="${x}" y="${y}" fill="${fill}" text-anchor="${align}" font-size="${size}" font-weight="600">${xml(s)}</text>`;

async function render(file, map, result, id) {
  const { left, top, cell } = map.art;
  const unit = Math.max(26, Math.min(64, Math.round(720 / map.width)));
  const w = unit * map.width, h = unit * map.height;
  const source = sharp(file);
  const meta = await source.metadata();
  const leftPx = Math.max(0, Math.round(left));
  const topPx = Math.max(0, Math.round(top));
  const rightPx = Math.min(meta.width ?? Infinity, Math.round(left + cell * map.width));
  const bottomPx = Math.min(meta.height ?? Infinity, Math.round(top + cell * map.height));
  const crop = await source.extract({
    left: leftPx, top: topPx,
    width: Math.max(1, rightPx - leftPx), height: Math.max(1, bottomPx - topPx),
  }).resize(w, h, { fit: 'fill' }).png().toBuffer();
  const run = result.runs?.length ? result.runs.reduce((a, b) => a.cells.length >= b.cells.length ? a : b) : undefined;
  const W = Math.max(930, 2*w + 72), H = h + 178, x0 = Math.floor(W/2)-w-12, x1 = x0+w+24;
  const header = label(24,33,'DM ONLY   /   '+id+'    ·    '+map.width+' × '+map.height,21)
    + label(W/2,33,'原格 '+result.scale.feet+' 尺  →  5 尺 / 格  (×'+result.scale.factor+')',16,'#b6d7ef')
    + label(W-24,33,result.status.toUpperCase(),18,result.status === 'verified' ? colors.floor : colors.door,'end')
    + label(x0,68,'原图  /  网格坐标',16) + label(x1,68,'地形  /  '+(run ? '入口 '+run.from+' · '+run.cells.length+' 单位' : '未放行'),16);
  let grid = '', tiles = '';
  for (let y=0; y<map.height; y++) for (let x=0; x<map.width; x++) {
    const a=areaAt(map,{x,y}), kind=a?.surface ?? a?.kind ?? 'floor';
    const box=`x="${x*unit}" y="${y*unit}" width="${unit}" height="${unit}"`;
    grid += `<rect ${box} fill="none" stroke="#fff" stroke-opacity="0.46"/>`;
    if (!x || !y) grid += `<rect x="${x*unit}" y="${y*unit}" width="19" height="16" fill="#07152b" fill-opacity=".85"/>` + label(x*unit+2,y*unit+12,x||y,11);
    tiles += `<rect ${box} fill="${colors[kind]}" fill-opacity="${kind==='wall'?0.88:kind==='floor'?0.31:0.71}" stroke="#061724" stroke-opacity=".6"/>`;
    if (a?.kind==='door' || a?.kind==='outside') tiles+=label((x+.5)*unit,(y+.64)*unit,a.kind==='door'?'D':'↗',15,'#172135','middle');
  }
  for (const {name,x,y,span} of run?.cells ?? []) {
    const cx=(x+span/2)*unit,cy=(y+span/2)*unit;
    tiles+=`<circle cx="${cx}" cy="${cy}" r="${unit*span*.39}" fill="${name.startsWith('P')?'#184fac':'#9c223c'}" stroke="#fff" stroke-width="2"/>`
      +label(cx,cy+5,name,Math.min(16,unit*.4),'white','middle');
  }
  let footer=label(24,h+146,'P 我方   E 敌方   ·   '+(run ? run.wave+'  /  已测 '+result.runs.length+' 组' : '不用于自动布阵'),15,'#c3d0dd');
  const legend = {floor:'地板',door:'门',outside:'门外',object:'障碍',slime:'黏液',deep:'深水',shallow:'浅水',pit:'深坑',lava:'熔岩',difficult:'难行'};
  let x=24;
  for (const [key,title] of Object.entries(legend)) {
    footer+=`<rect x="${x}" y="${h+101}" width="14" height="14" rx="2" fill="${colors[key]}"/>`+label(x+20,h+114,title,14); x+=83;
  }
  return sharp({create:{width:W,height:H,channels:3,background:'#0c1729'}}).composite([
    {input:svg(W,H,header+footer),left:0,top:0},
    {input:crop,left:x0,top:78},{input:svg(w,h,grid),left:x0,top:78},
    {input:crop,left:x1,top:78},{input:svg(w,h,tiles),left:x1,top:78},
  ]).png().toBuffer();
}

export async function writeProofs(dir,root,{maps,report}) {
  mkdirSync(dir,{recursive:true});
  for (const [id,result] of Object.entries(report)) {
    const map=maps[id];
    writeFileSync(join(dir,id+'.png'),await render(join(root,map.art.image),map,result,id));
  }
  writeFileSync(join(dir,'report.json'),JSON.stringify(report,null,2));
}
