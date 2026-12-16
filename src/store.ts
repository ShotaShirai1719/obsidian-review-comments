import { App, HeadingCache, TFile, moment, normalizePath } from "obsidian";
import {
  CommentThread,
  ParsedMeta,
  newCommentId,
  parseThreads,
} from "./comment-format";
import type ReviewCommentsPlugin from "./main";

/** 構造化データ1件。コメントノートのフロントマターと書き出しの両方で使う */
export interface CommentRecord {
  id: string;
  file: string;
  type: string;
  author: string;
  date: string;
  body: string;
  highlighted: string;
  replies: { author: string; date: string; body: string }[];
  // ノート先頭からの文字位置。同じ記法が2つあるときの見分けに使う
  offset: number;
}

/** 走査の結果。どのノートから何件取れたかを呼び出し側が数えられる */
export interface ScanResult {
  records: CommentRecord[];
  fileCount: number;
}

function toRecord(
  path: string,
  thread: CommentThread,
  fallbackId: string
): CommentRecord {
  const head: ParsedMeta = thread.entries[0];
  return {
    id: head.id ?? fallbackId,
    file: path,
    type: head.type,
    author: head.author,
    date: head.date,
    body: head.body,
    highlighted: thread.highlighted,
    replies: thread.entries.slice(1).map((e) => ({
      author: e.author,
      date: e.date,
      body: e.body,
    })),
    offset: thread.offset,
  };
}

/**
 * vault の Markdown を走査してコメントを集める。除外するのは、このプラグインが
 * 作った置き場そのもの。自分の出力を読み直して二重に数えるのを避ける
 */
export async function scanVault(
  plugin: ReviewCommentsPlugin
): Promise<ScanResult> {
  const { app } = plugin;
  const records: CommentRecord[] = [];
  let fileCount = 0;

  for (const file of app.vault.getMarkdownFiles()) {
    if (isOwnOutput(plugin, file.path)) continue;

    const text = await app.vault.cachedRead(file);
    if (text.indexOf("{==") === -1) continue;

    const threads = parseThreads(text);
    if (threads.length === 0) continue;

    fileCount++;
    for (const thread of threads) {
      records.push(toRecord(file.path, thread, newCommentId()));
    }
  }

  return { records, fileCount };
}

/**
 * このプラグインが作ったファイルかどうか。自分の出力を読み直して、記法の例を
 * 本物のコメントとして数えるのを避ける
 */
export function isOwnOutput(
  plugin: ReviewCommentsPlugin,
  path: string
): boolean {
  const notes = normalizePath(plugin.settings.commentNotesFolder);
  const resolved = normalizePath(plugin.settings.resolvedFolder);
  return (
    path === notes ||
    path === resolved ||
    path.startsWith(`${notes}/`) ||
    path.startsWith(`${resolved}/`)
  );
}

/** コメントノートが指している元のノート。読めないときは null */
function sourceOf(app: App, file: TFile): string | null {
  const frontmatter = app.metadataCache.getFileCache(file)?.frontmatter;
  const source: unknown = frontmatter ? frontmatter.source : undefined;
  return typeof source === "string" ? source : null;
}

function yamlString(value: string): string {
  // 二重引用符で囲み、中の引用符と逆斜線だけ退避する。改行は \n のまま1行に収める
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
  return `"${escaped}"`;
}

/** コメントノート1件の中身。Bases と Dataview が読むのはフロントマター */
function renderCommentNote(record: CommentRecord): string {
  const lines = [
    "---",
    `id: ${yamlString(record.id)}`,
    `source: ${yamlString(record.file)}`,
    `type: ${yamlString(record.type)}`,
    `author: ${yamlString(record.author)}`,
    `date: ${yamlString(record.date)}`,
    `replies: ${record.replies.length}`,
    `offset: ${record.offset}`,
    "---",
    "",
    `[[${record.file}]]`,
    "",
    "> " + record.highlighted.split("\n").join("\n> "),
    "",
    record.body,
  ];

  for (const reply of record.replies) {
    lines.push("", `**${reply.author} · ${reply.date}**`, "", reply.body);
  }

  return lines.join("\n") + "\n";
}

async function ensureFolder(app: App, path: string) {
  const normalized = normalizePath(path);
  if (app.vault.getFolderByPath(normalized)) return;
  // 同じ名前のファイルが先にあるときは作らない。上書きすると中身を失う
  if (app.vault.getFileByPath(normalized)) return;
  await app.vault.createFolder(normalized);
}

async function writeFile(app: App, path: string, contents: string) {
  const normalized = normalizePath(path);
  const existing = app.vault.getFileByPath(normalized);
  if (existing) {
    await app.vault.modify(existing, contents);
    return;
  }
  await app.vault.create(normalized, contents);
}

