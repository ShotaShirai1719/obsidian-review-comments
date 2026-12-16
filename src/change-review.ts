import {
  MarkdownView,
  Notice,
  TAbstractFile,
  TFile,
  editorInfoField,
  normalizePath,
} from "obsidian";
import { EditorState, Extension, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  WidgetType,
} from "@codemirror/view";
import {
  Hunk,
  acceptIntoBase,
  charDiff,
  findHunk,
  lineDiff,
  revertEdit,
  stripComments,
} from "./diff";
import type ReviewCommentsPlugin from "./main";

/**
 * Obsidian の外（AI やほかのエディタ）で書き換えられたノートの差分を出し、
 * 塊ごとに承認か却下を選ばせる。
 *
 * コメントの付いたノートは、Obsidian の中で書き換えるたびに内容を控える。
 * 控えと違う内容がファイルに届き、それが Obsidian の中の打鍵でもコメントだけの
 * 書き換えでもなければ、外からの書き換えとして差分を出す。差分が出ている間は
 * 控えを動かさない。承認すると控えへ取り込み、却下するとノートを控えに戻す
 */

interface Baseline {
  path: string;
  text: string;
  // 外からの書き換えがあり、まだ確かめ終えていない
  pending: boolean;
}

// 打鍵からこの時間内に届いた保存は、Obsidian の中での書き換えとみなす。
// Obsidian は打鍵の約2秒後に保存する
const USER_EDIT_WINDOW_MS = 10_000;

// 控えの更新を描き直しへ伝える
const refreshChanges = StateEffect.define<null>();

const hasComments = (text: string) => text.includes("{>>");

