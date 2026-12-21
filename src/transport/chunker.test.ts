import { describe, expect, it } from 'vitest';
import { chunkMarkdownText, MARKDOWN_BYTE_LIMIT } from './chunker.ts';

describe('chunkMarkdownText', () => {
  it('保留短消息、空行和段落间的 CRLF，能整段放下时不跨段抢行', () => {
    const a = '引言\r\n第二行\r\n\r\n';
    const b = '第二段\r\n第三行\r\n';
    expect(chunkMarkdownText(a + b, 4500)).toEqual([a + b]);
    expect(chunkMarkdownText(a + b, 16)).toEqual([a, b]);
  });

  it('即使没有空行，放得下的代码块和表格也不拆散', () => {
    const intro = '普通介绍如下\n';
    const code = '```ts\ncode()\n```\n';
    const table = '|列|\n|---|\n|格|';
    expect(chunkMarkdownText(intro + code + table, 19)).toEqual([intro, code, table]);
  });

  it.each([
    ['长单行', '中文😀abc'.repeat(600), 4500],
    ['超长围栏', '```ts\n' + '👩🏽‍💻'.repeat(200) + '\n```', 201],
    ['多行表格', '|列|值|\n|---|---|\n' + '|例|数据|\n'.repeat(240), 200],
    ['超长单元格', '|首列|' + '值'.repeat(1500) + '|', 4500],
    ['超长组合字符', 'a' + '\u0301'.repeat(2200) + '尾', 200],
  ] as const)('%s：不丢内容、不产生孤立代理项，同时满足字限与字节预算', (_, text, limit) => {
    const chunks = chunkMarkdownText(text, limit);
    expect(chunks.join('')).toBe(text);
    for (const chunk of chunks) {
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk.length).toBeLessThanOrEqual(limit);
      expect(Buffer.byteLength(chunk)).toBeLessThanOrEqual(MARKDOWN_BYTE_LIMIT);
      expect(Buffer.from(chunk).toString('utf8')).toBe(chunk);
    }
  });

  it.each(['👩🏽‍💻', 'e\u0301', '🇨🇳'])('按字素边界分片：%s', (unit) => {
    const text = unit.repeat(7);
    const chunks = chunkMarkdownText(text, 100, 2 * Buffer.byteLength(unit) + 1);
    expect(chunks).toEqual([unit.repeat(2), unit.repeat(2), unit.repeat(2), unit]);
  });
});
