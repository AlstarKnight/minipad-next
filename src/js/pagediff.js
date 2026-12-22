// ---------- 历史版本的对比(0.5.14):一个旧版本和现在的页面,后来加了什么、删了什么 ----------
// 电脑和手机共用。先按行比,改过的行再按字比(英文、数字按整个词),画成一列:加的绿色,删的红色带删除线

// 差太多时不再细找,当成整段换掉(两篇完全不同的长页面也不会卡住)
const MAX_EDITS = 1500;
// 两行有一半以上的字一样,才算同一行改过的,画在一起;往后最多找这么多行
const SAME_LINE = 0.5;
const LOOK_AHEAD = 20;
// 没变的地方只留改动前后各几行,中间折起来
const CONTEXT = 2;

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

const words = (line) => line.match(/[A-Za-z0-9_]+|\s+|[^]/gu) || [];

/** 两行像不像:一样的字占多少(0~1),不看先后 */
function likeness(a, b) {
  if (!a.trim() || !b.trim()) return 0;
  const count = new Map();
  for (const w of words(a)) count.set(w, (count.get(w) || 0) + w.length);
  let same = 0;
  for (const w of words(b)) {
    const left = count.get(w) || 0;
    if (left > 0) { same += w.length; count.set(w, left - w.length); }
  }
  return (2 * same) / (a.length + b.length);
}

/** 同一行改了哪几个字。夹在两处改动中间、只有一两个字没变的,并进改动里,免得东一块西一块 */
function lineParts(from, to) {
  const parts = diffItems(words(from), words(to)).map(({ op, items }) => ({ op, text: items.join("") }));
  const out = [];
  let del = "";
  let add = "";
  const flush = () => {
    if (del) out.push({ op: "del", text: del });
    if (add) out.push({ op: "add", text: add });
    del = add = "";
  };
  parts.forEach((p, i) => {
    if (p.op === "del") del += p.text;
    else if (p.op === "add") add += p.text;
    else if (i > 0 && i < parts.length - 1 && [...p.text].length < 3) { del += p.text; add += p.text; }
    else { flush(); out.push(p); }
  });
  flush();
  return out;
}

const letters = (text) => [...text.replace(/\s/g, "")].length;

/**
 * 旧版本 `from` 和现在的内容 `to` 的差别。
 * rows 一行一项:{ op: "same" | "del" | "add" | "mod", parts: [{ op, text }] };added、removed 是后来加了、删了多少字(空格换行不算)
 */
export function pageDiff(from, to) {
  const rows = [];
  const row = (op, text) => rows.push({ op, parts: [{ op, text }] });
  const lines = (text) => (text ? text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n") : []);
  const chunks = diffItems(lines(from), lines(to));
  for (let i = 0; i < chunks.length;) {
    if (chunks[i].op === "same") {
      for (const text of chunks[i++].items) row("same", text);
      continue;
    }
    // 挨着的一段里删掉的和加上的行:像的两行配成「改过的一行」,配不上的各画各的
    const dels = [];
    const adds = [];
    for (; i < chunks.length && chunks[i].op !== "same"; i++) (chunks[i].op === "del" ? dels : adds).push(...chunks[i].items);
    let next = 0;
    for (const old of dels) {
      let hit = -1;
      for (let j = next; j < Math.min(adds.length, next + LOOK_AHEAD); j++) {
        if (likeness(old, adds[j]) >= SAME_LINE) { hit = j; break; }
      }
      if (hit < 0) { row("del", old); continue; }
      while (next < hit) row("add", adds[next++]);
      rows.push({ op: "mod", parts: lineParts(old, adds[next++]) });
    }
    while (next < adds.length) row("add", adds[next++]);
  }
  let added = 0;
  let removed = 0;
  for (const { parts } of rows) {
    for (const p of parts) {
      if (p.op === "add") added += letters(p.text);
      else if (p.op === "del") removed += letters(p.text);
    }
  }
  return { rows, added, removed, same: rows.every((r) => r.op === "same") };
}

const make = (tag, className, text = "") => {
  const e = document.createElement(tag);
  e.className = className;
  e.textContent = text;
  return e;
};

/** 「后来加了 12 字」「后来删了 3 字」两块,颜色和对比里的一样;没有差别时是一句话 */
export function diffSummary({ added, removed, same }) {
  if (same) return [make("span", "pd-none", "和现在的内容一样")];
  if (!added && !removed) return [make("span", "pd-none", "只有空格或空行不一样")];
  return [
    ...(added ? [make("span", "pd-chip pd-add", `后来加了 ${added} 字`)] : []),
    ...(removed ? [make("span", "pd-chip pd-del", `后来删了 ${removed} 字`)] : []),
  ];
}

/** 把差别画进 box:没变的长段折成一行「⋯ 12 行没有变」,点一下展开 */
export function renderDiff(box, { rows, same }) {
  const draw = ({ op, parts }) => {
    const line = make("div", `pd-row pd-row-${op}`);
    for (const p of parts) {
      if (op === "mod" && p.op !== "same") line.append(make(p.op === "add" ? "ins" : "del", `pd-${p.op}`, p.text));
      else line.append(p.text);
    }
    return line;
  };
  const out = [];
  for (let i = 0; i < rows.length;) {
    let end = i;
    while (end < rows.length && rows[end].op === "same") end++;
    if (end === i) { out.push(draw(rows[i++])); continue; }
    const from = i === 0 ? i : i + CONTEXT;
    const to = end === rows.length ? end : end - CONTEXT;
    const hidden = rows.slice(from, to);
    // 藏起来的太少就不折了;整页都没变时直接看全文
    if (same || hidden.length <= CONTEXT) out.push(...rows.slice(i, end).map(draw));
    else {
      const more = make("button", "pd-more", `⋯ ${hidden.filter((r) => r.parts[0].text.trim()).length} 行没有变 ⋯`);
      more.type = "button";
      more.title = "展开";
      more.addEventListener("click", () => more.replaceWith(...hidden.map(draw)));
      out.push(...rows.slice(i, from).map(draw), more, ...rows.slice(to, end).map(draw));
    }
    i = end;
  }
  box.replaceChildren(...out);
  box.scrollTop = 0;
}
