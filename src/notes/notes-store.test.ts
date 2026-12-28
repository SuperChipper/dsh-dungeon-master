import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { NotesStore, chatKeyOf, chunkMarkdown, formatNotesHint, planNoteInjection, selectNotesForInjection, tokenize } from './notes-store.ts';
import { looksLikeCampaignNote } from './notes-tools.ts';
import { EmbeddingCache, type Embedder } from './embedding.ts';

const SAMPLE = [
  '# 大肥鱼小课堂 · 课堂笔记',
  '',
  '- 系列：卡布奇诺ultra《大肥鱼小课堂 DSH》',
  '',
  '## 一、逐集笔记',
  '',
  '### 04 这三句话已被人类拉黑',
  '- 新词：鱼八股——一眼就能看出是模板',
  '- 三句固定句式被公开拉黑',
  '',
  '### 08 哈哈哈哈',
  '- 两个哈 = 敷衍；四个以上才是真笑',
  '',
  '### 10 明天开家长会',
  '- 300 条全是好话 = 这孩子很活跃',
].join('\n');

function tempNotes(files: Record<string, string> = { '课堂笔记.md': SAMPLE }): string {
  const root = mkdtempSync(join(tmpdir(), 'notes-'));
  for (const [name, content] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, content, 'utf8');
  }
  return root;
}

const hintOptions = { topK: 2, maxChars: 600, minCoverage: 0.4 };

describe('tokenize', () => {
  it('中文取二字组，英文取小写词，单个数字保留', () => {
    expect(tokenize('鱼八股 DSH 第4集')).toEqual(['鱼八', '八股', 'dsh', '第', '4', '集']);
  });
});

describe('chunkMarkdown', () => {
  it('按 #/##/### 切段，带标题路径', () => {
    const chunks = chunkMarkdown('a.md', SAMPLE);
    expect(chunks.map((c) => c.heading)).toEqual([
      '大肥鱼小课堂 · 课堂笔记',
      '大肥鱼小课堂 · 课堂笔记 › 一、逐集笔记 › 04 这三句话已被人类拉黑',
      '大肥鱼小课堂 · 课堂笔记 › 一、逐集笔记 › 08 哈哈哈哈',
      '大肥鱼小课堂 · 课堂笔记 › 一、逐集笔记 › 10 明天开家长会',
    ]);
  });

  it('没有标题的文件用文件名当标题；标题跳级不出现 undefined', () => {
    expect(chunkMarkdown('dir/随手记.md', '一段话')[0]!.heading).toBe('随手记');
    expect(chunkMarkdown('x.md', '### 小节\n内容')[0]!.heading).toBe('x › x › 小节');
  });
});

describe('NotesStore.search', () => {
  it('追加到已有日记的仅检索案例仍可查，但不进入自动召回', () => {
    const file = '观察日记.md';
    const store = new NotesStore(tempNotes({ [file]: '# 观察日记\n\n## 旧记录\n无关内容。\n' }));
    const title = '误把引用当作态度';
    store.save({ file, title, content: '预测：在抱怨。实际：是引用。差在哪：先核对出处。', inject: 'search-only' });
    const hits = store.search(title, 5).filter(hit => hit.file === file && hit.heading.endsWith(title));
    expect(hits).toHaveLength(1);
    expect(hits[0]?.meta?.inject).toBe('search-only');
    expect(planNoteInjection(hits, { ...hintOptions, minCoverage: 0 }).text).toBe('');
  });

  it('按问题或长依据中的旧词命中同一节，自动召回总是带齐例外', () => {
    const recall = '本项目必要验收通过后可收尾。改动后重验受影响项，缺反例证据时补针对性检查。';
    const text = `召回正文：${recall}\n\n依据：${'原始记录。'.repeat(400)}\n旧错误代号 ZX741`;
    const store = new NotesStore(tempNotes());
    store.save({ title: '验收后还要重跑吗？', content: text, projects: ['app'], triggers: ['验收', 'ZX741'] });
    for (const query of ['刚验收完，要再跑一遍吗', '验收完我又改了一行，要再跑吗', 'ZX741']) {
      const hits = store.search(query, 5, undefined, { projects: ['app'] });
      expect(hits.filter(hit => hit.section)).toHaveLength(1);
      const plan = planNoteInjection(hits, hintOptions);
      expect(plan.items[0]?.snippet).toBe(recall);
      expect(plan.items[0]?.hit.text).toBe(text);
      expect(plan.text).toContain('app');
      expect(plan.text).not.toContain('原始记录');
    }
    expect(store.search('ZX741', 5, undefined, { projects: ['other'] })).toEqual([]);
  });

  it('整条计入 topK，第一条放不下时尝试下一条，精确计入渲染开销', () => {
    const store = new NotesStore(tempNotes({ 'rules.md': '# 规则\n## 长\n召回正文：' + '例外'.repeat(180) + '\n## 短\n召回正文：改动后重验。' }));
    const [long, short] = ['长', '短'].map(title => store.search(title).find(hit => hit.heading.endsWith(title))!);
    const hits = [long!, short!].map(hit => ({ ...hit, triggeredBy: ['规则'] }));
    const options = { ...hintOptions, topK: 1 };
    const cost = planNoteInjection(hits.slice(1), options).usedChars;
    expect(cost).toBeGreaterThan(0);
    expect(planNoteInjection(hits, { ...options, maxChars: cost }).items.map(i => i.snippet)).toEqual(['改动后重验。']);
    expect(planNoteInjection(hits, { ...options, maxChars: cost - 1 }).text).toBe('');
    expect(planNoteInjection(hits, { ...options, perNoteMaxChars: 8 }).items[0]?.snippet).toBe('改动后重验。');
  });
  it('按相关度返回段落', () => {
    const store = new NotesStore(tempNotes());
    const [top] = store.search('你还记得鱼八股是什么吗');
    expect(top!.heading).toContain('04 这三句话已被人类拉黑');
    expect(top!.file).toBe('课堂笔记.md');
  });

  it('递归索引子目录，跳过隐藏文件和非 md 文件', () => {
    const root = tempNotes({ 'sub/群.md': '# 群规\n周五晚上开黑', '.hidden.md': '# 开黑', 'x.txt': '开黑' });
    const hits = new NotesStore(root).search('开黑');
    expect(hits.map((h) => h.file)).toEqual(['sub/群.md']);
  });

  it('整段专名字面命中压过二字组分散命中的段', () => {
    const root = tempNotes({
      '修道.md': '# 修道心得\n沉钟声里修道，道院外沉钟又响，钟修好了；修道之人进度慢，进度靠修道。',
      '跑团.md': '# 沉钟修道院\n## 进度\n- 第 300 回合进入地下室',
    });
    const hits = new NotesStore(root).search('沉钟修道院现在什么进度');
    expect(hits[0]!.file).toBe('跑团.md');
    expect(hits[0]!.exact?.matched).toContain('沉钟修道院');
    // BM25 原本把分散命中的「修道心得」排第一
    expect(hits.find((h) => h.file === '修道.md')!.score).toBeGreaterThan(hits[0]!.score);
  });

  it('同样内容复制到两个文件只返回一份', () => {
    const hits = new NotesStore(tempNotes({ 'a.md': '# 开黑\n周五开黑', 'b.md': '# 开黑\n周五开黑' })).search('周五开黑');
    expect(hits.map((h) => h.file)).toEqual(['a.md']);
  });

  it('目录不存在时返回空', () => {
    expect(new NotesStore(join(tmpdir(), 'no-such-notes-dir-xyz')).search('任何')).toEqual([]);
  });

  it('私有笔记要求匹配身份；本机全库访问必须显式授权', () => {
    const root = tempNotes({
      '共享.md': '# 跑团入门\n沉钟修道院是新手模组',
      'chats/group_A/沉钟.md': '# 沉钟修道院\n队伍已升 2 级',
      'chats/group_B/沉钟.md': '# 沉钟修道院\n还没开团',
    });
    const store = new NotesStore(root);
    const files = (key?: string): string[] => store.search('沉钟修道院', 5, key).map((h) => h.file).sort();

    expect(files('group_A')).toEqual(['chats/group_A/沉钟.md', '共享.md']);
    expect(files('group_C')).toEqual(['共享.md']);
    expect(files(undefined)).toEqual(['共享.md']);
    expect(store.search('沉钟修道院', 5, undefined, { trustedLocal: true })).toHaveLength(3);
  });
});

