// Android-only Milkdown editor. Persist Markdown; binary images go to the book's assets folder.
import { $prose, Plugin, Selection, TextSelection } from "../vendor/milkdown.js";
import { createEditor, editorDebug, parse, showInEditor, syncContent, setMobileLocalPathEnabled, setLazyLongPages, toggleTask } from "./editor.js";
import { imageSrc } from "./images.js";
import { state as desktopState } from "./state.js";
import { setSelectionBar, setFormatBarItems } from "./formatbar.js";
import { setLinkPrompt, setTaskCommand } from "./toolbar.js";
import { ACCENTS, applyAccent, tidyAccent, parseAccent } from "./accent.js";
import { makeSharedColorTools, setColorLibrarySaver, refreshSharedColors } from "./sharedcolors.js";
import { ask, askText, closeDialog, closeMenu, dialogOpen, openMenu, toast } from "./ui.js";
import { setPageLinkHost, pageNamesChanged, applyPageLinkSettings, linkIndex, linkPosition } from "./pagelinkview.js";
import { resolveTarget, retarget, fileName, backlinks } from "./pagelinks.js";
import { pageDiff, diffSummary, docPreview, blockParser } from "./pagediff.js";
import { showRich, closeRich } from "./richview.js";
import { nameScore, termsOf } from "./match.js";
import { BOOK_ICONS, bookIcon, iconColor } from "./bookicons.js";
import { applyExpandSettings, setExpandHost } from "./expand.js";
import { DEFAULT_SHARE_PAGE, SHARE_PAGE_NAME, shareLines, shareBlock, insertShare, shareSkippedText } from "./share.js";
import { attachmentMarkdown, imageMarkdown } from "./attachments.js";
import { fillVars, CURSOR } from "./vars.js";
import { revealFolds } from "./foldblocks.js";
import { setHeadingFold, setHeadingFoldStyle } from "./headingfold.js";
import { setClickBelow } from "./fillbelow.js";
import { setSlashHost, setSlashMenu } from "./slashmenu.js";

const invoke = window.__TAURI__?.core?.invoke;
const el = (id) => document.getElementById(id);
const status = el("status");
const booksSelect = el("book");
const notesSelect = el("note");
const toolbar = el("mobile-dock");
const fileInput = el("image-file");
const source = el("source");

let books = [];
let selected = null; // { book, name, disk, unreadable }
let currentBook = ""; // the notebook on screen; stays set while it has no pages (selected is null then)
let switching = false; // a page switch is in flight: the old page must not take new edits
let view = null;
let dirty = false;
let saving = null;
let timer = null;
let loading = false;
let busy = false;
let reading = false;
let sorting = false; // 抽屉里正在调整页面顺序(见 setSorting)
// 开着的笔记本和页面,下次打开应用时回到这里(只记在这台手机上,和外观设置一样存在 localStorage)
const LAST_PAGE_KEY = "minipad-mobile-last-page";

// 简洁布局没有状态条:状态写进标题上面那行小字,保存失败和冲突副本再弹一次提示
const notify = (message) => {
  status.textContent = message;
  showMeta();
  if (look.layout === "clean" && /^保存失败|冲突副本/.test(message)) toast(message);
};
const markdown = () => { syncContent(selected); return selected?.content ?? ""; };
const allowedImage = { "image/jpeg": true, "image/png": true, "image/gif": true, "image/webp": true, "image/bmp": true, "image/svg+xml": true, "image/avif": true };

