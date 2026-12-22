import { test } from "node:test";
import assert from "node:assert/strict";
import { Schema } from "prosemirror-model";
import { pageDiff, docPreview, splitBlocks } from "../src/js/pagediff.js";

// 和编辑器里名字一样的几种块,够比较用
const block = { group: "block" };
const { nodes: N, marks: M, text: T } = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { ...block, content: "inline*" },
    heading: { ...block, content: "inline*", attrs: { level: { default: 1 }, id: { default: "" } } },
    code_block: { ...block, content: "text*", code: true, marks: "", attrs: { language: { default: "" } } },
    blockquote: { ...block, content: "block+" },
    bullet_list: { ...block, content: "list_item+" },
    ordered_list: { ...block, content: "list_item+", attrs: { order: { default: 1 } } },
    list_item: { content: "paragraph block*", attrs: { label: { default: "•" }, checked: { default: null } } },
    table: { ...block, content: "table_header_row table_row+" },
    table_header_row: { content: "table_cell*" },
    table_row: { content: "table_cell*" },
    table_cell: { content: "paragraph+" },
    image: { group: "inline", inline: true, attrs: { src: {} } },
    hardbreak: { group: "inline", inline: true },
    text: { group: "inline" },
  },
  marks: { strong: {} },
});
const schema = N.doc.schema;
const t = (s, ...marks) => schema.text(s, marks.map((m) => M[m].create()));
// 一段:字符串里的换行是编辑器里的换行
const inline = (s) => (typeof s === "string" ? s.split("\n").flatMap((l, i) => [...(i ? [N.hardbreak.create()] : []), ...(l ? [t(l)] : [])]) : s);
const p = (...parts) => N.paragraph.create(null, parts.flatMap(inline));
const h = (level, s) => N.heading.create({ level }, inline(s));
const li = (s, attrs) => N.list_item.create(attrs, [p(s)]);
const ul = (...items) => N.bullet_list.create(null, items.map((i) => (typeof i === "string" ? li(i) : i)));
const row = (type, cells) => N[type].create(null, cells.map((c) => N.table_cell.create(null, [p(c)])));
const table = (head, ...rows) => N.table.create(null, [row("table_header_row", head), ...rows.map((r) => row("table_row", r))]);
const doc = (...blocks) => N.doc.create(null, blocks.map((b) => (typeof b === "string" ? p(b) : b)));
const image = (src) => N.image.create({ src });

// 合在一起的文档写成一行行:没变的原样,删的 [-…-],加的 {+…+},只改了格式的 (~…~),折起来的 ⋯N。整块的记在这一行外面
const SIGN = { del: ["[-", "-]"], add: ["{+", "+}"], fmt: ["(~", "~)"] };
function show(from, to) {
  const { doc: merged, marks } = pageDiff(from, to);
  const at = (pos, end, isBlock) => marks.find((m) => SIGN[m.op] && !!m.block === isBlock && m.from <= pos && m.to >= end)?.op;
  const wrap = (op, s) => (op ? SIGN[op][0] + s + SIGN[op][1] : s);
  const out = [];
  merged.descendants((node, pos) => {
    const more = marks.find((m) => m.op === "more" && m.from === pos);
    if (more) out.push(`⋯${more.run.count}${more.run.unit}`);
    if (marks.some((m) => m.op === "hide" && m.from <= pos && m.to >= pos + node.nodeSize)) return false;
    if (!node.isTextblock) return true;
    let line = "";
    let last = null;
    let run = "";
    const flush = () => { if (run) line += wrap(last, run); run = ""; };
    node.forEach((child, offset) => {
      const s = child.isText ? child.text : child.type.name === "image" ? "图" : "↵";
      for (let i = 0; i < s.length; i++) {
        const start = pos + 1 + offset + i;
        const op = at(start, start + 1, false) ?? null;
        if (op !== last) { flush(); last = op; }
        run += s[i];
      }
    });
    flush();
    out.push(wrap(at(pos, pos + node.nodeSize, true), line));
    return false;
  });
  return out;
}