describe('NotesStore methodology catalog', () => {
  it('groups inherited chunks, but retains explicitly indexed sections and differing conditions', () => {
    const store = new NotesStore(tempNotes({
      'manual.md': '---\ninject: index\nwhen: 整理实验\n---\n# 实验手册\n## 通则\n' + '正文证据。'.repeat(400)
        + '\n## 补充\n另一段。\n## 标记\n> 注入：目录\n独立规则。\n### 附录\n细节。\n## 特例\n> 何时：实验中断\n重建过程。\n## 事实\n> 注入：自动\n固定参数。',
      'mixed.md': '# 零散记录\n## 查询规则\n> 注入：目录 · 何时：首次查询\n独立记录。\n## 摘要\n日常记录。',
      'old.md': '---\ninject: index\nstatus: superseded\n---\n# 过期\n不适用。',
      'zero.md': '---\ninject: index\nbudget: 0\n---\n# 零预算\n不适用。',
      'hidden.md': '---\ninject: search-only\n---\n# 归档\n不适用。',
    }));
    expect(store.listIndexEntries().map(({ heading, when }) => [heading, when])).toEqual([
      ['实验手册', '整理实验'], ['实验手册 › 标记', '整理实验'], ['实验手册 › 特例', '实验中断'], ['零散记录 › 查询规则', '首次查询'],
    ]);
    const text = store.formatNotesIndex();
    expect(text).toContain('【方法论目录（按需查正文）】');
    expect(text).toContain('qqbot_notes(action="search", query="...")');
    expect(text).toContain('- 实验手册（何时：整理实验）');
    expect(text).not.toContain('正文证据');
    const maxChars = text.split('\n').slice(0, 3).join('\n').length;
    expect(store.listIndexEntries({}, { maxChars })).toHaveLength(1);
    expect(store.formatNotesIndex({}, { maxChars }).length).toBe(maxChars);
    expect(store.formatNotesIndex({}, { maxChars: 10 })).toBe('');
  });

  it('checks chat, project, persona, scene and model scope independently', () => {
    const store = new NotesStore(tempNotes({
      'chats/group_A/local.md': '---\ninject: index\n---\n# 本群方法\n适用本群。',
      'projects/app/workflow.md': '---\ninject: index\n---\n# 项目方法\n适用项目。',
      'persona.md': '---\ninject: index\npersonas: [DM]\nscenes: [dnd]\nmodels: [mimo]\n---\n# 行团方法\n适用当前主持。',
    }));
    const group = { chatKey: 'group_A', scenes: ['group'] as const, allowQueryProjectMatch: false };
    expect(store.formatNotesIndex()).toBe('');
    expect(store.formatNotesIndex(group)).toContain('- 本群方法 [仅本会话]');
    expect(store.listIndexEntries({ ...group, chatKey: 'group_B', unscoped: true })).toEqual([]);
    expect(store.formatNotesIndex(group)).not.toContain('项目方法');
    expect(store.formatNotesIndex({ ...group, projects: ['APP'] })).toContain('项目方法 [项目:app]');
    expect(store.formatNotesIndex({ scenes: ['local'], trustedLocal: true, sharedOnly: true, allowQueryProjectMatch: true })).toContain('项目方法');
    expect(store.formatNotesIndex({ scenes: ['c2c'], allowQueryProjectMatch: true })).not.toContain('本群方法');
    const dnd = { ...group, personas: ['dm'], scenes: ['group', 'dnd'] as const };
    expect(store.formatNotesIndex(dnd)).not.toContain('行团方法');
    expect(store.formatNotesIndex({ ...dnd, models: ['other'] })).not.toContain('行团方法');
    expect(store.formatNotesIndex({ ...dnd, models: ['mimo-v3'] })).toContain('行团方法');
  });

  it('only explicit operations or triggers inject the active index body, including on semantic hits', async () => {
    const store = new NotesStore(tempNotes({
      'manual.md': '---\ninject: index\nwhen: 校准雨量仪\ntriggers: [仪表校准口令]\noperations: [calibrate.run]\n---\n# 操作手册\n使用参考读数。',
      'hidden.md': '---\ninject: search-only\ntriggers: [仪表校准口令]\noperations: [calibrate.run]\n---\n# 归档\n旧读数。',
      'old.md': '---\ninject: index\nstatus: superseded\noperations: [calibrate.run]\n---\n# 过期\n原始读数。',
    }));
    const hits = store.search('校准雨量仪');
    expect(hits[0]?.file).toBe('manual.md');
    expect(hits[0]?.distinctiveMatched).toBeGreaterThan(1);
    expect(selectNotesForInjection(hits, hintOptions)).toEqual([]);
    expect(selectNotesForInjection(store.search('仪表校准口令'), hintOptions).map((h) => h.file)).toEqual(['manual.md']);
    expect(selectNotesForInjection(store.search('以前', 5, undefined, { operations: ['CALIBRATE.RUN'] }),
      { ...hintOptions, query: '以前' }).map((h) => h.file)).toEqual(['manual.md']);
    const embed = vi.fn<Embedder['embed']>(async (texts) => texts.map((text) => /校准雨量仪|标定设备/.test(text) ? [1, 0] : [0, 1]));
    store.setSemantic(new EmbeddingCache({ model: 'test', embed }, 1000));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(embed.mock.calls.flat(2)).toContain('操作手册\n校准雨量仪\n使用参考读数。\n仪表校准口令');
    const semantic = await store.searchHybrid('标定设备');
    expect(semantic[0]?.similarity).toBeCloseTo(1);
    expect(selectNotesForInjection(semantic, hintOptions)).toEqual([]);
  });

  it('retrieves an advertised project index from Chinese search without a project keyword, without weakening other scopes', async () => {
    const store = new NotesStore(tempNotes({
      'quant.md': '---\ninject: index\nprojects: [quant]\n---\n# 量化方法\n选股信号需要足够样本量。',
      'distractor.md': '# 温室台账\n气温变化时及时通风。',
      'auto.md': '---\nprojects: [quant]\n---\n# 量化参考\n选股信号用另一套参数。',
      'chats/c2c_OTHER/hidden.md': '---\ninject: index\nprojects: [quant]\n---\n# 量化私档\n选股信号的内部来源。',
      'dnd.md': '---\ninject: index\nprojects: [quant]\nscenes: [dnd]\n---\n# 量化团规\n选股信号只是剧情。',
      'persona.md': '---\ninject: index\nprojects: [quant]\npersonas: [other]\n---\n# 量化人设\n选股信号只是演绎。',
      'models.md': '---\ninject: index\nprojects: [quant]\nmodels: [mimo]\n---\n# 量化模型\n选股信号依赖模型。',
    }));
    const query = '量化 选股信号';
    const trusted = { allowQueryProjectMatch: true, scenes: ['c2c'] as const };
    const group = { allowQueryProjectMatch: false, scenes: ['group'] as const };
    expect(store.formatNotesIndex({ ...trusted, chatKey: 'c2c_OWNER' })).toContain('量化方法 [项目:quant]');
    const visible = store.search(query, 8, 'c2c_OWNER', trusted);
    expect(visible.map((hit) => hit.file)).toEqual(['quant.md']);
    expect(selectNotesForInjection(visible, hintOptions)).toEqual([]);
    expect(store.search(query, 8, 'group_A', group)).toEqual([]);
    expect(store.search('quant 量化 选股信号', 8, 'group_A', { ...group, unscoped: true })
      .map((hit) => hit.file)).not.toContain('quant.md');
    expect(store.search(query, 8, 'group_A', { ...group, projects: ['QUANT'] })
      .map((hit) => hit.file)).toEqual(expect.arrayContaining(['quant.md', 'auto.md']));

    const embed: Embedder['embed'] = async (texts) => texts.map((text) => /样本量|筛选证券/.test(text) ? [1, 0] : [0, 1]);
    store.setSemantic(new EmbeddingCache({ model: 'test', embed }, 1000));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.search('筛选证券', 8, 'c2c_OWNER', trusted)).toEqual([]);
    const semantic = await store.searchHybrid('筛选证券', 8, 'c2c_OWNER', trusted);
    expect(semantic[0]).toMatchObject({ file: 'quant.md', similarity: 1 });
    expect(await store.searchHybrid('筛选证券', 8, 'group_A', group)).toEqual([]);
  });
});

