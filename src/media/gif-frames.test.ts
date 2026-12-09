import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { countGifFrames } from './gif-sheet.ts';

const STATIC_PNG = new URL('../../docs/assets/icon.png', import.meta.url);
const ANIMATED_GIF = new URL('./fixtures/animated-two-frames.gif', import.meta.url);

describe('countGifFrames', () => {
  it('counts both frames in the animated GIF fixture', () => {
    expect(countGifFrames(readFileSync(ANIMATED_GIF))).toBe(2);
  });

  it('returns 0 for non-gif input', () => {
    expect(countGifFrames(readFileSync(STATIC_PNG))).toBe(0);
    expect(countGifFrames(Uint8Array.from([0x47, 0x49, 0x46]))).toBe(0);
  });
});
