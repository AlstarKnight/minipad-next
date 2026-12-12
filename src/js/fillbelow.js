// ---------- 点正文下面的空白处(0.5.10) ----------
// 编辑时点最后一块下面的空白:按点的位置离最后一块有几行补上空段落,光标放在点的那一行,点了就能打字(像 Notion)。
// 文末本来就有的空段落直接用;补出来的空段落一个字没打、光标就离开了,会删掉,不存进文件。
// 打了字才算正文(空段落在 Markdown 里写成 <br />,读回来还是空段落)。阅读模式、只读页面不管。
import { $prose, Plugin, PluginKey, TextSelection } from "../vendor/milkdown.js";
import { revealHeadingFolds } from "./headingfold.js";

const key = new PluginKey("minipad-fill-below");
const EXTERNAL = "minipad-external";
// 一次最多补这么多行,免得在很高的窗口里点一下出来一大片空行
const MAX_LINES = 30;
let enabled = true;
export function setClickBelow(on) { enabled = on; }

const emptyParagraph = (node) => node.type.name === "paragraph" && node.content.size === 0;
const visible = (el) => !!el?.getClientRects().length;

// 补出来的空段落:{ from, to, typed }。typed 是用户在这段时间里改过文档(打字、回车、撤销……)
function track(tr, prev) {
  const meta = tr.getMeta(key);
  if (meta !== undefined) return meta;
  if (!prev || !tr.docChanged) return prev;
  const from = tr.mapping.map(prev.from, 1);
  const to = tr.mapping.map(prev.to, -1);
  if (to <= from) return null;
  return { from, to, typed: prev.typed || !tr.getMeta(EXTERNAL) };
}

// 补的空段落还都是空的吗
function stillEmpty(doc, fill) {
  if (fill.to > doc.content.size) return false;
  let ok = true;
  doc.nodesBetween(fill.from, fill.to, (node, pos) => {
    if (pos < fill.from || pos + node.nodeSize > fill.to || !emptyParagraph(node)) ok = false;
    return false;
  });
  return ok;
}

// 一个空段落占多高:行高,加上段落之间(上下外边距合并以后)的距离
function metrics(view, sample) {
  const p = sample || view.dom.querySelector(":scope > p");
  const style = getComputedStyle(p || view.dom);
  const size = parseFloat(style.fontSize) || 16;
  const line = parseFloat(style.lineHeight) || size * 1.6;
  const top = p ? parseFloat(style.marginTop) || 0 : size * 0.3;
  const gap = p ? Math.max(top, parseFloat(style.marginBottom) || 0) : size * 0.5;
  return { line, top, gap, step: line + gap };
}

// 文档最后的空段落从哪儿开始,有几个
function trailing(doc) {
  let count = 0;
  let start = doc.content.size;
  for (let i = doc.childCount - 1; i >= 0 && emptyParagraph(doc.child(i)); i--) {
    count++;
    start -= doc.child(i).nodeSize;
  }
  return { count, start };
}

// 点在第几行(从文末第一个空段落算起是第 1 行)
function lineAt(view, y, empties) {
  const { doc } = view.state;
  const at = [];
  for (let i = 0, pos = empties.start; i < empties.count; i++) {
    at.push(view.nodeDOM(pos));
    pos += doc.child(doc.childCount - empties.count + i).nodeSize;
  }
  const m = metrics(view, at[0]);
  // 已经有的空段落按它们实际的位置
  for (let i = 0; i < at.length; i++) {
    if (y < at[i].getBoundingClientRect().bottom + m.gap / 2) return i + 1;
  }
  let base;
  if (at.length) base = at[at.length - 1].getBoundingClientRect().bottom + m.gap / 2;
  else {
    const last = view.nodeDOM(doc.content.size - doc.lastChild.nodeSize);
    const below = parseFloat(getComputedStyle(last).marginBottom) || 0;
    base = last.getBoundingClientRect().bottom + Math.max(below, m.top) - m.gap / 2;
  }
  return at.length + Math.max(1, Math.floor((y - base) / m.step) + 1);
}

