import {
  ItemView,
  MarkdownView,
  Notice,
  setIcon,
  Setting,
  TFile,
  WorkspaceLeaf,
} from "obsidian";
import type ReviewCommentsPlugin from "./main";
import { TYPE_ICON, VIEW_TYPE_COMMENTS } from "./constants";
import {
  CommentThread,
  buildReplyThread,
  buildThreadWithNewBody,
  formatDate,
  parseMeta,
  parseThreads,
  prepareCommentBody,
  sanitizeAuthor,
} from "./comment-format";
import { CommentInputModal } from "./modal";
import { attachDictationButton } from "./dictation";
import { appendResolved, commentHeadings, exportSelectedComments, selectionMarkdown } from "./store";
import { isSubmitKey } from "./keys";

// 打鍵ごとに全文を読み直すと大きなノートで重くなるため、少し待ってから描画する
const RENDER_DELAY_MS = 150;

interface CommentSelection {
  view: MarkdownView;
  file: TFile;
  text: string;
  offsets: Set<number>;
  headings: ReturnType<typeof commentHeadings>;
  includeHeadings: boolean;
  saving: boolean;
}

// 表内の区切りだけを戻す。本文や元の記法、編集・解決時の処理は変えない。
function forExport(thread: CommentThread): CommentThread {
  const entries = thread.rawMetaBlocks.map((raw, i) => {
    const normalized = raw.replace(
      /^((?:rc-[a-z0-9]{6}\\?\|)?[^|]+\|[^|]+\|[A-Z]+:)/,
      header => header.replace(/\\\|/g, "|")
    );
    return normalized === raw ? thread.entries[i] : parseMeta(normalized);
  });
  return { ...thread, entries };
}

// 操作ボタンの有無でカードの高さが変わる。末尾では最終行、それ以外は先頭の可視カードを保つ。
function listPosition(list: HTMLElement | null) {
  if (!list?.scrollTop) return null;
  const file = list.dataset.file;
  if (list.scrollHeight - list.clientHeight - list.scrollTop <= 1) {
    return { file, bottom: true } as const;
  }
  const cards = list.querySelectorAll<HTMLElement>(".review-comment-card");
  for (let index = 0; index < cards.length; index++) {
    const card = cards[index];
    const inset = list.scrollTop - card.offsetTop;
    if (inset < card.offsetHeight) return { file, bottom: false, index, inset } as const;
  }
  return null;
}

export class CommentsView extends ItemView {
  plugin: ReviewCommentsPlugin;
  lastMarkdownView: MarkdownView | null = null;
  // 編集中のコメントの開始位置。編集していないときは null
  editingOffset: number | null = null;
  private renderDebounce: number | null = null;
  private selection: CommentSelection | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: ReviewCommentsPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType() {
    return VIEW_TYPE_COMMENTS;
  }

  getDisplayText() {
    return this.plugin.i18n.t("panel.viewTitle");
  }

  getIcon() {
    return "message-circle";
  }

