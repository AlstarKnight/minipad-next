// ---------- 打「/」快速插入(0.5.10):照语雀的样子 ----------
// 空行开头、空格或中文后面打 /(中文输入法下空行开头打 、 也行)弹出菜单:最上面是最近用过的,
// 然后是一排常用格式(正文、标题、列表、任务、链接、行内代码),下面分组列出插入类的块,带说明和简写。
// 接着打字按名字、拼音或简写筛(/dmk 是代码块),上下左右键挑,回车或 Tab 选,Esc 关掉。
// 选了以后删掉打的「/…」:格式类和格式栏的按钮一样把这一段换成那种格式;插入类的块这一段空着就换掉它,
// 不空就放在它后面。图片、附件怎么选文件由外面接上(setSlashHost):电脑和手机各接各的
import { $prose, Plugin, TextSelection, commandsCtx, wrapInHeadingCommand, turnIntoTextCommand } from "../vendor/milkdown.js";
import { ALL_ITEMS } from "./formatbar.js";
import { newFold } from "./foldblocks.js";
import { nameScore } from "./match.js";
import { askText, toast } from "./ui.js";
import { pageLinksOn } from "./pagelinkview.js";

let host = {
  // 能不能插图片("image")、附件("file"):电脑上看设置,手机只有图片
  can: () => false,
  // 选文件,插在光标处
  pick: () => {},
};
export function setSlashHost(h) {
  host = { ...host, ...h };
}

let on = true;
let pinyin = true;
// 设置:电脑用设置里的字段,手机用外观设置里同名的字段
export function setSlashMenu(s) {
  on = s.slash_menu !== false;
  pinyin = s.pinyin_match !== false;
  if (!on) closeMenu();
}

// ---------- 菜单里的项 ----------
const svg = (d) => `<svg viewBox="0 0 16 16" aria-hidden="true">${d}</svg>`;
const ICON = {
  text: svg('<path d="M3.5 3.5h9M8 3.5v9.5"/>'),
  code: svg('<path d="M5.5 4.5 2.5 8l3 3.5M10.5 4.5l3 3.5-3 3.5M9 3 7 13"/>'),
  image: svg('<rect x="2" y="3" width="12" height="10" rx="1.5"/><circle cx="5.8" cy="6.3" r="1.1"/><path d="m2.5 12 3.5-3.5 2.5 2.5 2-2 3 3"/>'),
  file: svg('<path d="m13 7.6-4.9 4.9a3 3 0 0 1-4.2-4.2L9 3.2a2 2 0 0 1 2.8 2.8l-5 5a1 1 0 0 1-1.4-1.4L10 5"/>'),
  fold: svg('<path d="M2.2 4.6h4L4.2 7z" fill="currentColor" stroke="none"/><path d="M8.5 5.8h5M5 9.5h8.5M5 12.5h6"/>'),
  page: svg('<path d="M4 1.8h5.2L12 4.6v9.6H4z"/><path d="M9 1.8v3h3M6.3 11l3.4-3.4M7.3 7.6h2.4V10"/>'),
};
// 格式栏按钮上的图标和做法(列表、任务、引用、表格、分隔线、代码块、复制文本、链接)
const formatItem = (id) => ALL_ITEMS.find((it) => it.id === id);
const icon = (id) => formatItem(id)?.label || "";

// 用格式栏的做法;已经是这种格式就不动(格式栏再点一次是取消,这里不要)
function format(id, already) {
  const it = formatItem(id);
  return (v, c) => {
    if (!(already || it.active)?.(v.state)) it.run(c, v);
  };
}
// 光标所在的最里面一层列表是哪种
function innerList(state) {
  const $from = state.selection.$from;
  for (let d = $from.depth; d > 0; d--) {
    const name = $from.node(d).type.name;
    if (name === "bullet_list" || name === "ordered_list") return name;
  }
  return null;
}

