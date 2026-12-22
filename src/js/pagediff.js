// ---------- 历史版本的对比(0.5.14):一个旧版本和现在的页面,后来加了什么、删了什么 ----------
// 电脑和手机共用。比的是编辑器的文档(排好版的内容,不是 Markdown 源码),结果是一份合在一起的文档,
// 加上哪些地方是后来加的(add)、后来删的(del)、只改了格式的(fmt),由 richview.js 照编辑器的样子画出来。
// 先一块一块比(段落、列表项、表格行……),改过的段落再按字比(英文、数字按整个词)

// 差太多时不再细找,当成整段换掉(两篇完全不同的长页面也不会卡住)
const MAX_EDITS = 1500;
// 有一半以上的字一样,才算同一段改过的,画在一起;往后最多找这么多段
const SAME = 0.5;
const LOOK_AHEAD = 20;
// 没变的内容只留改动前后各一块,中间折起来
const CONTEXT = 1;

/** 两个数组怎么从 a 变成 b(Myers 算法):[{ op: "same" | "del" | "add", items }],相邻的同类合在一起 */
function diffItems(a, b) {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
  const out = [];
  const push = (op, items) => {
    if (!items.length) return;
    const last = out[out.length - 1];
    if (last?.op === op) last.items.push(...items);
    else out.push({ op, items: [...items] });
  };
  push("same", a.slice(0, start));
  for (const [op, item] of middle(a.slice(start, endA), b.slice(start, endB))) push(op, [item]);
  push("same", a.slice(endA));
  return out;
}

function middle(a, b) {
  const replaced = () => [...a.map((x) => ["del", x]), ...b.map((x) => ["add", x])];
  if (!a.length || !b.length) return replaced();
  const max = Math.min(a.length + b.length, MAX_EDITS);
  // trace[d][i]:改 d 处以后,在第 k = 2i - d 条斜线上 a 最远走到哪
  const trace = [];
  for (let d = 0; d <= max; d++) {
    const row = new Int32Array(d + 1);
    trace.push(row);
    for (let i = 0; i <= d; i++) {
      const k = 2 * i - d;
      let x = d === 0 ? 0 : fromAdd(trace[d - 1], i, d) ? trace[d - 1][i] : trace[d - 1][i - 1] + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      row[i] = x;
      if (x >= a.length && x - k >= b.length) return walkBack(a, b, trace);
    }
  }
  return replaced();
}

// 这一步是从上一条斜线加一项过来的,还是删一项过来的
const fromAdd = (before, i, d) => i === 0 || (i !== d && before[i - 1] < before[i]);

function walkBack(a, b, trace) {
  const out = [];
  let x = a.length;
  let y = b.length;
  for (let d = trace.length - 1; d > 0; d--) {
    const before = trace[d - 1];
    const i = (x - y + d) / 2;
    const add = fromAdd(before, i, d);
    const start = add ? before[i] : before[i - 1] + 1;
    while (x > start) { out.push(["same", a[--x]]); y--; }
    if (add) out.push(["add", b[--y]]);
    else out.push(["del", a[--x]]);
  }
  while (x > 0) out.push(["same", a[--x]]);
  return out.reverse();
}

const words = (text) => text.match(/[A-Za-z0-9_]+|\n|[^\S\n]+|[^]/gu) || [];

// 一段字里每个词一共几个字。配对时一段要和后面好几段比,数过的留着不再重数(0.5.16);每次 pageDiff 开始时清空
let counted = new Map();
function wordCount(text) {
  let count = counted.get(text);
  if (!count) {
    count = new Map();
    for (const w of words(text)) count.set(w, (count.get(w) || 0) + w.length);
    counted.set(text, count);
  }
  return count;
}

/** 两段字像不像:一样的字占多少(0~1),不看先后。很长的只看开头 */
function likeness(a, b) {
  a = a.slice(0, 2000);
  b = b.slice(0, 2000);
  if (!a.trim() || !b.trim()) return 0;
  const inA = wordCount(a);
  let same = 0;
  for (const [w, n] of wordCount(b)) same += Math.min(n, inA.get(w) || 0);
  return (2 * same) / (a.length + b.length);
}