describe('NotesStore.searchHybrid', () => {
  it('编号观察日记：预测和实际可匹配，自动只提示差在哪，手搜还原留档', async () => {
    const file = '人类观察日记.md';
    const store = new NotesStore(tempNotes({ [file]: '# 人类观察日记\n' }));
    const raw = '预测：从拼写代号 PX917 反推译名。\n实际：称呼对应的代号是 ZY284。\n差在哪：先核对已经确认的称呼，不要猜译名。';
    store.save({ file, title: '041 称呼选择', content: raw, inject: 'search-only' });
    const auto = (q: string) => store.searchHybrid(q, 5, undefined, { forInjection: true });
    for (const q of ['拼写代号 PX917', '称呼对应的代号 ZY284', '不要猜译名']) {
      const hits = await auto(q);
      const plan = planNoteInjection(hits, hintOptions);
      expect(plan.items).toHaveLength(1);
      expect(plan.items[0]?.snippet).toBe('先核对已经确认的称呼，不要猜译名。');
      expect(plan.text).toContain('误判提醒');
      expect(JSON.stringify(hits)).not.toMatch(/从拼写代号|称呼对应的代号/);
      expect(plan.text).not.toMatch(/PX917|ZY284|预测：|实际：/);
      expect(planNoteInjection(hits, { ...hintOptions, perNoteMaxChars: 8 }).text).toBe('');
    }
    expect(planNoteInjection(await auto('人类观察日记'), hintOptions).text).toBe('');
    const manual = await store.searchHybrid('PX917');
    expect(manual[0]?.text).toBe(raw);
    expect(manual[0]?.meta?.inject).toBe('search-only');
    expect(store.search('041')[0]?.text).toBe(raw);
    expect(planNoteInjection(manual, hintOptions).text).toBe('');
    expect(store.listIndexEntries()).toEqual([]);
    expect(store.filterAutoInjectableSections(manual)).toHaveLength(1);
  });

  it('编号观察日记：兼容粗体与列表，不向向量通道发送原始案例，仍按范围和状态过滤', async () => {
    const file = '人类观察日记.md';
    // The semantic gate is relative to the median; a singleton cannot exceed itself.
    const store = new NotesStore(tempNotes({ [file]: '# 人类观察日记\n', '其他.md': '# 水池\n室温与水位。\n## 茶壶\n沸水。' }));
    const raw = '- **预测**：隐含代号 SRC857。\n- **实际**：另一个代号 DST276。\n- **差在哪**：先验证文件确实存在再发链接。';
    store.save({ file, title: '038 交付提醒', content: raw, inject: 'search-only', projects: ['demo'], triggers: ['生成交付链接'] });
    const inputs: string[] = [];
    store.setSemantic(new EmbeddingCache({ model: 'test', async embed(texts) {
      inputs.push(...texts);
      return texts.map(t => /先验证文件|确认产物可访问/.test(t) ? [1, 0] : [0, 1]);
    } }, 1000));
    const auto = (q: string, project = 'demo') => store.searchHybrid(q, 5, undefined, { forInjection: true, projects: [project] });
    await auto('生成交付链接');
    await new Promise(r => setTimeout(r, 0));
    expect(planNoteInjection(await auto('确认产物可访问'), hintOptions).text).toContain('先验证文件');
    expect(inputs.join(' ')).not.toMatch(/SRC857|DST276/);
    expect(await auto('生成交付链接', 'other')).toEqual([]);
    store.supersede({ file, heading: '人类观察日记 › 038 交付提醒', supersededBy: '新案例' });
    expect(planNoteInjection(await auto('以前生成交付链接'), hintOptions).text).toBe('');
  });

  it('编号观察日记：缺字段、非日记、私有同名、禁用预算与方法目录不获得提醒权限', async () => {
    const file = '人类观察日记.md';
    const raw = '预测：样本。\n实际：相反。\n差在哪：核对唯一编号再引用。';
    const store = new NotesStore(tempNotes({ [file]: '# 人类观察日记\n' }));
    const save = { file, content: raw, inject: 'search-only' as const, triggers: ['复核编号'] };
    store.save({ ...save, title: '001 字段缺失', content: '预测：样本。\n差在哪：核对唯一编号再引用。' });
    store.save({ ...save, title: '002 不可用', budgetChars: 0 });
    store.save({ ...save, title: '003 其他文件', file: '独立观察日记.md' });
    store.save({ ...save, title: '004 个人笔记', chatKey: 'c2c:demo' });
    store.save({ ...save, title: '005 混杂', content: raw + '\n差在哪：第二份。' });
    store.save({ ...save, title: '006 夹杂敏感数据', content: raw.replace('核对唯一编号再引用。', '请联系 sample@example.invalid 核对。') });
    store.save({ ...save, title: '待观察' });
    store.save({ file, title: '已批准的方法', content: '召回正文：确认后按需检索。', inject: 'index', when: '需要编号时' });
    const hits = await store.searchHybrid('复核编号', 20, 'c2c:demo', { forInjection: true });
    expect(planNoteInjection(hits, hintOptions).text).toBe('');
    expect(store.listIndexEntries().map(e => e.heading)).toEqual(['人类观察日记 › 已批准的方法']);
  });

  it('旧评测表格：案例名只供全文查，按结论召回时仍带后续限制', async () => {
    const store = new NotesStore(tempNotes({ 'a.md': [
      '# 转写评测', '|样本|结果|', '|---|---|', '|人物甲|正确|', '', '测试对象：人物乙', '',
      '结论：优先快速转写。', '', '例外：离线时换用本地引擎。',
    ].join('\n') }));
    const auto = (query: string) => store.searchHybrid(query, 4, undefined, { forInjection: true });
    expect(await auto('人物乙')).toHaveLength(0);
    expect(store.search('人物甲')[0]?.text).toContain('测试对象');
    const hint = planNoteInjection(await auto('快速转写'), hintOptions).text;
    expect(hint).toContain('离线时换用本地引擎');
    expect(hint).not.toContain('人物乙');
  });

  it('自动只匹配场景线索，手动仍可查展示正文和跨段依据', async () => {
    const store = new NotesStore(tempNotes({ 'a.md': [
      '# 检查流程', '检索线索：用户确认改稿措辞', '召回正文：核对交付物 XF012，讨论除外。',
      '', '依据：' + '记录。'.repeat(450), '', '旧案人物名阿莫迪 ZX940',
    ].join('\n') }));
    const auto = (q: string) => store.searchHybrid(q, 5, undefined, { forInjection: true });
    for (const q of ['阿莫迪', 'ZX940', 'XF012']) {
      expect(await auto(q)).toHaveLength(0);
      expect((await store.searchHybrid(q))[0]?.text).toContain('旧案人物名');
    }
    const plan = planNoteInjection(await auto('用户确认改稿措辞'), hintOptions);
    expect(plan.items.map(i => i.snippet)).toEqual(['核对交付物 XF012，讨论除外。']);
    expect(plan.text).not.toContain('ZX940');
  });

  it('没有专门线索时以召回正文匹配，显式触发仍生效，向量不读依据', async () => {
    const store = new NotesStore(tempNotes({ 'a.md': '# 词典\n> 触发：代称Z777\n\n召回正文：校验交付文件。\n\n依据：稀有样本ZZ901' }));
    const inputs: string[] = [];
    store.setSemantic(new EmbeddingCache({ model: 'test', async embed(texts) {
      inputs.push(...texts);
      return texts.map(t => /ZZ901|错误别名/.test(t) ? [1, 0] : [0, 1]);
    } }, 1000));
    const auto = (q: string) => store.searchHybrid(q, 4, undefined, { forInjection: true });
    expect(await auto('错误别名')).toEqual([]);
    expect(inputs.join(' ')).not.toContain('ZZ901');
    expect((await auto('代称Z777'))[0]?.triggeredBy).toContain('代称Z777');
    expect((await auto('交付文件'))[0]?.matched).toBeGreaterThan(0);
    expect(store.search('ZZ901')[0]?.text).toContain('稀有样本');
  });

  /** 假向量：按「概念词组」命中与否给分量，模拟同义/换说法 */
  const concepts = [['鱼八股', '套路', '模板'], ['家长会', '开会'], ['哈哈', '笑']];
  const conceptEmbedder = (fail = false): Embedder => ({
    model: 'fake',
    async embed(texts) {
      if (fail) throw new Error('offline');
      return texts.map((t) => concepts.map((words) => (words.some((w) => t.includes(w)) ? 1 : 0)));
    },
  });
  const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));
  const gate = { minSimilarity: 0.5, minMargin: 0.16 };

  it('关键词一个都没撞上的同义说法，靠语义一路召回并注入', async () => {
    const store = new NotesStore(tempNotes());
    const query = '说话很套路的那个梗';
    expect(store.search(query).some((h) => h.heading.includes('04'))).toBe(false);

    // 语义检索关闭时，覆盖率为 0 的段不注入
    expect(formatNotesHint(store.search(query, 4), hintOptions)).toBe('');

    store.setSemantic(new EmbeddingCache(conceptEmbedder(), 1000), gate);
    await flush();
    const hits = await store.searchHybrid(query, 4);
    expect(hits[0]!.heading).toContain('04 这三句话已被人类拉黑');
    expect(hits[0]!.similarity).toBeCloseTo(1);
    expect(formatNotesHint(hits, hintOptions)).toContain('04 这三句话已被人类拉黑');
    // 没过语义门槛的段不带 similarity
    expect(hits.slice(1).every((h) => h.similarity === undefined)).toBe(true);
  });

  it('接口失败时退回 BM25 + 精确匹配，结果与 search 一致', async () => {
    const store = new NotesStore(tempNotes());
    store.setSemantic(new EmbeddingCache(conceptEmbedder(true), 1000), gate);
    await flush();
    const query = '被人类拉黑的三句话是哪三句';
    expect(await store.searchHybrid(query, 4)).toEqual(store.search(query, 4));
  });

  it('没挂语义检索时等同于 search', async () => {
    const store = new NotesStore(tempNotes());
    expect(await store.searchHybrid('鱼八股', 4)).toEqual(store.search('鱼八股', 4));
  });
});