// 插入类的块:这一段(删掉「/…」以后)空着就换掉它,不空就放在它后面;光标放进新块(inside 是新块里的位置)
function placeBlock(v, node, inside = 1) {
  const { state } = v;
  const { $from } = state.selection;
  const holder = $from.node(-1);
  const index = $from.index(-1);
  const empty = !$from.parent.content.size && holder.canReplaceWith(index, index + 1, node.type);
  if (!empty && !holder.canReplaceWith(index + 1, index + 1, node.type)) return toast("这里放不了这种块");
  const from = empty ? $from.before() : $from.after();
  const tr = state.tr.replaceWith(from, empty ? $from.after() : from, node);
  v.dispatch(tr.setSelection(TextSelection.near(tr.doc.resolve(from + inside))).scrollIntoView());
}

// 链接问地址,插进网址本身(带链接);行内代码问代码。取消就什么也不插
function insertMarked(v, text, mark) {
  v.dispatch(v.state.tr.replaceSelectionWith(v.state.schema.text(text, [mark]), false).scrollIntoView());
}
async function insertLink(v) {
  const href = await askText("链接地址", "https://");
  v.focus();
  if (href && href !== "https://") insertMarked(v, href, v.state.schema.marks.link.create({ href }));
}
async function insertCode(v) {
  const code = await askText("行内代码");
  v.focus();
  if (code) insertMarked(v, code, v.state.schema.marks.inlineCode.create());
}

// group:grid 是上面那排常用格式(只有图标),basic 是「基础」(图标和名字两列),block 是「功能块」(一行一个,带说明)。
// key 是简写(打 /key 直接找到,一般是名字的拼音首字母),alias 是也能找到它的别的写法
const HEADINGS = [1, 2, 3, 4, 5, 6].map((n) => ({
  id: `h${n}`, name: `标题 ${n}`, desc: `${"一二三四五六"[n - 1]}级标题`, key: `bt${n}`, alias: [`h${n}`],
  icon: `H<small>${n}</small>`, group: "grid", run: (v, c) => c.call(wrapInHeadingCommand.key, n),
}));
const ITEMS = [
  { id: "text", name: "正文", desc: "普通段落", key: "zw", alias: ["text", "p"], icon: ICON.text, group: "grid", run: (v, c) => c.call(turnIntoTextCommand.key) },
  ...HEADINGS,
  { id: "list", name: "无序列表", desc: "圆点开头的列表", key: "wxlb", alias: ["ul", "list", "bullet"], icon: icon("list"), group: "grid", run: format("list", (s) => innerList(s) === "bullet_list") },
  { id: "ol", name: "编号列表", desc: "1. 2. 3. 编号的列表", key: "bhlb", alias: ["ol", "yxlb", "有序列表"], icon: icon("ol"), group: "grid", run: format("ol", (s) => innerList(s) === "ordered_list") },
  { id: "task", name: "任务", desc: "带勾选框的待办", key: "rw", alias: ["todo", "task", "rwlb", "待办"], icon: icon("task"), group: "grid", run: format("task") },
  { id: "link", name: "链接", desc: "插入网址链接", key: "lj", alias: ["link", "url"], icon: icon("link"), group: "grid", run: insertLink },
  { id: "code", name: "行内代码", desc: "一段话里的代码", key: "hndm", alias: ["inline"], icon: ICON.code, group: "grid", run: insertCode },
  { id: "image", name: "图片", desc: "插入这台设备上的图片", key: "tp", alias: ["image", "img", "pic"], icon: ICON.image, group: "basic", when: () => host.can("image"), run: (v) => host.pick("image", v) },
  { id: "table", name: "表格", desc: "三行三列的表格", key: "bg", alias: ["table"], icon: icon("table"), group: "basic", run: format("table") },
  { id: "file", name: "附件", desc: "插入文件,复制进笔记本文件夹", key: "fj", alias: ["file", "attach"], icon: ICON.file, group: "basic", when: () => host.can("file"), run: (v) => host.pick("file", v) },
  { id: "hr", name: "分隔线", desc: "一条横线", key: "fgx", alias: ["hr", "line", "divider"], icon: icon("hr"), group: "basic", run: format("hr") },
  { id: "codeblock", name: "代码块", desc: "支持多种语言和高亮", key: "dmk", alias: ["code", "codeblock"], icon: icon("codeblock"), group: "block", run: (v) => placeBlock(v, v.state.schema.nodes.code_block.create()) },
  { id: "fold", name: "折叠块", desc: "可折叠内容", key: "zdk", alias: ["fold", "toggle", "details"], icon: ICON.fold, group: "block", run: (v) => {
    const node = newFold(v.state.schema);
    placeBlock(v, node, 2 + node.firstChild.nodeSize);
  } },
  { id: "quote", name: "引用", desc: "引用一段话", key: "yy", alias: ["quote"], icon: icon("quote"), group: "block", run: format("quote") },
  { id: "copytext", name: "复制文本", desc: "点一下就能复制里面的文字", key: "fzwb", alias: ["copy"], icon: icon("copytext"), group: "block", run: (v) => placeBlock(v, v.state.schema.nodes.code_block.create({ language: "copy" })) },
  { id: "page", name: "页面链接", desc: "链接到笔记里的其他页面", key: "ymlj", alias: ["page", "wiki", "[["], icon: ICON.page, group: "block", when: pageLinksOn, run: (v) => v.dispatch(v.state.tr.insertText("[[").scrollIntoView()) },
];
const available = () => ITEMS.filter((it) => !it.when || it.when());

