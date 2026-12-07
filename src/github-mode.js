/** The modes that suppress immediate GitHub sync. Unset and "on" use normal sync. */
export function restrictedGitHubMode(value) {
  if (/^(0|off|false|no)$/i.test(value || '')) return 'off';
  if (value === 'defer') return 'defer';
  return null;
}

const MODE_RANK = { off: 2, defer: 1 };

/** Strictest GitHub mode across candidates, ordered off > defer > normal (null). */
export function strictestGitHubMode(...modes) {
  let best = null;
  let bestRank = 0;
  for (const raw of modes) {
    const mode = restrictedGitHubMode(raw);
    const rank = mode ? (MODE_RANK[mode] || 0) : 0;
    if (rank > bestRank) {
      bestRank = rank;
      best = mode;
    }
  }
  return best;
}