describe('NotesStore.save', () => {
  it('新建目录笔记写入 YAML，追加小节用引用行，明确 auto 可以覆盖继承的 index', () => {
    const root = tempNotes({});
    const store = new NotesStore(root);
    const when = '准备复盘：要比较两个方案';
    const initial = store.save({ title: '复盘规程', content: '比较原始证据。', inject: 'index', when });
    store.save({ file: initial.file, title: '故障重演', content: '使用隔离环境。', inject: 'index', when: '准备重演 · 原因未明' });
    store.save({ file: initial.file, title: '截止时间', content: '周四下午。', inject: 'auto' });
    const text = readFileSync(join(root, initial.file), 'utf8');
    expect(text).toMatch(/^---\ninject: index\nwhen: /);
    expect(text).toContain('注入：目录 · 何时：准备重演');
    expect(store.search('原始证据')[0]?.meta).toMatchObject({ inject: 'index', when });
    expect(store.search('故障重演')[0]?.meta).toMatchObject({ inject: 'index', when: '准备重演 · 原因未明' });
    expect(store.search('截止时间')[0]?.meta?.inject).toBe('auto');
    expect(store.listIndexEntries().map((e) => e.heading)).toEqual(['复盘规程', '复盘规程 › 故障重演']);
  });
  it('新标题建文件，带记录时间与来源；随后可检索到', () => {
    const root = tempNotes({});
    const store = new NotesStore(root);
    const result = store.save({ title: '群友小明', content: '小明养了一只橘猫叫团子', source: '群聊' });

    expect(result.created).toBe(true);
    expect(result.file).toBe('群友小明.md');
    const text = readFileSync(join(root, '群友小明.md'), 'utf8');
    expect(text).toMatch(/^# 群友小明\n\n> 记录于 \d{4}-\d{2}-\d{2} · 来源：群聊\n\n小明养了一只橘猫叫团子\n$/);
    expect(store.search('小明的猫叫什么')[0]!.file).toBe('群友小明.md');
  });

  it('指定已有文件时追加小节', () => {
    const root = tempNotes();
    const store = new NotesStore(root);
    const result = store.save({ title: '11 评论区的钓鱼佬', content: '先撒白米饭再喊鱼', file: '课堂笔记.md' });

    expect(result.created).toBe(false);
    expect(readFileSync(join(root, '课堂笔记.md'), 'utf8')).toContain('\n## 11 评论区的钓鱼佬\n');
  });

  it('文件名去掉路径穿越，补 .md', () => {
    const root = tempNotes({});
    const result = new NotesStore(root).save({ title: 't', content: 'c', file: '../../evil' });
    expect(result.file).toBe('evil.md');
  });

  it('空标题/空内容/超长内容报错', () => {
    const store = new NotesStore(tempNotes({}));
    expect(() => store.save({ title: ' ', content: 'x' })).toThrow();
    expect(() => store.save({ title: 'x', content: ' ' })).toThrow();
    expect(() => store.save({ title: 'x', content: 'a'.repeat(9000) })).toThrow(/过长/);
  });

  it('带 chatKey 时写到 chats/<会话>/ 下，只有该会话检索得到', () => {
    const root = tempNotes({});
    const store = new NotesStore(root);
    const key = chatKeyOf('group', 'A215');
    const result = store.save({ title: '沉钟修道院 队伍', content: '刻德温是战争牧师', chatKey: key });

    expect(result.message).toContain('只有本会话');
    expect(readFileSync(join(root, 'chats', 'group_A215', '沉钟修道院 队伍.md'), 'utf8')).toContain('刻德温');
    expect(store.search('刻德温是什么职业', 5, key)).toHaveLength(1);
    expect(store.search('刻德温是什么职业', 5, chatKeyOf('group', 'D609'))).toEqual([]);
  });

  it('人手改文件后重新索引（mtime/大小变化）', () => {
    vi.useFakeTimers();
    try {
      const root = tempNotes();
      const store = new NotesStore(root);
      expect(store.search('橘猫团子')).toEqual([]);
      writeFileSync(join(root, '新.md'), '# 猫\n橘猫团子', 'utf8');
      vi.advanceTimersByTime(5000);
      expect(store.search('橘猫团子')[0]!.file).toBe('新.md');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('formatNotesHint', () => {
  const store = new NotesStore(tempNotes());

  it.each([
    ['具体怎么改呢', '# 扫描仪驱动\n具体配置因设备而异。怎么接线见说明书。'],
    ['不过3.2好像就是Martin写的hh', '# 排班台账\n不过第 3 组和第 2 组都能轮班。好像就是纸上写的。'],
  ])('闲聊 %s 可以检索到撞词，但不因此自动注入', (query, note) => {
    const hits = new NotesStore(tempNotes({ 'unrelated.md': note })).search(query);
    expect(hits.map((hit) => hit.file)).toEqual(['unrelated.md']);
    expect(hits[0]).toMatchObject({ hasDistinctiveTerm: false, distinctiveMatched: 0 });
    expect(formatNotesHint(hits, hintOptions)).toBe('');
  });

  it('「顺带」不会把一个话题词凑成两词触发', () => {
    const hits = new NotesStore(tempNotes({ 'duty.md': '# 值班\n顺带帮忙登记水表。' })).search('顺带 说一下 水表');
    expect(hits[0]).toMatchObject({ matched: 2, distinctiveMatched: 1 });
    expect(formatNotesHint(hits, hintOptions)).toBe('');
  });

  it('「那还得顺带整理已有笔记」不自动召回只撞上已有和笔记的唱歌服务', () => {
    const store = new NotesStore(tempNotes({ 'voice.md': '# 异步唱歌服务\n已有缓存可复用；保存失败时见排查笔记。' }));
    const hits = store.search('那还得顺带整理已有笔记');
    expect(hits[0]).toMatchObject({ file: 'voice.md', matched: 2, distinctiveMatched: 1 });
    expect(store.search('已有')[0]?.file).toBe('voice.md');
    expect(formatNotesHint(hits, hintOptions)).toBe('');
  });

  it('笔记整理仍计作话题', () => {
    const hits = new NotesStore(tempNotes({ 'workflow.md': '# 学习\n笔记应当及时整理。' })).search('笔记整理');
    expect(hits[0]?.distinctiveMatched).toBe(2);
    expect(formatNotesHint(hits, hintOptions)).toContain('笔记应当及时整理');
  });

  it('相关问题注入片段', () => {
    const hint = formatNotesHint(store.search('被人类拉黑的三句话是哪三句', 4), hintOptions);
    expect(hint).toContain('[共享笔记 · 可能相关]');
    expect(hint).toContain('04 这三句话已被人类拉黑');
  });

  it('只撞上一个词的短消息不注入', () => {
    expect(formatNotesHint(store.search('哈哈哈哈', 4), hintOptions)).toBe('');
    expect(formatNotesHint(store.search('今天吃什么', 4), hintOptions)).toBe('');
  });

  it('引号原文强命中时，闲聊词拉低覆盖率也照样注入', () => {
    // 「明天」「家长会」在别的段里出现过，算进覆盖率分母
    const query = '明天开家长会的时候想起来那个「鱼八股」是什么';
    const hits = store.search(query, 4);
    expect(hits[0]!.coverage).toBeLessThan(hintOptions.minCoverage);
    expect(formatNotesHint(hits, hintOptions)).toContain('04 这三句话已被人类拉黑');
  });

  it('本会话私有笔记标成 [本会话]，不暴露目录名', () => {
    const scoped = new NotesStore(tempNotes({ 'chats/group_A/团.md': '# 沉钟修道院\n队伍已升两级，下次开矿坑' }));
    const hint = formatNotesHint(scoped.search('沉钟修道院下次开哪里', 4, 'group_A'), hintOptions);
    expect(hint).toContain('- [本会话] 团.md › 沉钟修道院');
    expect(hint).not.toContain('group_A');
  });

  it('按 maxChars 截断', () => {
    const hint = formatNotesHint(store.search('明天开家长会怎么办', 4), { ...hintOptions, maxChars: 80, topK: 1 });
    expect(hint.length).toBeLessThanOrEqual(80);
    expect(hint).toBe('');
  });
});

describe('looksLikeCampaignNote', () => {
  it('跑团存档/约定默认只记到本会话', () => {
    expect(looksLikeCampaignNote('沉钟修道院跑团 · DM 操作约定', '默认先上引导术')).toBe(true);
    expect(looksLikeCampaignNote('2 级队伍配置', '一环位 3 个，20 HP')).toBe(true);
  });

  it('普通梗和知识不算', () => {
    expect(looksLikeCampaignNote('网络缩写小抄', 'ltp、admin、php 的意思')).toBe(false);
    expect(looksLikeCampaignNote('奶蛙迷因档案', '2026 年初在 B 站爆红')).toBe(false);
  });
});

describe('范围隔离、新旧冲突、触发依据与注水预算', () => {
  it('同文件的论文材料和其他参考章节不是互相更新', () => {
    const store = new NotesStore(tempNotes({
      // Keep paper terms uncommon enough to qualify as distinctive in the full corpus.
      ...Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`other-${i}.md`, '# 其他主题\n海岸线地理。'])),
      'reference.md': '# 私人资料\n## 论文材料\n> date: 2026-09-01\n论文 UKCIP 初稿放资料夹。\n'
        + '## Overleaf 克隆位置\n> date: 2026-10-01\n论文 UKCIP 项目从镜像克隆。\n'
        + '## 合作论文对账约定\n> date: 2026-10-02\n论文 UKCIP 成员按账单转款。',
    }));
    const hits = store.search('论文材料');
    expect(hits).toHaveLength(3);
    expect(hits.find((hit) => hit.heading.endsWith('论文材料'))?.conflicts).toBeUndefined();
  });

  it('跨文件的 AI、年份和通用元数据不计作更新证据', () => {
    const store = new NotesStore(tempNotes({
      'old.md': '---\ndate: 2026-10-01\n---\n# AI 二创观察（2026-10）\n记录、总结、备忘：视频画风变化。',
      'new.md': '---\ndate: 2026-11-01\n---\n# AI 写作观察（2026-11）\n记录、总结、备忘：限制重复句式。',
    }));
    const hits = store.search('AI 2026 观察');
    expect(hits).toHaveLength(2);
    expect(hits.find((hit) => hit.file === 'old.md')?.conflicts).toBeUndefined();
  });

  it('跨文件标题有相同词但全文重叠很少时，不标为更新证据', () => {
    const store = new NotesStore(tempNotes({
      'old.md': '---\ndate: 2026-10-01\n---\n# AI 绘画\n语料、像素。镜头赤道辽阔海洋岛屿大陆云层山峰松林火山河流泥土冻原雨季。',
      'new.md': '---\ndate: 2026-11-01\n---\n# AI 绘画\n语料、像素。乐器鼓点节奏钢琴管风琴弦乐小提琴音乐会音箱演奏指挥交响乐。',
    }));
    const hits = store.search('AI 绘画');
    expect(hits).toHaveLength(2);
    expect(hits.find((hit) => hit.file === 'old.md')?.conflicts).toBeUndefined();
  });

  it.each(['方法论', '怎么'])('不把跨文件的泛词「%s」当作更新证据', (generic) => {
    const store = new NotesStore(tempNotes({
      'old.md': `---\ndate: 2026-10-01\n---\n# ${generic} · 胶卷冲洗\n具体可以怎么做？暗房要关灯。`,
      'new.md': `---\ndate: 2026-10-03\n---\n# ${generic} · 室内栽培\n具体可以怎么做？番茄要浇水。`,
    }));
    const hits = store.search(generic);
    expect(hits.map((hit) => hit.file)).toEqual(expect.arrayContaining(['old.md', 'new.md']));
    expect(hits.find((hit) => hit.file === 'old.md')?.conflicts).toBeUndefined();
  });

  it('保留标题和正文高度相近的跨文件更新证据，以及同文件的话题更新', () => {
    const store = new NotesStore(tempNotes({
      'old.md': '---\ndate: 2026-10-01\n---\n# 雨量仪校准流程\n采集参考数据，旧周期是每十日。',
      'new.md': '---\ndate: 2026-10-03\n---\n# 雨量仪校准规程\n采集参考数据，新周期是每三日。',
      'diary.md': '# 日记\n## 潮汐表（旧）\n> date: 2026-10-01\n潮汐表放在抽屉。\n## 潮汐表（新）\n> date: 2026-10-03\n潮汐表已经移到架上。',
    }));
    expect(store.search('雨量仪校准').find((hit) => hit.file === 'old.md')?.conflicts)
      .toContainEqual(expect.objectContaining({ file: 'new.md', relation: 'newer-evidence' }));
    expect(store.search('潮汐表').find((hit) => hit.heading.endsWith('（旧）'))?.conflicts)
      .toContainEqual(expect.objectContaining({ heading: '日记 › 潮汐表（新）', relation: 'newer-evidence' }));
  });
  it('通用教训跨模型跨会话可用；项目笔记只在对应项目或授权点名时命中；角色设定按人设与场景隔离', () => {
    const root = tempNotes({
      '通用工程教训.md': '# 可靠Agent协作\n\n> 记录于 2026-11-13 · 来源：私聊\n\n完成状态必须对应真实证据，禁止用估计值冒充实测。',
      'projects/voice-lab/破音定位.md': '---\nprojects: [voice-lab]\ntriggers: [RVC破音, hp5]\ndate: 2026-11-04\nsource: 私聊\n---\n# RVC 高音破音真因\n干声混有和声时先用 --lead-back hp5 拆主唱。',
      '哈基米角色口癖.md': '---\npersonas: [哈基米]\nscenes: [group]\ndate: 2026-11-10\n---\n# 哈基米猫猫演绎\n被叫小笨猫会炸毛哈气，禁止使用霸总八股腔。',
    });
    const store = new NotesStore(root);

    // 1. 通用教训在不同会话、不同模型下都能检索
    const genA = store.search('真实证据 估计值', 5, 'group_X', { projects: ['dsh-qqbot'], models: ['claude'], scenes: ['group'] });
    const genB = store.search('真实证据 估计值', 5, 'c2c_Y', { projects: ['voice-lab'], models: ['deepseek'], scenes: ['c2c'] });
    expect(genA[0]!.file).toBe('通用工程教训.md');
    expect(genA[0]!.scopeLabel).toBe('跨会话通用');
    expect(genB[0]!.file).toBe('通用工程教训.md');

    // 2. 项目笔记：在无关项目和受限群聊里不命中；在 voice-lab 或授权点名时命中
    expect(store.search('高音破音怎么修 hp5', 5, 'group_X', { projects: ['dsh-qqbot'], scenes: ['group'], allowQueryProjectMatch: false })).toEqual([]);
    expect(store.search('voice-lab 高音破音 hp5', 5, 'group_X', { projects: ['dsh-qqbot'], scenes: ['group'], allowQueryProjectMatch: false })).toEqual([]);
    const inProj = store.search('高音破音怎么修', 5, undefined, { projects: ['voice-lab'], scenes: ['local'] });
    expect(inProj[0]!.file).toBe('projects/voice-lab/破音定位.md');
    expect(inProj[0]!.scopeLabel).toBe('项目:voice-lab');
    const byQuery = store.search('voice-lab 高音破音', 5, 'c2c_OWNER', { allowQueryProjectMatch: true, scenes: ['c2c'] });
    expect(byQuery[0]!.file).toBe('projects/voice-lab/破音定位.md');

    // 3. 角色演绎：只在匹配人设 + 场景启用
    expect(store.search('小笨猫 霸总八股', 5, 'group_X', { personas: ['大肥鱼'], scenes: ['group'] })).toEqual([]);
    expect(store.search('小笨猫 霸总八股', 5, 'c2c_X', { personas: ['哈基米'], scenes: ['c2c'] })).toEqual([]);
    const rpHit = store.search('小笨猫 霸总八股', 5, 'group_X', { personas: ['哈基米'], scenes: ['group'] });
    expect(rpHit[0]!.file).toBe('哈基米角色口癖.md');
    expect(rpHit[0]!.scopeLabel).toContain('人设:哈基米');
  });

  it('过期结论保留日期与来源，默认不自动注入，旧词检索时补召回并优先新记录；问历史时放行', () => {
    const root = tempNotes({
      '旧whisper方案.md': '# 本机 whisper 转写\n\n> 记录于 2026-10-28 · 来源：私聊\n\n本地启动 whisper.cpp 监听 127.0.0.1:8080 跑转写服务。',
      '新音频链路.md': '---\ndate: 2026-11-05\nsource: 私聊\nsupersedes: 旧whisper方案.md\n---\n# 当前音频转写链路\n已改用 qqbot_transcribe 直传云端接口转写，不再开本地服务。',
    });
    const store = new NotesStore(root);

    // 用旧词（8080 / whisper.cpp）搜：新记录虽然没写 8080，仍被替代关系补召回并排第一；旧记录带冲突提醒且不自动注入
    const hits = store.search('whisper.cpp 8080 怎么转写');
    expect(hits[0]!.file).toBe('新音频链路.md');
    expect(hits[0]!.why).toContain('替代旧记录');
    const oldHit = hits.find((h) => h.file === '旧whisper方案.md')!;
    expect(oldHit.meta?.status).toBe('superseded');
    expect(oldHit.meta?.date).toBe('2026-10-28');
    expect(oldHit.meta?.source).toBe('私聊');
    expect(oldHit.conflicts?.[0]).toMatchObject({ file: '新音频链路.md', relation: 'superseded-by' });

    const injected = selectNotesForInjection(hits, { topK: 2, minCoverage: 0.4, query: 'whisper.cpp 8080 怎么转写' });
    expect(injected.map((h) => h.file)).toEqual(['新音频链路.md']);

    // 明确问历史沿革时，允许把旧记录注入参考并附带冲突提醒
    const histHint = formatNotesHint(hits, { topK: 2, maxChars: 600, minCoverage: 0.2, query: '之前旧版 whisper 怎么跑的' });
    expect(histHint).toContain('旧whisper方案.md');
    expect(histHint).toContain('⚠️已过期·2026-10-28·私聊');
    expect(histHint).toContain('⚠️ 冲突提醒：已被《新音频链路.md');
  });

  it('跨文件的删除说明不让仅正文偶然撞词的笔记变过期', () => {
    const store = new NotesStore(tempNotes({
      'notes.md': '# 长期记忆方法论\n> date: 2026-10-01\n让笔记保持有效，按主题召回。',
      'chat.md': '# 每日群聊摘要已删除\n> date: 2026-10-02\n已删除。曾考虑这些摘要是否有效，以及如何召回。',
    }));
    const hits = store.search('如果要让笔记有效召回方法论你觉得有什么方法');
    expect(hits.map((hit) => hit.file).sort()).toEqual(['chat.md', 'notes.md']);
    expect(hits.find((hit) => hit.file === 'notes.md')?.conflicts).toBeUndefined();
  });

  it('未标过期的同主题新旧笔记自动识别 deprecated-by 与 newer-evidence 冲突', () => {
    const root = tempNotes({
      '旧流程.md': '# 语音转写流程\n\n> 记录于 2026-10-28 · 来源：私聊\n\n通过本地 whisper 服务监听端口完成视频音轨抽帧与转写。',
      '新流程.md': '# 音频转写当前链路\n\n> 记录于 2026-11-05 · 来源：私聊\n\n2026-11-05 整体重写：原有本地 whisper 服务已退役，视频音轨改由云端转写接口完成。',
    });
    const store = new NotesStore(root);
    const hits = store.search('本地 whisper 视频音轨转写');
    expect(hits[0]!.file).toBe('新流程.md');
    const oldHit = hits.find((h) => h.file === '旧流程.md')!;
    expect(oldHit.conflicts?.some((c) => c.file === '新流程.md' && c.relation === 'deprecated-by')).toBe(true);
    const hint = formatNotesHint(hits, { topK: 2, maxChars: 800, minCoverage: 0.4 });
    expect(hint).toContain('⚠️ 冲突提醒：新记录《新流程.md');
  });

  it('大库下纯泛化高频词不自动注入，显式 triggers 与高区分度词正常注入', () => {
    const files: Record<string, string> = {};
    for (let i = 1; i <= 9; i++) {
      files[`泛化${i}.md`] = `# 测试报告 ${i}\n\n我们今天做了系统测试和日志核对工作。`;
    }
    files['专属触发.md'] = '---\ntriggers: [RVC破音]\n---\n# 测试报告补充\n\n先分离和声再检查日志。';
    const store = new NotesStore(tempNotes(files));

    // 只命中高频词（在 >= 90% 段里都出现的「测试」「系统」「日志」）：大库门控拦下不自动注入
    const weakHits = store.search('系统测试日志核对');
    expect(weakHits.length).toBeGreaterThan(0);
    expect(weakHits[0]!.hasDistinctiveTerm).toBe(false);
    expect(selectNotesForInjection(weakHits, { topK: 2, minCoverage: 0.4 })).toEqual([]);

    // 命中显式触发词「RVC破音」：直接放行并说明触发依据
    const trigHits = store.search('RVC破音 日志怎么看');
    expect(trigHits[0]!.file).toBe('专属触发.md');
    expect(trigHits[0]!.triggeredBy).toContain('RVC破音');
    expect(trigHits[0]!.why).toContain('触发词「RVC破音」');
    expect(selectNotesForInjection(trigHits, { topK: 2, minCoverage: 0.4 }).map((h) => h.file)).toEqual(['专属触发.md']);
  });

  it('注水式预算分配不浪费短段配额，并遵守 inject=search-only 与 budgetChars', () => {
    const shortText = '短提示：先核对凭证。';
    const longText = `长规约：${'甲乙丙丁'.repeat(110)}`; // 约 444 字
    const root = tempNotes({
      'a短.md': `# 凭证核对\n\n${shortText}`,
      'b长.md': `# 长工程规约\n\n${longText}`,
      'c仅搜.md': '---\ninject: search-only\n---\n# 仅检索归档\n\n凭证核对历史背景长篇记录。',
      'd单条限.md': '---\nbudgetChars: 100\n---\n# 单条预算规约\n\n凭证核对单条限制：' + '戊己庚辛'.repeat(50),
    });
    const store = new NotesStore(root);
    const hits = store.search('凭证核对 工程规约', 5);
    expect(hits.some((h) => h.file === 'c仅搜.md')).toBe(true);

    // c仅搜 不进自动注入；总预算 500 字，a短 只占 ~10 字，b长 能吃到 ~490 字，不会被均分拦腰截到 250 字
    const plan = planNoteInjection(hits.filter((h) => h.file !== 'd单条限.md'), {
      topK: 2,
      maxChars: 500,
      minCoverage: 0.3,
    });
    expect(plan.items.map((i) => i.hit.file)).not.toContain('c仅搜.md');
    const longItem = plan.items.find((i) => i.hit.file === 'b长.md')!;
    expect(longItem.snippet.length).toBeGreaterThan(200);
    expect(plan.usedChars).toBe(plan.text.length);
    expect(plan.text.length).toBeLessThanOrEqual(500);
    expect(plan.text).toContain('适用:');

    // 单条 budgetChars=100 生效
    const singlePlan = planNoteInjection(hits.filter((h) => h.file === 'd单条限.md'), {
      topK: 2,
      maxChars: 500,
      minCoverage: 0.3,
    });
    expect(singlePlan.items[0]!.snippet.length).toBeLessThanOrEqual(101);
  });
});


describe('additive operations and safe replacement', () => {
  it('operation tags add candidates without excluding background or semantic recall', async () => {
    const store = new NotesStore(tempNotes({
      'operation.md': '---\noperations: [notes.search]\n---\n# Pipeline\nA completely unrelated operational instruction.',
      'background.md': '# Background\nRemember the orange cat.',
      'other.md': '---\noperations: [other.action]\n---\n# Other\nThe orange cat likes fish.',
    }));
    const hits = store.search('orange cat', 8, 'group_A', { operations: ['NOTES.SEARCH'] });
    expect(hits.map((h) => h.file)).toEqual(expect.arrayContaining(['operation.md', 'background.md', 'other.md']));
    const tagged = hits.find((h) => h.file === 'operation.md')!;
    expect(tagged.operationMatches).toEqual(['notes.search']);
    expect(tagged.why).toContain('notes.search');
    expect(store.search('', 5, 'group_A', { operations: ['notes.search'] })[0]?.file).toBe('operation.md');
    expect(selectNotesForInjection([tagged], { topK: 1, minCoverage: 1 })).toHaveLength(1);
    expect(store.search('orange cat').map((h) => h.file)).toContain('other.md');
    store.setSemantic(new EmbeddingCache({ model: 'test', async embed(texts) { return texts.map((t) => t.includes('orange') || t.includes('feline') ? [1, 0] : [0, 1]); } }, 1000), { minSimilarity: 0.5, minMargin: 0 });
    await new Promise((r) => setTimeout(r, 0));
    const semantic = await store.searchHybrid('feline', 8, 'group_A', { operations: ['notes.search'] });
    expect(semantic.find((h) => h.file === 'background.md')?.similarity).toBeCloseTo(1);
  });

  it('private replacements cannot suppress shared or other-chat evidence or disclose target metadata', () => {
    const store = new NotesStore(tempNotes({
      'shared.md': '# Orange cat\nShared orange cat evidence.',
      'chats/group_A/private.md': '---\nscope: {chatKey: group_B}\nsupersedes: shared.md\n---\n# Hidden replacement\n> 范围：chat=group_B\n\nOrange cat private secret.',
      'chats/group_B/old.md': '---\nsupersededBy: chats/group_A/private.md\n---\n# Old cat\nOrange cat older evidence.',
    }));
    const own = store.search('orange cat', 8, 'group_A');
    expect(own.map((h) => h.file)).toContain('chats/group_A/private.md');
    const other = store.search('orange cat', 8, 'group_B');
    expect(other.map((h) => h.file)).not.toContain('chats/group_A/private.md');
    expect(other.find((h) => h.file === 'shared.md')?.meta?.status).toBe('active');
    expect(other.find((h) => h.file === 'chats/group_B/old.md')?.meta?.status).toBe('active');
    expect(JSON.stringify(other)).not.toContain('private.md');
    expect(store.search('orange cat', 8).every((h) => !h.file.startsWith('chats/'))).toBe(true);
  });

  it('same-chat qualified replacement is recalled only for that chat', () => {
    const store = new NotesStore(tempNotes({
      'chats/group_A/old.md': '# Original\nOrange cat old workflow.',
      'chats/group_A/new.md': '---\nsupersedes: chats/group_A/old.md\n---\n# Current\nUse the updated process.',
      'chats/group_B/old.md': '# Original\nOrange cat independent workflow.',
    }));
    const own = store.search('orange cat', 8, 'group_A');
    expect(own[0]?.file).toBe('chats/group_A/new.md');
    expect(own.find((h) => h.file.endsWith('/old.md'))?.meta?.status).toBe('superseded');
    const other = store.search('orange cat', 8, 'group_B');
    expect(other[0]?.file).toBe('chats/group_B/old.md');
    expect(other[0]?.meta?.status).toBe('active');
    expect(JSON.stringify(other)).not.toContain('group_A');
  });

  it('project-specific replacement does not suppress general evidence even in the matching project', () => {
    const store = new NotesStore(tempNotes({
      'general.md': '# Orange cat\nOriginal orange cat convention.',
      'projects/app/new.md': '---\nsupersedes: general.md\n---\n# New rule\nNew project convention.',
    }));
    expect(store.search('orange cat', 5, 'group_A', { projects: ['app'] })[0]?.meta?.status).toBe('active');
  });

  it('ambiguous bare headings do not replace multiple files; qualified references still work', () => {
    const root = tempNotes({
      'a.md': '# Same heading\nOrange cat original A.',
      'b.md': '# Same heading\nOrange cat original B.',
      'new.md': '---\nsupersedes: Same heading\n---\n# New rule\nUpdated evidence.',
    });
    const store = new NotesStore(root);
    expect(store.search('orange cat', 8).filter((h) => h.meta?.status === 'superseded')).toEqual([]);
    store.save({ title: 'Qualified replacement', content: 'Now updated.', supersedes: ['a.md › Same heading'] });
    const hits = store.search('orange cat', 8);
    expect(hits.find((h) => h.file === 'a.md')?.meta?.status).toBe('superseded');
    expect(hits.find((h) => h.file === 'b.md')?.meta?.status).toBe('active');
  });

  it('full rendered budget includes long provenance, headings, explanations and conflicts', () => {
    const hit = { file: 'file'.repeat(100) + '.md', heading: 'heading'.repeat(100), text: 'body '.repeat(400), score: 1, coverage: 1, matched: 5, why: 'reason'.repeat(300), scopeLabel: 'scope'.repeat(200), conflicts: [{ file: 'replacement'.repeat(200), heading: 'target'.repeat(100), relation: 'newer-evidence' as const }] };
    for (const maxChars of [0, 30, 80, 300, 800, 1200]) {
      const plan = planNoteInjection([hit], { topK: 2, maxChars, minCoverage: 0 });
      expect(plan.text.length).toBeLessThanOrEqual(maxChars);
      expect(plan.usedChars).toBe(plan.text.length);
      for (const item of plan.items) expect(plan.text).toContain(item.snippet);
    }
    const plan = planNoteInjection([hit], { topK: 1, maxChars: 800, minCoverage: 0 });
    expect(plan.items).toHaveLength(1);
    expect(plan.text).toContain('触发:');
    expect(plan.text).toContain('冲突提醒');
  });
});