// 打的字对这一项的分数,对不上是 0:简写完全一样的最前,然后看名字(含拼音)、简写和别的写法的开头
function score(it, q) {
  if (it.key === q) return 9;
  let s = nameScore(it.name, q, pinyin);
  if (it.key.startsWith(q)) s = Math.max(s, 4);
  for (const a of it.alias) if (a.startsWith(q)) s = Math.max(s, a === q ? 5 : 4);
  return s;
}
function rank(query) {
  const q = query.toLowerCase();
  return available().map((it, i) => ({ it, i, s: score(it, q) })).filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.it);
}

// 最近用过的:记在这台设备上(多记几个,有的用不了时还够显示)
const RECENT = "minipad.slash-recent";
function recentIds() {
  try {
    const list = JSON.parse(localStorage.getItem(RECENT) || "[]");
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}
function remember(id) {
  try {
    localStorage.setItem(RECENT, JSON.stringify([id, ...recentIds().filter((x) => x !== id)].slice(0, 8)));
  } catch {}
}

// ---------- 弹出、筛选、挑选 ----------
let view = null;
let editorCtx = null;
let menu = null;
// 正在打的那一段:{ from(/ 的位置), to(光标), query(/ 后面打的字) }
let slash = null;
// 按 Esc 关掉的那个 /(光标离开以后再回来才重新弹)
let dismissed = -1;
let buttons = [];
let shown = [];
let sel = -1;

function context(state) {
  if (!on) return null;
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock || $from.parent.type.spec.code || $from.marks().some((m) => m.type.spec.code)) return null;
  // 表格里只能放文字,没有块可以换
  for (let d = $from.depth; d > 0; d--) if ($from.node(d).type.spec.tableRole) return null;
  const start = Math.max(0, $from.parentOffset - 24);
  const before = $from.parent.textBetween(start, $from.parentOffset, "\n", "￼");
  // / 前面是开头、空白或者中文(不是英文、数字、标点,a/b、1/2、网址里的 / 不算)
  const m = /(?:\s|[^\x00-\x7f／])[/／]([^\s/／]{0,20})$/u.exec((start ? "" : " ") + before) ||
    (!start && /^、([^\s/／、]{0,20})$/u.exec(before));
  return m ? { from: $from.pos - m[1].length - 1, to: $from.pos, query: m[1] } : null;
}

