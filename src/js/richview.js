// ---------- 历史版本的内容(0.5.14):照编辑器的样子显示,只能看 ----------
// 电脑和手机共用。用的是编辑器自己的那一套(同样的文档结构、代码块、高亮、样式),另外开一个不能改的小编辑器;
// 对比时把后来加的、删的标在排好版的内容上(标哪里由 pagediff.js 算好)。一次只开一个,换内容、关掉时拆掉
import { EditorState, EditorView, Plugin, PluginKey, Decoration, DecorationSet } from "../vendor/milkdown.js";
import { $ } from "./dom.js";
import { codeBlockView, codeHighlight } from "./codeblock.js";
import { localPathDecorations, clickLink } from "./editor.js";
import { foldInfo } from "./foldblocks.js";
import { TRIANGLE } from "./headingfold.js";
import { imageSrc } from "./images.js";
import { pageLinkDecorations } from "./pagelinkview.js";

let view = null;
const key = new PluginKey("minipad-rich-view");

export function closeRich() {
  view?.dom.closest(".page-view")?.remove();
  view?.destroy();
  view = null;
}

/** 在 box 里显示 doc;marks 是对比出来的地方(见 pageDiff),没有就是看全文;图片从笔记本 book 里读 */
export function showRich(box, { doc, marks = [] }, book) {
  closeRich();
  const root = document.createElement("div");
  root.className = "page-view";
  // 链接颜色、行号这些设置都记在 #editor 上,照抄过来
  const editor = $("#editor");
  for (const a of editor.attributes) if (a.name === "style" || (a.name.startsWith("data-") && a.name !== "data-long-page")) root.setAttribute(a.name, a.value);
  root.classList.toggle("code-lines", editor.classList.contains("code-lines"));
  box.replaceChildren(root);
  view = new EditorView(root, {
    state: EditorState.create({ doc, plugins: [codeBlockView.plugin(), codeHighlight.plugin(), marksPlugin(doc, marks)] }),
    editable: () => false,
    attributes: { "aria-label": "这个版本的内容" },
    nodeViews: { image: (node) => imageView(node, book) },
    handleDOMEvents: { click: followLink, auxclick: followLink },
  });
  box.scrollTop = 0;
}

// 链接和编辑器里一样 Ctrl+点击才打开;平常点一下不能让窗口自己跳到那个网址去
function followLink(v, e) {
  if (!e.target.closest?.("a[href]")) return false;
  if (e.type !== "click" || !clickLink(v, e)) e.preventDefault();
  return true;
}

function imageView(node, book) {
  const dom = document.createElement("img");
  const { src, alt, title } = node.attrs;
  dom.alt = alt || "";
  dom.title = title || alt || "";
  dom.addEventListener("error", () => {
    dom.classList.add("broken");
    dom.title = "找不到图片:" + src;
  });
  dom.src = imageSrc(src, book);
  return { dom, ignoreMutation: () => true };
}

// 改动的标记、没变的内容折起来、折叠块。点开、收起时重新算一遍
function marksPlugin(doc, marks) {
  const changes = marks.filter((m) => m.op !== "hide" && m.op !== "more");
  const opened = new Set(); // 点开了的「没有变」
  const folds = new Map(); // 折叠块的位置 → 收没收起。里面有改动的先展开,不然看不到
  doc.descendants((node, pos) => {
    const info = foldInfo(node);
    if (info) folds.set(pos, info.closed && !changes.some((m) => m.from < pos + node.nodeSize && m.to > pos));
  });
  const fixed = [...localPathDecorations(doc).find(), ...pageLinkDecorations(doc), ...changes.flatMap(changeMark), ...(marks.length ? itemNumbers(doc) : [])];
  const first = doc.firstChild;
  if (doc.childCount === 1 && first.isTextblock && !first.type.spec.code && !first.content.size) {
    fixed.push(Decoration.node(0, first.nodeSize, { class: "is-empty", "data-placeholder": "(空白页)" }));
  }
  const again = () => view.dispatch(view.state.tr.setMeta(key, true));
  const build = () => {
    const out = [...fixed];
    for (const m of marks) {
      if (opened.has(m.run)) continue;
      if (m.op === "hide") out.push(Decoration.node(m.from, m.to, { class: "pd-hide" }));
      else if (m.op === "more") out.push(Decoration.widget(m.from, () => moreButton(m.run, () => { opened.add(m.run); again(); }), { side: -1, key: `more-${m.from}` }));
    }
    for (const [pos, closed] of folds) {
      const node = doc.nodeAt(pos);
      const title = changes.find((m) => m.op === "title" && m.from === pos + 1);
      out.push(Decoration.node(pos, pos + node.nodeSize, { class: closed ? "fold-block fold-closed" : "fold-block" }));
      out.push(Decoration.widget(pos + 1, () => foldHeading(foldInfo(node).title, title, closed, () => { folds.set(pos, !closed); again(); }), { side: -1, key: `fold-${pos}-${closed}` }));
    }
    return DecorationSet.create(doc, out);
  };
  return new Plugin({
    key,
    state: { init: build, apply: (tr, old) => (tr.getMeta(key) ? build() : old) },
    props: { decorations: (state) => key.getState(state) },
  });
}

const INLINE = {
  add: { nodeName: "ins", class: "pd-add" },
  del: { nodeName: "del", class: "pd-del" },
  fmt: { class: "pd-fmt", title: "只改了格式" },
};
function changeMark({ op, from, to, block }) {
  if (op === "title") return [];
  return [block ? Decoration.node(from, to, { class: `pd-block pd-block-${op}` }) : Decoration.inline(from, to, INLINE[op])];
}

// 有序列表里夹着删掉的、折起来的项,浏览器自己数的编号会不对:写上各自原来的编号
function itemNumbers(doc) {
  const out = [];
  doc.descendants((node, pos) => {
    if (node.type.name === "ordered_list") {
      node.forEach((item, offset) => {
        const n = parseInt(item.attrs.label, 10);
        if (n >= 0) out.push(Decoration.node(pos + 1 + offset, pos + 1 + offset + item.nodeSize, { value: String(n) }));
      });
    }
    return !node.isTextblock;
  });
  return out;
}

function moreButton({ count, unit }, open) {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "pd-more";
  b.textContent = `⋯ ${count} ${unit}没有变 ⋯`;
  b.addEventListener("click", open);
  return b;
}

// 折叠块的「▾ 标题」,和编辑器里的一样(见 foldblocks.js);标题改过的也标出来
function foldHeading(text, change, closed, toggle) {
  const bar = document.createElement("div");
  bar.className = "fold-heading";
  const arrow = document.createElement("button");
  arrow.type = "button";
  arrow.className = "fold-toggle";
  arrow.title = closed ? "展开折叠块" : "收起折叠块";
  arrow.setAttribute("aria-expanded", String(!closed));
  arrow.innerHTML = TRIANGLE;
  arrow.addEventListener("click", toggle);
  const title = document.createElement("span");
  title.className = "fold-title";
  title.append(...(change?.parts ?? [["same", text]]).map(([op, s]) => {
    if (op === "same") return s;
    const e = document.createElement(INLINE[op].nodeName);
    e.className = INLINE[op].class;
    e.textContent = s;
    return e;
  }));
  bar.append(arrow, title);
  return bar;
}
