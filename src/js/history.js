// ---------- 历史版本(0.5.14):保存时自动留下的旧内容,可以看,也可以恢复 ----------
// 存在笔记本文件夹的 .history 里(同一页十分钟内最多一份,最多 20 份,不同步也不备份),见 notes.rs 的 keep_history。
// 默认关闭,设置 → 数据 里打开以后标签的右键菜单里才有。每个版本写着后来加了、删了多少字;
// 点一个在下面看它和现在的内容差在哪(也能看全文),样子和编辑器里一样(见 richview.js),再点「恢复」。恢复前现在的内容也先留一份
import { api } from "./api.js";
import { $ } from "./dom.js";
import { state, book } from "./state.js";
import { toast, ask, focusEditor } from "./ui.js";
import { flushAll, saveMeta } from "./save.js";
import { mutate, applyDisk, readNotes } from "./sync.js";
import { goTo } from "./tabs.js";
import { parse } from "./editor.js";
import { pageDiff, diffSummary, docPreview, blockParser } from "./pagediff.js";
import { showRich, closeRich } from "./richview.js";

let page = null; // { book, name }
let parseVersion = parse; // 这次打开用的排版:各版本一样的块只排一次(0.5.16,见 pagediff.js 的 blockParser)
let now = null; // 这一页现在的内容(编辑器的文档)
let looking = null; // 正在看的版本:{ text: 全文, diff: 和现在的差别 },都是 showRich 要的样子
let items = [];
let mode = "diff"; // 怎么看一个版本:diff 和现在比 / text 全文;这次运行里记着
let busy = false;

function when(secs) {
  const d = new Date(secs * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const year = d.getFullYear() === new Date().getFullYear() ? "" : `${d.getFullYear()}年`;
  return `${year}${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export async function openHistory(n) {
  await flushAll();
  page = { book: book().name, name: n.name };
  parseVersion = blockParser(parse);
  now = parseVersion(n.disk);
  $("#history-title").textContent = `「${n.name}」的历史版本`;
  $("#history-look").hidden = true;
  showError("");
  try {
    items = await api.invoke("page_history", page);
  } catch (e) {
    items = [];
    showError(String(e));
  }
  render();
  $("#history").hidden = false;
  ($("#history-list button") || $("#history-close")).focus();
  if (items.length) await look(items[0]);
  await countChanges();
}

const versionDoc = async (h) => parseVersion(await api.invoke("read_history", { ...page, stamp: h.stamp }));
const rowOf = (h) => $("#history-list").children[items.indexOf(h)];

// 每一行写上后来加了、删了多少字:各版本的开头常常一样,光看开头分不出改了什么。开头那段也换成不带 Markdown 符号的文字。一个个读,窗口关了或换了页就停
async function countChanges() {
  const mine = page;
  for (const h of items) {
    const old = await versionDoc(h).catch(() => null);
    if (page !== mine || $("#history").hidden) return;
    if (!old) continue;
    rowOf(h).querySelector(".ti-preview").textContent = docPreview(old);
    rowOf(h).querySelector(".pd-sum").replaceChildren(...diffSummary(pageDiff(old, now)));
  }
}

// 关掉历史版本窗口,返回原来开着没有
export function closeHistory() {
  if ($("#history").hidden) return false;
  if (busy) return true;
  $("#history").hidden = true;
  closeRich();
  focusEditor();
  return true;
}

function render() {
  const list = $("#history-list");
  list.dataset.empty = "这一页还没有留下历史版本,改过保存以后就有了";
  list.replaceChildren(
    ...items.map((h) => {
      const row = document.createElement("div");
      row.className = "trash-item";
      row.setAttribute("role", "listitem");
      const body = document.createElement("button");
      body.className = "hi-body";
      body.title = "看看这个版本和现在的内容差在哪";
      const name = document.createElement("div");
      name.className = "ti-name";
      const sum = document.createElement("span");
      sum.className = "pd-sum";
      name.append(when(h.saved), sum);
      const preview = document.createElement("div");
      preview.className = "ti-preview";
      preview.textContent = h.preview || "(空白页)";
      body.append(name, preview);
      body.addEventListener("click", () => look(h));
      const restore = document.createElement("button");
      restore.className = "small";
      restore.dataset.act = "restore";
      restore.textContent = "恢复";
      restore.addEventListener("click", () => restoreVersion(h));
      row.append(body, restore);
      return row;
    }),
  );
}

async function look(h) {
  const row = rowOf(h);
  for (const r of $("#history-list").children) r.classList.toggle("active", r === row);
  try {
    const doc = await versionDoc(h);
    if (!row.isConnected || !row.classList.contains("active")) return; // 读的时候又点了别的版本,或者换了页
    looking = { text: { doc }, diff: pageDiff(doc, now) };
    $("#history-sum").replaceChildren(...diffSummary(looking.diff));
    $("#history-look").hidden = false;
    showMode();
  } catch (e) {
    showError(String(e));
  }
}

function showMode() {
  for (const b of $("#history-look").querySelectorAll("[data-mode]")) b.setAttribute("aria-pressed", String(b.dataset.mode === mode));
  $("#history-sum").hidden = mode !== "diff";
  showRich($("#history-view"), looking[mode], page.book);
}

async function restoreVersion(h) {
  const { book: bookName, name } = page;
  if (!(await ask(`把「${name}」恢复成 ${when(h.saved)} 的样子?\n现在的内容会先留一份,还能再换回来。`, "恢复", false, true))) return;
  busy = true;
  showError("");
  for (const b of $("#history").querySelectorAll("button")) b.disabled = true;
  try {
    await flushAll();
    await saveMeta();
    await mutate(async () => {
      try {
        await api.invoke("restore_history", { book: bookName, name, stamp: h.stamp });
      } finally {
        // 恢复出来的内容可能和这一页以前读到的一模一样(记下的 stamp 也就对得上),清掉 stamp 让这一页一定重读
        const n = state.books.find((x) => x.name === bookName)?.notes.find((x) => x.name === name);
        if (n) n.stamp = "";
        await applyDisk(await readNotes());
      }
    });
  } catch (e) {
    showError(String(e));
    return;
  } finally {
    busy = false;
    for (const b of $("#history").querySelectorAll("button")) b.disabled = false;
  }
  closeHistory();
  toast(`已恢复到 ${when(h.saved)} 的版本`);
  const b = state.books.find((x) => x.name === bookName);
  const n = b?.notes.find((x) => x.name === name);
  if (n) goTo(b, n);
}

function showError(msg) {
  const el = $("#history-error");
  el.textContent = msg;
  el.hidden = !msg;
}

export function bindHistory() {
  $("#history-close").addEventListener("click", closeHistory);
  for (const b of $("#history-look").querySelectorAll("[data-mode]")) {
    b.addEventListener("click", () => { mode = b.dataset.mode; showMode(); });
  }
}
