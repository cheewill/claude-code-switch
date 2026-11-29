// 模型名映射：把 Claude Code 发来的档位名（sonnet/opus/...）换成上游真实模型名。

const ONE_M_SUFFIX = /\s*\[1m\]\s*$/i;

export function stripOneM(model) {
  return model.replace(ONE_M_SUFFIX, '').trimEnd();
}

// 返回 { model: 发往上游的模型名, original, mapped, rule }
export function resolveModel(original, models = {}) {
  if (typeof original !== 'string' || original.length === 0) {
    return { model: original, original, mapped: false, rule: 'none' };
  }

  const stripped = stripOneM(original);
  // null 原型 + hasOwn：避免 toString/__proto__ 等键命中 Object.prototype 上的成员
  const source = models.exact && typeof models.exact === 'object' ? models.exact : {};
  const exact = Object.assign(Object.create(null), source);
  const exactHit = Object.hasOwn(exact, original)
    ? exact[original]
    : Object.hasOwn(exact, stripped)
      ? exact[stripped]
      : undefined;
  if (typeof exactHit === 'string' && exactHit) {
    return { model: exactHit, original, mapped: exactHit !== original, rule: 'exact' };
  }

  const tier = tierOf(stripped);
  let target = tier ? models[tier] : '';
  if (!target && tier === 'fable') target = models.opus || ''; // 与 Claude Code 的降级方向一致
  if (!target) target = models.default || '';
  if (!target) {
    return { model: stripped, original, mapped: stripped !== original, rule: 'strip' };
  }

  return { model: target, original, mapped: target !== original, rule: tier || 'default' };
}

function tierOf(model) {
  const m = model.toLowerCase();
  if (m.includes('fable')) return 'fable';
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('opus')) return 'opus';
  if (m.includes('sonnet')) return 'sonnet';
  return null;
}