/** パスから控えのファイル名を作る。名前にパスの文字を持ち込まない */
function hashPath(path: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < path.length; i++) {
    const c = path.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x5bd1e995) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export class ChangeTracker {
  private readonly baselines = new Map<string, Baseline>();
  private readonly lastUserEdit = new Map<string, number>();

  constructor(readonly plugin: ReviewCommentsPlugin) {}

  private get dir(): string {
    return normalizePath(
      `${this.plugin.manifest.dir ?? `.obsidian/plugins/${this.plugin.manifest.id}`}/baselines`
    );
  }

  private get enabled(): boolean {
    return this.plugin.settings.trackChanges;
  }

  async load() {
    const adapter = this.plugin.app.vault.adapter;
    if (!(await adapter.exists(this.dir))) return;
    const listed = await adapter.list(this.dir);
    for (const file of listed.files) {
      if (!file.endsWith(".json")) continue;
      try {
        const rec = JSON.parse(await adapter.read(file)) as Baseline;
        if (typeof rec.path === "string" && typeof rec.text === "string") {
          this.baselines.set(rec.path, { ...rec, pending: !!rec.pending });
        }
      } catch {
        // 壊れた控えは差分を出せないので読み飛ばす。次の保存で作り直される
      }
    }
  }

  private async persist(rec: Baseline) {
    const adapter = this.plugin.app.vault.adapter;
    if (!(await adapter.exists(this.dir))) await adapter.mkdir(this.dir);
    await adapter.write(`${this.dir}/${hashPath(rec.path)}.json`, JSON.stringify(rec));
  }

  private async drop(path: string) {
    if (!this.baselines.delete(path)) return;
    const file = `${this.dir}/${hashPath(path)}.json`;
    const adapter = this.plugin.app.vault.adapter;
    if (await adapter.exists(file)) await adapter.remove(file);
  }

  /** 差分を出している最中のノートの控え。出していなければ null */
  pendingBase(path: string): string | null {
    if (!this.enabled) return null;
    const rec = this.baselines.get(path);
    return rec?.pending ? rec.text : null;
  }

  /** 今の本文との差分。差分を出していないノートでは空 */
  hunksFor(path: string, current: string): Hunk[] {
    const base = this.pendingBase(path);
    return base === null ? [] : lineDiff(base, current);
  }

  noteUserEdit(path: string) {
    this.lastUserEdit.set(path, Date.now());
  }

  /** ファイルの内容が変わったとき。保存でも外からの書き換えでも呼ばれる */
  async onModify(file: TAbstractFile) {
    if (!this.enabled || !(file instanceof TFile) || file.extension !== "md") return;
    const content = await this.plugin.app.vault.read(file);
    await this.observe(file, content);
  }

  /** 開いたときと起動したとき。Obsidian を閉じていた間の書き換えを拾う */
  async onOpen(file: TFile | null) {
    if (!this.enabled || !file || file.extension !== "md") return;
    const content = await this.plugin.app.vault.read(file);
    await this.observe(file, content);
  }

  async checkAll() {
    if (!this.enabled) return;
    for (const path of Array.from(this.baselines.keys())) {
      const file = this.plugin.app.vault.getFileByPath(path);
      if (!file) {
        await this.drop(path);
        continue;
      }
      await this.onOpen(file);
    }
  }

  private async observe(file: TFile, content: string) {
    const path = file.path;
    const rec = this.baselines.get(path);

    if (!rec) {
      if (!hasComments(content)) return;
      const created = { path, text: content, pending: false };
      this.baselines.set(path, created);
      await this.persist(created);
      return;
    }

    if (rec.pending) {
      // 全部を承認または却下し終えた
      if (content === rec.text) await this.finish(rec);
      else this.refresh(path);
      return;
    }

    if (content === rec.text) return;

    // 開いた直後に、直前の打鍵の保存が先に届いていることがある。開いたときも同じ基準で見る
    const recent = Date.now() - (this.lastUserEdit.get(path) ?? 0) < USER_EDIT_WINDOW_MS;
    if (recent || stripComments(content) === stripComments(rec.text)) {
      if (!hasComments(content)) {
        await this.drop(path);
        return;
      }
      rec.text = content;
      await this.persist(rec);
      return;
    }

    rec.pending = true;
    await this.persist(rec);
    new Notice(
      this.plugin.i18n.t("notice.externalChange", { name: file.basename })
    );
    this.refresh(path);
  }

  private async finish(rec: Baseline) {
    rec.pending = false;
    if (hasComments(rec.text)) await this.persist(rec);
    else await this.drop(rec.path);
    this.refresh(rec.path);
  }

  async onRename(file: TAbstractFile, oldPath: string) {
    const rec = this.baselines.get(oldPath);
    if (!rec) return;
    await this.drop(oldPath);
    rec.path = file.path;
    this.baselines.set(file.path, rec);
    await this.persist(rec);
  }

  async onDelete(file: TAbstractFile) {
    await this.drop(file.path);
  }

  /** 開いている編集画面。無ければ null で、ファイルを直接読み書きする */
  private editorView(path: string): MarkdownView | null {
    for (const leaf of this.plugin.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file?.path === path) return view;
    }
    return null;
  }

  private async currentText(path: string): Promise<string | null> {
    const view = this.editorView(path);
    if (view) return view.editor.getValue();
    const file = this.plugin.app.vault.getFileByPath(path);
    return file ? this.plugin.app.vault.read(file) : null;
  }

  async accept(path: string, target: Hunk) {
    const rec = this.baselines.get(path);
    const current = await this.currentText(path);
    if (!rec?.pending || current === null) return;
    const hunk = findHunk(lineDiff(rec.text, current), target);
    if (!hunk) {
      new Notice(this.plugin.i18n.t("changes.notFound"));
      this.refresh(path);
      return;
    }
    rec.text = acceptIntoBase(rec.text, hunk);
    if (rec.text === current) await this.finish(rec);
    else {
      await this.persist(rec);
      this.refresh(path);
    }
  }

  async reject(path: string, target: Hunk) {
    const rec = this.baselines.get(path);
    const current = await this.currentText(path);
    if (!rec?.pending || current === null) return;
    const hunk = findHunk(lineDiff(rec.text, current), target);
    if (!hunk) {
      new Notice(this.plugin.i18n.t("changes.notFound"));
      this.refresh(path);
      return;
    }
    await this.applyEdit(path, current, revertEdit(current, hunk));
  }

  async acceptAll(path: string) {
    const rec = this.baselines.get(path);
    const current = await this.currentText(path);
    if (!rec?.pending || current === null) {
      new Notice(this.plugin.i18n.t("notice.noPendingChanges"));
      return;
    }
    rec.text = current;
    await this.finish(rec);
  }

  async rejectAll(path: string) {
    const rec = this.baselines.get(path);
    const current = await this.currentText(path);
    if (!rec?.pending || current === null) {
      new Notice(this.plugin.i18n.t("notice.noPendingChanges"));
      return;
    }
    await this.applyEdit(path, current, {
      from: 0,
      to: current.length,
      insert: rec.text,
    });
  }

  /**
   * ノートを書き換える。編集画面があればそこで置き換え、Obsidian の保存に任せる。
   * 無ければ、読んだ時点から変わっていないことを確かめてファイルへ書く
   */
  private async applyEdit(
    path: string,
    expected: string,
    edit: { from: number; to: number; insert: string }
  ) {
    const view = this.editorView(path);
    let result: string;
    if (view) {
      const editor = view.editor;
      editor.replaceRange(edit.insert, editor.offsetToPos(edit.from), editor.offsetToPos(edit.to));
      result = editor.getValue();
    } else {
      const file = this.plugin.app.vault.getFileByPath(path);
      if (!file) return;
      let changed = false;
      result = await this.plugin.app.vault.process(file, (data) => {
        if (data !== expected) {
          changed = true;
          return data;
        }
        return data.slice(0, edit.from) + edit.insert + data.slice(edit.to);
      });
      if (changed) {
        new Notice(this.plugin.i18n.t("changes.notFound"));
        this.refresh(path);
        return;
      }
    }
    const rec = this.baselines.get(path);
    if (rec?.pending && result === rec.text) await this.finish(rec);
    else this.refresh(path);
  }

  /** 差分の表示を描き直す。編集画面と横のパネルの両方 */
  refresh(path: string) {
    for (const leaf of this.plugin.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (!(view instanceof MarkdownView) || view.file?.path !== path) continue;
      const cm = (view.editor as unknown as { cm?: EditorView }).cm;
      cm?.dispatch({ effects: refreshChanges.of(null) });
    }
    this.plugin.refreshPanels();
  }

  /** 横のパネルの先頭に出す、差分の件数とまとめての操作 */
  renderPanelBar(container: HTMLElement, file: TFile | null, current: string) {
    if (!file) return;
    const hunks = this.hunksFor(file.path, current);
    if (!hunks.length) return;
    const i18n = this.plugin.i18n;
    const bar = container.createDiv({ cls: "review-change-bar" });
    bar.createSpan({
      cls: "review-change-bar-text",
      text: i18n.t("changes.panelSummary", { count: String(hunks.length) }),
    });
    const actions = bar.createDiv({ cls: "review-change-bar-actions" });
    const acceptAll = actions.createEl("button", {
      cls: "mod-cta",
      text: i18n.t("changes.acceptAll"),
    });
    acceptAll.onclick = () => void this.acceptAll(file.path);
    const rejectAll = actions.createEl("button", { text: i18n.t("changes.rejectAll") });
    rejectAll.onclick = () => void this.rejectAll(file.path);
  }

  /** 編集画面に差分を描く拡張と、打鍵を記録する拡張 */
  editorExtension(): Extension {
    const tracker = this;
    const field = StateField.define<DecorationSet>({
      create: (state) => buildDecorations(tracker, state),
      update(deco, tr) {
        if (tr.docChanged || tr.effects.some((e) => e.is(refreshChanges))) {
          return buildDecorations(tracker, tr.state);
        }
        return deco;
      },
      provide: (f) => EditorView.decorations.from(f),
    });
    const userEdits = EditorView.updateListener.of((update) => {
      if (!update.docChanged) return;
      const byUser = update.transactions.some((tr) =>
        ["input", "delete", "undo", "redo", "move"].some((e) => tr.isUserEvent(e))
      );
      if (!byUser) return;
      const path = update.state.field(editorInfoField, false)?.file?.path;
      if (path) tracker.noteUserEdit(path);
    });
    return [field, userEdits];
  }

  /** 差分の塊を押されたときの操作。描画から呼ぶ */
  act(path: string, hunk: Hunk, accept: boolean) {
    void (accept ? this.accept(path, hunk) : this.reject(path, hunk));
  }
}

