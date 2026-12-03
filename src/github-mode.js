/** The modes that suppress immediate GitHub sync. Unset and "on" use normal sync. */
export function restrictedGitHubMode(value) {
  if (/^(0|off|false|no)$/i.test(value || '')) return 'off';
  if (value === 'defer') return 'defer';
  return null;
}
