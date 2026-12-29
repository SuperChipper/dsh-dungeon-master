/** 表单不会编辑的字段。读取时脱敏，写入时只对已提交的配置组回填。 */
type Fields = Record<string, unknown>;

/** 兼容旧面板和旧 patch。只删别名，避免空组经 Schema 补默认值覆盖已有设置。 */
export function removeLegacyReplyNames(config: Fields): void {
  const value = config.replyDesire;
  if (!value || typeof value !== 'object' || Array.isArray(value) || !('names' in value)) return;
  const { names: _names, ...rest } = value;
  if (Object.keys(rest).length) config.replyDesire = rest;
  else delete config.replyDesire;
}

function withoutLegacySpeakFields(value: Fields): Fields {
  const { elevenlabs, deepseek, gsvUrl, gsvSpeed, ...speak } = value;
  return speak;
}

export function configForPanel(current: Fields): Fields {
  const { appSecret, sing, asr, notes, ...config } = current;
  removeLegacyReplyNames(config);
  if (asr !== undefined) {
    const { fallback, ...rest } = asr as Fields;
    config.asr = {
      ...rest,
      apiKey: '', chatApiKey: '',
      ...(fallback === undefined ? {} : { fallback: { ...(fallback as Fields), apiKey: '' } }),
    };
  }
  for (const key of ['video', 'imageGen', 'speak']) {
    if (config[key] === undefined) continue;
    const group = config[key] as Fields;
    config[key] = { ...(key === 'speak' ? withoutLegacySpeakFields(group) : group), apiKey: '' };
  }
  if (notes !== undefined) {
    const { semantic, ...rest } = notes as Fields;
    config.notes = semantic === undefined ? rest : { ...rest, semantic: { ...(semantic as Fields), apiKey: '' } };
  }
  return config;
}

// 兼容已有 POST 协议，非空字符串允许更新，Schema 补出的空值保留原配置。
function keepIfBlank(next: unknown, previous: unknown): unknown {
  return typeof next === 'string' && next !== '' ? next : previous ?? '';
}

export function restoreHiddenFields(validated: Fields, current: Fields): Fields {
  const patch = { ...validated };
  if (patch.asr !== undefined) {
    const asr = patch.asr as Fields;
    const saved = current.asr as Fields | undefined;
    const fallback = asr.fallback as Fields;
    const savedFallback = saved?.fallback as Fields | undefined;
    patch.asr = {
      ...asr,
      apiKey: keepIfBlank(asr.apiKey, saved?.apiKey),
      chatApiKey: keepIfBlank(asr.chatApiKey, saved?.chatApiKey),
      fallback: { ...fallback, apiKey: keepIfBlank(fallback.apiKey, savedFallback?.apiKey) },
    };
  }
  for (const key of ['video', 'imageGen', 'speak']) {
    if (patch[key] === undefined) continue;
    const group = patch[key] as Fields;
    const saved = current[key] as Fields | undefined;
    patch[key] = {
      ...(key === 'speak' ? withoutLegacySpeakFields(group) : group),
      apiKey: keepIfBlank(group.apiKey, saved?.apiKey),
    };
  }
  if (patch.notes !== undefined) {
    const notes = patch.notes as Fields;
    const saved = current.notes as { semantic?: Fields } | undefined;
    patch.notes = { ...notes, semantic: { ...(notes.semantic as Fields), apiKey: saved?.semantic?.apiKey ?? '' } };
  }
  if (patch.cleanup !== undefined) {
    patch.cleanup = { ...(patch.cleanup as Fields), rules: (current.cleanup as Fields | undefined)?.rules ?? [] };
  }
  if (patch.modelFailover !== undefined) {
    const failover = patch.modelFailover as Fields;
    const saved = current.modelFailover as Fields | undefined;
    patch.modelFailover = {
      ...failover,
      primaryApiKeyEnv: keepIfBlank(failover.primaryApiKeyEnv, saved?.primaryApiKeyEnv),
      backupApiKeyEnv: keepIfBlank(failover.backupApiKeyEnv, saved?.backupApiKeyEnv),
    };
  }
  return patch;
}
