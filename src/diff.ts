import { parseThreads } from "./comment-format";

/**
 * 控えておいた本文と今の本文を行単位で比べる。Obsidian に依存しないので
 * 単体で確かめられる
 */

/** 変わった行のまとまり。行番号は 0 始まりで、終わりは含まない */
export interface Hunk {
  baseFrom: number;
  baseTo: number;
  curFrom: number;
  curTo: number;
  oldLines: string[];
  newLines: string[];
}

// これを超える行数の組は LCS の表が大きくなりすぎる。真ん中を1つの塊として扱う
const MAX_DP_CELLS = 4_000_000;

export function splitLines(text: string): string[] {
  return text.split("\n");
}

export function lineDiff(base: string, current: string): Hunk[] {
  const a = splitLines(base);
  const b = splitLines(current);

  // 先頭と末尾の一致を先に外す。書き換えは一部に集まるので、表を小さくできる
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  if (n === 0 && m === 0) return [];
  if (n === 0 || m === 0 || n * m > MAX_DP_CELLS) {
    return [makeHunk(a, b, start, endA, start, endB)];
  }

  // lcs[i][j] は a[start+i..] と b[start+j..] の最長共通部分列の長さ
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[start + i] === b[start + j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }

  const hunks: Hunk[] = [];
  let i = 0;
  let j = 0;
  let openA = -1;
  let openB = -1;
  const close = () => {
    if (openA === -1) return;
    hunks.push(makeHunk(a, b, start + openA, start + i, start + openB, start + j));
    openA = -1;
    openB = -1;
  };
  while (i < n || j < m) {
    if (i < n && j < m && a[start + i] === b[start + j]) {
      close();
      i++;
      j++;
      continue;
    }
    if (openA === -1) {
      openA = i;
      openB = j;
    }
    if (j >= m || (i < n && lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) {
      i++;
    } else {
      j++;
    }
  }
  close();
  return hunks;
}

function makeHunk(
  a: string[],
  b: string[],
  baseFrom: number,
  baseTo: number,
  curFrom: number,
  curTo: number
): Hunk {
  return {
    baseFrom,
    baseTo,
    curFrom,
    curTo,
    oldLines: a.slice(baseFrom, baseTo),
    newLines: b.slice(curFrom, curTo),
  };
}

/** 控えの側へ1つの塊を取り込む。承認したときに使う */
export function acceptIntoBase(base: string, hunk: Hunk): string {
  const lines = splitLines(base);
  lines.splice(hunk.baseFrom, hunk.baseTo - hunk.baseFrom, ...hunk.newLines);
  return lines.join("\n");
}

/** 今の本文の側で1つの塊を元へ戻す。却下したときに使う */
export function revertInCurrent(current: string, hunk: Hunk): string {
  const lines = splitLines(current);
  lines.splice(hunk.curFrom, hunk.curTo - hunk.curFrom, ...hunk.oldLines);
  return lines.join("\n");
}

/**
 * revertInCurrent と同じ結果になる、文字位置での1回の置き換え。編集画面では
 * 全文を入れ替えるとカーソルと取り消しの履歴が失われるため、この範囲だけを書き換える
 */
export function revertEdit(
  current: string,
  hunk: Hunk
): { from: number; to: number; insert: string } {
  const lines = splitLines(current);
  const starts: number[] = [];
  let at = 0;
  for (const line of lines) {
    starts.push(at);
    at += line.length + 1;
  }
  const lineEnd = (k: number) => starts[k] + lines[k].length;
  const count = lines.length;
  const old = hunk.oldLines.join("\n");

  if (hunk.curTo > hunk.curFrom && hunk.oldLines.length > 0) {
    return { from: starts[hunk.curFrom], to: lineEnd(hunk.curTo - 1), insert: old };
  }
  if (hunk.curTo === hunk.curFrom) {
    // 消された行を戻す。挿す位置の行の手前に置き、行の区切りを足す
    if (hunk.curFrom < count) {
      const pos = starts[hunk.curFrom];
      return { from: pos, to: pos, insert: old + "\n" };
    }
    return { from: current.length, to: current.length, insert: "\n" + old };
  }
  // 足された行を消す。前後どちらかの行の区切りも一緒に消す
  if (hunk.curTo < count) {
    return { from: starts[hunk.curFrom], to: starts[hunk.curTo], insert: "" };
  }
  if (hunk.curFrom > 0) {
    return { from: lineEnd(hunk.curFrom - 1), to: current.length, insert: "" };
  }
  return { from: 0, to: current.length, insert: "" };
}

/**
 * 押されたときの塊を、今の比較結果の中から引き当てる。描画から押すまでに
 * 本文が動いていれば行番号はずれるため、中身で探して一番近いものを選ぶ
 */
export function findHunk(hunks: Hunk[], target: Hunk): Hunk | null {
  let best: Hunk | null = null;
  let bestDistance = Infinity;
  for (const h of hunks) {
    if (
      h.oldLines.join("\n") !== target.oldLines.join("\n") ||
      h.newLines.join("\n") !== target.newLines.join("\n")
    ) {
      continue;
    }
    const distance = Math.abs(h.curFrom - target.curFrom);
    if (distance < bestDistance) {
      best = h;
      bestDistance = distance;
    }
  }
  return best;
}

/**
 * コメントの記法を外した本文。追加・返信・解決のようなコメントだけの書き換えを、
 * 本文の書き換えと見分けるために使う
 */
export function stripComments(text: string): string {
  let out = "";
  let last = 0;
  for (const t of parseThreads(text)) {
    out += text.slice(last, t.offset) + t.rawHighlighted;
    last = t.offset + t.full.length;
  }
  return out + text.slice(last);
}

/** 1行の中で変わった部分。表示で強調するためだけに使う */
export interface Segment {
  text: string;
  changed: boolean;
}

// 1行がこれより長いと文字単位の表が大きくなりすぎる。行全体を変わった扱いにする
const MAX_CHAR_CELLS = 1_000_000;

/** 2つの行を文字単位で比べ、それぞれの側で変わった部分に印を付ける */
export function charDiff(
  oldLine: string,
  newLine: string
): { old: Segment[]; new: Segment[] } {
  const a = Array.from(oldLine);
  const b = Array.from(newLine);
  if (a.length * b.length > MAX_CHAR_CELLS) {
    return {
      old: [{ text: oldLine, changed: true }],
      new: [{ text: newLine, changed: true }],
    };
  }
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * width + j + 1] + 1
          : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1]);
    }
  }
  const oldSegs: Segment[] = [];
  const newSegs: Segment[] = [];
  const push = (segs: Segment[], ch: string, changed: boolean) => {
    const last = segs[segs.length - 1];
    if (last && last.changed === changed) last.text += ch;
    else segs.push({ text: ch, changed });
  };
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      push(oldSegs, a[i], false);
      push(newSegs, b[j], false);
      i++;
      j++;
    } else if (j >= m || (i < n && lcs[(i + 1) * width + j] >= lcs[i * width + j + 1])) {
      push(oldSegs, a[i], true);
      i++;
    } else {
      push(newSegs, b[j], true);
      j++;
    }
  }
  return { old: oldSegs, new: newSegs };
}
