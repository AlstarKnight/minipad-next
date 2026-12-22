import { test } from "node:test";
import assert from "node:assert/strict";
import { pageDiff } from "../src/js/pagediff.js";

// 一行写成一串:没变的原样,删的 [-…-],加的 {+…+}
const show = (from, to) => pageDiff(from, to).rows.map(({ parts }) => parts.map((p) => (p.op === "del" ? `[-${p.text}-]` : p.op === "add" ? `{+${p.text}+}` : p.text)).join(""));
// 去掉加的得到旧的,去掉删的得到新的
const side = (rows, drop) => rows.filter((r) => r.op !== drop).map((r) => r.parts.filter((p) => p.op !== drop).map((p) => p.text).join("")).join("\n");

test("a changed line shows only the characters that changed, words and numbers as a whole", () => {
  assert.deepEqual(show("标题\n\n今天下午开会", "标题\n\n今天上午开会"), ["标题", "", "今天[-下-]{+上+}午开会"]);
  assert.deepEqual(show("version 0.5.13 is out", "version 0.5.14 is out"), ["version 0.5.[-13-]{+14+} is out"]);
  // 夹在两处改动中间的一两个字并进去
  assert.deepEqual(show("甲乙丙丁戊己庚辛", "甲1丙2戊己庚辛"), ["甲[-乙丙丁-]{+1丙2+}戊己庚辛"]);
});

test("added and removed lines stay whole; different lines are not squeezed into one", () => {
  assert.deepEqual(show("一\n二\n三", "一\n三\n四"), ["一", "[-二-]", "三", "{+四+}"]);
  assert.deepEqual(show("买牛奶", "明天去图书馆还书"), ["[-买牛奶-]", "{+明天去图书馆还书+}"]);
  // 前面插进一行,后面那行改了一个字:配对的是像的两行
  assert.deepEqual(show("周一交报告给老师", "先写提纲\n周二交报告给老师"), ["{+先写提纲+}", "周[-一-]{+二+}交报告给老师"]);
});

test("counts leave out spaces and line breaks; equal pages and blank-only changes are told apart", () => {
  const d = pageDiff("一 二\n三", "一 二\n四 五\n三");
  assert.deepEqual([d.added, d.removed, d.same], [2, 0, false]);
  assert.equal(pageDiff("一\r\n二\n", "一\n二").same, true);
  const blank = pageDiff("一\n二", "一\n\n二");
  assert.deepEqual([blank.added, blank.removed, blank.same], [0, 0, false]);
  assert.deepEqual(show("", "新的"), ["{+新的+}"]);
  assert.deepEqual(show("旧的", ""), ["[-旧的-]"]);
});

test("both sides can always be put back together from the diff", () => {
  let seed = 7;
  const random = (n) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  const text = () => Array.from({ length: random(12) }, () => Array.from({ length: random(9) }, () => "甲乙丙丁 ab1"[random(9)]).join("")).join("\n").replace(/\n+$/, "");
  for (let i = 0; i < 2000; i++) {
    const [from, to] = [text(), text()];
    const { rows } = pageDiff(from, to);
    assert.equal(side(rows, "add"), from, JSON.stringify([from, to]));
    assert.equal(side(rows, "del"), to, JSON.stringify([from, to]));
  }
});

test("two long pages with nothing in common still compare quickly", () => {
  const page = (word, n) => Array.from({ length: n }, (_, i) => `${word}第 ${i} 行 ${"内容".repeat(20)}${word}${i}`).join("\n");
  const started = Date.now();
  const d = pageDiff(page("旧", 4000), page("新", 4000));
  assert.ok(d.added > 0 && d.removed > 0);
  assert.ok(pageDiff("甲乙丙丁".repeat(5000), "子丑寅卯".repeat(5000)).removed > 0);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});
