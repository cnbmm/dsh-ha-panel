/**
 * Minimal line-based diff (LCS dynamic programming) used by the config
 * editor's "review changes" dialog. Config files are small, so O(n·m) is
 * fine; oversized inputs degrade gracefully to a replace-all block.
 */

export type DiffLineType = "same" | "add" | "del";

export interface DiffLine {
  type: DiffLineType;
  text: string;
  oldNo: number | null; // 1-based line number in the old text
  newNo: number | null; // 1-based line number in the new text
  /** Word-level intra-line segments (only set for paired add/del lines). */
  segments?: DiffSegment[];
}

export interface DiffSegment {
  value: string;
  /** true = this part actually changed within the line (word-level diff). */
  changed: boolean;
}

const MAX_LINES = 1200;

export function computeLineDiff(oldText: string, newText: string): DiffLine[] {
  const a = oldText.split("\n");
  const b = newText.split("\n");

  if (a.length > MAX_LINES || b.length > MAX_LINES) {
    // Degraded mode: show as one big replacement block
    return [
      ...a.slice(0, 6).map((text, i) => ({ type: "del" as const, text, oldNo: i + 1, newNo: null })),
      ...(a.length > 6 ? [{ type: "del" as const, text: `…（共 ${a.length} 行）`, oldNo: null, newNo: null }] : []),
      ...b.slice(0, 6).map((text, i) => ({ type: "add" as const, text, oldNo: null, newNo: i + 1 })),
      ...(b.length > 6 ? [{ type: "add" as const, text: `…（共 ${b.length} 行）`, oldNo: null, newNo: null }] : []),
    ];
  }

  const n = a.length;
  const m = b.length;
  // LCS length table — use flat Uint32Array to keep memory compact
  const dp = new Uint32Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[at(i, j)] =
        a[i] === b[j] ? dp[at(i + 1, j + 1)] + 1 : Math.max(dp[at(i + 1, j)], dp[at(i, j + 1)]);
    }
  }

  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push({ type: "same", text: a[i], oldNo: i + 1, newNo: j + 1 });
      i++;
      j++;
    } else if (dp[at(i + 1, j)] >= dp[at(i, j + 1)]) {
      out.push({ type: "del", text: a[i], oldNo: i + 1, newNo: null });
      i++;
    } else {
      out.push({ type: "add", text: b[j], oldNo: null, newNo: j + 1 });
      j++;
    }
  }
  while (i < n) {
    out.push({ type: "del", text: a[i], oldNo: i + 1, newNo: null });
    i++;
  }
  while (j < m) {
    out.push({ type: "add", text: b[j], oldNo: null, newNo: j + 1 });
    j++;
  }
  return annotateInline(out);
}

export interface DiffStats {
  added: number;
  removed: number;
  unchanged: number;
}

export function diffStats(lines: DiffLine[]): DiffStats {
  const s: DiffStats = { added: 0, removed: 0, unchanged: 0 };
  for (const l of lines) {
    if (l.type === "add") s.added++;
    else if (l.type === "del") s.removed++;
    else s.unchanged++;
  }
  return s;
}

// ---------------------------------------------------------------------------
// Word-level (intra-line) diff — highlights exactly WHICH parts of a changed
// line differ, instead of painting the whole line red/green.
// ---------------------------------------------------------------------------

/** Lines longer than this skip word-level analysis (perf guard). */
const MAX_INLINE_LEN = 400;

/** Split into word / whitespace / single-punctuation tokens. */
function tokenize(s: string): string[] {
  return s.match(/\s+|\w+|[^\s\w]/g) ?? [];
}

export interface InlineDiffResult {
  aSegs: DiffSegment[];
  bSegs: DiffSegment[];
}

/**
 * Token-level LCS diff between two single lines.
 * Returns null when inputs are identical or too long to be worth it.
 */
export function inlineDiff(a: string, b: string): InlineDiffResult | null {
  if (a === b) return null;
  if (a.length > MAX_INLINE_LEN || b.length > MAX_INLINE_LEN) return null;

  const ta = tokenize(a);
  const tb = tokenize(b);
  const n = ta.length;
  const m = tb.length;
  if (n === 0 && m === 0) return null;

  // LCS over tokens (flat table; config lines are short so this is cheap)
  const dp = new Uint32Array((n + 1) * (m + 1));
  const at = (i: number, j: number) => i * (m + 1) + j;
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[at(i, j)] =
        ta[i] === tb[j] ? dp[at(i + 1, j + 1)] + 1 : Math.max(dp[at(i + 1, j)], dp[at(i, j + 1)]);
    }
  }

  // Walk the backtrack path and merge consecutive tokens with equal state
  const aSegs: DiffSegment[] = [];
  const bSegs: DiffSegment[] = [];
  const pushSeg = (arr: DiffSegment[], value: string, changed: boolean) => {
    const last = arr[arr.length - 1];
    if (last && last.changed === changed) last.value += value;
    else arr.push({ value, changed });
  };

  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (ta[i] === tb[j]) {
      pushSeg(aSegs, ta[i], false);
      pushSeg(bSegs, tb[j], false);
      i++;
      j++;
    } else if (dp[at(i + 1, j)] >= dp[at(i, j + 1)]) {
      pushSeg(aSegs, ta[i], true);
      i++;
    } else {
      pushSeg(bSegs, tb[j], true);
      j++;
    }
  }
  while (i < n) pushSeg(aSegs, ta[i++], true);
  while (j < m) pushSeg(bSegs, tb[j++], true);

  return { aSegs, bSegs };
}

/**
 * Post-process a line diff: pair each del line with the add line that follows
 * its block and attach word-level segments so the UI can highlight the exact
 * changed fragments inside otherwise-similar lines.
 */
function annotateInline(out: DiffLine[]): DiffLine[] {
  let i = 0;
  while (i < out.length) {
    if (out[i].type !== "del") {
      i++;
      continue;
    }
    let delEnd = i;
    while (delEnd < out.length && out[delEnd].type === "del") delEnd++;
    const addStart = delEnd;
    let addEnd = addStart;
    while (addEnd < out.length && out[addEnd].type === "add") addEnd++;

    const pairs = Math.min(delEnd - i, addEnd - addStart);
    for (let k = 0; k < pairs; k++) {
      const del = out[i + k];
      const add = out[addStart + k];
      const segs = inlineDiff(del.text, add.text);
      if (segs) {
        del.segments = segs.aSegs;
        add.segments = segs.bSegs;
      }
    }
    i = addEnd;
  }
  return out;
}
