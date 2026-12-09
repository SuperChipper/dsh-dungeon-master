import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { attachableImageFor } from './inbound.ts';

const STATIC_PNG = fileURLToPath(new URL('../../docs/assets/icon.png', import.meta.url));
const ANIMATED_GIF = new URL('../media/fixtures/animated-two-frames.gif', import.meta.url);
const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore', timeout: 5000 }).status === 0;

describe('attachableImageFor', () => {
  it('keeps a static image exactly as given', async () => {
    const prepared = await attachableImageFor(STATIC_PNG, '');
    expect(prepared.path).toBe(STATIC_PNG);
    expect(prepared.note).toBeUndefined();
  });

  it.runIf(hasFfmpeg)('turns the animated GIF into a two-frame PNG sheet', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qqbot-gif-sheet-'));
    try {
      const gif = join(dir, 'animation.gif');
      copyFileSync(ANIMATED_GIF, gif);
      const prepared = await attachableImageFor(gif);
      expect(prepared.path).toBe(join(dir, 'animation_sheet.png'));
      expect(prepared.note).toContain('2 帧');
      expect(prepared.note).toContain('2x1 宫格');
      expect(prepared.note).toContain('从左到右');

      const png = readFileSync(prepared.path);
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      expect(png.readUInt32BE(16)).toBe(png.readUInt32BE(20) * 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to the original path when the file is unreadable', async () => {
    const missing = fileURLToPath(new URL('./does-not-exist.gif', ANIMATED_GIF));
    const prepared = await attachableImageFor(missing);
    expect(prepared.path).toBe(missing);
    expect(prepared.note).toBeUndefined();
  });
});