function buildDecorations(tracker: ChangeTracker, state: EditorState): DecorationSet {
  const path = state.field(editorInfoField, false)?.file?.path;
  if (!path) return Decoration.none;
  const hunks = tracker.hunksFor(path, state.doc.toString());
  if (!hunks.length) return Decoration.none;

  const doc = state.doc;
  const ranges = [];
  for (const hunk of hunks) {
    const atEnd = hunk.curFrom >= doc.lines;
    const pos = atEnd ? doc.length : doc.line(hunk.curFrom + 1).from;
    ranges.push(
      Decoration.widget({
        widget: new ChangeWidget(tracker, path, hunk),
        block: true,
        side: atEnd ? 1 : -1,
      }).range(pos)
    );
    // 行の数が同じなら行ごとに文字単位で比べ、変わった部分だけを強める
    const paired = hunk.oldLines.length === hunk.newLines.length;
    for (let k = hunk.curFrom; k < hunk.curTo && k < doc.lines; k++) {
      const line = doc.line(k + 1);
      ranges.push(Decoration.line({ class: "review-change-added" }).range(line.from));
      if (!paired) continue;
      let at = line.from;
      for (const seg of charDiff(hunk.oldLines[k - hunk.curFrom], line.text).new) {
        const end = at + seg.text.length;
        if (seg.changed && end > at) {
          ranges.push(Decoration.mark({ class: "review-change-added-text" }).range(at, end));
        }
        at = end;
      }
    }
  }
  return Decoration.set(ranges, true);
}

