import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES,
  matchesNativeMediaSignature,
  nativeMediaKindForPath,
  resolveNativeMediaRoute,
  saveLocalFileAttachment,
  saveVoiceAttachment,
  toFileContentBlock,
} from './native-media.ts';

function makeMp4Bytes(size = 32): Buffer {
  const buf = Buffer.alloc(Math.max(24, size), 0x11);
  buf.writeUInt32BE(24, 0);
  buf.write('ftypisom', 4, 'ascii');
  buf.writeUInt32BE(512, 12);
  buf.write('isommp41', 16, 'ascii');
  return buf;
}

function makeWavBytes(): Buffer {
  const buf = Buffer.alloc(44);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  return buf;
}

describe('native-media helpers', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it('recognizes supported audio/video extensions and verifies container magic bytes', () => {
    expect(nativeMediaKindForPath('clip.MP4')).toBe('video');
    expect(nativeMediaKindForPath('voice.m4a')).toBe('audio');
    expect(nativeMediaKindForPath('notes.txt')).toBeUndefined();

    expect(matchesNativeMediaSignature(makeMp4Bytes(), 'video/mp4')).toBe(true);
    expect(matchesNativeMediaSignature(makeWavBytes(), 'audio/wav')).toBe(true);
    expect(matchesNativeMediaSignature(Buffer.from('not a real mp4'), 'video/mp4')).toBe(false);
    expect(matchesNativeMediaSignature(Buffer.from('plain text'), 'audio/wav')).toBe(false);
  });

  it('stores a voice using a stream-only host and drops any original filename or path', async () => {
    const data = makeWavBytes();
    const saveFileStream = vi.fn(async (input: { data: AsyncIterable<Uint8Array>; name?: string }) => {
      const chunks: Uint8Array[] = [];
      for await (const chunk of input.data) chunks.push(chunk);
      expect(Buffer.concat(chunks)).toEqual(data);
      return { attachmentId: 'id', bytes: data.byteLength, name: input.name! };
    });
    const clip = { data, name: 'private/original.WAV' };
    expect(await saveVoiceAttachment({ saveFileStream }, clip, 1024)).toEqual({
      attachmentId: 'id', name: 'voice.wav', bytes: data.byteLength,
    });
    expect(await saveVoiceAttachment({ saveFileStream }, clip, 12)).toBeUndefined();
    expect(await saveVoiceAttachment({ saveFileStream }, { ...clip, name: 'file.mp4' }, 1024)).toBeUndefined();
    expect(saveFileStream).toHaveBeenCalledOnce();
  });

  it('resolves native media routes and limits from llm runtime', async () => {
    const llm = {
      resolveModelInfo: vi.fn(async (provider: string) => ({
        inputModalities: provider.startsWith('google') ? ['text', 'image', 'audio', 'video'] : ['text', 'image'],
      })),
      nativeMediaLimits: vi.fn((provider: string) =>
        provider === 'google-ai-studio'
          ? { inlineMaxBytes: DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES, maxBytes: 2 * 1024 * 1024 * 1024, supportsFilesApi: true }
          : undefined),
    };

    const official = await resolveNativeMediaRoute(llm, 'video', {
      session: { requestHeader: () => ({ config: { provider: 'google-ai-studio', model: 'gemini-3' } }) },
    });
    expect(official).toEqual({
      provider: 'google-ai-studio',
      model: 'gemini-3',
      limits: {
        inlineMaxBytes: DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES,
        maxBytes: 2 * 1024 * 1024 * 1024,
        supportsFilesApi: true,
      },
    });

    // Missing nativeMediaLimits falls back to 15 MiB inline cap without Files API.
    const proxy = await resolveNativeMediaRoute(llm, 'audio', {
      options: { provider: 'google-proxy', model: 'gemini-3' },
    });
    expect(proxy).toEqual({
      provider: 'google-proxy',
      model: 'gemini-3',
      limits: {
        inlineMaxBytes: DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES,
        maxBytes: DEFAULT_NATIVE_MEDIA_INLINE_MAX_BYTES,
        supportsFilesApi: false,
      },
    });

    const nonGoogle = await resolveNativeMediaRoute(llm, 'video', {
      options: { provider: 'deepseek', model: 'deepseek-chat' },
    });
    expect(nonGoogle).toBeUndefined();
  });

  it('saves valid local media files, rejects spoofed/oversized files, and supports streaming fallback', async () => {
    dir = mkdtempSync(join(tmpdir(), 'native-media-'));
    const validMp4 = join(dir, 'clip.mp4');
    const fakeMp4 = join(dir, 'fake.mp4');
    writeFileSync(validMp4, makeMp4Bytes(64));
    writeFileSync(fakeMp4, Buffer.from('not really an mp4'));

    const saveFile = vi.fn(async (input: { data: Uint8Array; name?: string }) => ({
      attachmentId: 'sha256:aaa',
      name: input.name ?? 'file',
      bytes: input.data.byteLength,
    }));
    const saved = await saveLocalFileAttachment({ saveFile }, validMp4, {
      maxBytes: 1024,
      verifySignature: true,
    });
    expect(saved).toEqual({ attachmentId: 'sha256:aaa', name: 'clip.mp4', bytes: 64 });
    expect(toFileContentBlock(saved!)).toEqual({
      type: 'file',
      attachment: { attachmentId: 'sha256:aaa', name: 'clip.mp4', bytes: 64 },
    });

    // Spoofed container bytes rejected before storing.
    expect(await saveLocalFileAttachment({ saveFile }, fakeMp4, { maxBytes: 1024, verifySignature: true })).toBeUndefined();
    // Oversized file rejected before storing.
    expect(await saveLocalFileAttachment({ saveFile }, validMp4, { maxBytes: 32, verifySignature: true })).toBeUndefined();

    // Streaming-only store receives chunks via saveFileStream.
    const streamedChunks: Uint8Array[] = [];
    const saveFileStream = vi.fn(async (input: { data: AsyncIterable<Uint8Array>; name?: string }) => {
      for await (const chunk of input.data) streamedChunks.push(chunk);
      const total = streamedChunks.reduce((sum, c) => sum + c.byteLength, 0);
      return { attachmentId: 'sha256:bbb', name: input.name ?? 'file', bytes: total };
    });
    const streamed = await saveLocalFileAttachment({ saveFileStream }, validMp4, {
      maxBytes: 1024,
      displayName: 'BV1test.mp4',
      verifySignature: true,
    });
    expect(streamed).toEqual({ attachmentId: 'sha256:bbb', name: 'BV1test.mp4', bytes: 64 });
    expect(saveFileStream).toHaveBeenCalledTimes(1);
  });
});
