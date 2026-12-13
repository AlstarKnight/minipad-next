// ---------- 标题折叠(0.5.10) ----------
// 标题左边的小三角:点一下收起这个标题下面的内容,一直到下一个同级或更高级的标题;再点一下展开。
// 只改变显示(decoration),不改文档,Markdown 一个字也不变。收起了哪些标题记在这台设备上
// (localStorage,按页面和标题的级别、文字记),下次打开这一页还是收起的。
// 光标进了收起的内容(回车、撤销、查找、目录跳转……)就自动展开那一节。
import { $prose, Plugin, PluginKey, Decoration, DecorationSet, NodeSelection, TextSelection } from "../vendor/milkdown.js";
import { parseAccent } from "./accent.js";

const key = new PluginKey("minipad-heading-fold");
const STORE = "minipad.heading-folds";
// 最多记这么多页,多了先忘最久没动过的
const MAX_PAGES = 500;
let enabled = true;
let activeView = null;
// 改了收起的标题的文字以后,停手一会儿再存(见 plugin 的 update)
let pending = null;
let saveTimer = 0;

// 设置里的开关。关掉时三角和收起都不显示,记下的折叠状态不删,再打开时还在。
// 关掉块管理时正文左边留出三角的地方,折叠也关了就不留(见 style.css 的 data-heading-fold)
export function setHeadingFold(on) {
  document.documentElement.dataset.headingFold = on ? "on" : "off";
  if (enabled === on) return;
  enabled = on;
  activeView?.dispatch(activeView.state.tr.setMeta(key, {}));
}

// 三角的样子(设置):show 是悬停时显示("hover")还是一直淡淡地显示("always",只管电脑,手机上一直显示);
// color 来自共用的颜色选择器,空的是文字灰。渐变用一个 SVG 渐变填充(见 style.css 的 #hfold-grad)
export function setHeadingFoldStyle({ show = "hover", color = "" } = {}) {
  const root = document.documentElement;
  root.dataset.hfoldShow = show === "always" ? "always" : "hover";
  const c = parseAccent(color);
  if (c) root.style.setProperty("--hfold-color", c.from);
  else root.style.removeProperty("--hfold-color");
  let defs = document.getElementById("hfold-defs");
  if (!c?.to) {
    defs?.remove();
    delete root.dataset.hfoldGrad;
    return;
  }
  if (!defs) {
    defs = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    defs.id = "hfold-defs";
    defs.setAttribute("aria-hidden", "true");
    defs.style.cssText = "position:absolute;width:0;height:0;overflow:hidden";
    document.body.append(defs);
  }
  // 和 CSS 的渐变一样按角度走,坐标是三角自己的外框(0 到 1)
  const r = (c.deg * Math.PI) / 180;
  const [dx, dy] = [Math.sin(r) / 2, -Math.cos(r) / 2].map((v) => +v.toFixed(3));
  const at = (i) => c.positions?.[i] ?? (i / (c.stops.length - 1)) * 100;
  defs.innerHTML = `<linearGradient id="hfold-grad" x1="${0.5 - dx}" y1="${0.5 - dy}" x2="${0.5 + dx}" y2="${0.5 + dy}">` +
    c.stops.map((stop, i) => `<stop offset="${at(i)}%" stop-color="${stop}"/>`).join("") + "</linearGradient>";
  root.dataset.hfoldGrad = "";
}

// 标题下面的内容:同一层里后面的块,直到下一个同级或更高级的标题。返回 [开始, 结束);没有内容时是 null。
// 点标题左边的「H1」复制这一节也用它(blocks.js)
export function section(doc, pos) {
  const node = doc.nodeAt(pos);
  if (node?.type.name !== "heading") return null;
  const $pos = doc.resolve(pos);
  const parent = $pos.parent;
  const from = pos + node.nodeSize;
  let to = from;
  for (let i = $pos.index() + 1; i < parent.childCount; i++) {
    const child = parent.child(i);
    if (child.type.name === "heading" && child.attrs.level <= node.attrs.level) break;
    to += child.nodeSize;
  }
  return to > from ? [from, to] : null;
}

// ▾;收起时 CSS 把它转成 ▸。折叠块(foldblocks.js)也用这个三角
export const TRIANGLE = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.8 3.4h6.4L5 7.1z"/></svg>';