function fill(view, y) {
  const { state } = view;
  const { doc, schema } = state;
  const lastPos = doc.content.size - doc.lastChild.nodeSize;
  const empties = trailing(doc);
  const tracked = key.getState(state);
  // 文末本来就有的空段落(不是这里补的)不删
  let kept = empties.count;
  if (tracked && tracked.to === doc.content.size && tracked.from >= empties.start) {
    for (let i = doc.childCount - 1, pos = doc.content.size; pos > tracked.from; i--) {
      pos -= doc.child(i).nodeSize;
      kept--;
    }
  }
  let want;
  let reveal = false;
  if (!visible(view.nodeDOM(lastPos))) {
    // 文末收在一个收起的标题下面:先展开,在最后补一行
    reveal = true;
    want = Math.max(1, empties.count);
  } else {
    want = Math.min(lineAt(view, y, empties), empties.count + MAX_LINES);
  }
  if (reveal) revealHeadingFolds(view, lastPos);
  const tr = view.state.tr;
  if (want > empties.count) {
    const nodes = Array.from({ length: want - empties.count }, () => schema.nodes.paragraph.create());
    tr.insert(tr.doc.content.size, nodes);
  } else if (want < empties.count && Math.max(want, kept) < empties.count) {
    // 上次补多了:点到上面的行时,下面没打过字的补行去掉
    let cut = empties.start;
    for (let i = 0; i < Math.max(want, kept); i++) cut += doc.child(doc.childCount - empties.count + i).nodeSize;
    tr.delete(cut, tr.doc.content.size);
  }
  // 光标放进第 want 个空段落
  let pos = empties.start;
  for (let i = 1; i < want; i++) pos += tr.doc.nodeAt(pos).nodeSize;
  let from = empties.start;
  for (let i = 0; i < kept; i++) from += tr.doc.nodeAt(from).nodeSize;
  const end = pos + tr.doc.nodeAt(pos).nodeSize;
  tr.setSelection(TextSelection.create(tr.doc, pos + 1))
    .setMeta(key, want > kept ? { from, to: end, typed: false } : null)
    .setMeta(EXTERNAL, true)
    .setMeta("addToHistory", false)
    .scrollIntoView();
  view.dispatch(tr);
}

export const fillBelow = $prose(() => new Plugin({
  key,
  state: {
    init: () => null,
    apply: (tr, prev) => track(tr, prev),
  },
  // 光标离开了补出来的空行:还都是空的就删掉。没打过字时它们没进文件,删掉也不用存
  appendTransaction(trs, _old, state) {
    const fill = key.getState(state);
    if (!fill || !trs.some((tr) => tr.selectionSet || tr.docChanged)) return null;
    const { from, to } = state.selection;
    if (to > fill.from && from < fill.to) return null;
    const tr = state.tr.setMeta(key, null);
    if (stillEmpty(state.doc, fill)) {
      tr.delete(fill.from, fill.to).setMeta("addToHistory", false);
      if (!fill.typed) tr.setMeta(EXTERNAL, true);
    }
    return tr;
  },
  view: (view) => {
    // 点在编辑区下面的留白里:编辑区自己的下边距,或者外面的滚动区域(手机上是整页)
    const area = view.dom.closest("#page") || view.dom.closest("#editor") || view.dom.parentElement;
    const down = (event) => {
      if (!enabled || event.button !== 0 || event.defaultPrevented || !view.editable) return;
      if (!(event.target instanceof Element) || !event.target.contains(view.dom)) return;
      // 滚动条上的点击不算
      const box = area.getBoundingClientRect();
      if (event.clientX >= box.left + area.clientLeft + area.clientWidth ||
        event.clientY >= box.top + area.clientTop + area.clientHeight) return;
      const { doc } = view.state;
      // 最后一块看得见的(收起的标题下面的块看不见)
      let bottom = null;
      for (let i = doc.childCount - 1, pos = doc.content.size; i >= 0 && bottom == null; i--) {
        pos -= doc.child(i).nodeSize;
        const el = view.nodeDOM(pos);
        if (visible(el)) bottom = el.getBoundingClientRect().bottom;
      }
      if (bottom == null || event.clientY <= bottom) return;
      event.preventDefault();
      fill(view, event.clientY);
      view.focus();
    };
    // 捕获阶段:先于编辑器自己和折叠块的处理(见 foldblocks.js,它看到 defaultPrevented 就不管了)
    area?.addEventListener("mousedown", down, true);
    return { destroy: () => area?.removeEventListener("mousedown", down, true) };
  },
}));
