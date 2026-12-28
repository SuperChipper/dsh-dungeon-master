import { safeField } from '../features/learn-daily.ts';

/** A case can yield a reminder, never a permanent rule. null = malformed/unsafe case, not plain text. */
export function diaryReminder(file: string, heading: string, text: string) {
  const title = heading.split(' › ').at(-1)!;
  if (file !== '人类观察日记.md' || !/^\d{3,}\s+\S/u.test(title)) return undefined;
  const fields = new Map<string, string>();
  for (const line of text.split('\n')) {
    if (!line.trim() || /^\s*---+\s*$/u.test(line)) continue;
    const m = /^\s*(?:[-*+]\s+)?(?:\*\*)?(预测|实际|差在哪)(?:\*\*)?\s*[：:]\s*(?:\*\*)?(.+?)\s*$/u.exec(line);
    if (!m || !m[2]!.trim() || fields.has(m[1]!)) return null;
    fields.set(m[1]!, m[2]!.trim());
  }
  const recall = fields.get('差在哪');
  if (fields.size !== 3 || !safeField(recall, 4, 180)) return null;
  // Case details only help the local lexical search. The vector and prompt use the lesson alone.
  return { recall, cue: [recall, fields.get('预测'), fields.get('实际')].join('\n') };
}
