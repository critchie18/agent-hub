const HANDLE = /(?<!\\)(?<escapes>\\*)(?<![\w@])@(?<handle>[a-z0-9][\w-]*(?:\/[a-z0-9][\w-]*)?)/;
// Keep existing Markdown code and URLs intact. Match a fence's full opening run so a shorter
// closing run does not end it, and only pair inline delimiters of the same length.
const FENCE = /^ {0,3}(?=`{3,}[^`\r\n]*\r?\n|~{3})(?<fence>(?<mark>`|~)\k<mark>{2,})(?!\k<mark>)[^\r\n]*\r?\n[\s\S]*?(?:^ {0,3}\k<fence>\k<mark>*[ \t]*\r?$|(?![\s\S]))/;
const CODE_SPAN = /(?<![\\`])(?<ticks>`+)(?!`)[^\r\n]*?(?<!`)\k<ticks>(?!`)/;
const URL = /\bhttps?:\/\/[^\s<>`()[\]]+/;
const TOKENS = new RegExp([FENCE, CODE_SPAN, URL, HANDLE].map((pattern) => pattern.source).concat('(?<stray>`+)').join('|'), 'gim');

/** Handles in Markdown prose, in order, including any that the configuration allows. */
export function githubHandles(text) {
  return [...String(text ?? '').matchAll(TOKENS)].flatMap(({ groups }) => groups.handle ? [groups.handle] : []);
}

/** Format mentions for the destination repo. An explicit allowlist replaces the owner default. */
export function neutralizeGitHubMentions(text, owner, allowlist) {
  const handles = Array.isArray(allowlist) ? allowlist : [owner];
  const allowed = new Set(handles.filter((handle) => typeof handle === 'string')
    .map((handle) => handle.trim().replace(/^@/, '').toLowerCase()));
  const matches = [...text.matchAll(TOKENS)];
  // When the source has a stray backtick run, new spans must use a different delimiter so
  // that a stray run cannot pair with the opening delimiter and expose the handle.
  let ticks = '`';
  if (matches.some(({ groups }) => groups.stray)) {
    for (const [run] of text.matchAll(/`+/g)) {
      if (run.length >= ticks.length) ticks = '`'.repeat(run.length + 1);
    }
  }
  let result = '';
  let end = 0;
  for (const { 0: token, index, groups: { handle, escapes } } of matches) {
    if (!handle || allowed.has(handle.toLowerCase())) continue;
    const before = text[index - 1] === '`' ? ' ' : '';
    result += text.slice(end, index);
    end = index + token.length;
    const after = text[end] === '`' ? ' ' : '';
    // Drop an escape of the @ itself, so it cannot escape our new opening backtick.
    result += `${before}${escapes.slice(escapes.length % 2)}${ticks}@${handle}${ticks}${after}`;
  }
  return result + text.slice(end);
}