function toggleButton(shut) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "hfold-toggle";
  b.contentEditable = "false";
  b.title = shut ? "展开" : "收起";
  b.setAttribute("aria-label", shut ? "展开这一节" : "收起这一节");
  b.setAttribute("aria-expanded", String(!shut));
  b.innerHTML = TRIANGLE;
  // 不让编辑器把光标挪过来,也不让手机弹出键盘
  b.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const view = activeView;
    const heading = b.parentElement;
    if (!view || !heading || !view.dom.contains(heading)) return;
    const $pos = view.state.doc.resolve(view.posAtDOM(heading, 0));
    if ($pos.parent.type.name === "heading") toggleHeading(view, $pos.before());
  });
  return b;
}

// 有内容的标题左边放三角;收起的标题后面的块藏起来(块引用、列表里的标题也一样,只管同一层)
function decorate(doc, folded) {
  if (!enabled) return DecorationSet.empty;
  const shut = new Set(folded);
  const parts = [];
  const walk = (parent, start) => {
    // 正在收起的标题的级别:比它低级的标题和别的块都藏起来
    let hiding = 0;
    parent.forEach((child, offset, index) => {
      const pos = start + offset;
      const level = child.type.name === "heading" ? child.attrs.level : 0;
      if (hiding && (!level || level > hiding)) {
        parts.push(Decoration.node(pos, pos + child.nodeSize, { class: "hfold-hidden" }));
        return;
      }
      hiding = 0;
      if (level) {
        const next = index + 1 < parent.childCount ? parent.child(index + 1) : null;
        if (!next || (next.type.name === "heading" && next.attrs.level <= level)) return;
        const closed = shut.has(pos);
        parts.push(Decoration.widget(pos + 1, () => toggleButton(closed), {
          side: -1, key: closed ? "hfold-shut" : "hfold-open", ignoreSelection: true, stopEvent: () => true,
        }));
        if (closed) {
          parts.push(Decoration.node(pos, pos + child.nodeSize, { class: "hfold-closed" }));
          hiding = level;
        }
      } else if (!child.isTextblock && !child.isAtom && child.childCount) walk(child, pos + 1);
    });
  };
  walk(doc, 0);
  return DecorationSet.create(doc, parts);
}

// 这次修改只是在段落、标题里打字或改格式(不动块的结构):三角和隐藏的块跟着挪位置就行,不用整篇重排
function inlineOnly(tr) {
  return tr.steps.every((step, i) => {
    if (step.mark) return true;
    if (!step.slice || step.gapFrom != null || step.slice.openStart || step.slice.openEnd) return false;
    const doc = tr.docs[i];
    const $from = doc.resolve(step.from);
    if (!$from.parent.isTextblock || !$from.sameParent(doc.resolve(step.to))) return false;
    let inline = true;
    step.slice.content.forEach((node) => { inline &&= node.isInline; });
    return inline;
  });
}

function tidy(doc, positions) {
  return [...new Set(positions)].filter((pos) => section(doc, pos)).sort((a, b) => a - b);
}

// 选区落在哪些收起的标题下面(光标看得见以前要先展开)
function hiding(state, folded) {
  const sel = state.selection;
  // 全选(Ctrl+A)不算进了收起的内容
  if (sel.from === 0 && sel.to === state.doc.content.size) return [];
  const node = sel instanceof NodeSelection;
  return folded.filter((pos) => {
    const range = section(state.doc, pos);
    if (!range) return false;
    return node ? sel.from >= range[0] && sel.from < range[1] : sel.head > range[0] && sel.head < range[1];
  });
}

export function headingFolded(state, pos) {
  return key.getState(state)?.folded.includes(pos) ?? false;
}

// 收起或展开 pos 处的标题。收起时光标在这一节里面,就放到标题末尾
export function toggleHeading(view, pos, shut = !headingFolded(view.state, pos)) {
  const { state } = view;
  const range = section(state.doc, pos);
  if (!range) return false;
  const tr = state.tr.setMeta(key, shut ? { fold: [pos] } : { open: [pos] });
  if (shut && state.selection.to > range[0] && state.selection.from < range[1]) {
    tr.setSelection(TextSelection.create(state.doc, pos + state.doc.nodeAt(pos).nodeSize - 1));
  }
  view.dispatch(tr);
  return true;
}

// 查找、目录跳转到 pos 之前调用:展开所有把 pos 藏起来的标题
export function revealHeadingFolds(view, pos) {
  if (!enabled) return;
  const { state } = view;
  const folded = key.getState(state)?.folded ?? [];
  const open = folded.filter((at) => {
    const range = section(state.doc, at);
    return range && pos >= range[0] && pos < range[1];
  });
  if (open.length) view.dispatch(state.tr.setMeta(key, { open }));
}