/** 两串东西对齐:[op, 旧的, 新的]。挨着的一段里删掉的和加上的,像的两个配成改过的一对(mod),配不上的各算各的 */
function align(as, bs, keyOf, score) {
  const out = [];
  let ia = 0;
  let ib = 0;
  const chunks = diffItems(as.map(keyOf), bs.map(keyOf));
  for (let i = 0; i < chunks.length;) {
    if (chunks[i].op === "same") {
      for (let n = chunks[i++].items.length; n > 0; n--) out.push(["same", as[ia++], bs[ib++]]);
      continue;
    }
    const dels = [];
    const adds = [];
    for (; i < chunks.length && chunks[i].op !== "same"; i++) {
      for (let n = chunks[i].items.length; n > 0; n--) {
        if (chunks[i].op === "del") dels.push(as[ia++]);
        else adds.push(bs[ib++]);
      }
    }
    let next = 0;
    for (const old of dels) {
      let hit = -1;
      let best = 0;
      for (let j = next; j < Math.min(adds.length, next + LOOK_AHEAD); j++) {
        const s = score(old, adds[j]);
        if (s > best) { best = s; hit = j; }
      }
      if (hit < 0) { out.push(["del", old, null]); continue; }
      while (next < hit) out.push(["add", null, adds[next++]]);
      out.push(["mod", old, adds[next++]]);
    }
    while (next < adds.length) out.push(["add", null, adds[next++]]);
  }
  return out;
}

// 折叠块是第一段写着 [!fold]+ 标题 的引用(见 foldblocks.js):返回标题,别的块是 null
const foldTitle = (node) => (node.type.name === "blockquote" && /^\[!fold\][+-](?: (.*))?$/.exec(node.firstChild?.textContent ?? "")?.slice(1).map((t) => t || "折叠块")[0]) || null;
const isList = (node) => /_list$/.test(node.type.name);
const isRow = (node) => /^table_(header_)?row$/.test(node.type.name);
const children = (node) => Array.from({ length: node.childCount }, (_, i) => node.child(i));
const letters = (text) => [...text.replace(/\[!fold\][+-] ?|\s/g, "")].length;

// 两块像不像,0 是配不成一对
function likeBlocks(a, b) {
  const enough = (s, min = SAME) => (s >= min ? s : 0);
  const text = () => (a.textContent.trim() && a.textContent === b.textContent ? 1 : likeness(a.textContent, b.textContent));
  // 段落和标题之间也能配:只是换了格式
  if (a.isTextblock && b.isTextblock) return !!a.type.spec.code === !!b.type.spec.code ? enough(text()) : 0;
  // 挨着的两个列表总是合成一个列表,里面一项一项比
  if (isList(a) && isList(b)) return 0.01 + text();
  if (a.type !== b.type) return 0;
  if (a.type.name === "list_item") return enough(Math.max(text(), likeness(a.firstChild?.textContent ?? "", b.firstChild?.textContent ?? "")));
  if (a.type.name === "blockquote") return !foldTitle(a) === !foldTitle(b) ? enough(text(), 0.3) : 0;
  if (a.type.name === "table") return a.firstChild.childCount === b.firstChild.childCount ? enough(text(), 0.3) : 0;
  if (a.type.name === "table_header_row") return 1;
  if (isRow(a)) return a.childCount === b.childCount ? enough(text()) : 0;
  return 0;
}

// 编辑器里看不出来的属性不比:标题的 id、列表项的编号、代码块收没收起……
const HIDDEN_ATTRS = new Set(["id", "label", "listType", "spread", "order", "folded", "isInline"]);
const look = (node) => JSON.stringify(Object.entries(node.attrs).filter(([k]) => !HIDDEN_ATTRS.has(k)));

/** 旧版本 `from` 和现在的内容 `to`(都是编辑器的文档)的差别:
 * doc 合在一起的文档;marks 是里面标出来的地方 { op, from, to, block }:add 后来加的 / del 后来删的 / fmt 只改了格式,
 * hide 没变、先折起来的一块(同一段的 run 一样),more 折起来的一段的开头,title 折叠块的标题 { from: 旧标题, to: 新标题 };
 * added、removed 是后来加了、删了多少字(空格换行不算),formatted 是有没有只改了格式的地方 */