  async onOpen() {
    this.renderComments();
    this.registerEvent(
      this.app.workspace.on("file-open", () => {
        if (this.selection || !this.lastMarkdownView) this.scheduleRender();
      })
    );
    this.registerDomEvent(this.contentEl, "keydown", (event) => {
      if (event.key === "Escape" && this.selection && !this.selection.saving) {
        event.preventDefault();
        this.selection = null;
        this.renderComments();
      }
    });
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        if (this.selection && this.isCurrent(this.selection)) return;
        // 別のファイルへ移ったら編集中の入力は破棄する
        this.editingOffset = null;
        this.scheduleRender();
      })
    );
    this.registerEvent(
      this.app.workspace.on("editor-change", () => {
        // 編集中の再描画はテキストエリアの入力を消すため走らせない
        if (this.editingOffset !== null) return;
        this.scheduleRender();
      })
    );
  }

  async onClose() {
    this.clearScheduledRender();
    this.selection = null;
  }

  // 言語を切り替えたときに呼ぶ。タブのタイトルは作成時の値が残る
  refreshLocale() {
    this.renderComments();
    void this.leaf.setViewState(this.leaf.getViewState());
  }

  private clearScheduledRender() {
    if (this.renderDebounce !== null) {
      this.containerEl.win.clearTimeout(this.renderDebounce);
      this.renderDebounce = null;
    }
  }

  private scheduleRender() {
    this.clearScheduledRender();
    this.renderDebounce = this.containerEl.win.setTimeout(() => {
      this.renderDebounce = null;
      this.renderComments();
    }, RENDER_DELAY_MS);
  }

  getMarkdownView(): MarkdownView | null {
    const workspace = this.plugin.app.workspace;
    const activeMdView = workspace.getActiveViewOfType(MarkdownView);
    if (activeMdView) {
      this.lastMarkdownView = activeMdView;
      return activeMdView;
    }

    // 覚えていたビューがまだ開かれているときだけ使う
    if (
      this.lastMarkdownView &&
      this.plugin.app.workspace
        .getLeavesOfType("markdown")
        .some((leaf) => leaf.view === this.lastMarkdownView)
    ) {
      return this.lastMarkdownView;
    }

    // サイドバーにフォーカスしたまま再起動した場合も、直近のノートに戻る。
    const recent = workspace.getMostRecentLeaf()?.view;
    this.lastMarkdownView = recent instanceof MarkdownView ? recent : null;
    return this.lastMarkdownView;
  }

  jumpTo(mdView: MarkdownView, offset: number, length: number) {
    this.plugin.app.workspace.setActiveLeaf(mdView.leaf, { focus: true });
    const editor = mdView.editor;
    const pos = editor.offsetToPos(offset);
    const endPos = editor.offsetToPos(offset + length);
    editor.setSelection(pos, endPos);
    editor.scrollIntoView({ from: pos, to: endPos }, true);
    editor.focus();
  }

  async resolveComment(mdView: MarkdownView, match: CommentThread) {
    const editor = mdView.editor;
    const startPos = editor.offsetToPos(match.offset);
    const endPos = editor.offsetToPos(match.offset + match.full.length);
    // 再描画は待ち時間を挟むため、押した時点の位置が古くなっていることがある
    if (editor.getRange(startPos, endPos) !== match.full) {
      new Notice(this.plugin.i18n.t("notice.noteChangedDuringEdit"));
      this.renderComments();
      return;
    }

    const sourcePath = mdView.file?.path ?? "";
    const path = await appendResolved(this.plugin, sourcePath, match);
    // 位置で置き換える。同じ本文のコメントが2つあると文字列検索では別の方が消える
    editor.replaceRange(match.highlighted, startPos, endPos);
    new Notice(this.plugin.i18n.t("notice.resolvedArchived", { path }));
    this.renderComments();
  }

  /** スレッドの末尾へ返信を足す。識別子の無い記法にはここで識別子を振る */
  replyToComment(mdView: MarkdownView, match: CommentThread) {
    new CommentInputModal(
      this.plugin,
      this.plugin.i18n.t("type.reply"),
      (body) => {
        const prepared = prepareCommentBody(body);
        if (!prepared.body) {
          new Notice(this.plugin.i18n.t("notice.emptyCommentBody"));
          return;
        }

        const editor = mdView.editor;
        const startPos = editor.offsetToPos(match.offset);
        const endPos = editor.offsetToPos(match.offset + match.full.length);
        if (editor.getRange(startPos, endPos) !== match.full) {
          new Notice(this.plugin.i18n.t("notice.noteChangedDuringEdit"));
          this.renderComments();
          return;
        }

        editor.replaceRange(
          buildReplyThread(match.rawHighlighted, match.entries, prepared.body, {
            author: sanitizeAuthor(this.plugin.settings.authorName),
            date: formatDate(new Date(), this.plugin.settings.dateFormat),
          }),
          startPos,
          endPos
        );
        if (prepared.adjusted) {
          new Notice(this.plugin.i18n.t("notice.commentBodyAdjusted"));
        }
        this.renderComments();
      }
    ).open();
  }

  renderEditForm(card: HTMLElement, mdView: MarkdownView, match: CommentThread) {
    const t = (key: Parameters<ReviewCommentsPlugin["i18n"]["t"]>[0]) =>
      this.plugin.i18n.t(key);

    const form = card.createDiv({ cls: "review-comment-card-edit" });
    const textarea = form.createEl("textarea", {
      cls: "review-comment-card-textarea",
    });
    textarea.value = match.entries[0].body;
    textarea.rows = Math.min(
      8,
      Math.max(3, match.entries[0].body.split("\n").length + 1)
    );

    const cancelEdit = () => {
      this.editingOffset = null;
      this.renderComments();
    };
    const save = () => this.saveEdit(mdView, match, textarea.value);

    const actions = form.createDiv({ cls: "review-comment-card-actions" });
    const stopDictation = attachDictationButton(
      actions,
      textarea,
      this.plugin
    );
    this.register(() => stopDictation());
    const saveBtn = actions.createEl("button", {
      text: t("panel.save"),
      cls: "review-comment-action-btn review-comment-save-btn",
    });
    saveBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      save();
    });
    const cancelBtn = actions.createEl("button", {
      text: t("panel.cancel"),
      cls: "review-comment-action-btn",
    });
    cancelBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      cancelEdit();
    });

    form.createDiv({
      cls: "review-comment-card-hint",
      text: t(
        this.plugin.settings.enterToSubmit ? "panel.editHintEnter" : "panel.editHint"
      ),
    });

    textarea.addEventListener("keydown", (e: KeyboardEvent) => {
      if (isSubmitKey(e, this.plugin.settings.enterToSubmit)) {
        e.preventDefault();
        save();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        cancelEdit();
      }
    });
    // テキストエリア内のクリックでノートへ飛ばないよう、カードのクリックを遮る
    form.addEventListener("click", (e) => e.stopPropagation());

    textarea.focus();
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
  }

  saveEdit(mdView: MarkdownView, match: CommentThread, input: string) {
    const prepared = prepareCommentBody(input);
    if (!prepared.body) {
      new Notice(this.plugin.i18n.t("notice.emptyCommentBody"));
      return;
    }

    const editor = mdView.editor;
    const startPos = editor.offsetToPos(match.offset);
    const endPos = editor.offsetToPos(match.offset + match.full.length);
    if (editor.getRange(startPos, endPos) !== match.full) {
      // 編集中にノート側が変わっていると、無関係な範囲を書き換えてしまう
      new Notice(this.plugin.i18n.t("notice.noteChangedDuringEdit"));
      this.editingOffset = null;
      this.renderComments();
      return;
    }

    const rebuilt = buildThreadWithNewBody(
      match.rawHighlighted,
      match.entries,
      prepared.body,
      {
        author: sanitizeAuthor(this.plugin.settings.authorName),
        date: formatDate(new Date(), this.plugin.settings.dateFormat),
      }
    );

    this.editingOffset = null;
    editor.replaceRange(rebuilt, startPos, endPos);
    if (prepared.adjusted) {
      new Notice(this.plugin.i18n.t("notice.commentBodyAdjusted"));
    }
    this.renderComments();
  }

  private isCurrent(selection: CommentSelection): boolean {
    const { view, file, text } = selection;
    const workspace = this.app.workspace;
    const current = workspace.getActiveViewOfType(MarkdownView)
      ?? workspace.getMostRecentLeaf()?.view;
    return current === view && view.file === file && view.editor.getValue() === text;
  }

  private renderSelectionBar(heading: Setting, selection: CommentSelection, matches: CommentThread[]) {
    const { offsets } = selection;
    const { i18n } = this.plugin;
    heading.settingEl.addClass("review-comment-select-bar");
    const bar = heading.nameEl;
    bar.empty();
    const label = bar.createEl("label");
    const all = label.createEl("input", { type: "checkbox" });
    label.createSpan({ text: i18n.t("panel.selectAll") });
    const count = bar.createSpan({ attr: { "aria-live": "polite" } });
    const cancel = heading.controlEl.createEl("button", { text: i18n.t("panel.cancel") });
    const footer = this.contentEl.createDiv({ cls: "review-comment-select-footer" });
    const addHeadingOption = () => {
      const option = footer.createEl("label");
      const input = option.createEl("input", { type: "checkbox" });
      input.checked = selection.includeHeadings;
      input.onchange = () => { selection.includeHeadings = input.checked; };
      option.createSpan({ text: i18n.t("panel.includeHeadings") });
      return input;
    };
    const sections = selection.headings.size ? addHeadingOption() : null;
    const actions = footer.createDiv({ cls: "review-comment-select-actions" });
    const actionButton = (icon: string, text: string, hint: string) => {
      const button = actions.createEl("button", { attr: { title: hint, "aria-label": hint } });
      setIcon(button.createSpan(), icon);
      button.createSpan({ text });
      return button;
    };
    const copy = actionButton("copy", i18n.t("panel.copy"), i18n.t("panel.copyMarkdown"));
    const save = actionButton("file-down", i18n.t("panel.export"), i18n.t("panel.exportMarkdown"));
    save.addClass("mod-cta");
    const inputs = new Map<number, HTMLInputElement>();
    const update = () => {
      all.checked = offsets.size === matches.length;
      all.indeterminate = offsets.size > 0 && !all.checked;
      count.setText(`${offsets.size} / ${matches.length}`);
      all.disabled = cancel.disabled = selection.saving;
      if (sections) sections.disabled = selection.saving;
      save.disabled = copy.disabled = !offsets.size || selection.saving;
      for (const [offset, input] of inputs) {
        input.checked = offsets.has(offset);
        input.disabled = selection.saving;
      }
    };
    all.onchange = () => {
      offsets.clear();
      if (all.checked) matches.forEach(m => offsets.add(m.offset));
      update();
    };
    cancel.onclick = () => {
      this.selection = null;
      this.renderComments();
    };
    const send = async (action: "copy" | "export") => {
      if (this.selection !== selection || selection.saving || !offsets.size) return;
      if (!this.isCurrent(selection)) {
        this.renderComments();
        return;
      }
      selection.saving = true;
      update();
      const selected = matches.filter(m => offsets.has(m.offset));
      try {
        const { basename } = selection.file;
        const markdown = selectionMarkdown(
          this.plugin, basename, selected, selection.includeHeadings ? selection.headings : undefined
        );
        const count = String(selected.length);
        if (action === "copy") {
          await this.containerEl.win.navigator.clipboard.writeText(markdown);
          new Notice(i18n.t("notice.commentsCopied", { count }));
        } else {
          const path = await exportSelectedComments(this.plugin, basename, markdown);
          new Notice(i18n.t("notice.commentsExported", { count, path }));
        }
        if (this.selection === selection) {
          this.selection = null;
          this.renderComments();
        }
      } catch (error) {
        selection.saving = false;
        const message = error instanceof Error ? error.message : String(error);
        new Notice(i18n.t(action === "copy" ? "notice.copyFailed" : "notice.exportFailed", { message }));
        if (this.selection === selection) this.renderComments();
      }
    };
    copy.onclick = () => send("copy");
    save.onclick = () => send("export");
    const addCheckbox = (header: HTMLElement, thread: CommentThread) => {
      const input = header.createEl("input", { type: "checkbox" });
      input.onchange = () => {
        if (input.checked) offsets.add(thread.offset);
        else offsets.delete(thread.offset);
        update();
      };
      inputs.set(thread.offset, input);
    };
    return { addCheckbox, update };
  }

  renderComments() {
    const container = this.contentEl;
    if (this.selection && !this.isCurrent(this.selection)) {
      if (this.selection.offsets.size && !this.selection.saving) {
        new Notice(this.plugin.i18n.t("notice.selectionCleared"));
      }
      this.selection = null;
    }
    const position = listPosition(container.querySelector(".review-comment-list"));
    container.empty();
    container.addClass("review-comment-panel");
    const heading = new Setting(container)
      .setName(this.plugin.i18n.t("panel.viewTitle"))
      .setHeading();

    const mdView = this.getMarkdownView();
    if (!mdView) {
      container.createEl("p", {
        text: this.plugin.i18n.t("panel.openMarkdownFile"),
      });
      return;
    }

    const text = mdView.editor.getValue();
    // コメントが残っていなくても、外での書き換えの差分は確かめられるようにする
    this.plugin.changes.renderPanelBar(container, mdView.file, text);
    const threads = parseThreads(text);
    const matches = this.selection ? threads.map(forExport) : threads;

    if (matches.length === 0) {
      container.createEl("p", {
        text: this.plugin.i18n.t("panel.noComments"),
        cls: "review-comment-empty",
      });
      return;
    }

    const file = mdView.file;
    if (!this.selection) {
      heading.nameEl.createSpan({ cls: "review-comment-total", text: String(matches.length) });
    }
    if (!this.selection && file && this.editingOffset === null) {
      heading.addButton(btn => {
        btn.setTooltip(this.plugin.i18n.t("panel.exportHint"));
        setIcon(btn.buttonEl.createSpan({ attr: { "aria-hidden": "true" } }), "list-checks");
        btn.buttonEl.createSpan({ text: this.plugin.i18n.t("panel.select") });
        btn.onClick(() => {
          this.clearScheduledRender();
          this.selection = {
            view: mdView, file, text, offsets: new Set(), saving: false,
            headings: commentHeadings(text, file.basename, matches,
              this.app.metadataCache.getFileCache(file)?.headings),
            includeHeadings: true,
          };
          this.renderComments();
          container.querySelector<HTMLInputElement>(".review-comment-select-bar input")
            ?.focus({ preventScroll: true });
        });
      });
    }
    const list = container.createDiv({ cls: "review-comment-list" });
    list.dataset.file = file?.path ?? "";
    const select = this.selection
      ? this.renderSelectionBar(heading, this.selection, matches)
      : null;
    matches.forEach((match) => {
      const card = select ? list.createEl("label") : list.createDiv();
      card.addClass("review-comment-card");
      card.dataset.type = match.entries[0].type;

      const header = card.createDiv({ cls: "review-comment-card-header" });
      select?.addCheckbox(header, match);
      const icon = header.createSpan({ cls: "review-comment-card-icon" });
      icon.textContent = TYPE_ICON[match.entries[0].type] || "💬";
      const meta = header.createSpan({ cls: "review-comment-card-meta" });
      meta.textContent = `${match.entries[0].author} · ${match.entries[0].date}`;

      const original = card.createDiv({ cls: "review-comment-card-original" });
      original.textContent = `"${match.highlighted}"`;

      if (this.editingOffset === match.offset) {
        this.renderEditForm(card, mdView, match);
        return;
      }

      const body = card.createDiv({ cls: "review-comment-card-body" });
      body.textContent = match.entries[0].body;

      for (const reply of match.entries.slice(1)) {
        const item = card.createDiv({ cls: "review-comment-card-reply" });
        item
          .createDiv({ cls: "review-comment-card-meta" })
          .setText(`${reply.author} · ${reply.date}`);
        item
          .createDiv({ cls: "review-comment-card-body" })
          .setText(reply.body);
      }

      if (select) return;
      const actions = card.createDiv({ cls: "review-comment-card-actions" });
      const jumpBtn = actions.createEl("button", {
        text: this.plugin.i18n.t("panel.jump"),
        cls: "review-comment-action-btn",
      });
      jumpBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.jumpTo(mdView, match.offset, match.full.length);
      });

      const replyBtn = actions.createEl("button", {
        text: this.plugin.i18n.t("panel.reply"),
        cls: "review-comment-action-btn",
      });
      replyBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.replyToComment(mdView, match);
      });

      const editBtn = actions.createEl("button", {
        text: this.plugin.i18n.t("panel.edit"),
        cls: "review-comment-action-btn",
      });
      editBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.editingOffset = match.offset;
        this.renderComments();
      });

      const resolveBtn = actions.createEl("button", {
        text: this.plugin.i18n.t("panel.resolve"),
        cls: "review-comment-action-btn review-comment-resolve-btn",
      });
      resolveBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.resolveComment(mdView, match);
      });

      card.addEventListener("click", () => {
        this.jumpTo(mdView, match.offset, match.full.length);
      });
    });
    select?.update();
    if (position && position.file === list.dataset.file) {
      if (position.bottom) {
        list.scrollTop = list.scrollHeight;
      } else {
        const card = list.children[position.index] as HTMLElement | undefined;
        if (card) list.scrollTop = card.offsetTop + Math.min(position.inset, card.offsetHeight - 1);
      }
    }
  }
}