function ensureMenu() {
  if (menu) return menu;
  menu = document.createElement("div");
  menu.className = "menu slash-menu";
  menu.setAttribute("role", "listbox");
  menu.setAttribute("aria-label", "快速插入");
  menu.hidden = true;
  // 点菜单不让编辑区失去焦点(手机上键盘也不收起)
  menu.addEventListener("mousedown", (e) => e.preventDefault());
  menu.addEventListener("pointerdown", (e) => e.preventDefault());
  document.body.append(menu);
  return menu;
}

function closeMenu() {
  if (menu) menu.hidden = true;
  slash = null;
  buttons = [];
  shown = [];
  sel = -1;
}

function updateMenu(v, prev) {
  let next = v.hasFocus() && v.editable ? context(v.state) : null;
  // 只在刚打出 / 时弹出,接着打字就跟着筛;光标放到已有的 / 后面不弹
  if (next && next.from !== slash?.from && (next.query || v.state.doc === prev.doc)) next = null;
  if (!next || next.from === dismissed) {
    if (!next) dismissed = -1;
    closeMenu();
    return;
  }
  const changed = next.query !== slash?.query || next.from !== slash?.from;
  slash = next;
  if (changed) render();
  if (!buttons.length) {
    menu.hidden = true;
    return;
  }
  place(v);
}

function button(it, kind) {
  const b = document.createElement("button");
  b.type = "button";
  b.tabIndex = -1;
  b.setAttribute("role", "option");
  b.dataset.slash = it.id;
  if (kind === "chip") {
    b.textContent = it.name;
    b.title = "/" + it.key;
  } else if (kind === "grid") {
    b.innerHTML = it.icon;
    b.title = `${it.name} /${it.key}`;
    b.setAttribute("aria-label", it.name);
  } else {
    const tile = document.createElement("span");
    tile.className = "sm-icon";
    tile.innerHTML = it.icon;
    const name = document.createElement("span");
    name.className = "sm-name";
    name.textContent = it.name;
    if (kind === "tile") {
      b.title = `${it.desc} /${it.key}`;
      b.append(tile, name);
    } else {
      const desc = document.createElement("span");
      desc.className = "sm-desc";
      desc.textContent = it.desc;
      const text = document.createElement("span");
      text.className = "sm-text";
      text.append(name, desc);
      const key = document.createElement("span");
      key.className = "sm-key";
      key.textContent = "/" + it.key;
      b.append(tile, text, key);
    }
  }
  b.addEventListener("click", () => pick(view, buttons.indexOf(b)));
  buttons.push(b);
  shown.push(it);
  return b;
}

function render() {
  const m = ensureMenu();
  buttons = [];
  shown = [];
  const title = (text) => Object.assign(document.createElement("div"), { className: "sm-title", textContent: text });
  const group = (cls, list, kind) => {
    const box = document.createElement("div");
    box.className = cls;
    box.append(...list.map((it) => button(it, kind)));
    return box;
  };
  const parts = [];
  if (slash.query) {
    const found = rank(slash.query);
    if (found.length) parts.push(title("搜索结果"), group("sm-rows", found, "row"));
  } else {
    const all = available();
    const recent = recentIds().map((id) => all.find((it) => it.id === id)).filter(Boolean).slice(0, 4);
    if (recent.length) parts.push(title("最近使用"), group("sm-chips", recent, "chip"));
    parts.push(group("sm-grid", all.filter((it) => it.group === "grid"), "grid"));
    parts.push(title("基础"), group("sm-tiles", all.filter((it) => it.group === "basic"), "tile"));
    parts.push(title("功能块"), group("sm-rows", all.filter((it) => it.group === "block"), "row"));
  }
  m.replaceChildren(...parts);
  m.scrollTop = 0;
  // 打了字时第一个结果就是要选的;只打了 / 时先不选,回车照常换行(上下键再开始挑)
  select(slash.query && buttons.length ? 0 : -1);
}