export function pageDiff(from, to) {
  counted = new Map();
  // 每一块换成一个号,内容一样的号就一样,比起来快
  const ids = new Map();
  const known = new WeakMap();
  // 折叠块收没收起写在标记里([!fold]- / [!fold]+),也不算
  const textOf = (node) => node.text.replace(/^\[!fold\][+-]/, "[!fold]");
  const keyOf = (node) => {
    let id = known.get(node);
    if (id == null) {
      const text = JSON.stringify([node.type.name, look(node), node.marks.map((m) => [m.type.name, m.attrs]), node.isText ? textOf(node) : children(node).map(keyOf)]);
      id = ids.get(text) ?? ids.size;
      ids.set(text, id);
      known.set(node, id);
    }
    return id;
  };
  if (keyOf(from) === keyOf(to)) return { doc: to, marks: [], added: 0, removed: 0, formatted: false, same: true };
  let added = 0;
  let removed = 0;

  // 一串内容,和里面标出来的地方(位置从这串内容的开头算)
  const list = () => {
    const nodes = [];
    const marks = [];
    let size = 0;
    return {
      nodes,
      marks,
      size: () => size,
      add(node, inner = []) {
        for (const m of inner) marks.push({ ...m, from: m.from + size, to: m.to + size });
        nodes.push(node);
        size += node.nodeSize;
      },
      mark(op, from, more) { marks.push({ op, from, to: size, ...more }); },
    };
  };
  const count = (op, text) => {
    if (op === "add") added += letters(text);
    else if (op === "del") removed += letters(text);
  };

  // ---- 一段里的字 ----
  const tokens = (node) => children(node).flatMap((c) => (c.isText ? words(c.text).map((text) => ({ text, marks: c.marks, key: "t" + text })) : [{ node: c, text: "", marks: c.marks, key: keyOf(c) }]));
  const isBreak = (t) => t.text === "\n" || t.node?.type.name === "hardbreak";
  const sameMarks = (a, b) => a.length === b.length && a.every((m, i) => m.eq(b[i]));
  const lines = (node) => {
    const out = [{ tokens: [] }];
    for (const t of tokens(node)) {
      if (isBreak(t)) out.push({ tokens: [], before: t });
      else out[out.length - 1].tokens.push(t);
    }
    for (const l of out) {
      l.text = l.tokens.map((t) => t.text).join("");
      l.key = JSON.stringify(l.tokens.map((t) => t.key));
    }
    return out;
  };
  // 同一行改了哪几个字。夹在两处改动中间、只有一两个字没变的,并进改动里,免得东一块西一块
  const mergeLine = (a, b) => {
    const chunks = diffItems(a.map((t) => t.key), b.map((t) => t.key));
    const out = [];
    let ia = 0;
    let ib = 0;
    let dels = [];
    let adds = [];
    const flush = () => {
      if (dels.length) out.push(["del", dels]);
      if (adds.length) out.push(["add", adds]);
      dels = [];
      adds = [];
    };
    chunks.forEach(({ op, items }, i) => {
      const olds = op === "add" ? [] : a.slice(ia, ia += items.length);
      const news = op === "del" ? [] : b.slice(ib, ib += items.length);
      const short = i > 0 && i < chunks.length - 1 && news.every((t) => !t.node) && [...news.map((t) => t.text).join("")].length < 3;
      if (op !== "same" || short) {
        dels.push(...olds);
        adds.push(...news);
        return;
      }
      flush();
      news.forEach((t, j) => out.push([sameMarks(olds[j].marks, t.marks) ? "same" : "fmt", [t]]));
    });
    flush();
    return out;
  };
  const mergeText = (a, b) => {
    const { schema } = b.type;
    const out = list();
    const put = (op, toks) => {
      const from = out.size();
      for (const t of toks) out.add(t.node ?? schema.text(t.text, t.marks));
      count(op, toks.map((t) => t.text).join(""));
      if (op === "same" || out.size() === from) return;
      const last = out.marks[out.marks.length - 1];
      if (last?.op === op && last.to === from) last.to = out.size();
      else out.mark(op, from);
    };
    const [la, lb] = [lines(a), lines(b)];
    const anyBreak = [...lb, ...la].find((l) => l.before)?.before;
    align(la, lb, (l) => l.key, (x, y) => (likeness(x.text, y.text) >= SAME ? likeness(x.text, y.text) : 0)).forEach(([op, x, y], i) => {
      const newline = (y ?? x).before ?? anyBreak;
      if (i && newline) put("same", [newline]);
      if (op === "del") put(op, x.tokens);
      else if (op === "add") put(op, y.tokens);
      else for (const [o, toks] of mergeLine(x.tokens, y.tokens)) put(o, toks);
    });
    return out;
  };

  // ---- 一块一块的内容 ----
  // fold 是折起来的按钮上怎么数(段、项),没有就不折
  const mergeBlocks = (as, bs, out, fold) => {
    const rows = align(as, bs, keyOf, likeBlocks);
    const at = [];
    for (const [op, a, b] of rows) {
      const from = out.size();
      if (op === "mod") {
        const { node, marks } = mergeNode(a, b);
        out.add(node, marks);
      } else {
        out.add(b ?? a);
        if (op !== "same") {
          count(op, (b ?? a).textContent);
          out.mark(op, from, { block: true });
        }
      }
      at.push(from);
    }
    if (!fold) return out;
    for (let i = 0; i < rows.length;) {
      let end = i;
      while (end < rows.length && rows[end][0] === "same") end++;
      if (end === i) { i++; continue; }
      const first = i === 0 ? i : i + CONTEXT;
      const last = end === rows.length ? end : end - CONTEXT;
      // 只藏一块就不折了
      if (last - first > 1) {
        const run = { count: last - first, unit: fold };
        out.marks.push({ op: "more", from: at[first], to: at[first], run });
        for (let j = first; j < last; j++) out.marks.push({ op: "hide", from: at[j], to: at[j] + rows[j][2].nodeSize, run });
      }
      i = end;
    }
    return out;
  };
  const mergeNode = (a, b) => {
    let out;
    if (b.isTextblock) out = mergeText(a, b);
    else if (isRow(b)) {
      out = list();
      children(b).forEach((cell, i) => {
        const { node, marks } = mergeNode(a.child(i), cell);
        out.add(node, marks);
      });
    } else if (foldTitle(b)) {
      out = list();
      out.add(b.firstChild);
      if (foldTitle(a) !== foldTitle(b)) {
        out.marks.push({ op: "title", from: 0, to: 0, parts: mergeLine(...[a, b].map((n) => words(foldTitle(n)).map((text) => ({ text, marks: [], key: text })))).map(([op, toks]) => [op, toks.map((t) => t.text).join("")]) });
        for (const [op, text] of out.marks[0].parts) count(op, text);
      }
      mergeBlocks(children(a).slice(1), children(b).slice(1), out, false);
    } else out = mergeBlocks(children(a), children(b), list(), isList(b) && "项");
    const node = b.type.create(b.attrs, out.nodes, b.marks);
    const marks = out.marks.map((m) => ({ ...m, from: m.from + 1, to: m.to + 1 }));
    if (a.type !== b.type || look(a) !== look(b)) marks.push({ op: "fmt", from: 0, to: node.nodeSize, block: true });
    return { node, marks };
  };

  // 空白页是一个空段落,不算一段
  const blocks = (doc) => (doc.childCount === 1 && doc.firstChild.isTextblock && !doc.firstChild.content.size ? [] : children(doc));
  const out = mergeBlocks(blocks(from), blocks(to), list(), "段");
  return { doc: to.type.create(to.attrs, out.nodes), marks: out.marks, added, removed, formatted: out.marks.some((m) => m.op === "fmt"), same: false };
}