// ---------- 记在这台设备上 ----------
// 一个标题记成「级别|文字|这一页里同样的标题排第几」
function headingIds(doc, folded) {
  const want = new Set(folded);
  const seen = new Map();
  const ids = [];
  const at = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "heading") return !node.isTextblock;
    const base = node.attrs.level + "|" + node.textContent;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    at.push([base + "|" + n, pos]);
    if (want.has(pos)) ids.push(base + "|" + n);
    return false;
  });
  return { ids, at };
}

function readStore() {
  try { return JSON.parse(localStorage.getItem(STORE) || "{}") || {}; } catch { return {}; }
}

function save(state) {
  const data = key.getState(state);
  if (!data?.page) return;
  const { ids } = headingIds(state.doc, data.folded);
  const store = readStore();
  if (JSON.stringify(store[data.page]?.ids ?? []) === JSON.stringify(ids)) return;
  if (ids.length) store[data.page] = { at: Date.now(), ids };
  else delete store[data.page];
  const pages = Object.keys(store);
  if (pages.length > MAX_PAGES) {
    pages.sort((a, b) => (store[a].at || 0) - (store[b].at || 0));
    for (const page of pages.slice(0, pages.length - MAX_PAGES)) delete store[page];
  }
  try { localStorage.setItem(STORE, JSON.stringify(store)); } catch { /* 存不了就只在这次运行里记得 */ }
}

function flush() {
  clearTimeout(saveTimer);
  if (pending) save(pending);
  pending = null;
}

// 编辑器换上一页以后调用:page 是这一页的名字(笔记本和页面名,没有时是 null);
// 新读进来的页面(fresh)按记下的恢复收起的标题
export function showHeadingFolds(view, page, fresh) {
  const meta = { page };
  if (fresh && page) {
    const stored = new Set(readStore()[page]?.ids ?? []);
    if (stored.size) meta.restore = headingIds(view.state.doc, []).at.filter(([id]) => stored.has(id)).map(([, pos]) => pos);
  }
  view.dispatch(view.state.tr.setMeta(key, meta).setMeta("addToHistory", false));
}

export const headingFold = $prose(() => new Plugin({
  key,
  state: {
    // folded:收起的标题的位置;page:这一页记在哪个名字下;rev:点三角、展开这些操作改一次加一
    init: (_, state) => ({ folded: [], page: null, on: enabled, rev: 0, deco: decorate(state.doc, []) }),
    apply(tr, prev, _old, state) {
      const meta = tr.getMeta(key);
      if (!tr.docChanged && !meta && prev.on === enabled) return prev;
      let folded = prev.folded;
      if (tr.docChanged && folded.length) {
        folded = tidy(state.doc, folded.map((pos) => tr.mapping.mapResult(pos, 1)).filter((r) => !r.deleted).map((r) => r.pos));
      }
      if (meta?.restore) folded = tidy(state.doc, meta.restore);
      if (meta?.fold) folded = tidy(state.doc, [...folded, ...meta.fold]);
      if (meta?.open) folded = folded.filter((pos) => !meta.open.includes(pos));
      const page = meta && "page" in meta ? meta.page : prev.page;
      const same = folded.length === prev.folded.length && folded.every((pos, i) => pos === prev.folded[i]);
      if (same) folded = prev.folded;
      const redraw = !same || prev.on !== enabled || (tr.docChanged && !inlineOnly(tr));
      const deco = redraw ? decorate(state.doc, folded) : tr.docChanged ? prev.deco.map(tr.mapping, tr.doc) : prev.deco;
      const rev = prev.rev + (meta && (meta.restore || meta.fold || meta.open) ? 1 : 0);
      return { folded, page, on: enabled, rev, deco };
    },
  },
  appendTransaction(trs, _old, state) {
    const data = key.getState(state);
    if (!enabled || !data.folded.length || !trs.some((tr) => tr.selectionSet || tr.docChanged)) return null;
    const open = hiding(state, data.folded);
    return open.length ? state.tr.setMeta(key, { open }) : null;
  },
  props: {
    decorations: (state) => key.getState(state)?.deco ?? null,
  },
  view: (view) => {
    activeView = view;
    return {
      update(next, prevState) {
        activeView = next;
        const now = key.getState(next.state);
        const before = key.getState(prevState);
        if (now === before) return;
        // 换了一页、刚认出是哪一页:上一页没存的先存好,这一页不用存
        if (!now.page || now.page !== before?.page) return flush();
        if (now.rev !== before.rev) {
          flush();
          save(next.state);
        } else if (now.folded.length && next.state.doc !== prevState.doc) {
          // 改了收起的标题的文字:记的名字跟着改,停手以后再存
          pending = next.state;
          clearTimeout(saveTimer);
          saveTimer = setTimeout(flush, 800);
        }
      },
      destroy() {
        if (activeView === view) activeView = null;
      },
    };
  },
}));
