import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { onTestFinished } from 'vitest';
import { NoteMetricsStore } from '../src/notes/note-metrics.ts';

export function createNotesDir(files: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'notes-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, 'utf8');
  }
  return root;
}

export function openTestMetrics(path = join(createNotesDir(), 'metrics.json')) {
  const metrics = new NoteMetricsStore(path);
  onTestFinished(() => metrics.dispose());
  return metrics;
}