test("a changed paragraph shows only the characters that changed, words and numbers as a whole", () => {
  assert.deepEqual(show(doc(h(1, "标题"), "今天下午开会"), doc(h(1, "标题"), "今天上午开会")), ["标题", "今天[-下-]{+上+}午开会"]);
  assert.deepEqual(show(doc("version 0.5.13 is out"), doc("version 0.5.14 is out")), ["version 0.5.[-13-]{+14+} is out"]);
  // 夹在两处改动中间的一两个字并进去
  assert.deepEqual(show(doc("甲乙丙丁戊己庚辛"), doc("甲1丙2戊己庚辛")), ["甲[-乙丙丁-]{+1丙2+}戊己庚辛"]);
});

test("added and removed blocks stay whole; different paragraphs are not squeezed into one", () => {
  assert.deepEqual(show(doc("一", "二", "三"), doc("一", "三", "四")), ["一", "[-二-]", "三", "{+四+}"]);
  assert.deepEqual(show(doc("买牛奶"), doc("明天去图书馆还书")), ["[-买牛奶-]", "{+明天去图书馆还书+}"]);
  // 前面插进一段,后面那段改了一个字:配对的是像的两段
  assert.deepEqual(show(doc("周一交报告给老师"), doc("先写提纲", "周二交报告给老师")), ["{+先写提纲+}", "周[-一-]{+二+}交报告给老师"]);
  // 段落里的换行:一行一行比
  assert.deepEqual(show(doc("第一行在这里\n第二行在这里"), doc("第一行在这里\n中间插进来\n第二行就在这里")), ["第一行在这里↵{+中间插进来+}↵第二行{+就+}在这里"]);
});

test("lists, tables and quotes are compared item by item, row by row; the rest of them is left alone", () => {
  assert.deepEqual(show(doc(ul("确认预算", "联系供应商", "整理合同")), doc(ul("确认预算", "整理好合同", "写会议纪要"))), ["确认预算", "[-联系供应商-]", "整理{+好+}合同", "{+写会议纪要+}"]);
  assert.deepEqual(show(doc(table(["人", "时间"], ["小李", "周二"], ["小王", "周三"])), doc(table(["人", "时间"], ["小李", "周四"], ["老赵", "月底"]))),
    ["人", "时间", "小李", "周[-二-]{+四+}", "[-小王-]", "[-周三-]", "{+老赵+}", "{+月底+}"]);
  // 列数变了就整张换
  assert.deepEqual(show(doc(table(["人"], ["小李"])), doc(table(["人", "事"], ["小李", "拍照"]))), ["[-人-]", "[-小李-]", "{+人+}", "{+事+}", "{+小李+}", "{+拍照+}"]);
  assert.deepEqual(show(doc(N.blockquote.create(null, [p("引用的话"), p("第二段")])), doc(N.blockquote.create(null, [p("引用的话"), p("第二段话")]))), ["引用的话", "第二段{+话+}"]);
  assert.deepEqual(show(doc(N.code_block.create(null, t("a = 1\nb = 2"))), doc(N.code_block.create(null, t("a = 1\nc()\nb = 3")))), ["a = 1\n{+c()+}\nb = [-2-]{+3+}"]);
});

test("changes in formatting alone are marked as that, not as removed and added text", () => {
  assert.deepEqual(show(doc("月底前定下来"), doc(p([t("月底前", "strong"), t("定下来")]))), ["(~月底前~)定下来"]);
  assert.deepEqual(show(doc("小结"), doc(h(2, "小结"))), ["(~小结~)"]);
  assert.deepEqual(show(doc(ul(li("买牛奶", { checked: false }), "买面包")), doc(ul(li("买牛奶", { checked: true }), "买面包"))), ["(~买牛奶~)", "买面包"]);
  const d = pageDiff(doc("月底前定下来"), doc(p([t("月底前", "strong"), t("定下来")])));
  assert.deepEqual([d.added, d.removed, d.formatted, d.same], [0, 0, true, false]);
  // 编号、标题的 id 在编辑器里看不出来,不算改动
  assert.equal(pageDiff(doc(ul(li("一", { label: "1." }))), doc(ul(li("一", { label: "2." })))).same, true);
});