/**
 * コメントノートを作り直す。参照元はノートの記法なので、置き場の中身は毎回
 * 作り直してよい。消えても記法から復元できる
 */
export async function syncCommentNotes(
  plugin: ReviewCommentsPlugin
): Promise<number> {
  const { app, settings } = plugin;
  const folder = normalizePath(settings.commentNotesFolder);
  await ensureFolder(app, folder);

  const { records } = await scanVault(plugin);
  const written = new Set<string>();

  for (const record of records) {
    const path = `${folder}/${record.id}.md`;
    written.add(path);
    await writeFile(app, path, renderCommentNote(record));
  }

  // 参照元から消えたコメントのノートは残さない。記法が唯一の参照元のため
  const dir = app.vault.getFolderByPath(folder);
  if (dir) {
    for (const child of dir.children) {
      if (!(child instanceof TFile)) continue;
      if (child.extension !== "md") continue;
      if (written.has(child.path)) continue;
      await app.fileManager.trashFile(child);
    }
  }

  return records.length;
}

/** すべてのコメントを1つの JSON へ書き出す。エージェントへ渡す入力になる */
export async function exportComments(
  plugin: ReviewCommentsPlugin
): Promise<{ count: number; path: string }> {
  const folder = normalizePath(plugin.settings.commentNotesFolder);
  await ensureFolder(plugin.app, folder);
  const path = `${folder}/comments.json`;

  const { records } = await scanVault(plugin);
  await writeFile(
    plugin.app,
    path,
    JSON.stringify({ generatedAt: new Date().toISOString(), comments: records }, null, 2) + "\n"
  );

  return { count: records.length, path };
}

const EXPORT_FOLDER = "Review Comments/exported";

// 単独のハイライトから次のコメントまでをひとつの引用として出力しない。
function isAmbiguous(thread: CommentThread): boolean {
  const marker = /\{==|==\}|\{>>|<<\}/;
  const id = thread.entries[0].id;
  return marker.test(thread.rawHighlighted) ||
    thread.rawMetaBlocks.some(raw => marker.test(raw)) ||
    thread.entries.some(entry => id && entry.id && entry.id !== id);
}