// Desktop folds, styled spans and titled code are handled by the shared editor. Any other raw
// HTML tag cannot be round-tripped by Milkdown, so those notes open as raw Markdown instead of
// risking silent loss. Tags inside code blocks and inline code are plain text, not HTML.
const CODE = /^(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?^\1[^\n]*$|[\s\S]*)|`[^`\n]+`/gm;
// <https://example.com> and <me@example.com> are Markdown autolinks, not HTML.
const AUTOLINK = /<(?:[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>]+)>/g;
// A backslash-escaped \< (what the editor writes for a literal <) is text too; an even run of
// backslashes before < escapes only itself, so that < still starts a tag.
const ESCAPED_LT = /(?<!\\)((?:\\\\)*)\\</g;
// The editor writes a blank line as a line of its own holding just <br /> (also inside quotes and
// list items) and reads it back as a blank line, so that is not HTML either. Only that exact
// form: other <br> spellings, and <br /> in a table cell, are not kept as they are.
const BLANK_LINE = /^[ \t]*(?:>[ \t]?)*[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+(?:\[[ xX]\][ \t]+)?)?<br \/>\r?$/gm;
const needsSource = (md) => /<(?!\/?span\b)[A-Za-z][^>]*>/i.test(md.replace(CODE, "").replace(AUTOLINK, "").replace(ESCAPED_LT, "$1").replace(BLANK_LINE, ""));

// A failed save keeps the note dirty; flush() retries a few times, from whichever path called it,
// so a brief storage error heals itself.
const RETRY_MS = 5000;
const MAX_RETRIES = 5;
let retries = 0;
function saveSoon(delay) {
  clearTimeout(timer);
  timer = setTimeout(() => { void flush().catch(() => {}); }, delay);
}

function scheduleSave() {
  if (loading || switching || !selected || selected.unreadable || reading) return;
  dirty = true;
  retries = 0;
  notify("尚未保存");
  saveSoon(500);
}

// 笔记本 assets 里的图片按地址读(note 协议,和电脑一样),由 WebView 自己读取、解码,不经过 IPC
class MobileImageView {
  constructor(node) {
    this.dom = document.createElement("img");
    this.dom.addEventListener("error", () => {
      this.dom.classList.add("broken");
      if (this.local) this.dom.title = "找不到本地图片：" + this.path;
    });
    this.dom.addEventListener("load", () => {
      this.dom.classList.remove("broken");
      this.dom.removeAttribute("title");
    });
    this.update(node);
  }

  update(node) {
    if (node.type.name !== "image") return false;
    this.node = node;
    const src = node.attrs.src || "";
    const book = selected?.book ?? "";
    this.dom.alt = node.attrs.alt || "";
    if (this.path === src && this.book === book) return true;
    this.path = src;
    this.book = book;
    this.local = src.startsWith("assets/") || src.startsWith("./assets/");
    this.dom.classList.remove("broken");
    this.dom.removeAttribute("title");
    if (this.local) {
      this.dom.src = imageSrc(src, book);
    } else if (/^https:\/\//i.test(src) || /^data:image\/(?:png|jpeg|webp|gif|bmp);base64,/i.test(src)) {
      this.dom.src = src;
    } else {
      this.dom.removeAttribute("src");
      this.dom.classList.add("broken");
      this.dom.title = "不支持的图片路径";
    }
    return true;
  }

  ignoreMutation() { return true; }
}

const images = $prose(() => new Plugin({
  props: {
    nodeViews: { image: (node) => new MobileImageView(node) },
    handlePaste(v, e) {
      const file = [...(e.clipboardData?.files || [])].find((f) => allowedImage[f.type]);
      if (!file || !v.editable) return false;
      e.preventDefault();
      void insertImage(file);
      return true;
    },
  },
}));

// 选项没变时不重建:页面的选择框每换一页都要更新,几千页时重建很慢
const optionKeys = new WeakMap();
function options(select, pairs, value) {
  const list = JSON.stringify(pairs);
  if (optionKeys.get(select) !== list) {
    optionKeys.set(select, list);
    select.replaceChildren();
    for (const [key, label] of pairs) {
      const option = document.createElement("option");
      option.value = key;
      option.textContent = label;
      select.add(option);
    }
  }
  if (value != null) select.value = value;
}

const drawer = el("mobile-drawer");
const backdrop = el("drawer-backdrop");
function toggleDrawer(open) {
  if (!open && sorting) setSorting(false);
  if (!open && !el("note-filter").value) showDrawerSearch(false);
  drawer.hidden = !open;
  backdrop.hidden = !open;
  el("open-drawer").setAttribute("aria-expanded", String(open));
  if (open) {
    // 关着的时候页面可能改过,打开时正文重新搜一遍
    textQuery = null;
    renderDrawer();
    el("close-drawer").focus();
  } else {
    el("open-drawer").focus();
  }
}

// 抽屉里显示的东西(笔记本、页面名单、筛选词、界面风格)没变时不重建,只挪当前页的高亮:
// 每换一页都要画两次,几千页时重建一次要几百毫秒
let drawerKey = "";
// 搜索正文(见 scheduleTextSearch):上次搜的(当前笔记本和搜索词),没变就不再搜
let textQuery = null; // 上次搜的(当前笔记本和搜索词),没变就不再搜
let textTimer = 0;
let textSeq = 0;
let textHits = [];
// 抽屉里每个页面的那一行(按页面名)
const drawerRows = new Map();

function markDrawerPage() {
  const row = drawerRows.get(selected?.name);
  for (const b of el("notes-list").querySelectorAll('[aria-current="page"]')) {
    if (b === row) continue;
    b.classList.remove("active");
    b.setAttribute("aria-current", "false");
  }
  row?.classList.add("active");
  row?.setAttribute("aria-current", "page");
}

function renderDrawer() {
  scheduleTextSearch();
  const bookName = currentBook;
  const book = books.find((b) => b.name === bookName);
  // 语雀纸感和简洁布局:页面列表是目录树,笔记本一行一行排下来,当前笔记本的页面缩进排在它下面。
  // 简洁布局的树每行多一个折叠箭头和页面数,页面最后是「＋ 新建页面」;「只当前笔记本」时只列当前这本
  const clean = look.layout === "clean";
  const tree = clean || look.ui === "paper";
  const onlyCurrent = clean && look.drawer_tree === "current";
  const key = JSON.stringify([tree, clean, onlyCurrent, bookName, el("note-filter").value.trim().toLowerCase(), sorting, look.accent,
    books.map((b) => [b.name, b.icon, b.icon_color, b.notes.length]), book?.notes.map((n) => n.name)]);
  if (key === drawerKey) return markDrawerPage();
  drawerKey = key;
  drawerRows.clear();
  const bookList = el("books-list");
  const noteList = el("notes-list");
  bookList.replaceChildren();
  noteList.replaceChildren();
  el("pages-heading").textContent = tree ? "目录" : "页面";
  if (tree) {
    for (const b of onlyCurrent ? books.filter((x) => x.name === bookName) : books) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "tree-book";
      row.classList.toggle("open", b.name === bookName);
      row.setAttribute("aria-expanded", String(b.name === bookName));
      const name = document.createElement("span");
      name.textContent = b.name || "默认笔记本";
      row.append(bookMark(b), name);
      if (clean) {
        const chevron = document.createElement("i");
        chevron.className = "tree-chev";
        chevron.setAttribute("aria-hidden", "true");
        chevron.textContent = b.name === bookName ? "▾" : "▸";
        const count = document.createElement("small");
        count.className = "tree-count";
        count.textContent = String(b.notes.length);
        row.prepend(chevron);
        row.append(count);
      }
      onLongPress(row, () => showBookManager(true, b.name));
      // 点别的笔记本:换过去,抽屉留着,好接着点它的页面;「只当前笔记本」时点它弹出笔记本列表来换
      row.addEventListener("click", () => {
        if (b.name !== currentBook) void refresh(b.name, null);
        else if (onlyCurrent) pickBook(row);
        else toggleDrawer(false);
      });
      noteList.append(row);
      if (b.name === bookName) noteList.append(...pageButtons(book, bookName, "tree-page"));
      if (b.name === bookName && clean && !sorting) {
        const add = document.createElement("button");
        add.type = "button";
        add.className = "tree-new";
        add.textContent = "＋ 新建页面";
        add.addEventListener("click", () => el("add-note").click());
        onLongPress(add, templateMenu);
        noteList.append(add);
      }
    }
    return;
  }
  for (const b of books) {
    const button = document.createElement("button");
    button.type = "button";
    button.classList.toggle("active", b.name === bookName);
    button.setAttribute("aria-current", b.name === bookName ? "true" : "false");
    const name = document.createElement("span");
    name.textContent = b.name || "默认笔记本";
    button.append(bookMark(b), name);
    onLongPress(button, () => showBookManager(true, b.name));
    button.addEventListener("click", async () => {
      // Tapping the notebook already on screen just closes the list; the open page stays.
      if (b.name !== currentBook) await refresh(b.name, null);
      if (currentBook === b.name) toggleDrawer(false);
    });
    bookList.append(button);
  }
  noteList.append(...pageButtons(book, bookName, ""));
}

// 换笔记本的小菜单(简洁布局「抽屉:只当前笔记本」时,点顶上那行小字或树里的笔记本)
function pickBook(anchor) {
  const r = anchor.getBoundingClientRect();
  openMenu(books.map((b) => ({
    id: "book",
    label: (b.name === currentBook ? "✓ " : "") + bookLabel(b.name) + "（" + b.notes.length + "）",
    act: () => { if (b.name !== currentBook) void refresh(b.name, null); },
  })), r.left, r.bottom + 4);
}

// 笔记本的图标(和电脑版同一套图形和颜色),跟随强调色时用手机上选的强调色
function bookMark(b) {
  const mark = document.createElement("span");
  mark.className = "book-mark";
  mark.innerHTML = bookIcon(b.icon, b.icon_color || look.accent);
  mark.style.color = iconColor(b);
  return mark;
}

// 页面名对得上搜索框里的每个词(0.5.12 起也能打拼音:全拼、首字母或混着打,和电脑版的 Ctrl+P 一样)
const nameMatches = (name, terms) => terms.every((t) => nameScore(name, t) > 0);

// 当前笔记本里和搜索框对得上的页面;排序时每行右边有拖动的把手,点了不打开
function pageButtons(book, bookName, className) {
  const terms = sorting ? [] : termsOf(el("note-filter").value);
  const notes = (book?.notes || []).filter((n) => nameMatches(n.name, terms));
  const out = [];
  for (const n of notes) {
    const button = document.createElement("button");
    button.className = className;
    button.type = "button";
    button.dataset.page = n.name;
    button.classList.toggle("active", selected?.name === n.name);
    button.setAttribute("aria-current", selected?.name === n.name ? "page" : "false");
    const name = document.createElement("span");
    name.textContent = n.name;
    button.append(name);
    if (sorting) {
      const handle = document.createElement("span");
      handle.className = "drag-handle";
      handle.textContent = "⠿";
      handle.setAttribute("aria-hidden", "true");
      handle.addEventListener("pointerdown", (e) => dragPage(e, button));
      button.append(handle);
    }
    onLongPress(button, (at) => pageMenu(bookName, n.name, at));
    button.addEventListener("click", async () => {
      if (sorting) return;
      await refresh(bookName, n.name);
      if (selected?.name === n.name && selected?.book === bookName) toggleDrawer(false);
    });
    drawerRows.set(n.name, button);
    out.push(button);
  }
  if (!notes.length) {
    const empty = document.createElement("p");
    empty.className = "drawer-empty";
    empty.textContent = "当前没有匹配的页面";
    out.push(empty);
  }
  return out;
}

// ---- 搜索正文(0.5.12):搜索框里打字停一下,让 Rust 在全部笔记本的页面正文里找(页面是用到时才读的,
// 平时不读);列在页面名单下面,还有别的笔记本里名字对得上的页面。点一行打开那一页,查找栏跳到那一处 ----
const TEXT_LIMIT = 100; // 和 mobile_search_text 一次最多给的行数一样
function scheduleTextSearch() {
  if (drawer.hidden) return;
  const query = sorting ? "" : el("note-filter").value.trim();
  const key = currentBook + "\n" + query;
  if (key === textQuery) return;
  textQuery = key;
  clearTimeout(textTimer);
  const seq = ++textSeq;
  // 上一次搜出来的行先收起来,这次的结果出来再列:不然改了搜索词马上点,点到的是上一个词找到的行
  textHits = [];
  el("text-hits").hidden = true;
  el("text-hits").replaceChildren();
  if (!query) return;
  textTimer = setTimeout(async () => {
    let hits = null;
    let failed = "";
    try {
      await flush();
      hits = await invoke("mobile_search_text", { book: currentBook, query });
    } catch (error) {
      failed = String(error);
    }
    if (seq === textSeq) showTextHits(query, hits || [], failed);
  }, 250);
}

// text 里每一处 query(不分大小写)放进 <mark>
function markedText(text, query) {
  const lower = text.toLowerCase();
  const q = query.toLowerCase();
  const parts = [];
  let i = 0;
  for (let at = lower.indexOf(q); q && at >= 0; at = lower.indexOf(q, i)) {
    parts.push(text.slice(i, at));
    const mark = document.createElement("mark");
    mark.textContent = text.slice(at, at + q.length);
    parts.push(mark);
    i = at + q.length;
  }
  parts.push(text.slice(i));
  return parts;
}

function showTextHits(query, hits, failed) {
  const terms = termsOf(query);
  // 别的笔记本里名字对得上的页面(当前笔记本的已经在上面的名单里)
  const named = books
    .filter((b) => b.name !== currentBook)
    .flatMap((b) => b.notes.filter((n) => nameMatches(n.name, terms)).map((n) => ({ book: b.name, name: n.name, line: 0, nth: 0, text: "" })))
    .slice(0, 30);
  textHits = [...named, ...hits];
  const heading = document.createElement("h3");
  heading.className = "text-hits-heading";
  heading.textContent = "正文里找到";
  const rows = textHits.map((h, i) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "text-hit";
    row.dataset.hit = String(i);
    const where = document.createElement("span");
    where.className = "th-where";
    where.textContent = h.name + (h.book !== currentBook ? " · " + bookLabel(h.book) : "") + (h.line ? ` · 第 ${h.line} 行` : " · 页面名");
    row.append(where);
    if (h.line) {
      const line = document.createElement("span");
      line.className = "th-line";
      line.append(...markedText(h.text, query));
      row.append(line);
    }
    return row;
  });
  const note = document.createElement("p");
  note.className = "drawer-empty";
  note.textContent = failed ? "搜索正文失败：" + failed
    : !rows.length ? "正文里也没有找到"
    : hits.length >= TEXT_LIMIT ? `只列出前 ${TEXT_LIMIT} 处，多打几个字可以缩小范围` : "";
  el("text-hits").replaceChildren(heading, ...rows, ...(note.textContent ? [note] : []));
  el("text-hits").hidden = false;
}

// 打开那一页;正文里的那一处用查找栏选中并滚过去(不弹键盘),查找栏里可以接着找上一处、下一处
async function openTextHit(hit, query) {
  await refresh(hit.book, hit.name);
  if (selected?.book !== hit.book || selected.name !== hit.name) return;
  toggleDrawer(false);
  if (!hit.line || selected.sourceOnly || !view) return;
  findInput.value = query;
  findPanel.hidden = false;
  const found = findHits().length;
  findIndex = Math.min(hit.nth, found - 1) - 1;
  navigateFind(1);
}

function render() {
  const bookName = currentBook;
  const book = books.find((b) => b.name === bookName);
  options(booksSelect, books.map((b) => [b.name, b.name || "默认"]), bookName);
  options(notesSelect, (book?.notes || []).map((n) => [n.name, n.name]), selected?.name);
  el("book-title").replaceChildren(document.createTextNode(book?.name || "默认笔记本"), (() => {
    const arrow = document.createElement("span");
    arrow.textContent = "⌄";
    return arrow;
  })());
  el("page-title").textContent = selected?.name || "空笔记本";
  el("doc-hero-title").textContent = el("page-title").textContent;
  el("scroll-title-text").textContent = el("page-title").textContent;
  el("meta-book").textContent = book?.name || "默认笔记本";
  renderDrawer();
  renderBookManager();
  // While another page loads the editor is read-only, but the toolbar stays put (it only goes
  // inert) so it does not flicker on every page switch.
  const canEdit = !!selected && !selected.unreadable && !reading;
  const editable = canEdit && !switching;
  const raw = !!selected?.sourceOnly;
  if (view) view.setProps({ editable: () => editable && !raw });
  el("editor").hidden = raw;
  // 源码模式时整个编辑区收起来:它占着一屏高(min-height: 100%),源码会被挤到一屏以下。
  // 源码框自己滚动,浮着的标题栏会挡住它最上面几行,所以源码模式不浮出标题栏
  el("main").hidden = raw;
  el("scroll-title").hidden = raw;
  source.hidden = !raw;
  source.readOnly = !editable;
  el("mode").disabled = !selected || selected.unreadable;
  el("mode").textContent = reading ? "编辑" : "阅读";
  el("mode").setAttribute("aria-pressed", String(reading));
  for (const b of el("mode-seg").children) {
    b.disabled = el("mode").disabled;
    b.setAttribute("aria-pressed", String((b.dataset.mode === "read") === reading));
  }
  el("mode-icon").disabled = el("mode").disabled;
  el("mode-icon").setAttribute("aria-pressed", String(reading));
  el("mode-icon").setAttribute("aria-label", reading ? "阅读中,点了编辑" : "编辑中,点了阅读");
  // 正文上方大标题下面的「阅读模式 / 编辑中」(打不开的页面是「只能看」),底栏「编辑」按钮跟着阅读和编辑换字
  el("doc-hero-mode").hidden = !selected;
  el("doc-hero-mode").textContent = selected?.unreadable ? "只能看" : reading ? "阅读模式" : "编辑中";
  el("doc-hero-mode").classList.toggle("editing", canEdit);
  const islandEdit = el("island-edit");
  islandEdit.disabled = el("mode").disabled;
  islandEdit.dataset.next = reading ? "edit" : "read";
  islandEdit.querySelector("span").textContent = reading ? "编辑" : "阅读";
  islandEdit.setAttribute("aria-label", reading ? "编辑这一页" : "回到阅读");
  toolbar.hidden = !canEdit || raw;
  toolbar.inert = switching;
  el("add-note").disabled = !book || switching;
  fab.disabled = el("add-note").disabled;
  el("delete-note").disabled = !selected || switching;
  el("insert-image").disabled = !canEdit || raw;
  el("find-open").disabled = !selected || raw;
  el("block-actions").disabled = !canEdit || raw;
  el("hint").textContent = selected?.unreadable ? "文件内容无法识别，仅允许查看" :
    !selected ? "这个笔记本还没有页面，点列表里的「＋ 新建」添加" :
    raw ? "该笔记包含无法富文本编辑的 HTML，使用保真源码模式" :
      reading ? "阅读模式" : "本地自动保存 · 支持图片和 Markdown";
  el("more-find").disabled = el("find-open").disabled;
  el("more-image").disabled = el("insert-image").disabled;
  el("more-new-page").disabled = el("add-note").disabled;
  el("more-delete").disabled = el("delete-note").disabled;
  showMeta();
  placeControls();
}

// 标题上面那行小字(简洁布局):笔记本 · 要让人看到的状态(只能看、源码模式、还没有页面)· 保存状态
function showMeta() {
  const hint = selected?.unreadable ? "文件无法识别，只能看" : !selected ? "还没有页面" : selected.sourceOnly ? "源码模式" : "";
  const text = status.textContent;
  const parts = [hint];
  if (selected ? !selected.unreadable : text !== "已保存") parts.push(text);
  el("meta-status").textContent = parts.filter(Boolean).map((t) => " · " + t).join("");
}

// 两种布局用同一批按钮,只是放的地方不同:经典布局放回 0.5.2 的位置;简洁布局里
// 同步按钮在顶栏(设置里选了顶栏)、工具栏右边(编辑时)或阅读时的底栏,新建页面按钮在底栏里或悬浮。
// 阅读时的底栏(0.5.9):「笔记 ＋ 新页面 …… 同步 编辑」
const put = (parent, node, before = null) => { if (node.parentNode !== parent) parent.insertBefore(node, before); };
function placeControls() {
  const syncBox = el("sync-box");
  const newPage = el("new-page");
  const capsule = el("read-capsule");
  const dockFixed = el("dock-fixed");
  if (look.layout === "classic") {
    put(document.querySelector(".bottom-status"), syncBox);
    put(document.body, newPage, toolbar);
    const actions = document.querySelector(".dock-actions");
    put(actions, el("hide-keyboard"));
    put(actions, el("block-actions"), el("hide-keyboard"));
    put(el("mobile-sync-state").parentElement, el("mobile-sync-now"));
    capsule.hidden = true;
    placeFab();
    return;
  }
  const docked = !toolbar.hidden;
  if (look.sync_button_place === "top") put(document.querySelector(".app-header"), syncBox, el("open-more"));
  else if (docked) put(dockFixed, syncBox);
  else put(capsule, syncBox, el("island-edit"));
  if (look.new_page_button === "capsule") put(capsule, newPage, el("island-drawer").nextSibling);
  else put(document.body, newPage, toolbar);
  put(el("format-bar").parentElement, el("block-actions"), dockFixed);
  put(dockFixed, el("hide-keyboard"), el("dock-sep"));
  put(el("sync-foot"), el("mobile-sync-now"));
  // 编辑时只有工具栏;新建页面在「更多」里
  capsule.hidden = docked;
  placeFab();
}

// 写一页:历史版本开着时,后端先把原来的内容留一份
const saveNote = (args) => invoke("mobile_save_note", { ...args, pageHistory: look.page_history });

async function flush() {
  clearTimeout(timer);
  if (saving) await saving;
  while (dirty && selected) {
    const note = selected;
    const content = note.sourceOnly ? source.value : markdown();
    dirty = false;
    notify("保存中…");
    saving = saveNote({
      book: note.book, name: note.name, content, expected: note.disk,
    });
    try {
      const result = await saving;
      note.disk = content;
      retries = 0;
      notify(result?.conflict_name ? "已保存，产生冲突副本" : "已保存");
      scheduleMobileSync();
      if (result?.conflict_name) await showNewPages();
    } catch (error) {
      dirty = true;
      notify("保存失败：" + error);
      if (++retries <= MAX_RETRIES) saveSoon(RETRY_MS);
      throw error;
    } finally {
      saving = null;
    }
  }
}

// Only names are listed; just the opened page is read, so many pages stay cheap to switch.
async function listBooks() {
  return (await invoke("mobile_list_books")).map((b) => ({
    name: b.name, notes: b.notes.map((name) => ({ name })), icon: b.icon || "", icon_color: b.icon_color || "",
  }));
}

// A conflict copy is a new page: show it in the lists without leaving the page being edited.
async function showNewPages() {
  try {
    books = await listBooks();
    pageNamesChanged();
    render();
  } catch { /* the next page switch lists them again */ }
}

let queued = null; // the latest request made while a switch was in flight
// Leaving an argument out (undefined) means "what is on screen", decided when the request runs;
// null means "the first page / first notebook".
async function refresh(bookName, noteName) {
  if (busy) {
    queued?.done();
    return new Promise((done) => { queued = { bookName, noteName, done }; });
  }
  busy = true;
  if (bookName === undefined) bookName = currentBook;
  if (noteName === undefined) noteName = selected?.name;
  try {
    await flush();
    // Nothing typed while the new page loads may land on the old page or be lost.
    switching = true;
    render();
    const loaded = await listBooks();
    const book = loaded.find((b) => b.name === bookName) || loaded[0];
    const noteInfo = book?.notes.find((n) => n.name === noteName) || book?.notes[0];
    const note = noteInfo && await invoke("mobile_read_note", { book: book.name, name: noteInfo.name });
    books = loaded;
    currentBook = book?.name ?? "";
    pageNamesChanged();
    selected = note ? {
      book: book.name, name: noteInfo.name, content: note.content, disk: note.content,
      unreadable: note.unreadable, sourceOnly: needsSource(note.content),
      state: null, mdStale: false, scroll: 0,
    } : null;
    try { localStorage.setItem(LAST_PAGE_KEY, JSON.stringify({ book: currentBook, page: selected?.name ?? null })); } catch { /* 存不了就下次从第一页开始 */ }
    source.value = note?.content ?? "";
    loading = true;
    // An empty notebook shows an empty page instead of the previous page's text.
    if (!selected) showInEditor({ content: "", state: null, scroll: 0 });
    else if (!selected.sourceOnly) showInEditor(selected);
    loading = false;
    switching = false;
    render();
    notify(note?.unreadable ? "只读：原始文件不可安全解码" : "已保存");
    el("page").scrollTop = 0;
  } catch (error) {
    loading = false;
    switching = false;
    render();
    notify("无法切换：" + error);
  } finally {
    busy = false;
  }
  if (queued) {
    const next = queued;
    queued = null;
    await refresh(next.bookName, next.noteName);
    next.done();
  }
}

// Preserve a rich text selection when the touch toolbar is pressed.
toolbar.addEventListener("pointerdown", (event) => {
  if (event.target.closest("button")) event.preventDefault();
});

function dataURL(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",")[1]);
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

async function insertImage(file) {
  if (!selected || selected.unreadable || reading) return;
  if (!allowedImage[file.type] || file.size > 10 * 1024 * 1024 || !file.size) {
    notify("仅支持 PNG、JPG、GIF、WebP、BMP、SVG、AVIF，且不超过 10 MB");
    return;
  }
  const note = selected;
  try {
    // Existing edits are committed before storing an attachment.
    await flush();
    const data = await dataURL(file);
    const src = await invoke("mobile_save_image", { book: note.book, mime: file.type, data });
    if (selected !== note || reading) return;
    const alt = (file.name || "").replace(/\.[^.]+$/, "").slice(0, 100);
    const image = view.state.schema.nodes.image.create({ src, alt });
    view.dispatch(view.state.tr.replaceSelectionWith(image).scrollIntoView());
    view.focus();
    notify("图片已插入");
  } catch (error) {
    notify("图片插入失败：" + error);
  }
}

fileInput.addEventListener("change", () => {
  const file = fileInput.files?.[0];
  fileInput.value = "";
  if (file) void insertImage(file);
});
source.addEventListener("input", scheduleSave);
el("open-drawer").addEventListener("click", () => toggleDrawer(true));
el("book-title").addEventListener("click", () => toggleDrawer(true));
el("close-drawer").addEventListener("click", () => toggleDrawer(false));
backdrop.addEventListener("click", () => toggleDrawer(false));
el("note-filter").addEventListener("input", renderDrawer);
el("text-hits").addEventListener("click", (e) => {
  const row = e.target.closest("button[data-hit]");
  const hit = row && textHits[Number(row.dataset.hit)];
  if (hit) void openTextHit(hit, el("note-filter").value.trim());
});
document.addEventListener("keydown", (e) => {
  // 输入法正在拼字时按的回车、Esc 是给输入法的
  if (e.isComposing || e.keyCode === 229) return;
  if (dialogOpen()) {
    if (e.key === "Escape" || e.key === "Enter") {
      e.preventDefault();
      // 焦点在「取消」上时按回车也是取消
      closeDialog(e.key === "Enter" && e.target !== el("dialog-cancel"));
    }
    return;
  }
  if (e.key === "Escape" && !backlinksSheet.hidden) showBacklinksSheet(false);
  else if (e.key === "Escape" && !historySheet.hidden) closeHistoryLayer();
  else if (e.key === "Escape" && !outlineSheet.hidden) showOutline(false);
  else if (e.key === "Escape" && !moreSheet.hidden) showMore(false);
  else if (e.key === "Escape" && !settingsSheet.hidden) showSettings(false);
  else if (e.key === "Escape" && !drawer.hidden) toggleDrawer(false);
});
// 应用内对话框(代替系统的 prompt / confirm)。按按钮时不抢走输入框的焦点:
// 键盘留到对话框关掉才收起,对话框不会在手指按下和抬起之间跟着键盘挪位置
el("dialog").addEventListener("pointerdown", (e) => { if (e.target.closest("button")) e.preventDefault(); });
el("dialog-ok").addEventListener("click", () => closeDialog(true));
el("dialog-cancel").addEventListener("click", () => closeDialog(false));
el("dialog").addEventListener("click", (e) => { if (e.target === e.currentTarget) closeDialog(false); });
// 链接交给系统浏览器(或应用内浏览器)、邮件和电话应用打开,应用自己的页面不跳走;
// 附件链接 assets/…(0.5.6)交给手机里装的应用打开
async function openLink(href) {
  const url = (href || "").trim();
  if (/^(\.\/)?assets\//i.test(url)) return openAttachment(url);
  if (!/^(https?:|mailto:|tel:)/i.test(url)) {
    notify("这个链接不能在手机上打开");
    return;
  }
  try {
    await invoke("mobile_open_url", { url, inApp: look.link_open === "inapp" });
  } catch (error) {
    notify("打不开链接：" + error);
  }
}
// 附件链接 [📎 文件](assets/…):Rust 找到这个笔记本 assets 里的文件,安卓那边用 FileProvider 交给能打开它的应用
async function openAttachment(href) {
  if (!selected) return;
  try {
    const path = await invoke("mobile_attachment_path", { book: selected.book, path: href });
    const result = window.MinipadShare ? window.MinipadShare.openFile(path) : "none";
    if (result === "none") toast("没有可以打开它的应用");
    else if (result) toast("打不开这个附件:" + result, 5000);
  } catch (error) {
    toast(String(error), 5000);
  }
}
// 不能编辑时(阅读模式、只读页面)点链接就打开;编辑时默认只放光标,外观设置里可以改成也打开。
// Ctrl / ⌘ + 点击(接了实体键盘时)由编辑器自己交给 openLink
el("editor").addEventListener("click", (e) => {
  const link = e.target.closest?.("a[href]");
  if (!link || e.ctrlKey || e.metaKey) return;
  e.preventDefault();
  if (view?.editable && !look.link_tap_edit) return;
  void openLink(link.getAttribute("href"));
}, true);
// 页面链接 [[页面名]](0.5.0):名单就是抽屉里的页面名单;点了换到那一页,还没有的页面先新建
setPageLinkHost({
  home: () => (selected ? currentBook : null),
  books: () => books.map((b) => ({ name: b.name, pages: b.notes.map((n) => n.name) })),
  // 补全没打字时:当前笔记本的页面在前,当前页面不列
  candidates: () => [...books.filter((b) => b.name === currentBook), ...books.filter((b) => b.name !== currentBook)]
    .flatMap((b) => b.notes.filter((n) => b.name !== currentBook || n.name !== selected?.name).map((n) => ({ book: b.name, name: n.name }))),
  open: (target) => void openPageLink(target),
});
// 「/」菜单的图片和底栏「＋ 图片」一样;手机上没有附件
setSlashHost({
  can: (kind) => kind === "image" && !el("insert-image").disabled,
  pick: () => el("insert-image").click(),
});
async function openPageLink(target) {
  const r = resolveTarget(linkIndex(), target, currentBook);
  if (r.book == null) return notify(`没有「${r.bookLabel}」这个笔记本`);
  if (r.exists) return refresh(r.book, r.page);
  try {
    await flush();
    await refresh(r.book, await invoke("mobile_create_note", { book: r.book, name: r.page }));
  } catch (error) { notify("新建页面失败：" + error); }
}
el("insert-image").addEventListener("click", () => {
  if (view?.editable && selected && !selected.sourceOnly) fileInput.click();
});
const findPanel = el("find-panel");
const findInput = el("find-input");
const replaceInput = el("replace-input");
let findIndex = -1;
function findHits() {
  if (!view || !findInput.value) return [];
  const query = findInput.value.toLowerCase();
  const matches = [];
  view.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    let text = "";
    const positions = [];
    node.forEach((child, offset) => {
      const part = child.isText ? child.text : child.type.name === "hardbreak" ? "\n" : "\uFFFC";
      for (let i = 0; i < part.length; i++) positions.push(pos + 1 + offset + (child.isText ? i : 0));
      text += part;
    });
    const lower = text.toLowerCase();
    for (let i = lower.indexOf(query); i >= 0; i = lower.indexOf(query, i + query.length))
      matches.push({ from: positions[i], to: positions[i + query.length - 1] + 1 });
    return false;
  });
  return matches;
}
function showFind(open) {
  findPanel.hidden = !open;
  if (open) findInput.focus();
  else view?.focus();
}
function navigateFind(delta = 1) {
  const hits = findHits();
  if (!hits.length) { el("find-count").textContent = "没有匹配的内容"; return; }
  findIndex = (findIndex + delta + hits.length) % hits.length;
  const hit = hits[findIndex];
  view.dispatch(view.state.tr.setSelection(
    TextSelection.create(view.state.doc, hit.from, hit.to)
  ).scrollIntoView());
  el("find-count").textContent = `${findIndex + 1} / ${hits.length}`;
}
function replaceFound(all) {
  if (!view?.editable || !findInput.value) return;
  const hits = findHits();
  if (!hits.length) return;
  const chosen = all ? hits : [hits[findIndex < 0 ? 0 : Math.min(findIndex, hits.length - 1)]];
  const tr = view.state.tr;
  for (const hit of chosen.slice().reverse()) tr.insertText(replaceInput.value, hit.from, hit.to);
  view.dispatch(tr.scrollIntoView());
  findIndex = -1;
  el("find-count").textContent = `已替换 ${chosen.length} 处`;
}
el("find-open").addEventListener("click", () => showFind(findPanel.hidden));
el("find-close").addEventListener("click", () => showFind(false));
findInput.addEventListener("input", () => {
  findIndex = -1;
  el("find-count").textContent = `找到 ${findHits().length} 处`;
});
el("find-next").addEventListener("click", () => navigateFind(1));
el("find-prev").addEventListener("click", () => navigateFind(-1));
el("replace-one").addEventListener("click", () => replaceFound(false));
el("replace-all").addEventListener("click", () => replaceFound(true));
el("block-actions").addEventListener("pointerdown", (e) => e.preventDefault());
el("block-actions").addEventListener("click", () => {
  if (!view?.editable) return;
  const point = view.domAtPos(view.state.selection.from);
  const target = point.node.nodeType === 3 ? point.node.parentElement : point.node;
  const element = target?.nodeType === 1 ? target : target?.parentElement;
  if (!element?.getBoundingClientRect) return;
  const rect = element.getBoundingClientRect();
  element.dispatchEvent(new MouseEvent("contextmenu", {
    bubbles: true, cancelable: true, clientX: rect.left + 5,
    clientY: Math.min(window.innerHeight - 340, rect.bottom + 6),
  }));
});
booksSelect.addEventListener("change", () => { void refresh(booksSelect.value, null); });
notesSelect.addEventListener("change", () => { void refresh(currentBook, notesSelect.value); });

el("add-book").addEventListener("click", async () => {
  try { await createBook(); } catch (error) { notify("新建笔记本失败：" + error); }
});

el("add-note").addEventListener("click", async () => {
  const name = await askText("新页面名称", "", "新建");
  if (!name?.trim()) return;
  try {
    await flush();
    const book = currentBook;
    const created = await invoke("mobile_create_note", { book, name: name.trim() });
    await refresh(book, created);
  } catch (error) { notify("新建页面失败：" + error); }
});

// ---- 模板新建页面(0.5.6):长按「新建页面」列出模板笔记本里的页面,选一个就照着它新建,最下面是「空白页面」 ----
// 和电脑上一样:模板的页面名是新页面的名字,内容是新页面的内容,{{日期}}、{{时间}}、{{光标}} 这些变量用同一份 vars.js
function templateMenu(at) {
  if (!look.templates || el("add-note").disabled) return false;
  navigator.vibrate?.(15);
  const tb = books.find((b) => b.name === look.template_book);
  const items = tb?.notes.length
    ? tb.notes.map((n) => ({ id: "template", label: n.name, act: () => void newFromTemplate(tb.name, n.name) }))
    : [{ id: "no-templates", label: tb ? `「${look.template_book}」里还没有页面` : `没有「${look.template_book}」笔记本`, disabled: true, act: () => {} }];
  items.push({ id: "blank", label: "空白页面", act: () => el("add-note").click() });
  openMenu(items, at.x, at.y);
}
for (const button of [el("add-note"), el("new-page")]) onLongPress(button, templateMenu);

async function newFromTemplate(templateBook, template) {
  const book = currentBook;
  try {
    await flush();
    const tpl = await invoke("mobile_read_note", { book: templateBook, name: template });
    if (tpl.unreadable) throw new Error(`模板「${template}」读取失败`);
    const vars = { book: bookLabel(book) };
    const created = await invoke("mobile_create_note", { book, name: fillVars(template, vars).trim() || "新页面" });
    const content = fillVars(tpl.content, { ...vars, title: created, cursor: true });
    // 有编辑器不能原样保留的 HTML:直接写进文件,和别的这种页面一样用源码打开
    if (needsSource(content)) {
      await saveNote({ book, name: created, content: content.replace(CURSOR, ""), expected: "" });
      await refresh(book, created);
      return;
    }
    await refresh(book, created);
    if (selected?.book !== book || selected.name !== created || selected.sourceOnly) return;
    // 新页面换成模板的内容(撤销不会退回空白),光标放到 {{光标}} 的地方(去掉占位的字),没有就放在最后
    selected = { ...selected, content, state: null, mdStale: false };
    loading = true;
    showInEditor(selected);
    loading = false;
    let at = null;
    view.state.doc.descendants((node, pos) => {
      if (at == null && node.isText && node.text.includes(CURSOR)) at = pos + node.text.indexOf(CURSOR);
      return at == null;
    });
    const tr = view.state.tr.setMeta("addToHistory", false);
    if (at != null) tr.delete(at, at + 1).setSelection(TextSelection.create(tr.doc, at));
    else tr.setSelection(Selection.atEnd(tr.doc));
    view.dispatch(tr.scrollIntoView());
    scheduleSave();
    if (view.editable) view.focus();
  } catch (error) { notify("新建页面失败：" + error); }
}

el("delete-note").addEventListener("click", () => { if (selected) void deletePage(selected.book, selected.name); });

// ---- 简洁布局(0.5.4)的抽屉:🔍 展开搜索框,「笔记本」右边 ⇅ 排序、＋ 新建笔记本,底部 同步 / 明暗 / 设置 ----
function showDrawerSearch(open) {
  drawer.classList.toggle("searching", open);
  el("drawer-search").setAttribute("aria-pressed", String(open));
}
el("drawer-search").addEventListener("click", () => {
  const open = !drawer.classList.contains("searching");
  showDrawerSearch(open);
  if (open) el("note-filter").focus();
  else if (el("note-filter").value) {
    el("note-filter").value = "";
    renderDrawer();
  }
});
el("tree-sort").addEventListener("click", () => setSorting(!sorting));
el("tree-add-book").addEventListener("click", () => el("add-book").click());
el("drawer-open-settings").addEventListener("click", () => showSettings(true));
el("drawer-sync-open").addEventListener("click", () => el("open-sync-settings").click());
el("header-meta").addEventListener("click", () => {
  if (look.drawer_tree === "current") pickBook(el("header-meta"));
  else toggleDrawer(true);
});

// ---- 简洁布局顶栏的「更多」:点一项先收起面板再做 ----
const moreSheet = el("more-sheet");
function showMore(open) {
  moreSheet.hidden = !open;
  el("more-backdrop").hidden = !open;
  el("open-more").setAttribute("aria-expanded", String(open));
}
el("open-more").addEventListener("click", () => showMore(true));
el("more-backdrop").addEventListener("click", () => showMore(false));

// ---- 页面大纲(0.5.9):这一页的一到三级标题,点一下滚过去,正在看的那一节亮起来 ----
// 标题从编辑器的文档里找(和电脑版的悬浮目录一样,引用、列表里的也算);源码模式的页面编辑器里还是别的页面,
// 所以从源码里找 # 开头的行(代码块里的不算)
const outlineSheet = el("outline-sheet");
let outlineItems = [];
function pageHeadings() {
  const list = [];
  if (!selected) return list;
  if (selected.sourceOnly) {
    let fence = "";
    let offset = 0;
    for (const line of source.value.split("\n")) {
      const mark = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
      if (fence) { if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = ""; }
      else if (mark) fence = mark;
      else {
        const h = /^ {0,3}(#{1,3})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
        if (h?.[2]) list.push({ level: h[1].length, text: h[2], offset });
      }
      offset += line.length + 1;
    }
    return list;
  }
  view?.state.doc.descendants((node, pos) => {
    if (node.type.name === "heading") {
      const text = node.textContent.trim();
      if (text && node.attrs.level <= 3) list.push({ level: node.attrs.level, text, pos });
      return false;
    }
    return !node.isTextblock;
  });
  return list;
}
// 页面标题放在正文上方时,大标题滚出去以后浮在正文上面的标题栏有多高(不是这种布局时是 0)
const coverHeight = () => el("scroll-title-text").offsetHeight;
// 编辑时光标不躲到浮着的标题栏下面:打字的那一行在标题栏底下(或者更上面)时,编辑器把它滚到标题栏下面。
// 标题栏的高度跟着标题换行、换布局、源码模式收起、转屏变,所以盯着它的大小
let covered = 0;
function fitScrollMargin() {
  const cover = coverHeight();
  if (!view || cover === covered) return;
  covered = cover;
  view.setProps({ scrollThreshold: { top: cover, right: 0, bottom: 0, left: 0 }, scrollMargin: { top: 5 + cover, right: 5, bottom: 5, left: 5 } });
}
new ResizeObserver(fitScrollMargin).observe(el("scroll-title-text"));
// 标题在 #page 里的位置(滚动到哪儿它正好在最上面,让开浮着的标题栏)
function headingScroll(dom) {
  const page = el("page");
  const y = (node) => page.scrollTop + node.getBoundingClientRect().top - page.getBoundingClientRect().top;
  let top = y(dom) - 8;
  const cover = coverHeight();
  if (cover) {
    // 滚过了大标题,标题栏才出来;没滚过就不用让
    const heroEnd = y(el("doc-hero-title")) + el("doc-hero-title").offsetHeight;
    top = top - cover >= heroEnd ? top - cover : Math.min(top, heroEnd - 1);
  }
  return Math.max(0, Math.min(Math.round(top), page.scrollHeight - page.clientHeight));
}
// 正在看的是哪一节:最后一个已经滚到正文顶上的标题
function currentHeading(list) {
  const line = el("page").getBoundingClientRect().top + coverHeight() + 40;
  let at = -1;
  // 收起的标题下面的标题看不见(display: none),不算
  list.forEach((h, i) => {
    const dom = view.nodeDOM(h.pos);
    if (dom?.getClientRects?.().length && dom.getBoundingClientRect().top <= line) at = i;
  });
  return at;
}
function showOutline(open) {
  const box = el("outline-list");
  if (open) {
    outlineItems = pageHeadings();
    if (!outlineItems.length) {
      const empty = document.createElement("p");
      empty.className = "outline-empty";
      empty.textContent = selected ? "这一页没有标题" : "还没有页面";
      box.replaceChildren(empty);
    } else {
      const top = Math.min(...outlineItems.map((h) => h.level));
      const on = selected.sourceOnly ? -1 : currentHeading(outlineItems);
      box.replaceChildren(...outlineItems.map((h, i) => {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "outline-item" + (h.level === top ? " top" : "") + (i === on ? " on" : "");
        b.dataset.i = String(i);
        b.style.setProperty("--d", String(h.level - top));
        b.textContent = h.text;
        if (i === on) b.setAttribute("aria-current", "location");
        return b;
      }));
    }
  }
  outlineSheet.hidden = !open;
  el("outline-backdrop").hidden = !open;
  el("open-outline").setAttribute("aria-expanded", String(open));
  if (open) box.querySelector(".on")?.scrollIntoView({ block: "center" });
}
function jumpToHeading(h) {
  showOutline(false);
  const page = el("page");
  if (h.offset != null) {
    // 源码模式:源码框自己滚动。先让源码框的顶到正文最上面,再把这一行滚到源码框顶上;
    // 这一行在框里多高,用一个看不见的、排版一样的副本量
    page.scrollTop += source.getBoundingClientRect().top - page.getBoundingClientRect().top;
    const style = getComputedStyle(source);
    const copy = document.createElement("div");
    copy.style.cssText = `position:absolute;left:0;top:0;visibility:hidden;box-sizing:border-box;padding:0;width:${source.clientWidth}px;`
      + `white-space:pre-wrap;overflow-wrap:anywhere;font:${style.font};letter-spacing:${style.letterSpacing};tab-size:${style.tabSize}`;
    copy.textContent = source.value.slice(0, h.offset);
    document.body.append(copy);
    source.scrollTop = Math.max(0, (h.offset ? copy.offsetHeight : 0) - coverHeight());
    copy.remove();
    return;
  }
  revealFolds(view, h.pos);
  const dom = view.nodeDOM(h.pos);
  if (!dom?.getBoundingClientRect) return;
  const go = () => { page.scrollTop = headingScroll(dom); };
  go();
  // 很长的页面只排版看得见的部分:滚过去以后那一段才排好,标题可能挪了位置,再对一次
  requestAnimationFrame(() => requestAnimationFrame(go));
}
el("outline-list").addEventListener("click", (e) => {
  const h = outlineItems[Number(e.target.closest(".outline-item")?.dataset.i)];
  if (h) jumpToHeading(h);
});
el("open-outline").addEventListener("click", () => showOutline(true));
el("close-outline").addEventListener("click", () => showOutline(false));
el("outline-backdrop").addEventListener("click", () => showOutline(false));
// 大标题滚出去以后,浮出标题栏(只有页面标题放在正文上方时看得见,见 mobile.css 的 .scroll-title)
new IntersectionObserver(([entry]) => {
  el("scroll-title").classList.toggle("on", !entry.isIntersecting && entry.boundingClientRect.top < (entry.rootBounds?.top ?? 0));
}, { root: el("page") }).observe(el("doc-hero-title"));
// 整条底栏:「笔记」打开抽屉,「编辑 / 阅读」和顶栏的阅读编辑按钮一样
el("island-drawer").addEventListener("click", () => toggleDrawer(true));
el("island-edit").addEventListener("click", () => void toggleMode());
for (const [id, act] of [
  ["more-find", () => showFind(true)],
  ["more-image", () => el("insert-image").click()],
  ["more-new-page", () => el("add-note").click()],
  ["more-backlinks", () => { if (selected) void showBacklinks(selected.book, selected.name); }],
  ["more-sync", () => el("refresh").click()],
  ["more-sort", () => { toggleDrawer(true); setSorting(true); }],
  ["more-books", () => showBookManager(true)],
  ["more-look", () => showSettings(true)],
  ["more-sync-settings", () => el("open-sync-settings").click()],
  ["more-delete", () => el("delete-note").click()],
]) {
  el(id).addEventListener("click", () => { showMore(false); act(); });
}

// 工具栏右边的 ⊕ 插入:第一项图片,后面是格式栏里插入类的按钮(代码块、复制文本、表格、分隔线)
el("dock-insert").addEventListener("click", () => {
  const items = [{ id: "image", label: "图片", disabled: el("insert-image").disabled, act: () => el("insert-image").click() }];
  for (const cmd of ["codeblock", "copytext", "table", "hr"]) {
    const b = el("format-bar").querySelector(`[data-cmd="${cmd}"]`);
    if (b) items.push({ id: cmd, label: b.title.replace(/\s*\(.*\)$/, ""), disabled: b.disabled, act: () => b.click() });
  }
  const r = el("dock-insert").getBoundingClientRect();
  openMenu(items, r.right, r.top);
  // 菜单开在按钮上面,右边和按钮对齐
  const menu = el("ctx");
  menu.style.left = Math.max(4, r.right - menu.offsetWidth) + "px";
  menu.style.top = Math.max(4, r.top - menu.offsetHeight - 6) + "px";
});
// 点菜单里的按钮不抢编辑器的焦点:键盘不收起,选区还在
el("ctx").addEventListener("pointerdown", (e) => { if (e.target.closest("button")) e.preventDefault(); });
// 点菜单外面就关上菜单,和电脑版一样(0.5.9;以前只能点菜单里的一项或按返回键)
document.addEventListener("pointerdown", (e) => { if (!e.target.closest("#ctx")) closeMenu(); });

// 删掉的是正在看的页面就打开相邻的一页,别的页面只从名单里拿掉,正在编辑的这页不动
async function deletePage(book, name) {
  if (switching || busy) return;
  if (!(await ask("删除页面「" + name + "」？它会移到回收站（笔记文件夹的 .trash），同步开着时网盘上的那份也会移进网盘的 .trash。", "删除", true))) return;
  try {
    await flush();
    const open = selected?.book === book && selected?.name === name;
    const pages = books.find((b) => b.name === book)?.notes || [];
    const at = pages.findIndex((n) => n.name === name);
    const next = pages[at + 1] ?? pages[at - 1];
    await invoke("mobile_delete_note", { book, name });
    if (open) await refresh(book, next?.name ?? null);
    else await showNewPages();
    notify("已删除页面「" + name + "」");
    scheduleMobileSync();
  } catch (error) { notify("删除失败：" + error); }
}

// ---- 长按(0.5.2):页面弹出菜单(删除、调整顺序),笔记本打开笔记本管理。手指挪开就是在滚动列表,不算长按。
// act 返回 false 时这次长按不算(比如模板新建关着),松手照样算点击 ----
const LONG_PRESS_MS = 500;
function onLongPress(target, act) {
  let timer = 0;
  let start = null;
  let fired = false;
  const cancel = () => { clearTimeout(timer); timer = 0; };
  const fire = (at) => { cancel(); fired = act(at) !== false; };
  target.addEventListener("pointerdown", (e) => {
    fired = false;
    cancel();
    if (e.button !== 0 || sorting) return;
    start = { x: e.clientX, y: e.clientY };
    timer = setTimeout(() => fire(start), LONG_PRESS_MS);
  });
  target.addEventListener("pointermove", (e) => {
    if (timer && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 10) cancel();
  });
  for (const type of ["pointerup", "pointercancel", "pointerleave"]) target.addEventListener(type, cancel);
  // 安卓的 WebView 长按时还会发 contextmenu(不弹系统菜单):先到的那个算数
  target.addEventListener("contextmenu", (e) => {
    e.preventDefault();
    if (!fired && !sorting) fire({ x: e.clientX, y: e.clientY });
  });
  // 长按以后松手的那一下不算点击
  target.addEventListener("click", (e) => {
    if (!fired) return;
    fired = false;
    e.preventDefault();
    e.stopImmediatePropagation();
  }, true);
}

function pageMenu(book, name, at) {
  navigator.vibrate?.(15);
  openMenu([
    { id: "open", label: "打开", act: () => { void refresh(book, name).then(() => toggleDrawer(false)); } },
    ...(look.backlinks ? [{ id: "backlinks", label: "谁链接了这页", act: () => void showBacklinks(book, name) }] : []),
    ...(look.page_history ? [{ id: "history", label: "历史版本", act: () => void showHistory(book, name) }] : []),
    { id: "sort", label: "调整顺序", act: () => setSorting(true) },
    { id: "delete", label: "删除页面", danger: true, act: () => void deletePage(book, name) },
  ], at.x, at.y);
}

// ---- 历史版本(0.5.14):保存时把原来的内容留一份(同一页十分钟内最多一份,最多 20 份,放在笔记本文件夹的
// .history 里,不同步也不备份)。默认关闭,外观设置里打开。页面菜单里点开,列出时间、后来加了删了多少字和开头一段,
// 点一个先看它和现在的内容差在哪(也能看全文,样子和编辑器里一样),再点「恢复这个版本」;恢复前现在的内容也先留一份 ----
const historySheet = el("mobile-history");
let historyList = [];
let historyPage = null;
let historyNow = null; // 这一页现在的内容(编辑器的文档)
let parseHistory = parse; // 这次打开用的排版:各版本一样的块只排一次(0.5.16,见 pagediff.js 的 blockParser)
let historyLooking = null; // 正在看的版本:{ text: 全文, diff: 和现在的差别 },都是 showRich 要的样子
let historyMode = "diff"; // 怎么看一个版本:diff 和现在比 / text 全文;这次运行里记着
function showHistorySheet(open) {
  historySheet.hidden = !open;
  if (!open) closeRich();
  el("history-backdrop").hidden = !open;
}
function historyTime(secs) {
  const d = new Date(secs * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const year = d.getFullYear() === new Date().getFullYear() ? "" : `${d.getFullYear()}年`;
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
async function showHistory(book, name) {
  try {
    await flush();
    historyList = await invoke("mobile_page_history", { book, name });
    parseHistory = blockParser(parse);
    if (historyList.length) historyNow = parseHistory((await invoke("mobile_read_note", { book, name })).content);
  } catch (error) {
    toast("没能读出历史版本:" + error, 5000);
    return;
  }
  historyPage = { book, name };
  el("history-page").textContent = `「${name}」` + (book === currentBook ? "" : `(${bookLabel(book)})`)
    + ":保存时自动留下,只在这台手机上,不同步;同一页十分钟内最多一份,最多 20 份。点一个先看看改了什么,再决定恢复不恢复。";
  const items = historyList.map((h, i) => {
    const item = document.createElement("div");
    item.className = "bl-item";
    const time = document.createElement("button");
    time.type = "button";
    time.className = "bl-page";
    time.dataset.i = String(i);
    const sum = document.createElement("span");
    sum.className = "pd-sum";
    time.append(historyTime(h.saved), sum);
    const preview = document.createElement("button");
    preview.type = "button";
    preview.className = "bl-line";
    preview.dataset.i = String(i);
    preview.textContent = h.preview || "(空白页)";
    item.append(time, preview);
    return item;
  });
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "bl-empty";
    empty.textContent = "这一页还没有留下历史版本,改过保存以后就有了";
    items.push(empty);
  }
  el("history-list").replaceChildren(...items);
  showHistoryLook(null);
  if (!drawer.hidden) toggleDrawer(false);
  showHistorySheet(true);
  void countHistory();
}
const historyDoc = async (page, entry) => parseHistory(await invoke("mobile_read_history", { book: page.book, name: page.name, stamp: entry.stamp }));
// 每一行写上后来加了、删了多少字:各版本的开头常常一样,光看开头分不出改了什么。开头那段也换成不带 Markdown 符号的文字。一个个读,关掉或换了页就停
async function countHistory() {
  const page = historyPage;
  for (const [i, entry] of historyList.entries()) {
    const old = await historyDoc(page, entry).catch(() => null);
    if (historyPage !== page || historySheet.hidden) return;
    if (!old) continue;
    const row = el("history-list").children[i];
    row.querySelector(".bl-line").textContent = docPreview(old);
    row.querySelector(".pd-sum").replaceChildren(...diffSummary(pageDiff(old, historyNow)));
  }
}
// 看一个版本:列表换成它和现在的差别(或全文)和「返回列表」「恢复这个版本」;entry 是 null 时回到列表
let historyEntry = null;
function showHistoryLook(entry, doc) {
  historyEntry = entry;
  el("history-look").hidden = !entry;
  el("history-list").hidden = !!entry;
  el("history-page").hidden = !!entry;
  if (!entry) return closeRich();
  el("history-when").textContent = `${historyTime(entry.saved)} 的版本:`;
  historyLooking = { text: { doc }, diff: pageDiff(doc, historyNow) };
  el("history-sum").replaceChildren(...diffSummary(historyLooking.diff));
  showHistoryMode();
}
function showHistoryMode() {
  for (const b of el("history-modes").children) b.setAttribute("aria-pressed", String(b.dataset.mode === historyMode));
  el("history-sum").hidden = historyMode !== "diff";
  showRich(el("history-view"), historyLooking[historyMode], historyPage.book);
}
async function lookHistory(entry) {
  const page = historyPage;
  try {
    showHistoryLook(entry, await historyDoc(page, entry));
  } catch (error) {
    toast("没能读出这个版本:" + error, 5000);
  }
}
// 返回键、Esc:在看某个版本时先回到列表,再按一次才关掉
function closeHistoryLayer() {
  if (historyEntry) showHistoryLook(null);
  else showHistorySheet(false);
}
async function restoreHistory(entry) {
  const page = historyPage;
  if (!page || !(await ask(`把「${page.name}」恢复成 ${historyTime(entry.saved)} 的样子?\n现在的内容会先留一份,还能再换回来。`, "恢复"))) return;
  try {
    await flush();
    await invoke("mobile_restore_history", { book: page.book, name: page.name, stamp: entry.stamp });
  } catch (error) {
    toast("没能恢复:" + error, 5000);
    return;
  }
  showHistorySheet(false);
  scheduleMobileSync();
  await refresh(page.book, page.name);
  toast(`已恢复到 ${historyTime(entry.saved)} 的版本`);
}
el("history-list").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-i]");
  const entry = b && historyList[Number(b.dataset.i)];
  if (entry) void lookHistory(entry);
});
for (const b of el("history-modes").children) b.addEventListener("click", () => { historyMode = b.dataset.mode; showHistoryMode(); });
el("history-back").addEventListener("click", () => showHistoryLook(null));
el("history-restore").addEventListener("click", () => { if (historyEntry) void restoreHistory(historyEntry); });
el("close-history").addEventListener("click", () => showHistorySheet(false));
el("history-backdrop").addEventListener("click", () => showHistorySheet(false));

// ---- 谁链接了这页(0.5.6):页面菜单里点开,底部弹出链接到这一页的页面和链接所在的那一行,点一下过去。
// 手机上的页面是用到时才读的,所以只在点开时让 Rust 读一遍有链接的页面,平时不查
const backlinksSheet = el("mobile-backlinks");
let backlinkList = [];
let backlinkTarget = null;
function showBacklinksSheet(open) {
  backlinksSheet.hidden = !open;
  el("backlinks-backdrop").hidden = !open;
}
async function showBacklinks(book, name) {
  if (!look.backlinks) return;
  try {
    await flush();
    const pages = await invoke("mobile_link_bodies");
    backlinkTarget = { book, page: name };
    backlinkList = backlinks(pages, linkIndex(), backlinkTarget);
  } catch (error) {
    toast("没能找出链接到这页的页面:" + error, 5000);
    return;
  }
  el("backlinks-page").textContent = `「${name}」` + (book === currentBook ? "" : `(${bookLabel(book)})`);
  const items = backlinkList.map((x, i) => {
    const item = document.createElement("div");
    item.className = "bl-item";
    const page = document.createElement("button");
    page.type = "button";
    page.className = "bl-page";
    page.dataset.i = i;
    page.textContent = x.name;
    // 别的笔记本的页面:后面写上是哪个笔记本
    if (x.book !== book) {
      const where = document.createElement("span");
      where.className = "bl-book";
      where.textContent = bookLabel(x.book);
      page.append(" ", where);
    }
    item.append(page);
    x.lines.forEach((l, j) => {
      const line = document.createElement("button");
      line.type = "button";
      line.className = "bl-line";
      line.dataset.i = i;
      line.dataset.l = j;
      line.textContent = l.text;
      item.append(line);
    });
    return item;
  });
  if (!items.length) {
    const empty = document.createElement("div");
    empty.className = "bl-empty";
    empty.textContent = "没有页面链接到这一页";
    items.push(empty);
  }
  el("backlinks-list").replaceChildren(...items);
  if (!drawer.hidden) toggleDrawer(false);
  showBacklinksSheet(true);
}
// 打开那一页,滚到那一行指向原来那一页的链接,那一段闪一下(点页面名是第一行;找不到就只打开)
async function jumpToBacklink(entry, line) {
  const target = backlinkTarget;
  showBacklinksSheet(false);
  await refresh(entry.book, entry.name);
  if (selected?.book !== entry.book || selected.name !== entry.name || selected.sourceOnly) return;
  const at = linkPosition(view.state.doc, entry.book, target, line.link);
  if (at == null) return;
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, at)));
  const scroller = el("page");
  scroller.scrollTop += view.coordsAtPos(at).top - scroller.getBoundingClientRect().top - scroller.clientHeight / 3;
  // 闪的是盖在那一段上面的一层(编辑器自己的元素上加的样式会被它改回去)
  const { node } = view.domAtPos(at);
  const block = (node.nodeType === 1 ? node : node.parentElement)?.closest("p, li, h1, h2, h3, h4, h5, h6, td, th");
  if (!block) return;
  const r = block.getBoundingClientRect();
  const box = el("main").getBoundingClientRect();
  const mark = document.createElement("div");
  mark.className = "bl-flash";
  Object.assign(mark.style, { top: `${r.top - box.top}px`, left: `${r.left - box.left}px`, width: `${r.width}px`, height: `${r.height}px` });
  el("main").append(mark);
  setTimeout(() => mark.remove(), 1600);
}
el("backlinks-list").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-i]");
  const entry = b && backlinkList[Number(b.dataset.i)];
  if (entry) void jumpToBacklink(entry, entry.lines[Number(b.dataset.l || 0)]);
});
el("close-backlinks").addEventListener("click", () => showBacklinksSheet(false));
el("backlinks-backdrop").addEventListener("click", () => showBacklinksSheet(false));

// ---- 页面排序(0.5.2):按住每行右边的把手上下拖,松手就存进笔记本的 .minipad.json(和电脑版标签的顺序是同一份,会同步) ----
function setSorting(on) {
  sorting = on;
  const button = el("sort-notes");
  button.textContent = on ? "完成" : "排序";
  button.setAttribute("aria-pressed", String(on));
  el("tree-sort").setAttribute("aria-pressed", String(on));
  el("tree-sort").setAttribute("aria-label", on ? "排好了" : "调整页面顺序");
  el("tree-sort").querySelector("span").textContent = on ? "完成" : "排序";
  el("sort-hint").hidden = !on;
  drawer.classList.toggle("sorting", on);
  if (on) el("note-filter").value = "";
  el("note-filter").disabled = on;
  drawerKey = "";
  if (!drawer.hidden) renderDrawer();
}
el("sort-notes").addEventListener("click", () => setSorting(!sorting));

function dragPage(e, row) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  const list = el("notes-list");
  const pageRows = () => [...list.querySelectorAll("button[data-page]")];
  const before = pageRows().map((r) => r.dataset.page);
  const pointer = e.pointerId;
  row.classList.add("dragging");
  // 跟着手指挪的是这一行本身;挪动 DOM 会丢掉指针捕获,所以在 window 上听
  const move = (ev) => {
    if (ev.pointerId !== pointer) return;
    const others = pageRows().filter((r) => r !== row);
    const next = others.find((r) => { const b = r.getBoundingClientRect(); return ev.clientY < b.top + b.height / 2; });
    if (next) { if (row.nextElementSibling !== next) list.insertBefore(row, next); }
    else if (others.length && others.at(-1).nextElementSibling !== row) others.at(-1).after(row);
    // 拖到抽屉的上下边缘时跟着滚
    const box = drawer.getBoundingClientRect();
    if (ev.clientY < box.top + 48) drawer.scrollTop -= 12;
    else if (ev.clientY > box.bottom - 48) drawer.scrollTop += 12;
  };
  const end = (ev) => {
    if (ev.pointerId !== pointer) return;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    row.classList.remove("dragging");
    const order = pageRows().map((r) => r.dataset.page);
    if (order.join("\n") !== before.join("\n")) void savePageOrder(order);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
}

async function savePageOrder(order) {
  const book = currentBook;
  try {
    await invoke("mobile_set_page_order", { book, order });
    const b = books.find((x) => x.name === book);
    if (b) b.notes = order.map((name) => b.notes.find((n) => n.name === name) || { name });
    pageNamesChanged();
    render();
    scheduleMobileSync();
  } catch (error) {
    notify("保存顺序失败：" + error);
    drawerKey = "";
    renderDrawer();
  }
}

// ---- 笔记本管理(0.5.2,和电脑版的「笔记本管理」一样):图标、颜色、改名、删除、新建 ----
const booksSheet = el("mobile-books");
const booksBackdrop = el("books-backdrop");
const bookLabel = (name) => name || "默认笔记本";
let managed = ""; // 管理页里选中的笔记本
let appearanceBusy = false;

function showBookManager(open, name = currentBook) {
  booksSheet.hidden = !open;
  booksBackdrop.hidden = !open;
  if (!open) return;
  managed = name;
  if (!drawer.hidden) toggleDrawer(false);
  el("mb-error").hidden = true;
  notebookColors.reopen();
  renderBookManager();
  el("close-books").focus();
}
el("manage-books").addEventListener("click", () => showBookManager(true));
el("close-books").addEventListener("click", () => showBookManager(false));
booksBackdrop.addEventListener("click", () => showBookManager(false));

function bookError(text) {
  el("mb-error").textContent = text;
  el("mb-error").hidden = !text;
}

function renderBookManager() {
  if (el("mobile-books").hidden) return;
  // 名单正在重新读(比如刚改完名)时选中的那个可能暂时不在里面:先显示当前笔记本,不改 managed
  const b = books.find((x) => x.name === managed) || books.find((x) => x.name === currentBook) || books[0];
  const list = el("mb-list");
  list.replaceChildren();
  for (const x of books) {
    const row = document.createElement("button");
    row.type = "button";
    row.dataset.book = x.name;
    row.setAttribute("role", "radio");
    row.setAttribute("aria-checked", String(x === b));
    const name = document.createElement("span");
    name.className = "mb-name";
    name.textContent = bookLabel(x.name);
    const count = document.createElement("span");
    count.className = "mb-count";
    count.textContent = String(x.notes.length);
    row.append(bookMark(x), name, count);
    row.addEventListener("click", () => { managed = x.name; bookError(""); renderBookManager(); });
    list.append(row);
  }
  if (!b) return;
  el("mb-selected").textContent = bookLabel(b.name);
  el("mb-rename").disabled = !b.name || appearanceBusy;
  el("mb-delete").disabled = !b.name || appearanceBusy;
  const icons = el("mb-icons");
  icons.replaceChildren();
  for (const [id, label] of BOOK_ICONS) {
    const button = document.createElement("button");
    button.type = "button";
    button.title = label;
    button.dataset.icon = id;
    button.setAttribute("role", "radio");
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-checked", String((b.icon || "book") === id));
    button.disabled = appearanceBusy;
    button.innerHTML = bookIcon(id, b.icon_color || look.accent);
    button.style.color = iconColor(b);
    button.addEventListener("click", () => void saveAppearance(b.name, id, b.icon_color));
    icons.append(button);
  }
  followBookAccent.setAttribute("aria-checked", String(!b.icon_color));
  followBookAccent.disabled = appearanceBusy;
  notebookColors.sync();
}

// 颜色:「跟随强调色」加上共用的颜色库(纯色、渐变、材质),和电脑版一样
const followBookAccent = document.createElement("button");
followBookAccent.type = "button";
followBookAccent.dataset.color = "";
followBookAccent.title = "跟随强调色";
followBookAccent.setAttribute("role", "radio");
followBookAccent.setAttribute("aria-label", "跟随强调色");
followBookAccent.style.setProperty("--sw", "var(--accent)");
const managedBook = () => books.find((x) => x.name === managed) || books.find((x) => x.name === currentBook);
followBookAccent.addEventListener("click", () => {
  const b = managedBook();
  if (b) void saveAppearance(b.name, b.icon || "book", "");
});
const followBookLabel = document.createElement("span");
followBookLabel.className = "mb-follow";
followBookLabel.textContent = "跟随强调色";
el("mb-colors").append(followBookAccent, followBookLabel);
const notebookColors = makeSharedColorTools({
  id: "mobile-notebook",
  getValue: () => managedBook()?.icon_color || getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
  onApply: (value) => {
    const b = managedBook();
    if (b) void saveAppearance(b.name, b.icon || "book", value);
  },
  compact: true,
});
el("mb-colors").closest(".sync-field").after(notebookColors.root);

async function saveAppearance(name, icon, color) {
  const b = books.find((x) => x.name === name);
  color = tidyAccent(color || "");
  if (!b || appearanceBusy || ((b.icon || "book") === icon && (b.icon_color || "") === color)) return;
  appearanceBusy = true;
  bookError("");
  try {
    await invoke("mobile_set_book_appearance", { book: name, icon, color });
    b.icon = icon === "book" ? "" : icon;
    b.icon_color = color;
    scheduleMobileSync();
  } catch (error) {
    bookError("保存图标失败：" + error);
  } finally {
    appearanceBusy = false;
    renderBookManager();
    renderDrawer();
  }
}

async function createBook() {
  const name = await askText("新笔记本名称", "", "新建");
  if (!name?.trim()) return null;
  await flush();
  const created = await invoke("mobile_create_book", { name: name.trim() });
  await refresh(created, null);
  return created;
}

el("mb-new").addEventListener("click", async () => {
  try {
    const created = await createBook();
    if (created != null) { managed = created; renderBookManager(); }
  } catch (error) { bookError("新建笔记本失败：" + error); }
});

el("mb-rename").addEventListener("click", () => void renameBook(managedBook()?.name));
el("mb-delete").addEventListener("click", () => void deleteBook(managedBook()?.name));

async function renameBook(old) {
  if (!old) return;
  const wanted = (await askText("笔记本的新名字", old, "改名"))?.trim();
  if (!wanted || wanted === old) return;
  bookError("");
  try {
    await flush();
    const renamed = await invoke("mobile_rename_book", { old, new: wanted });
    if (selected?.book === old) selected.book = renamed;
    if (currentBook === old) currentBook = renamed;
    managed = renamed;
    // 别的页面里写了「旧名/页面」的链接跟着改(用改名前的名单算)
    const changed = await updateBookLinks(old, renamed);
    await refresh(currentBook, selected?.name);
    notify(`笔记本已改名为「${renamed}」` + (changed ? `，更新了 ${changed} 个页面里的链接` : ""));
    scheduleMobileSync();
  } catch (error) {
    bookError("改名失败：" + error);
  }
  renderBookManager();
}

// 和电脑版一样:改 2 个以上页面时先问一下。只读有 [[ 的页面,不把每一页都读一遍
async function updateBookLinks(old, renamed) {
  if (!look.page_links) return 0;
  const index = linkIndex(); // 还是改名前的名单
  const edits = [];
  for (const [book, name] of await invoke("mobile_link_pages")) {
    const page = await invoke("mobile_read_note", { book, name });
    if (page.unreadable) continue;
    const home = { book: book === renamed ? old : book, page: name };
    const after = retarget(page.content, home, index, { book: [old, renamed] });
    if (after !== page.content) edits.push({ book, name, before: page.content, after });
  }
  if (!edits.length) return 0;
  if (edits.length >= 2) {
    const names = edits.slice(0, 8).map((e) => `「${e.name}」`).join("、") + (edits.length > 8 ? ` 等 ${edits.length} 个页面` : "");
    if (!(await ask(`有 ${edits.length} 个页面里有指向这个笔记本的链接：${names}\n要同时更新这些链接吗？`, "更新链接"))) return 0;
  }
  let done = 0;
  for (const e of edits) {
    try {
      await saveNote({ book: e.book, name: e.name, content: e.after, expected: e.before });
      done++;
    } catch { /* 那一页刚被别处改过:不动它 */ }
  }
  return done;
}

async function deleteBook(name) {
  const b = books.find((x) => x.name === name);
  if (!b?.name) return;
  const count = b.notes.length;
  if (!(await ask(`删除笔记本「${name}」${count ? `和里面的 ${count} 个页面` : ""}？\n笔记本会移到回收站（笔记文件夹的 .trash），电脑上的回收站里可以恢复。`, "删除", true))) return;
  bookError("");
  try {
    await flush();
    await invoke("mobile_delete_book", { name });
    managed = currentBook === name ? "" : currentBook;
    if (currentBook === name) await refresh("", null);
    else await showNewPages();
    notify(`已删除笔记本「${name}」`);
    scheduleMobileSync();
  } catch (error) {
    bookError("删除失败：" + error);
  }
  renderBookManager();
}

async function toggleMode() {
  if (!reading) {
    try { await flush(); } catch { return; }
  }
  reading = !reading;
  render();
  if (!reading) (selected?.sourceOnly ? source : view).focus();
}
el("mode").addEventListener("click", toggleMode);
el("mode-icon").addEventListener("click", toggleMode);
// 星空渐变的「阅读 | 编辑」分段:点已经选中的那一边不动
for (const b of el("mode-seg").children) {
  b.addEventListener("click", () => { if ((b.dataset.mode === "read") !== reading) void toggleMode(); });
}
// 收起键盘:编辑区失去焦点,键盘就收起来了
el("hide-keyboard").addEventListener("click", () => document.activeElement?.blur?.());
// 星空渐变的分类工具栏:文字 / 段落 / 插入 / 颜色,格式栏只显示这一类的按钮
for (const b of el("dock-cats").children) {
  b.addEventListener("click", () => {
    toolbar.dataset.cat = b.dataset.cat;
    for (const x of el("dock-cats").children) x.setAttribute("aria-selected", String(x === b));
  });
}
toolbar.dataset.cat = "text";
el("refresh").addEventListener("click", () => {
  if (syncSettings.enabled) void mobileSync();
  else void refresh();
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) void flush().catch(() => {});
});

// 颜色库（纯色、渐变、材质和快捷色）和电脑版是同一套界面。存在笔记文件夹的 .minipad-colors.json 里，
// 通过 WebDAV 和电脑共用一份；手机上另存一份，读不到那个文件时用。
const COLOR_KEY = "minipad-mobile-colors";
const COLORS_FILE = ".minipad-colors.json";
const COLOR_FIELDS = ["color_library", "material_library", "quick_colors", "color_library_rev"];
const colorsOf = (source) => ({
  ...Object.fromEntries(COLOR_FIELDS.map((key) => [key, source?.[key] ?? null])),
  color_library_rev: Number(source?.color_library_rev) || 0,
});
function loadColors() {
  try {
    const saved = JSON.parse(localStorage.getItem(COLOR_KEY) || "{}") || {};
    return Object.fromEntries(COLOR_FIELDS.filter((key) => key in saved).map((key) => [key, saved[key]]));
  } catch { return {}; }
}
function keepColors(colors) {
  try { localStorage.setItem(COLOR_KEY, JSON.stringify(colors)); } catch { /* 存不了就只在这次运行里用 */ }
  desktopState.settings = { ...desktopState.settings, ...colors };
}
async function writeSharedColors(colors) {
  try {
    if (await invoke("mobile_write_colors", { colors })) scheduleMobileSync();
  } catch (error) {
    notify("颜色库没能存进笔记文件夹：" + error);
  }
}
desktopState.settings = loadColors();
setColorLibrarySaver(async (next) => {
  const colors = colorsOf(next);
  keepColors(colors);
  await writeSharedColors(colors);
});
// 笔记文件夹里有颜色库（电脑上改的、同步下来的）就换上；没有而这台手机改过颜色库，就把自己的写进去。
async function adoptSharedColors() {
  let shared;
  try { shared = await invoke("mobile_read_colors"); } catch { return; }
  const mine = colorsOf(desktopState.settings);
  if (!shared) {
    if (["color_library", "material_library", "quick_colors"].some((key) => Array.isArray(mine[key]))) await writeSharedColors(mine);
    return;
  }
  if (JSON.stringify(colorsOf(shared)) === JSON.stringify(mine)) return;
  keepColors(colorsOf(shared));
  refreshSharedColors();
}

// WebDAV 同步配置只存手机外观以外的本地设置，密码由 Rust 私有存储保管。
const SYNC_KEY = "minipad-mobile-webdav";
const syncDefaults = {
  enabled: false, server: "", user: "", folder: "/MinipadNext/",
  allow_http: false, images: true, first_mode: "merge",
  on_start: true, after_save: true, delay: 30, interval: 5,
  on_hide: true, display: "icon", status_color: "",
  delete_limit: 20, delete_divisor: 3,
};
let syncSettings = (() => {
  try { return { ...syncDefaults, ...JSON.parse(localStorage.getItem(SYNC_KEY) || "{}") }; }
  catch { return { ...syncDefaults }; }
})();
let syncing = null;
let syncQueued = false;
let syncTimer = null;
let syncDelay = null;
function updateSyncForm() {
  for (const [id, value] of Object.entries({
    "ms-enable": syncSettings.enabled, "ms-server": syncSettings.server,
    "ms-user": syncSettings.user, "ms-folder": syncSettings.folder,
    "ms-http": syncSettings.allow_http, "ms-first": syncSettings.first_mode,
    "ms-images": syncSettings.images, "ms-start": syncSettings.on_start,
    "ms-save": syncSettings.after_save, "ms-delay": syncSettings.delay,
    "ms-interval": syncSettings.interval, "ms-hide": syncSettings.on_hide,
    "ms-display": syncSettings.display,
    "ms-delete-limit": syncSettings.delete_limit,
    "ms-delete-divisor": syncSettings.delete_divisor,
  })) {
    if (el(id).type === "checkbox") el(id).checked = value;
    else el(id).value = String(value);
  }
  el("ms-password").value = "";
  showSyncColor(syncSettings.status_color || "");
}
function readSyncForm() {
  return {
    enabled: el("ms-enable").checked,
    server: el("ms-server").value.trim(),
    user: el("ms-user").value.trim(),
    folder: el("ms-folder").value.trim() || "/MinipadNext/",
    allow_http: el("ms-http").checked,
    first_mode: el("ms-first").value,
    images: el("ms-images").checked,
    on_start: el("ms-start").checked,
    after_save: el("ms-save").checked,
    delay: Math.min(300, Math.max(10, Number(el("ms-delay").value) || 30)),
    interval: Number(el("ms-interval").value),
    on_hide: el("ms-hide").checked,
    display: el("ms-display").value,
    status_color: el("ms-color").dataset.selected || "",
    delete_limit: Math.max(1, Math.min(1000, Math.round(Number(el("ms-delete-limit").value) || 20))),
    delete_divisor: Math.max(1, Math.min(10, Math.round(Number(el("ms-delete-divisor").value) || 3))),
  };
}
async function saveSyncForm() {
  const config = readSyncForm();
  if (el("ms-password").value) {
    await invoke("mobile_webdav_set_password", { config, password: el("ms-password").value });
    el("ms-password").value = "";
  }
  syncSettings = config;
  localStorage.setItem(SYNC_KEY, JSON.stringify(config));
  updateSyncTimers();
  await showSyncStatus();
  el("ms-result").textContent = "同步设置已保存";
}
const SYNC_LABELS = { synced: "已同步", syncing: "同步中", conflict: "有冲突", offline: "离线", error: "出错", confirm: "需要确认", off: "未同步" };
// 和电脑状态栏(webdav.js)同一套符号
const SYNC_SYMBOLS = { synced: "✓", syncing: "⟳", conflict: "!", offline: "○", error: "!", confirm: "?", off: "○" };
// 同步状态就显示在同步按钮上(同步开着时点它就是立即同步):符号和电脑一样,同步中的 ⟳ 转,
// 同步完结果符号弹一下;「图标和文字」时旁边再写上一句。跟随 同步设置 → 状态显示 和状态颜色。
// 同步没开(或状态显示选了隐藏)时是一个不转的灰色 ⟳
let shownSync = "";
let syncKind = "off";
let lastSyncTime = "";
function showSyncBadge(kind) {
  const button = el("refresh");
  const label = el("sync-label");
  const glyph = el("sync-glyph");
  const on = syncSettings.enabled && syncSettings.display !== "none";
  const k = SYNC_LABELS[kind] ? kind : "off";
  syncKind = k;
  showSyncRows();
  setSyncGlyph(glyph, on ? k : null);
  if (!on) {
    delete button.dataset.sync;
    delete label.dataset.sync;
    label.hidden = true;
    button.setAttribute("aria-label", syncSettings.enabled ? "立即同步" : "重新读取页面");
    button.title = syncSettings.enabled ? "立即同步" : "重新读取";
    shownSync = "";
    return;
  }
  button.dataset.sync = label.dataset.sync = k;
  button.setAttribute("aria-label", "立即同步（" + SYNC_LABELS[k] + "）");
  button.title = "同步：" + SYNC_LABELS[k] + "，点一下立即同步";
  label.hidden = syncSettings.display !== "text";
  label.textContent = SYNC_LABELS[k];
  // 从「同步中」变成别的状态时符号弹一下
  if (shownSync === "syncing" && k !== "syncing") {
    glyph.classList.remove("pop");
    void glyph.offsetWidth;
    glyph.classList.add("pop");
  }
  shownSync = k;
  paintSync(label, true);
}

// 一个同步符号:k 是状态,null 是「重新读取」(不转的灰色 ⟳)
function setSyncGlyph(node, k) {
  node.textContent = k ? SYNC_SYMBOLS[k] : "⟳";
  node.classList.toggle("spinning", k === "syncing");
  node.classList.toggle("idle", !k);
  if (!k || k === "syncing") node.classList.remove("pop");
  paintSync(node, !!k);
}

// 状态颜色:纯色直接上色;渐变用文字渐变(和电脑版一样)。off 时交还给样式表(强调色或灰色)
function paintSync(node, on) {
  const color = on ? parseAccent(syncSettings.status_color) : null;
  node.style.color = color?.from || "";
  node.style.backgroundImage = color?.to ? syncSettings.status_color : "";
  node.style.backgroundClip = node.style.webkitBackgroundClip = color?.to ? "text" : "";
  node.style.webkitTextFillColor = color?.to ? "transparent" : "";
}

// 「已同步 · 2 分钟前」:last_time 是手机本地时间 2026-10-27 18:30:05
function syncAgo(time) {
  const at = new Date(String(time).replace(" ", "T"));
  const minutes = Math.floor((Date.now() - at) / 60_000);
  if (Number.isNaN(minutes)) return "";
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return minutes + " 分钟前";
  if (minutes < 24 * 60) return Math.floor(minutes / 60) + " 小时前";
  return String(time).slice(5, 16);
}

// 简洁布局里别处的同步状态:抽屉底部的同步小条、「更多」里的立即同步和同步设置
function showSyncRows() {
  const on = syncSettings.enabled;
  const k = syncKind;
  setSyncGlyph(el("drawer-sync-glyph"), on ? k : null);
  if (!on) el("drawer-sync-glyph").textContent = "○";
  const ago = on && k === "synced" && lastSyncTime ? " · " + syncAgo(lastSyncTime) : "";
  el("drawer-sync-text").replaceChildren(...[on ? SYNC_LABELS[k] : "同步未开启", ago].filter(Boolean)
    .map((text) => Object.assign(document.createElement("span"), { textContent: text })));
  setSyncGlyph(el("more-sync-glyph"), on ? k : null);
  el("more-sync-label").textContent = on ? "立即同步" : "重新读取";
  el("more-sync-state").textContent = on ? SYNC_LABELS[k] : "未开启";
  el("mobile-sync-now").hidden = look.layout === "clean" && !on;
}
async function showSyncStatus() {
  if (!invoke) return;
  try {
    const result = await invoke("mobile_webdav_status");
    const labels = SYNC_LABELS;
    const symbols = SYNC_SYMBOLS;
    const kind = result.state || "off";
    lastSyncTime = result.last_time || "";
    showSyncBadge(kind);
    const icon = symbols[kind] || "○";
    el("mobile-sync-state").textContent = syncSettings.enabled
      ? icon + (syncSettings.display === "text" ? " " + (labels[kind] || "未同步") : "")
      : "同步未开启";
    const color = parseAccent(syncSettings.status_color);
    const syncState = el("mobile-sync-state");
    syncState.style.color = color?.from || "var(--accent)";
    syncState.style.backgroundImage = color?.to ? syncSettings.status_color : "";
    syncState.style.backgroundClip = color?.to ? "text" : "";
    syncState.style.webkitBackgroundClip = color?.to ? "text" : "";
    syncState.style.webkitTextFillColor = color?.to ? "transparent" : "";
    el("mobile-sync-message").textContent = result.message || "尚无同步记录";
    el("ms-history").textContent = (result.history || []).join("\n");
    el("ms-result").textContent = result.message || "";
    el("mobile-sync-state").hidden = syncSettings.enabled && syncSettings.display === "none";
  } catch (e) { el("ms-result").textContent = String(e); }
}
async function performMobileSync(confirmed) {
  try {
    await flush();
    showSyncBadge("syncing");
    const result = await invoke("mobile_webdav_sync_now", { config: syncSettings, confirmDeletes: confirmed, pageHistory: look.page_history });
    if (result?.rescan_needed) scheduleMobileSync(true);
    await showSyncStatus();
    // 有尚未保存的输入时保持原状态；下次保存会按 expected 留冲突副本。
    // webdav-changed 监听器统一刷新，避免同一次下载重复加载页面。
    return result;
  } catch (e) {
    const text = String(e);
    if (text.includes("WEB_DAV_CONFIRM_DELETE:")) {
      const match = /WEB_DAV_CONFIRM_DELETE:(\d+):(\d+):(\d+):(\d+)/.exec(text);
      const where = "手机 " + (match?.[3] || 0) + " 页移进回收站，网盘 " + (match?.[4] || 0) + " 页移进 .trash。";
      if (await ask("同步涉及大量删除：" + where + "确定继续吗？取消后不会删除任何文件。", "继续同步", true)) {
        return performMobileSync(true);
      }
    } else if (!text.includes("离线")) {
      el("ms-result").textContent = text;
    }
    await showSyncStatus();
  }
}

async function mobileSync(confirmed = false) {
  if (!syncSettings.enabled || !invoke) return;
  if (syncing) {
    syncQueued = true;
    return syncing;
  }
  syncing = (async () => {
    do {
      syncQueued = false;
      await performMobileSync(confirmed);
      confirmed = false;
    } while (syncQueued && syncSettings.enabled);
  })();
  try { return await syncing; }
  finally { syncing = null; }
}

function scheduleMobileSync(force = false) {
  if (!syncSettings.enabled || (!force && !syncSettings.after_save)) return;
  clearTimeout(syncDelay);
  syncDelay = setTimeout(() => { void mobileSync(); }, (syncSettings.delay || 30) * 1000);
}
function updateSyncTimers() {
  clearInterval(syncTimer);
  clearTimeout(syncDelay);
  const min = Number(syncSettings.interval);
  if (syncSettings.enabled && [1, 5, 15, 30].includes(min)) {
    syncTimer = setInterval(() => { if (!document.hidden) void mobileSync(); }, min * 60_000);
  }
}
// 状态颜色：「跟随强调色」加上共用的颜色库，和电脑版的设置一样。
const followAccent = document.createElement("button");
followAccent.type = "button";
followAccent.dataset.color = "";
followAccent.title = "跟随强调色";
followAccent.setAttribute("aria-label", "跟随强调色");
followAccent.style.setProperty("--sw", "var(--accent)");
followAccent.addEventListener("click", () => showSyncColor(""));
el("ms-color").append(followAccent);
const syncColorTool = makeSharedColorTools({
  id: "mobile-sync-status",
  getValue: () => el("ms-color").dataset.selected || getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
  onApply: (value) => showSyncColor(value),
  compact: true,
});
// 放在 .sync-field 外面，编辑器里的小输入框不套用表单输入框的大尺寸。
el("ms-color").closest(".sync-field").after(syncColorTool.root);
function showSyncColor(value) {
  el("ms-color").dataset.selected = tidyAccent(value);
  followAccent.setAttribute("aria-checked", String(!el("ms-color").dataset.selected));
  syncColorTool.sync();
}
el("open-sync-settings").addEventListener("click", () => {
  if (!drawer.hidden) toggleDrawer(false);
  updateSyncForm();
  syncColorTool.reopen();
  el("mobile-webdav-settings").hidden = false;
  el("sync-settings-backdrop").hidden = false;
  void showSyncStatus();
});
function closeSyncSettings() {
  el("mobile-webdav-settings").hidden = true;
  el("sync-settings-backdrop").hidden = true;
}
el("close-sync-settings").addEventListener("click", closeSyncSettings);
el("sync-settings-backdrop").addEventListener("click", closeSyncSettings);
el("ms-save-config").addEventListener("click", () => void saveSyncForm().catch(e => { el("ms-result").textContent = String(e); }));
el("ms-preset").addEventListener("change", () => {
  const kind = el("ms-preset").value;
  if (kind === "jianguoyun") el("ms-server").value = "https://dav.jianguoyun.com/dav/";
  else if (kind === "infinicloud") el("ms-server").value = "https://webdav.teracloud.jp/";
  else if (kind === "nextcloud") el("ms-server").placeholder = "https://域名/remote.php/dav/files/用户名/";
});
// 测试连接只用表单里的草稿，不保存设置和密码。
el("ms-test").addEventListener("click", () => void (async () => {
  try {
    el("ms-result").textContent = await invoke("mobile_webdav_test", { config: readSyncForm(), password: el("ms-password").value });
  } catch (e) { el("ms-result").textContent = String(e); }
})());
el("ms-run").addEventListener("click", () => void mobileSync());
el("mobile-sync-now").addEventListener("click", () => void mobileSync());
el("ms-forget").addEventListener("click", () => void (async () => {
  if (!(await ask("清除当前账号的同步密码与记录？手机笔记不会删除。", "断开"))) return;
  try {
    await invoke("mobile_webdav_forget", { config: syncSettings });
    syncSettings.enabled = false;
    localStorage.setItem(SYNC_KEY, JSON.stringify(syncSettings));
    updateSyncForm();
    updateSyncTimers();
    await showSyncStatus();
  } catch (e) { el("ms-result").textContent = String(e); }
})());
document.addEventListener("visibilitychange", () => {
  if (document.hidden && syncSettings.enabled && syncSettings.on_hide) {
    void flush().then(() => mobileSync()).catch(() => {});
  } else if (!document.hidden && syncSettings.enabled && syncSettings.on_start) {
    void mobileSync();
  }
});
// ---- 外观(0.4.4):界面风格、明暗、强调色,只存在这台手机上 ----
// 界面风格写在 <html data-ui>,和 data-theme 一起决定整套颜色(共用的菜单和浮条也跟着变);
// 经典是原来的绿色样子,不加 data-ui。
const LOOK_KEY = "minipad-mobile-look";
const UI_STYLES = ["starry", "material", "paper", "classic"];
const THEMES = ["system", "light", "dark"];
const THEME_NAMES = { system: "跟随系统", light: "浅色", dark: "深色" };
const systemDark = window.matchMedia("(prefers-color-scheme: dark)");
const settingsSheet = el("mobile-settings");
const settingsBackdrop = el("settings-backdrop");
// 模板笔记本的默认名字(和电脑版 templates.js 的 DEFAULT_TEMPLATE_BOOK 一样)
const TEMPLATE_BOOK = "模板";
// 分享图片和文件(0.5.6):单个文件大小上限(MB)、一次最多几个的选项
const SHARE_MAX_MB = [10, 25, 50, 100, 200];
const SHARE_MAX_COUNT = [5, 20, 50];
// 安卓那边收分享时要知道的设置(见 syncShareTarget)
const SHARE_NATIVE = ["share_enabled", "share_images", "share_files", "share_image_quality", "share_heic", "share_max_mb", "share_max_count"];
let look = loadLook();
// 页面链接的两种颜色、标题折叠三角的颜色:第一个色块是默认的(跟随强调色 / 灰色 / 文字灰),别的颜色来自共用的颜色库,和电脑版一样
const lookColors = [
  ["page_link_color", "look-page-link-color", "跟随强调色", "var(--accent)"],
  ["page_link_broken_color", "look-page-link-broken-color", "灰色", "var(--muted)"],
  ["heading_fold_color", "look-heading-fold-color", "跟随文字灰", "var(--muted)"],
].map(([field, box, name, swatch]) => {
  const first = document.createElement("button");
  first.type = "button";
  first.dataset.color = "";
  first.title = name;
  first.setAttribute("aria-label", name);
  first.style.setProperty("--sw", swatch);
  first.addEventListener("click", () => setLook({ [field]: "" }));
  el(box).append(first);
  const tool = makeSharedColorTools({
    id: "mobile-" + box,
    getValue: () => look[field] || getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
    onApply: (value) => setLook({ [field]: tidyAccent(value) }),
    compact: true,
  });
  el(box).closest(".sync-field").after(tool.root);
  return {
    show() {
      first.setAttribute("aria-checked", String(!look[field]));
      tool.sync();
    },
    reopen: () => tool.reopen(),
  };
});

function loadLook() {
  let saved = {};
  try { saved = JSON.parse(localStorage.getItem(LOOK_KEY) || "{}") || {}; } catch { /* 用默认 */ }
  return {
    ui: UI_STYLES.includes(saved.ui) ? saved.ui : "starry",
    theme: THEMES.includes(saved.theme) ? saved.theme : "system",
    accent: tidyAccent(typeof saved.accent === "string" ? saved.accent : ""),
    stars: saved.stars !== false,
    cats: saved.cats !== false,
    // 界面布局(0.5.4):简洁(方案 A,默认)或经典(0.5.2 原样),后面几项是简洁布局里的摆法
    layout: saved.layout === "classic" ? "classic" : "clean",
    header_meta: ["book", "off"].includes(saved.header_meta) ? saved.header_meta : "full",
    // 代替原来的开关 fab:关掉过的(fab=false)是「不显示」,其余是「底部」
    new_page_button: ["capsule", "fab", "off"].includes(saved.new_page_button) ? saved.new_page_button : saved.fab === false ? "off" : "capsule",
    sync_button_place: saved.sync_button_place === "top" ? "top" : "bottom",
    drawer_tree: saved.drawer_tree === "current" ? "current" : "all",
    debug: saved.debug === true,
    local_path_enabled: saved.local_path_enabled === true,
    // 很长的页面只排版看得见的部分(和电脑版设置里的同名字段一样)
    long_page_lazy: saved.long_page_lazy !== false,
    // 标题折叠、点正文下面的空白处补空行(0.5.10,和电脑版设置里的同名字段一样)
    heading_fold: saved.heading_fold !== false,
    heading_fold_color: tidyAccent(typeof saved.heading_fold_color === "string" ? saved.heading_fold_color : ""),
    click_below_fill: saved.click_below_fill !== false,
    // 打「/」弹出快速插入菜单(0.5.10,和电脑版设置里的同名字段一样)
    slash_menu: saved.slash_menu !== false,
    // 格式栏右边「自定义」挑的按钮和顺序(和电脑版设置里的同名字段一样)
    format_bar_hidden: Array.isArray(saved.format_bar_hidden) ? saved.format_bar_hidden : [],
    format_bar_order: Array.isArray(saved.format_bar_order) ? saved.format_bar_order : [],
    // 网页链接用系统浏览器(system)还是应用内浏览器(inapp)打开;编辑时点链接要不要也直接打开
    link_open: saved.link_open === "inapp" ? "inapp" : "system",
    link_tap_edit: saved.link_tap_edit === true,
    // 页面链接(和电脑版设置里的同名字段一样)
    page_links: saved.page_links !== false,
    page_link_suggest: ["typing", "off"].includes(saved.page_link_suggest) ? saved.page_link_suggest : "brackets",
    page_link_cn_brackets: saved.page_link_cn_brackets !== false,
    page_link_color: tidyAccent(typeof saved.page_link_color === "string" ? saved.page_link_color : ""),
    page_link_broken_color: tidyAccent(typeof saved.page_link_broken_color === "string" ? saved.page_link_broken_color : ""),
    // 历史版本(0.5.14,和电脑版设置里的同名字段一样),默认不开
    page_history: saved.page_history === true,
    // 谁链接了这页(0.5.6),默认不开
    backlinks: saved.backlinks === true,
    // 长按「新建页面」用模板新建(0.5.6);模板笔记本和电脑上是同一个
    templates: saved.templates !== false,
    template_book: typeof saved.template_book === "string" && saved.template_book.trim() ? saved.template_book.trim() : TEMPLATE_BOOK,
    // 行内计算:手机上只有「打 = 就算」,默认不开
    calc_key: saved.calc_key === "equals" ? "equals" : "off",
    // 分享到 Minipad(0.5.5):别的 App 分享来的文字记到哪个页面、怎么记(写法和电脑上的快速记录一样)
    share_enabled: saved.share_enabled !== false,
    share_target: saved.share_target === "new" ? "new" : "page",
    share_book: typeof saved.share_book === "string" ? saved.share_book : "",
    share_page: typeof saved.share_page === "string" && saved.share_page.trim() ? saved.share_page.trim() : DEFAULT_SHARE_PAGE,
    share_where: saved.share_where === "start" ? "start" : "end",
    share_format: ["list", "task"].includes(saved.share_format) ? saved.share_format : "paragraph",
    share_stamp: saved.share_stamp !== false,
    share_source: saved.share_source !== false,
    share_after: saved.share_after === "open" ? "open" : "back",
    // 分享图片和文件(0.5.6):share_enabled 是「接收文字」,另有图片、文件两个开关;下面几项给图片和文件用。
    // 0.5.5 里关掉了总开关(分享列表里不要 Minipad)的,升级后图片、文件也是关的
    share_images: typeof saved.share_images === "boolean" ? saved.share_images : saved.share_enabled !== false,
    share_files: typeof saved.share_files === "boolean" ? saved.share_files : saved.share_enabled !== false,
    share_image_quality: saved.share_image_quality === "compress" ? "compress" : "original",
    share_heic: saved.share_heic !== false,
    share_max_mb: SHARE_MAX_MB.includes(saved.share_max_mb) ? saved.share_max_mb : 50,
    share_max_count: SHARE_MAX_COUNT.includes(saved.share_max_count) ? saved.share_max_count : 20,
    share_file_label: saved.share_file_label === "name" ? "name" : "size",
    share_file_clip: saved.share_file_clip !== false,
    share_media_place: saved.share_media_place === "above" ? "above" : "below",
  };
}

function setLook(change) {
  look = { ...look, ...change };
  try { localStorage.setItem(LOOK_KEY, JSON.stringify(look)); } catch { /* 这次照样生效,只是下次打开不记得 */ }
  applyLook();
  setMobileLocalPathEnabled(look.local_path_enabled);
  if (SHARE_NATIVE.some((key) => key in change)) syncShareTarget();
}

function applyLook() {
  const root = document.documentElement;
  if (look.ui === "classic") delete root.dataset.ui;
  else root.dataset.ui = look.ui;
  root.dataset.theme = look.theme === "system" ? (systemDark.matches ? "dark" : "light") : look.theme;
  root.toggleAttribute("data-stars", look.stars);
  const classic = look.layout === "classic";
  root.dataset.layout = look.layout;
  root.dataset.headerMeta = look.header_meta;
  // 分类工具栏:简洁布局四种风格都能开;经典布局和 0.5.2 一样只有星空渐变有
  root.toggleAttribute("data-cats", look.cats && (!classic || look.ui === "starry"));
  // 悬浮的新建页面按钮:经典布局里只要没选「不显示」就有(经典没有胶囊)
  root.toggleAttribute("data-fab", classic ? look.new_page_button !== "off" : look.new_page_button === "fab");
  applyAccent(look.accent);
  // 自选的强调色也给按钮的浅底换色(经典风格的浅底是写死的绿色)
  if (look.accent) root.style.setProperty("--soft-accent", "var(--accent-soft)");
  else root.style.removeProperty("--soft-accent");
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", getComputedStyle(root).getPropertyValue("--paper").trim());
  for (const b of el("ui-styles").children) b.setAttribute("aria-checked", String(b.dataset.ui === look.ui));
  for (const b of document.querySelectorAll("[data-theme-choice]")) b.setAttribute("aria-pressed", String(b.dataset.themeChoice === look.theme));
  el("drawer-theme-btn").dataset.choice = look.theme;
  el("drawer-theme-btn").setAttribute("aria-label", "明暗:" + THEME_NAMES[look.theme]);
  for (const b of el("look-accent").children) b.setAttribute("aria-checked", String(b.dataset.color === look.accent));
  for (const row of settingsSheet.querySelectorAll("[data-ui-only]")) row.hidden = row.dataset.uiOnly !== look.ui;
  el("look-stars").checked = look.stars;
  el("look-cats").checked = look.cats;
  for (const [box, attr, value] of [
    ["look-layout", "layoutChoice", look.layout], ["look-header-meta", "headerMeta", look.header_meta],
    ["look-new-page", "newPage", look.new_page_button], ["look-sync-place", "syncPlace", look.sync_button_place],
    ["look-drawer-tree", "drawerTree", look.drawer_tree],
    ["look-share-target", "shareTarget", look.share_target], ["look-share-where", "shareWhere", look.share_where],
    ["look-share-format", "shareFormat", look.share_format], ["look-share-after", "shareAfter", look.share_after],
    ["look-share-quality", "shareQuality", look.share_image_quality], ["look-share-max", "shareMax", String(look.share_max_mb)],
    ["look-share-count", "shareCount", String(look.share_max_count)], ["look-share-file-label", "shareFileLabel", look.share_file_label],
    ["look-share-media-place", "shareMediaPlace", look.share_media_place],
  ]) for (const b of el(box).children) b.setAttribute("aria-pressed", String(b.dataset[attr] === value));
  // 经典布局用不上的几项灰掉
  for (const row of settingsSheet.querySelectorAll(".clean-only-setting")) {
    row.classList.toggle("off", classic);
    for (const b of row.querySelectorAll("button")) b.disabled = classic;
  }
  el("layout-classic-note").hidden = !classic;
  el("look-debug").checked = look.debug;
  el("look-local-path").checked = look.local_path_enabled;
  el("look-long-page").checked = look.long_page_lazy;
  setLazyLongPages(look.long_page_lazy);
  el("look-heading-fold").checked = look.heading_fold;
  setHeadingFold(look.heading_fold);
  setHeadingFoldStyle({ color: look.heading_fold_color });
  // 折叠关着时三角颜色用不上;用 inert,下面颜色库重画的色块也点不了
  for (const row of settingsSheet.querySelectorAll(".hfold-option")) {
    row.classList.toggle("off", !look.heading_fold);
    row.inert = !look.heading_fold;
  }
  el("look-click-below").checked = look.click_below_fill;
  setClickBelow(look.click_below_fill);
  el("look-slash-menu").checked = look.slash_menu;
  setSlashMenu(look);
  for (const b of el("look-link-open").children) b.setAttribute("aria-pressed", String(b.dataset.linkOpen === look.link_open));
  el("look-link-tap-edit").checked = look.link_tap_edit;
  el("look-page-links").checked = look.page_links;
  for (const b of el("look-page-link-suggest").children) b.setAttribute("aria-pressed", String(b.dataset.suggest === look.page_link_suggest));
  el("look-page-link-cn").checked = look.page_link_cn_brackets;
  for (const c of lookColors) c.show();
  applyPageLinkSettings(look, { mobile: true, tapEdit: look.link_tap_edit });
  el("look-calc").checked = look.calc_key === "equals";
  el("look-page-history").checked = look.page_history;
  el("look-backlinks").checked = look.backlinks;
  el("more-backlinks").hidden = !look.backlinks;
  el("look-templates").checked = look.templates;
  el("look-template-book").value = look.template_book;
  for (const row of settingsSheet.querySelectorAll(".template-option")) {
    row.classList.toggle("off", !look.templates);
    for (const c of row.querySelectorAll("input")) c.disabled = !look.templates;
  }
  applyExpandSettings({ calc_key: look.calc_key });
  el("viewport-debug").hidden = !look.debug;
  if (look.debug) requestAnimationFrame(fitViewport);
  showShareOptions();
  renderDrawer();
  showMeta();
  showSyncRows();
  placeControls();
}

for (const a of ACCENTS) {
  const b = document.createElement("button");
  b.type = "button";
  b.setAttribute("role", "radio");
  b.dataset.color = a.value;
  b.title = a.name;
  b.setAttribute("aria-label", a.name);
  b.style.setProperty("--sw", a.value || "var(--style-accent)");
  b.addEventListener("click", () => setLook({ accent: a.value }));
  el("look-accent").append(b);
}
for (const b of el("ui-styles").children) b.addEventListener("click", () => setLook({ ui: b.dataset.ui }));
for (const b of document.querySelectorAll("[data-theme-choice]")) b.addEventListener("click", () => setLook({ theme: b.dataset.themeChoice }));
// 抽屉底部的明暗按钮(简洁布局):图标是现在选的,点了在按钮上方弹出三个选项,右边和按钮对齐,不出抽屉
el("drawer-theme-btn").addEventListener("click", (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  openMenu(Object.entries(THEME_NAMES).map(([theme, name]) => ({
    id: theme, label: (theme === look.theme ? "✓ " : "") + name, act: () => setLook({ theme }),
  })), r.right, r.top);
  const menu = el("ctx");
  menu.style.left = Math.max(4, r.right - menu.offsetWidth) + "px";
  menu.style.top = Math.max(4, r.top - menu.offsetHeight - 6) + "px";
});
el("look-stars").addEventListener("change", (e) => setLook({ stars: e.target.checked }));
el("look-cats").addEventListener("change", (e) => setLook({ cats: e.target.checked }));
for (const [box, attr, field] of [
  ["look-layout", "layoutChoice", "layout"], ["look-header-meta", "headerMeta", "header_meta"],
  ["look-new-page", "newPage", "new_page_button"], ["look-sync-place", "syncPlace", "sync_button_place"],
  ["look-drawer-tree", "drawerTree", "drawer_tree"],
  ["look-share-target", "shareTarget", "share_target"], ["look-share-where", "shareWhere", "share_where"],
  ["look-share-format", "shareFormat", "share_format"], ["look-share-after", "shareAfter", "share_after"],
  ["look-share-quality", "shareQuality", "share_image_quality"], ["look-share-file-label", "shareFileLabel", "share_file_label"],
  ["look-share-media-place", "shareMediaPlace", "share_media_place"],
]) for (const b of el(box).children) b.addEventListener("click", () => setLook({ [field]: b.dataset[attr] }));
for (const [box, attr, field] of [["look-share-max", "shareMax", "share_max_mb"], ["look-share-count", "shareCount", "share_max_count"]]) {
  for (const b of el(box).children) b.addEventListener("click", () => setLook({ [field]: Number(b.dataset[attr]) }));
}
el("look-debug").addEventListener("change", (e) => setLook({ debug: e.target.checked }));
el("look-local-path").addEventListener("change", (e) => setLook({ local_path_enabled: e.target.checked }));
el("look-long-page").addEventListener("change", (e) => setLook({ long_page_lazy: e.target.checked }));
el("look-heading-fold").addEventListener("change", (e) => setLook({ heading_fold: e.target.checked }));
el("look-click-below").addEventListener("change", (e) => setLook({ click_below_fill: e.target.checked }));
el("look-slash-menu").addEventListener("change", (e) => setLook({ slash_menu: e.target.checked }));
for (const b of el("look-link-open").children) b.addEventListener("click", () => setLook({ link_open: b.dataset.linkOpen }));
el("look-link-tap-edit").addEventListener("change", (e) => setLook({ link_tap_edit: e.target.checked }));
el("look-page-links").addEventListener("change", (e) => setLook({ page_links: e.target.checked }));
for (const b of el("look-page-link-suggest").children) b.addEventListener("click", () => setLook({ page_link_suggest: b.dataset.suggest }));
el("look-page-link-cn").addEventListener("change", (e) => setLook({ page_link_cn_brackets: e.target.checked }));
el("look-calc").addEventListener("change", (e) => setLook({ calc_key: e.target.checked ? "equals" : "off" }));
el("look-page-history").addEventListener("change", (e) => setLook({ page_history: e.target.checked }));
el("look-backlinks").addEventListener("change", (e) => setLook({ backlinks: e.target.checked }));
el("look-templates").addEventListener("change", (e) => setLook({ templates: e.target.checked }));
el("look-template-book").addEventListener("change", (e) => setLook({ template_book: e.target.value.trim() || TEMPLATE_BOOK }));
el("look-share").addEventListener("change", (e) => setLook({ share_enabled: e.target.checked }));
el("look-share-book").addEventListener("change", (e) => setLook({ share_book: e.target.value }));
el("look-share-page").addEventListener("change", (e) => setLook({ share_page: e.target.value.trim() || DEFAULT_SHARE_PAGE }));
el("look-share-stamp").addEventListener("change", (e) => setLook({ share_stamp: e.target.checked }));
el("look-share-source").addEventListener("change", (e) => setLook({ share_source: e.target.checked }));
el("look-share-images").addEventListener("change", (e) => setLook({ share_images: e.target.checked }));
el("look-share-files").addEventListener("change", (e) => setLook({ share_files: e.target.checked }));
el("look-share-heic").addEventListener("change", (e) => setLook({ share_heic: e.target.checked }));
el("look-share-clip").addEventListener("change", (e) => setLook({ share_file_clip: e.target.checked }));
// 算不出来时在状态栏说一句
setExpandHost({ notify });
systemDark.addEventListener("change", applyLook);
// 格式栏「自定义」改了就记下来,重启后照旧
el("format-bar").addEventListener("format-bar-items", (e) => setLook(e.detail));

// ---- 分享到 Minipad(0.5.5 文字,0.5.6 起还有图片和文件) ----
// 别的 App 里点「分享」选 Minipad:安卓那边(src-tauri/android-share/MainActivity.kt)先记下分享的文字,
// 图片和文件复制到应用的临时文件夹;这里用 MinipadShare.take() 拿走,文件交给 Rust 移进笔记本的 assets,
// 写进设好的页面(走 mobile_save_note,带冲突检测),写完提示一下;页面没写成就把刚放进去的文件删掉。
// 默认接着回到原来的 App,也可以留在 Minipad 打开这一页
const shareAnyOn = () => look.share_enabled || look.share_images || look.share_files;

function showShareOptions() {
  el("look-share").checked = look.share_enabled;
  el("look-share-stamp").checked = look.share_stamp;
  el("look-share-source").checked = look.share_source;
  el("look-share-page").value = look.share_page;
  el("look-share-images").checked = look.share_images;
  el("look-share-files").checked = look.share_files;
  el("look-share-heic").checked = look.share_heic;
  el("look-share-clip").checked = look.share_file_clip;
  // 设的笔记本不在了:写的时候用默认笔记本,这里也显示默认笔记本
  const book = books.find((b) => b.name === look.share_book) || books.find((b) => b.name === "");
  el("look-share-book").replaceChildren(...books.map((b) => new Option(bookLabel(b.name), b.name)));
  el("look-share-book").value = book?.name ?? "";
  el("look-share-pages").replaceChildren(...(book?.notes || []).map((n) => new Option(n.name, n.name)));
  // 文字、图片、文件都不收时下面都用不上;「每次新建一页」时用不上页面和加在哪里;
  // 图片的几项跟着「接收图片」,文件链接的几项跟着「接收文件」,大小、个数、放在哪跟着这两个
  for (const row of settingsSheet.querySelectorAll(".share-option")) {
    const c = row.classList;
    const off = !shareAnyOn() || (look.share_target === "new" && c.contains("share-page-only"))
      || (c.contains("share-image-only") && !look.share_images) || (c.contains("share-file-only") && !look.share_files)
      || (c.contains("share-media-only") && !look.share_images && !look.share_files);
    c.toggle("off", off);
    for (const control of row.querySelectorAll("button, input, select")) control.disabled = off;
  }
}

// 安卓那边按这几项收分享:关掉的那一类分享列表里就没有 Minipad;大小、个数、heic、压缩在复制时就照着做
function syncShareTarget() {
  const options = {
    text: look.share_enabled, images: look.share_images, files: look.share_files,
    max_mb: look.share_max_mb, max_count: look.share_max_count, heic: look.share_heic, compress: look.share_image_quality === "compress",
  };
  try { window.MinipadShare?.setOptions(JSON.stringify(options)); } catch { /* 下次打开再试 */ }
}

let sharing = Promise.resolve();
// 拿一条分享来写;连着分享了几次也一条一条写
function takeShared() {
  sharing = sharing.then(async () => {
    let shared = null;
    try { shared = JSON.parse(window.MinipadShare?.take() || "null"); } catch { /* 不是分享来的 */ }
    if (shared?.quick) await quickNote();
    else if (shared) await receiveShare(shared);
  });
  return sharing;
}

// 复制来的文件用不上了(分享关着、写进页面之前就出错了):叫安卓那边删掉
function discardShared(files) {
  if (!files.length) return;
  try { window.MinipadShare?.discard(JSON.stringify(files)); } catch { /* 安卓那边一天后自己清掉 */ }
}

// 快速记录(0.5.14):从下拉通知栏的「快速记录」磁贴、长按应用图标的「快速记录」打开 Minipad 时,
// 弹出一个框记一条,和分享来的文字一样按「分享到 Minipad」的设置写进页面(默认「收集箱」),记完照设置回到原来的 App。
// 分享的开关关着也照样记:那几个开关管的是别的 App 的分享列表。取消(或者什么都没写)时也照设置回到原来的 App
async function quickNote() {
  const text = await askText("快速记录", "", "记下");
  if (text?.trim()) await receiveShare({ text, title: "" }, { quick: true });
  else if (look.share_after !== "open") window.MinipadShare?.done("", true);
}

async function receiveShare(shared, { quick = false } = {}) {
  const back = look.share_after !== "open";
  // 回原来的 App 时用系统的提示(Minipad 已经退到后台了);写不进去时留在 Minipad
  const finish = (message, ok = true, slow = !ok) => {
    if (back) window.MinipadShare?.done(message, ok);
    else toast(message, slow ? 5000 : 2500);
  };
  const files = Array.isArray(shared.files) ? shared.files : [];
  const skipped = Array.isArray(shared.skipped) ? [...shared.skipped] : [];
  if (!quick && !shareAnyOn()) {
    discardShared(files);
    return finish("分享到 Minipad 已关闭,可以在 外观 → 分享到 Minipad 里打开", false);
  }
  // 「接收文字」关着时不记分享的文字(和图片、文件一起分享来的也不记)
  const text = quick || look.share_enabled ? shared : {};
  const opts = { stamp: look.share_stamp, source: look.share_source };
  if (!files.length && !shareLines(text, opts).length) {
    if (skipped.length) return finish("没有记下来:" + shareSkippedText(skipped), false);
    if (!look.share_enabled && (shared.text || shared.title)) return finish("接收文字已关闭,可以在 外观 → 分享到 Minipad 里打开", false);
    return finish("分享的内容是空的,没有记下来", false);
  }
  let book = null;
  let placed = [];
  try {
    await flush();
    const loaded = await listBooks();
    book = loaded.find((b) => b.name === look.share_book) || loaded.find((b) => b.name === "") || loaded[0];
    if (!book) throw new Error("没有笔记本");
    if (files.length) {
      // 文件移进这个笔记本的 assets(图片叫 img-日期-时间,文件留着原来的名字,重名加 -2);没移成的说一下原因
      const result = await invoke("mobile_place_shared", { book: book.name, files, maxMb: look.share_max_mb });
      placed = result.filter((f) => !f.error);
      skipped.push(...result.filter((f) => f.error).map((f) => ({ name: f.name, reason: f.error })));
    }
  } catch (error) {
    discardShared(files);
    return finish("没能记下分享的内容:" + error, false);
  }
  const media = placed.map((f) => (f.image ? imageMarkdown(f.rel)
    : attachmentMarkdown(f.rel, f.name, f.size, { clip: look.share_file_clip, size: look.share_file_label !== "name" })));
  const lines = shareLines(text, { ...opts, media, mediaFirst: look.share_media_place === "above" });
  if (!lines.length) return finish("没有记下来:" + shareSkippedText(skipped), false);
  try {
    let name;
    let before = "";
    let content;
    if (look.share_target === "new") {
      name = await invoke("mobile_create_note", { book: book.name, name: fillVars(SHARE_PAGE_NAME) });
      content = shareBlock(lines, look.share_format) + "\n";
    } else {
      const wanted = fileName(look.share_page).toLowerCase();
      name = book.notes.find((n) => n.name.toLowerCase() === wanted)?.name
        ?? await invoke("mobile_create_note", { book: book.name, name: look.share_page });
      const page = await invoke("mobile_read_note", { book: book.name, name });
      if (page.unreadable) throw new Error(`「${name}」读取失败,不能写进去`);
      before = page.content;
      content = insertShare(before, lines, { where: look.share_where, format: look.share_format });
    }
    const result = await saveNote({ book: book.name, name, content, expected: before });
    scheduleMobileSync();
    if (!back) {
      await refresh(book.name, name);
      if (look.share_target === "new" || look.share_where === "end") el("page").scrollTop = el("page").scrollHeight;
    } else if (selected?.book === book.name && selected.name === name) {
      // 写的就是屏幕上开着的这一页:读一遍新的内容,接着编辑时不会当成别处改过
      await refresh();
    } else await showNewPages();
    const saved = result?.conflict_name ? `记下了,页面刚被别处改过,这一条在冲突副本「${result.conflict_name}」里` : `已记到「${name}」`;
    finish(skipped.length ? saved + ";" + shareSkippedText(skipped) : saved, true, skipped.length > 0);
  } catch (error) {
    // 页面没写成:刚放进 assets 的文件删掉,不留没人用的文件
    if (placed.length) await invoke("mobile_remove_assets", { book: book.name, paths: placed.map((f) => f.rel) }).catch(() => {});
    finish("没能记下分享的内容:" + error, false);
  }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) window.__minipadShared?.(); });
syncShareTarget();

function showSettings(open) {
  settingsSheet.hidden = !open;
  settingsBackdrop.hidden = !open;
  if (open) {
    for (const c of lookColors) c.reopen();
    showShareOptions();
    if (!drawer.hidden) toggleDrawer(false);
    el("close-settings").focus();
    markSettingsTab();
  }
}
el("open-settings").addEventListener("click", () => showSettings(true));
el("close-settings").addEventListener("click", () => showSettings(false));
settingsBackdrop.addEventListener("click", () => showSettings(false));

// 外观设置顶上的分组标签(0.5.9):点一下把那一组滚到标签下面;滚动时亮起正在看的那一组
const settingsTabs = el("settings-tabs");
const tabSection = (b) => el(b.dataset.target);
function markSettingsTab() {
  if (look.layout === "classic" || settingsSheet.hidden) return;
  const line = settingsSheet.getBoundingClientRect().top + settingsTabs.offsetHeight + 12;
  const tabs = [...settingsTabs.children];
  let on = tabs[0];
  for (const b of tabs) if (tabSection(b).getBoundingClientRect().top <= line) on = b;
  for (const b of tabs) b.setAttribute("aria-selected", String(b === on));
}
settingsTabs.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-target]");
  if (!b) return;
  const top = settingsSheet.scrollTop + tabSection(b).getBoundingClientRect().top - settingsSheet.getBoundingClientRect().top - settingsTabs.offsetHeight - 6;
  settingsSheet.scrollTo({ top, behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
});
let tabFrame = 0;
settingsSheet.addEventListener("scroll", () => {
  if (!tabFrame) tabFrame = requestAnimationFrame(() => { tabFrame = 0; markSettingsTab(); });
}, { passive: true });
applyLook();

// ---- 返回键(0.4.5):按一次关掉最上面开着的一层,顺序是 对话框 → 菜单和弹窗 → 谁链接了这页 → 页面大纲 → 查找栏 → 「更多」 → 笔记本管理 → 同步设置 → 外观设置 → 抽屉。
// 只在有东西开着时才接管返回键(Tauri 的 onBackButtonPress),全关了就交还,返回键照常让应用退到后台。
const syncSheet = el("mobile-webdav-settings");
const openMenus = () => [...document.querySelectorAll(".menu:not([hidden])")];
const layerOpen = () => dialogOpen() || openMenus().length > 0 || !historySheet.hidden || !backlinksSheet.hidden || !outlineSheet.hidden || !findPanel.hidden || !moreSheet.hidden || !booksSheet.hidden || !syncSheet.hidden || !settingsSheet.hidden || !drawer.hidden;
function closeTopLayer() {
  if (dialogOpen()) closeDialog(false);
  else if (openMenus().length) for (const menu of openMenus()) menu.hidden = true;
  else if (!historySheet.hidden) closeHistoryLayer();
  else if (!backlinksSheet.hidden) showBacklinksSheet(false);
  else if (!outlineSheet.hidden) showOutline(false);
  else if (!findPanel.hidden) showFind(false);
  else if (!moreSheet.hidden) showMore(false);
  else if (!booksSheet.hidden) showBookManager(false);
  else if (!syncSheet.hidden) closeSyncSettings();
  else if (!settingsSheet.hidden) showSettings(false);
  else if (!drawer.hidden) toggleDrawer(false);
}
let backListener = null; // 正在用的那一次登记;换掉以后旧的即使晚一步注销,也不会多关一层
function watchBackButton() {
  const app = window.__TAURI__?.app;
  if (!app?.onBackButtonPress) return;
  if (layerOpen() && !backListener) {
    const mine = {};
    mine.listener = app.onBackButtonPress(() => { if (backListener === mine) closeTopLayer(); }).catch(() => null);
    backListener = mine;
  } else if (!layerOpen() && backListener) {
    const old = backListener;
    backListener = null;
    void old.listener.then((listener) => listener?.unregister()).catch(() => {});
  }
}
// 各层开关时都会改 hidden;菜单和弹窗第一次用到时才放进 body
new MutationObserver(watchBackButton).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
new MutationObserver(watchBackButton).observe(document.body, { childList: true });

// The soft keyboard must not cover the toolbar. Some WebViews shrink only the visual viewport,
// so the page height follows it, and the status line steps aside while the keyboard is up.
// Others resize the whole page for the keyboard and still shrink the visual viewport on top of
// that: following the visual viewport there would leave a keyboard-sized gap under the toolbar,
// so once the page itself got shorter its own height wins.
// When only the visual viewport shrinks, the WebView also pans it down (offsetTop) to show the
// caret. The page is fixed to the layout viewport, so it moves down by the same amount: otherwise
// its top slides out of sight and an offsetTop-sized gap opens between the toolbar and keyboard.
let fullHeight = 0;
let fullWidth = 0;
let fullInner = 0;
function fitViewport() {
  const vv = window.visualViewport;
  // Pinch-zooming shrinks the visual viewport in CSS pixels too; scale puts it back to screen size.
  const scale = vv?.scale ?? 1;
  const width = Math.round((vv?.width ?? window.innerWidth) * scale);
  const height = Math.round((vv?.height ?? window.innerHeight) * scale);
  if (width !== fullWidth) { fullWidth = width; fullHeight = 0; fullInner = 0; } // rotated: measure again
  fullHeight = Math.max(fullHeight, height);
  fullInner = Math.max(fullInner, window.innerHeight);
  const root = document.documentElement;
  const resized = fullInner - window.innerHeight > 120;
  const keyboard = resized || fullHeight - height > 120;
  root.style.setProperty("--app-height", (resized ? window.innerHeight : height) + "px");
  // Pinch-zoom panning is the reader moving around the page, not the keyboard: leave it alone.
  const panned = !resized && Math.abs(scale - 1) < 0.01 ? Math.max(0, Math.round(vv?.offsetTop ?? 0)) : 0;
  root.style.setProperty("--app-top", panned + "px");
  // How much of the layout viewport the keyboard covers (0 when the layout already shrank).
  // offsetTop is already in layout-viewport pixels, so it is not scaled.
  root.style.setProperty("--keyboard-inset", (resized ? 0 : Math.max(0, window.innerHeight - height - Math.round(vv?.offsetTop ?? 0))) + "px");
  const was = root.hasAttribute("data-keyboard");
  root.toggleAttribute("data-keyboard", keyboard);
  if (keyboard && !was && view?.hasFocus()) requestAnimationFrame(() => view.dispatch(view.state.tr.scrollIntoView()));
  placeFab();
  if (look.debug) showDebug({ resized, keyboard, panned });
}

// 外观设置里打开“键盘调试信息”时,右上角显示这些数字:键盘弹出时截一张图,就能看出空隙是哪来的
function showDebug(d) {
  const vv = window.visualViewport;
  const dock = el("mobile-dock").getBoundingClientRect();
  const round = (v) => (v == null ? "-" : Math.round(v * 10) / 10);
  el("viewport-debug").textContent = [
    `innerHeight ${window.innerHeight} (最大 ${fullInner})`,
    `visualViewport ${round(vv?.height)} · top ${round(vv?.offsetTop)} · scale ${round(vv?.scale)}`,
    `screen ${screen.height} · dpr ${round(devicePixelRatio)}`,
    `body ${round(document.body.getBoundingClientRect().height)} · top ${d.panned}`,
    `工具栏底边 ${round(dock.bottom)} · 可见底边 ${round((vv?.offsetTop ?? 0) + (vv?.height ?? window.innerHeight))}`,
    `键盘 ${d.keyboard ? "是" : "否"} · 页面被缩 ${d.resized ? "是" : "否"} · 遮住 ${document.documentElement.style.getPropertyValue("--keyboard-inset")}`,
  ].join("\n");
}

// 新建页面的悬浮按钮停在页面区域的右下角,工具栏和状态栏变高变矮时跟着挪
const fab = el("new-page");
function placeFab() {
  let bottom = el("page").getBoundingClientRect().bottom;
  // 简洁布局阅读时有底栏,停在它上面
  const capsule = el("read-capsule");
  if (capsule.getClientRects().length) bottom = Math.min(bottom, capsule.getBoundingClientRect().top);
  document.documentElement.style.setProperty("--fab-bottom", Math.max(0, Math.round(window.innerHeight - bottom)) + 16 + "px");
}
fab.addEventListener("click", () => el("add-note").click());
new ResizeObserver(placeFab).observe(el("page"));
window.visualViewport?.addEventListener("resize", fitViewport);
window.visualViewport?.addEventListener("scroll", fitViewport);
window.addEventListener("resize", fitViewport);
fitViewport();

// Touching a toolbar button must not take the focus (and the selection) away from the editor.
document.addEventListener("pointerdown", (event) => {
  if (event.target.closest("#toolbar button")) event.preventDefault();
});

async function start() {
  try {
    document.documentElement.dataset.mobile = "true";
    // The floating selection bar sits below the selection: the system's own copy/paste popup
    // and the selection handles use the space above it.
    setSelectionBar({ sel_bar: "always", sel_bar_pos: "below" });
    const { applyBlockSettings } = await import("./blocks.js");
    applyBlockSettings({ block_enabled: true, block_context_menu: "block" });
    // 格式栏的「链接」「任务」按钮和电脑版一样:链接地址用应用内对话框问
    setLinkPrompt(() => askText("链接地址", "https://"));
    setTaskCommand(toggleTask);
    setFormatBarItems(look.format_bar_hidden, look.format_bar_order);
    await createEditor({
      mobile: true,
      mobileImagePlugin: images,
      onChange: (note) => { if (note === selected) scheduleSave(); },
      // 收起的标题记在哪个名字下(见 headingfold.js),和电脑上一样是笔记本和页面名
      pageKey: (note) => (note?.name != null && note.book != null ? JSON.stringify([note.book, note.name]) : null),
      openLink,
      emptyBold: () => {},
    });
    view = editorDebug().view;
    fitScrollMargin();
    setMobileLocalPathEnabled(look.local_path_enabled);
    view.dom.addEventListener("open-find", () => showFind(true));
    if (!invoke) throw new Error("请使用 Android 应用打开");
    // 回到上次开着的那一页;那一页不在了打开那个笔记本的第一页,笔记本也不在了打开第一个笔记本
    let last = {};
    try { last = JSON.parse(localStorage.getItem(LAST_PAGE_KEY)) || {}; } catch { /* 从第一页开始 */ }
    await refresh(last.book ?? null, last.page ?? null);
    // 分享到 Minipad:应用是分享叫起来的,或者网页加载时安卓那边已经收到了一条
    window.__minipadShared = () => void takeShared();
    void takeShared();
    await adoptSharedColors();
    updateSyncTimers();
    if (window.__TAURI__?.event?.listen) {
      await window.__TAURI__.event.listen("webdav-changed", async (event) => {
        if (event?.payload?.includes?.(COLORS_FILE)) await adoptSharedColors();
        if (!dirty && !saving && !switching) {
          await refresh();
        } else {
          // 正在编辑：只重新列出页面，当前页不动，保存时 expected 不符会自动留冲突副本
          notify("网盘有更新，保存当前编辑后会安全处理冲突");
          await showNewPages();
        }
        await showSyncStatus();
      });
    }
    if (syncSettings.enabled) void showSyncStatus();
    if (syncSettings.enabled && syncSettings.on_start) void mobileSync();
  } catch (error) {
    notify("编辑器初始化失败：" + error);
  }
}
void start();