test("unchanged blocks fold up except the ones next to a change, also inside a long list", () => {
  const same = Array.from({ length: 9 }, (_, i) => `第 ${i + 1} 段没有变`);
  assert.deepEqual(show(doc("今天下午开会", ...same), doc("今天上午开会", ...same)), ["今天[-下-]{+上+}午开会", "第 1 段没有变", "⋯8段"]);
  assert.deepEqual(show(doc(ul(...same)), doc(ul(...same, "新的一项"))), ["⋯8项", "第 9 段没有变", "{+新的一项+}"]);
  // 只藏一块就不折了
  assert.deepEqual(show(doc("甲", "乙", "旧的"), doc("甲", "乙", "崭新")), ["甲", "乙", "[-旧的-]", "{+崭新+}"]);
});

test("fold blocks: a changed title is shown in its own mark; only opening or closing one is no change", () => {
  const fold = (sign, title, ...rest) => N.blockquote.create(null, [p(`[!fold]${sign} ${title}`), ...rest.map((s) => p(s))]);
  const d = pageDiff(doc(fold("-", "备注", "里面的字")), doc(fold("+", "备注和提醒", "里面的字")));
  assert.deepEqual(d.marks.map(({ op, from, parts }) => ({ op, from, parts })), [{ op: "title", from: 1, parts: [["same", "备"], ["same", "注"], ["add", "和提醒"]] }]);
  assert.deepEqual([d.added, d.removed], [3, 0]);
  assert.equal(pageDiff(doc(fold("-", "备注", "字")), doc(fold("+", "备注", "字"))).same, true);
  assert.equal(docPreview(doc(fold("-", "备注", "里面的字"), "后面")), "备注 里面的字 后面");
  assert.equal(docPreview(doc("")), "(空白页)");
});

test("counts leave out spaces; pictures and blank paragraphs change the page but not the count", () => {
  const d = pageDiff(doc("一 二", "三"), doc("一 二", "四 五", "三"));
  assert.deepEqual([d.added, d.removed, d.same], [2, 0, false]);
  assert.equal(pageDiff(doc("一", "二"), doc("一", "二")).same, true);
  const blank = pageDiff(doc("一", "二"), doc("一", "", "二"));
  assert.deepEqual([blank.added, blank.removed, blank.formatted, blank.same], [0, 0, false, false]);
  assert.deepEqual(show(doc(p("看图", [image("a.png")])), doc(p("看图", [image("b.png")]))), ["看图[-图-]{+图+}"]);
  // 空白页
  assert.deepEqual(show(doc(""), doc("新的")), ["{+新的+}"]);
  assert.deepEqual(show(doc("旧的"), doc("")), ["[-旧的-]"]);
});

test("both sides can always be put back together from the diff", () => {
  let seed = 7;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const words = () => Array.from({ length: random(9) }, () => "甲乙丙丁 ab1\n"[random(10)]).join("");
  const make = () => [() => p(words()), () => p(words()), () => h(1 + random(2), words().replace(/\n/g, "")), () => ul(...Array.from({ length: 1 + random(4) }, words)), () => N.code_block.create(null, words() ? [t("x\n" + (words() || "y"))] : []),
    () => N.blockquote.create(null, [p(words()), ul(words())]), () => table([words(), "b"], [words(), words()], [words(), words()])][random(7)]();
  // 去掉加的得到旧的,去掉删的得到新的(换行不算:删掉的那一行后面还留着一个换行)
  const side = ({ doc: merged, marks }, drop) => {
    let out = "";
    merged.descendants((node, pos) => {
      if (node.isText) for (let i = 0; i < node.text.length; i++) if (!marks.some((m) => m.op === drop && m.from <= pos + i && m.to > pos + i)) out += node.text[i];
    });
    return out.replace(/\n/g, "");
  };
  for (let i = 0; i < 2000; i++) {
    const from = doc(...Array.from({ length: 1 + random(5) }, make));
    const to = random(3) ? doc(...Array.from({ length: from.childCount }, (_, k) => (random(2) ? from.child(k) : make()))) : doc(...Array.from({ length: 1 + random(5) }, make));
    const d = pageDiff(from, to);
    d.doc.check();
    assert.equal(side(d, "add"), from.textContent.replace(/\n/g, ""), `${from} → ${to}`);
    assert.equal(side(d, "del"), to.textContent.replace(/\n/g, ""), `${from} → ${to}`);
  }
});