/** 塊の上に置く、元の行と承認・却下のボタン */
class ChangeWidget extends WidgetType {
  constructor(
    private readonly tracker: ChangeTracker,
    private readonly path: string,
    private readonly hunk: Hunk
  ) {
    super();
  }

  eq(other: ChangeWidget) {
    return (
      other.path === this.path &&
      other.hunk.curFrom === this.hunk.curFrom &&
      other.hunk.oldLines.join("\n") === this.hunk.oldLines.join("\n") &&
      other.hunk.newLines.join("\n") === this.hunk.newLines.join("\n")
    );
  }

  toDOM(): HTMLElement {
    const i18n = this.tracker.plugin.i18n;
    const box = createDiv({ cls: "review-change-block" });
    const paired = this.hunk.oldLines.length === this.hunk.newLines.length;
    this.hunk.oldLines.forEach((oldLine, k) => {
      const row = box.createDiv({ cls: "review-change-removed" });
      if (paired) {
        for (const seg of charDiff(oldLine, this.hunk.newLines[k]).old) {
          row.createSpan({
            cls: seg.changed ? "review-change-removed-text" : undefined,
            text: seg.text,
          });
        }
      } else {
        row.setText(oldLine);
      }
      // 空行も1行として見えるようにする
      if (!oldLine) row.addClass("is-empty");
    });

    const actions = box.createDiv({ cls: "review-change-actions" });
    const button = (label: string, accept: boolean, cls: string) => {
      const btn = actions.createEl("button", { cls, text: label });
      // カーソルを動かさないよう、押した時点では編集画面へ渡さない
      btn.addEventListener("mousedown", (e) => e.preventDefault());
      btn.addEventListener("click", (e) => {
        e.preventDefault();
        this.tracker.act(this.path, this.hunk, accept);
      });
    };
    button(i18n.t("changes.accept"), true, "review-change-accept");
    button(i18n.t("changes.reject"), false, "review-change-reject");
    return box;
  }

  ignoreEvent() {
    return true;
  }
}