// ---------- 很长的页面的各个版本(0.5.16):一样的块只排一次 ----------
// 看历史版本要把每个版本排一遍版(Markdown → 编辑器的文档),十几万字的页面一个版本要几百毫秒,20 个版本就是好几秒。
// 各个版本和现在的内容大部分一样:按「空一行以后顶格写的一块」切开,一样的块直接用排好的。
// 分开排和整篇排出来一样(测试里拿编辑器逐个比过,还随机拼了很多页);分开排可能不一样的写法(引用式链接和脚注的定义、
// 能跨过空行的 HTML、单独一行的 <span> 颜色、看不准收没收尾的代码块)整篇一起排
const BLANK = /^[ \t]*$/;
// 空一行再写下一项还是同一个列表,不能从这里切
const LIST_ITEM = /^(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
// 行首的缩进和列表记号。下面两个看的是去掉它以后的
const LEAD = /^[ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)*/;
const FENCE = /^(?:(`{3,})[^`]*|(~{3,})[^]*)$/;
const HTML_BLOCK = /^(?:<(?:script|pre|style|textarea)(?:[\s>]|$)|<!--|<\?|<![A-Za-z]|<!\[CDATA\[|<\/?span(?:\s[^>]*)?>[ \t]*$)/i;
const FENCE_END = /^( *)(`{3,}|~{3,})[ \t]*$/;
// 「[名字]:」这样的定义。名字里可以有 \],也可以跨行(后一行就只有「…]:」)
const DEFINITION = /^(?:[ \t>*+\-\d.)]*\[)?(?:\\[^]|[^[\]\\])*\]:/;

/** 把 Markdown 切成能分开排版的几块(拼起来就是原文);有分开排可能不一样的写法时返回 null */
export function splitBlocks(md) {
  // 后端读文件时换行统一成 \n、去掉开头的 BOM,这两个字符平常不会有
  if (/[\r\uFEFF]/.test(md)) return null;
  const out = [];
  let start = 0;
  let at = 0;
  let blank = true;
  let html = false; // 这几行里有 < 开头的:可能是一段 HTML,到空行才完,里面的 ``` 不是代码块
  let fence = null; // 在代码块里:{ mark 围栏, indent 它前面有几个字 }
  for (const line of md.split("\n")) {
    const here = at;
    at += line.length + 1;
    if (fence) {
      // 不顶格的代码块可能在列表项里,缩进比它少的一行可能已经出了列表项(代码块也就完了);收尾的围栏缩进不一样时
      // 也可能不算收尾。分不清,整篇排
      if (!BLANK.test(line) && /^ */.exec(line)[0].length < fence.indent) return null;
      const end = FENCE_END.exec(line);
      if (end && end[2].startsWith(fence.mark)) {
        if (end[1].length !== fence.indent) return null;
        fence = null;
      }
      blank = false;
      continue;
    }
    if (BLANK.test(line)) {
      blank = true;
      html = false;
      continue;
    }
    const lead = LEAD.exec(line)[0];
    const rest = line.slice(lead.length);
    if (HTML_BLOCK.test(rest) || DEFINITION.test(line)) return null;
    if (blank && here > start && /^[^ \t]/.test(line) && !LIST_ITEM.test(line)) {
      out.push(md.slice(start, here));
      start = here;
    }
    if (rest[0] === "<") html = true;
    const open = FENCE.exec(rest);
    if (open) {
      // 紧跟在一段字后面的「2. 」不是列表项(只有 1. 能接在字后面开始列表),后面的 ``` 也就不是代码块
      if (html || lead.includes("\t") || (!blank && /\d/.test(lead))) return null;
      fence = { mark: open[1] || open[2], indent: lead.length };
    }
    blank = false;
  }
  out.push(md.slice(start));
  return out;
}

/** 给同一页的几个版本用的排版:parse 是编辑器的(Markdown → 文档),一样的块只排一次。打开一次历史版本用一个 */
export function blockParser(parse) {
  const done = new Map();
  return (md) => {
    const parts = splitBlocks(md);
    if (!parts || parts.length < 2) return parse(md);
    let doc = null;
    const nodes = [];
    for (const part of parts) {
      if (/^[ \t\n]*$/.test(part)) continue; // 开头的空行
      doc = done.get(part);
      if (!doc) done.set(part, (doc = parse(part)));
      doc.forEach((node) => nodes.push(node));
    }
    return doc.type.create(doc.attrs, nodes);
  };
}

/** 版本列表里的一小段开头:只要文字,不带 Markdown 的符号 */
export const docPreview = (doc) => doc.textBetween(0, Math.min(doc.content.size, 200), " ").replace(/\[!fold\][+-] ?/g, "").replace(/\s+/g, " ").trim().slice(0, 100) || "(空白页)";

/** 「后来加了 12 字」「后来删了 3 字」「改了格式」几块,颜色和对比里的一样;都没有时是一句话 */
export function diffSummary({ added, removed, formatted, same }) {
  const chip = (cls, text) => {
    const e = document.createElement("span");
    e.className = cls;
    e.textContent = text;
    return e;
  };
  if (same) return [chip("pd-none", "和现在的内容一样")];
  if (!added && !removed && !formatted) return [chip("pd-none", "文字没变,只是图片或空行不一样")];
  return [
    ...(added ? [chip("pd-chip pd-add", `后来加了 ${added} 字`)] : []),
    ...(removed ? [chip("pd-chip pd-del", `后来删了 ${removed} 字`)] : []),
    ...(formatted ? [chip("pd-chip pd-fmt", "改了格式")] : []),
  ];
}