// 見出しは直前の1つだけ。キャッシュと本文が合わない場合や、別のコメントを含む場合は省く。
export function commentHeadings(
  text: string, basename: string, threads: CommentThread[], headings: HeadingCache[] = []
): Map<number, HeadingCache> {
  const result = new Map<number, HeadingCache>();
  let index = 0;
  for (const thread of threads) {
    while (index < headings.length && headings[index].position.start.offset <= thread.offset) {
      index++;
    }
    if (!index) continue;
    const section = headings[index - 1];
    const title = section.heading.trim();
    const { start, end } = section.position;
    if (!title || title === basename || end.offset > thread.offset) continue;
    const line = text.slice(start.offset, end.offset);
    if (!line.includes(title) || /[\r\n]/.test(title) || /\{==|\{>>/.test(line)) continue;
    result.set(thread.offset, section);
  }
  return result;
}

/** クリップボードとファイルで同じ Markdown を使う。 */
export function selectionMarkdown(
  plugin: ReviewCommentsPlugin,
  basename: string,
  threads: CommentThread[],
  headings?: Map<number, HeadingCache>
): string {
  if (!threads.length) throw new Error("Empty selection");
  if (threads.some(isAmbiguous)) {
    throw new Error(plugin.i18n.t("notice.ambiguousSelection"));
  }
  const blocks = [`# ${basename}`];
  let previous: HeadingCache | undefined;
  threads.forEach((thread, i) => {
    const section = headings?.get(thread.offset);
    if (section && section !== previous) {
      blocks.push(`## ${section.heading.trim()}`);
    } else if (i) {
      blocks.push("---");
    }
    previous = section;
    const [head, ...replies] = thread.entries;
    const number = threads.length > 1 ? `**${i + 1}.** ` : "";
    const meta = [head.author, head.date].filter(Boolean).join(" · ");
    blocks.push(
      `${number}\`${head.type}\`${meta ? " · " + meta : ""}`,
      "> " + thread.highlighted.split("\n").join("\n> "),
      head.body
    );
    if (replies.length) {
      blocks.push(replies.map(reply => {
        const by = [reply.author, reply.date].filter(Boolean).join(" · ");
        const body = reply.body.replace(/\n/g, "\n  ");
        return by ? `- ↳ *${by}*  \n  ${body}` : `- ↳ ${body}`;
      }).join("\n"));
    }
  });
  return blocks.join("\n\n") + "\n";
}

export async function exportSelectedComments(
  plugin: ReviewCommentsPlugin, basename: string, body: string
): Promise<string> {
  const { app, settings } = plugin;
  // 再生成時に削除されるコメントノートと、解決済みの置き場には混ぜない。
  for (const dir of [settings.commentNotesFolder, settings.resolvedFolder]) {
    if (normalizePath(dir).toLowerCase() === EXPORT_FOLDER.toLowerCase()) {
      throw new Error(plugin.i18n.t("notice.exportFolderConflict"));
    }
  }
  const name = Array.from(basename).slice(0, 80).join("");
  const stem = `${EXPORT_FOLDER}/${name} - ${moment().format("YYYY-MM-DD HHmmss")}`;
  await ensureFolder(app, EXPORT_FOLDER);
  // 同じ秒の再実行でも、既存ファイルを上書きしない。
  for (let n = 1; ; n++) {
    const path = stem + (n === 1 ? "" : ` (${n})`) + ".md";
    if (app.vault.getAbstractFileByPath(path)) continue;
    await app.vault.create(path, body);
    return path;
  }
}

/**
 * 解決したコメントの控えを追記する。ノート側からは記法を外すため、ここが
 * 対応済みの唯一の置き場になる
 */
export async function appendResolved(
  plugin: ReviewCommentsPlugin,
  sourcePath: string,
  thread: CommentThread
): Promise<string> {
  const { app, settings } = plugin;
  const folder = normalizePath(settings.resolvedFolder);
  await ensureFolder(app, folder);

  const head = thread.entries[0];
  const resolvedOn = new Date().toISOString().slice(0, 10);
  // 月ごとに分ける。1つのファイルへ足し続けると開くのが重くなる
  const path = `${folder}/${resolvedOn.slice(0, 7)}.md`;
  const lines = [
    "",
    `## ${head.type} · ${head.author} · ${head.date}`,
    "",
    `- 元のノート: [[${sourcePath}]]`,
    `- 識別子: ${head.id ?? "なし"}`,
    `- 解決した日: ${resolvedOn}`,
    "",
    "> " + thread.highlighted.split("\n").join("\n> "),
    "",
    head.body,
  ];
  for (const reply of thread.entries.slice(1)) {
    lines.push("", `**${reply.author} · ${reply.date}**`, "", reply.body);
  }

  const block = lines.join("\n") + "\n";
  const existing = app.vault.getFileByPath(path);
  if (existing) {
    await app.vault.append(existing, block);
  } else {
    await app.vault.create(path, `# ${resolvedOn.slice(0, 7)}\n` + block);
  }

  return path;
}

/**
 * 1つのノートぶんだけコメントノートを書き直す。保存のたびに vault 全体を
 * 走査しないための経路で、読むのは渡されたファイルとコメントノートの
 * フロントマターだけ
 */
export async function syncOneFile(
  plugin: ReviewCommentsPlugin,
  file: TFile
): Promise<void> {
  const { app, settings } = plugin;
  if (isOwnOutput(plugin, file.path)) return;

  const folder = normalizePath(settings.commentNotesFolder);
  const text = await app.vault.cachedRead(file);
  const threads = text.indexOf("{==") === -1 ? [] : parseThreads(text);

  const kept = new Set<string>();
  if (threads.length > 0) {
    await ensureFolder(app, folder);
    for (const thread of threads) {
      const record = toRecord(file.path, thread, newCommentId());
      kept.add(record.id);
      await writeFile(app, `${folder}/${record.id}.md`, renderCommentNote(record));
    }
  }

  // このノートから消えたコメントのノートを落とす。source を見て自分の分だけ触る
  const dir = app.vault.getFolderByPath(folder);
  if (!dir) return;
  for (const child of dir.children) {
    if (!(child instanceof TFile)) continue;
    if (child.extension !== "md") continue;
    if (sourceOf(app, child) !== file.path) continue;
    if (kept.has(child.basename)) continue;
    await app.fileManager.trashFile(child);
  }
}

/**
 * 指定したパスを source に持つコメントノートを落とす。ノートを消したり名前を
 * 変えたときに、行き先の無いコメントノートが残るのを防ぐ
 */
export async function dropNotesFor(
  plugin: ReviewCommentsPlugin,
  sourcePath: string
): Promise<void> {
  const { app, settings } = plugin;
  const dir = app.vault.getFolderByPath(
    normalizePath(settings.commentNotesFolder)
  );
  if (!dir) return;

  for (const child of dir.children) {
    if (!(child instanceof TFile)) continue;
    if (child.extension !== "md") continue;
    if (sourceOf(app, child) !== sourcePath) continue;
    await app.fileManager.trashFile(child);
  }
}