test("two long pages with nothing in common still compare quickly", () => {
  const page = (word, n) => doc(...Array.from({ length: n }, (_, i) => `${word}第 ${i} 行 ${"内容".repeat(20)}${word}${i}`));
  const started = Date.now();
  const d = pageDiff(page("旧", 4000), page("新", 4000));
  assert.ok(d.added > 0 && d.removed > 0);
  assert.ok(pageDiff(doc("甲乙丙丁".repeat(5000)), doc("子丑寅卯".repeat(5000))).removed > 0);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});

test("a long page is cut into blocks that can be typeset on their own; whatever could come out different keeps the page whole", () => {
  const md = "# 标题\n\n第一段\n第一段第二行\n\n- 一\n\n- 二\n\n```bash\n# 注释\n\n# 还是代码\n```\n\n> 引用\n\n| a |\n| - |\n| 1 |\n";
  const parts = splitBlocks(md);
  assert.equal(parts.join(""), md);
  // 空一行以后顶格写的一块是一段;列表项不从这里切(空一行再写一项可能还是上面那个列表),代码块里的「# 注释」也不算
  assert.deepEqual(parts.map((part) => part.split("\n")[0]), ["# 标题", "第一段", "```bash", "> 引用", "| a |"]);
  // 没关上的代码块后面都是代码
  assert.deepEqual(splitBlocks("a\n\n```\n# 里面\n\n# 还在里面"), ["a\n\n", "```\n# 里面\n\n# 还在里面"]);
  // 列表项里收好的代码块照常切;行首是颜色的字也照常切
  assert.equal(splitBlocks("- 一步\n  ```\n  代码\n\n  # 注释\n  ```\n\n下一段").length, 2);
  assert.equal(splitBlocks('<span style="color: red">红</span>字\n\n下一段').length, 2);
  // 页面链接后面跟冒号、句子中间的 [0]: 不是定义,照常切
  assert.equal(splitBlocks("[[页面]]: 说明\n\nx[0]: 值\n\n下一段").length, 3);
  // 分开排可能不一样的,整篇一起排
  for (const whole of [
    "[文字][x]\n\n# 标题\n\n[x]: https://example.com",
    "正文[^1]\n\n[^1]: 脚注",
    "a\n\n<!-- 注释\n\n# 标题\n-->\n\nb",
    "a\n\n<pre>\n\n# 标题\n</pre>",
    '<span style="color: red">\n\n一段\n\n</span>',
    "- 一步\n  ```\n  代码\n\n# 标题\n  ```",
    // 顶格的 ``` 出了列表项,是新开的代码块,不是收尾
    "- 一步\n  ```\n  代码\n```\n\n# 还在代码里",
    "- ```\n  没收尾\n\n> 引用",
    "- <!-- 注释\n\n> 引用",
    // 接在一段字后面的「2. 」不是列表项,最后那个 ``` 才是代码块的开头
    "一段字\n2. ```\n   一段字\n   ```\n\n# 在代码里",
    // HTML 里的 ``` 不是代码块,空行以后的才是
    "<div>\n```\n\n# 标题\n```\n\n# 在代码里",
    "[名\\]字]: https://example.com\n\n下一段",
    "[名\n字]: https://example.com\n\n下一段",
    "一\r\n\r\n二",
  ]) assert.equal(splitBlocks(whole), null, whole);
});
