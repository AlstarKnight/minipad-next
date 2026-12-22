// ---------- 历史版本(0.5.14):保存时自动留下的旧内容,可以看,也可以恢复 ----------
// 存在笔记本文件夹的 .history 里(同一页十分钟内最多一份,最多 20 份,不同步也不备份),见 notes.rs 的 keep_history。
// 从标签的右键菜单打开;点一个版本先在下面看内容,再点「恢复」。恢复前现在的内容也先留一份
import { api } from "./api.js";
import { $ } from "./dom.js";
import { state, book } from "./state.js";
import { toast, ask, focusEditor } from "./ui.js";
import { flushAll, saveMeta } from "./save.js";
import { mutate, applyDisk, readNotes } from "./sync.js";
import { goTo } from "./tabs.js";

let page = null; // { book, name }
let items = [];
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
  $("#history-title").textContent = `「${n.name}」的历史版本`;
  showPreview("");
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
}

// 关掉历史版本窗口,返回原来开着没有
export function closeHistory() {
  if ($("#history").hidden) return false;
  if (busy) return true;
  $("#history").hidden = true;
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
      body.title = "看看这个版本的内容";
      const name = document.createElement("div");
      name.className = "ti-name";
      name.textContent = when(h.saved);
      const preview = document.createElement("div");
      preview.className = "ti-preview";
      preview.textContent = h.preview || "(空白页)";
      body.append(name, preview);
      body.addEventListener("click", () => look(h, row));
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

async function look(h, row) {
  for (const r of $("#history-list").children) r.classList.toggle("active", r === row);
  try {
    showPreview(await api.invoke("read_history", { ...page, stamp: h.stamp }) || "(空白页)");
  } catch (e) {
    showError(String(e));
  }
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

function showPreview(text) {
  const el = $("#history-preview");
  el.textContent = text;
  el.hidden = !text;
}

function showError(msg) {
  const el = $("#history-error");
  el.textContent = msg;
  el.hidden = !msg;
}

export function bindHistory() {
  $("#history-close").addEventListener("click", closeHistory);
}
