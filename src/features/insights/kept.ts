// Kept words (docs/insights.md §3 card 5): the token-level longest common subsequence of a chip
// draft and what was sent, so deleted words are not "written for you". Its own tiny module: the
// composer counts it at send without loading the Insights chunk.

export function keptWords(draft: string, sent: string): number {
  const a = draft.split(/\s+/).filter(Boolean);
  const b = sent.split(/\s+/).filter(Boolean);
  if (!a.length || !b.length) return 0;
  let prev = new Array<number>(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    const cur = new Array<number>(b.length + 1).fill(0);
    for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    prev = cur;
  }
  return prev[b.length];
}