// 放在 / 下面,下面放不下而上面地方更大就放上面;高度不超过放得下的地方
function place(v) {
  menu.hidden = false;
  let c;
  try {
    c = v.coordsAtPos(slash.from);
  } catch {
    return;
  }
  const vv = window.visualViewport;
  const top = vv ? vv.offsetTop : 0;
  const bottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
  const below = bottom - c.bottom - 10;
  const above = c.top - top - 10;
  const down = below >= 240 || below >= above;
  menu.style.maxHeight = `${Math.max(120, Math.min(380, down ? below : above))}px`;
  const h = menu.offsetHeight;
  menu.style.top = `${down ? c.bottom + 4 : Math.max(top + 4, c.top - h - 4)}px`;
  menu.style.left = `${Math.max(4, Math.min(c.left, window.innerWidth - menu.offsetWidth - 4))}px`;
}

function select(i) {
  sel = i;
  buttons.forEach((b, j) => {
    b.classList.toggle("active", j === sel);
    b.setAttribute("aria-selected", String(j === sel));
  });
  buttons[sel]?.scrollIntoView({ block: "nearest" });
}

// 上下键:到上面(下面)最近的一排里横着离得最近的那个,常用格式那几排按格子走;到头了绕到另一头
function moveRow(d) {
  if (sel < 0) return select(d > 0 ? 0 : buttons.length - 1);
  const cur = buttons[sel].getBoundingClientRect();
  let best = -1;
  let bestKey = Infinity;
  buttons.forEach((b, i) => {
    const r = b.getBoundingClientRect();
    const gap = d > 0 ? r.top - cur.bottom : cur.top - r.bottom;
    if (gap < -2) return;
    const k = gap * 1000 + Math.abs(r.left - cur.left);
    if (k < bestKey) {
      bestKey = k;
      best = i;
    }
  });
  select(best >= 0 ? best : d > 0 ? 0 : buttons.length - 1);
}

function pick(v, i) {
  const it = shown[i];
  if (!it || !slash || !v) return;
  const { from, to } = slash;
  closeMenu();
  remember(it.id);
  v.dispatch(v.state.tr.delete(from, to));
  // 先把焦点放回编辑区:链接、行内代码接着要弹输入框,焦点得留给输入框
  v.focus();
  void it.run(v, editorCtx.get(commandsCtx));
}

function keydown(v, e) {
  if (!slash || !buttons.length || menu?.hidden || e.isComposing || e.keyCode === 229) return false;
  if (e.ctrlKey || e.altKey || e.metaKey) return false;
  const across = sel >= 0 && !!buttons[sel].closest(".sm-chips, .sm-grid, .sm-tiles");
  if (e.key === "ArrowDown" || e.key === "ArrowUp") moveRow(e.key === "ArrowDown" ? 1 : -1);
  // 左右键在一排格子里挑;在一行一个的列表里照常移动光标
  else if ((e.key === "ArrowLeft" || e.key === "ArrowRight") && across) select((sel + (e.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length);
  else if ((e.key === "Enter" || e.key === "Tab") && sel >= 0) pick(v, sel);
  else if (e.key === "Escape") {
    dismissed = slash.from;
    closeMenu();
  } else return false;
  // 不再传给窗口(Esc 在窗口上是隐藏窗口)
  e.stopPropagation();
  return true;
}

// 页面滚动时菜单跟着 / 走(菜单自己滚动不算)
document.addEventListener("scroll", (e) => {
  if (slash && view && menu && !menu.hidden && !menu.contains(e.target)) place(view);
}, true);

export const slashMenu = $prose((ctx) => new Plugin({
  props: {
    handleKeyDown: keydown,
    handleDOMEvents: {
      blur: (v) => {
        // 点菜单时焦点不会离开;别的情况失去焦点就收起
        setTimeout(() => !v.hasFocus() && closeMenu(), 0);
        return false;
      },
    },
  },
  view(v) {
    view = v;
    editorCtx = ctx;
    return {
      update(v2, prev) {
        if (v2.state.doc !== prev.doc || !v2.state.selection.eq(prev.selection)) updateMenu(v2, prev);
      },
      destroy() {
        closeMenu();
        if (view === v) view = null;
      },
    };
  },
}));
