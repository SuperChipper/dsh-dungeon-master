/** QQ 的 Markdown 超长拒绝不能靠 JS 字符数预防。保守预算，给群 @ 展开等留余量。 */
export const MARKDOWN_BYTE_LIMIT = 1800;

const FENCE = /^ {0,3}(`{3,}|~{3,})/;
const TABLE_LINE = /^\s*\|.*\|\s*$/;
const graphemes = new Intl.Segmenter('zh', { granularity: 'grapheme' });

/** 空行归前段；围栏和连续表格行作为独立块。换行符始终保留在原文中。 */
function* markdownBlocks(text: string): Generator<string> {
  const lines = text.split(/(?<=\n)/);
  let i = 0;
  while (i < lines.length) {
    const start = i;
    const first = lines[i++]!;
    const fence = FENCE.exec(first)?.[1];
    if (fence) {
      while (i < lines.length) {
        const line = lines[i++]!.trim();
        if (line.startsWith(fence) && /^(?:`+|~+)$/.test(line)) break;
      }
    } else if (TABLE_LINE.test(first)) {
      while (i < lines.length && TABLE_LINE.test(lines[i]!)) i++;
    } else {
      while (i < lines.length && lines[i]!.trim() && !FENCE.test(lines[i]!) && !TABLE_LINE.test(lines[i]!)) i++;
    }
    while (i < lines.length && !lines[i]!.trim()) i++;
    yield lines.slice(start, i).join('');
  }
}

/** 优先按段落/整块，再按行，超长单行按字素切分。所有片段直接拼接即原文。 */
export function chunkMarkdownText(text: string, limit: number, byteLimit = MARKDOWN_BYTE_LIMIT): string[] {
  const fits = (part: string): boolean => part.length <= limit && Buffer.byteLength(part) <= byteLimit;
  if (fits(text)) return [text];

  const chunks: string[] = [];
  let current = '';
  let bytes = 0;
  const flush = (): void => {
    if (current) chunks.push(current);
    current = '';
    bytes = 0;
  };
  const append = (part: string): void => {
    const size = Buffer.byteLength(part);
    if (current.length + part.length > limit || bytes + size > byteLimit) flush();
    current += part;
    bytes += size;
  };

  for (const block of markdownBlocks(text)) {
    if (fits(block)) {
      append(block);
      continue;
    }
    flush();
    for (const line of block.split(/(?<=\n)/)) {
      if (fits(line)) {
        append(line);
        continue;
      }
      for (const { segment } of graphemes.segment(line)) {
        if (fits(segment)) {
          append(segment);
          continue;
        }
        // 极长的组合字符本身就超过预算，退到码点，绝不从代理对中间切开。
        for (const point of segment) {
          if (!fits(point)) throw new RangeError('Markdown 分片预算不足以容纳一个 Unicode 码点');
          append(point);
        }
      }
    }
  }
  flush();
  return chunks;
}
