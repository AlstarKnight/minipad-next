// ---------- 提示、对话框、右键菜单 ----------
import { $ } from "./dom.js";
import { current } from "./state.js";
import { closeBooks, closeBookManager } from "./notebooks.js";
import { focusEditorView } from "./editor.js";
import { closeTabPopups } from "./tabbar.js";
import { closeGroupEditor } from "./groups.js";

export function focusEditor() {
  if (current()) focusEditorView();
}

let toastTimer;
// action:{ label, act } 时提示后面带一个按钮(比如「撤销」),点了就做并收起提示
export function toast(msg, ms = 2600, action = null) {
  const t = $("#toast");
  t.textContent = msg;
  if (action) {
    const b = document.createElement("button");
    b.type = "button";
    b.textContent = action.label;
    b.addEventListener("click", () => {
      t.hidden = true;
      action.act();
    });
    t.append(" ", b);
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}

// ---------- 对话框:确认,或者输入一个名字 ----------
let dialogResolve = null;
let dialogText = false;
let dialogReturnFocus = null;

export function dialogOpen() {
  return !!dialogResolve;
}

function openDialog(message, okLabel, danger, value, keepOverlays = false) {
  // 在编辑颜色库时保留正在打开的颜色面板；其他对话框沿用现有行为。
  if (keepOverlays) {
    // 已经开着一个对话框(比如手机上后台同步要确认时正在输入页面名):先当作取消,免得它一直等不到结果
    closeDialog(false);
    dialogReturnFocus = document.activeElement;
  } else {
    dialogReturnFocus = null;
    // 笔记本列表留着:在列表里改名、删除笔记本以后还回到列表
    closeOverlays(true);
  }
  $("#dialog-msg").textContent = message;
  const ok = $("#dialog-ok");
  ok.textContent = okLabel;
  ok.classList.toggle("danger", danger);
  const input = $("#dialog-input");
  dialogText = value != null;
  input.hidden = !dialogText;
  $("#dialog").hidden = false;
  if (dialogText) {
    input.value = value;
    input.focus();
    input.select();
  } else {
    ok.focus();
  }
  return new Promise((resolve) => (dialogResolve = resolve));
}

// 手机上没有电脑版的那些弹层,对话框直接盖在抽屉、设置上面,关掉后回到原来的地方
const mobile = () => document.documentElement.dataset.mobile === "true";

// 得到 true / false
export function ask(message, okLabel = "确定", danger = false, keepOverlays = false) {
  return openDialog(message, okLabel, danger, null, keepOverlays || mobile());
}

// 单个确认框同时提供“不再询问”选项，取消时不会保存勾选结果。
export async function askWithCheckbox(message, okLabel, checkboxLabel) {
  const pending = openDialog(message, okLabel, true, null);
  const label = document.createElement("label");
  const checkbox = document.createElement("input");
  checkbox.type = "checkbox";
  label.append(checkbox, document.createTextNode(checkboxLabel));
  $("#dialog-msg").after(label);
  try {
    const ok = await pending;
    return { ok, checked: ok && checkbox.checked };
  } finally {
    label.remove();
  }
}

// 得到去掉首尾空白的文字,取消时得到 null
export function askText(message, value = "", okLabel = "确定") {
  return openDialog(message, okLabel, false, value, mobile());
}

export function closeDialog(ok) {
  if (!dialogResolve) return false;
  $("#dialog").hidden = true;
  const resolve = dialogResolve;
  dialogResolve = null;
  resolve(dialogText ? (ok ? $("#dialog-input").value.trim() : null) : ok);
  if (dialogReturnFocus?.isConnected) dialogReturnFocus.focus();
  else focusEditor();
  dialogReturnFocus = null;
  return true;
}

// ---------- 右键菜单 ----------
// items: [{ id, label, act, danger, disabled }]
export function openMenu(items, x, y) {
  const m = $("#ctx");
  m.replaceChildren(
    ...items.map((it) => {
      const b = document.createElement("button");
      b.dataset.act = it.id;
      b.textContent = it.label;
      b.disabled = !!it.disabled;
      if (it.danger) b.className = "danger";
      b.addEventListener("click", () => {
        closeMenu();
        it.act();
      });
      return b;
    })
  );
  m.hidden = false;
  m.style.left = Math.max(4, Math.min(x, window.innerWidth - m.offsetWidth - 4)) + "px";
  m.style.top = Math.max(4, Math.min(y, window.innerHeight - m.offsetHeight - 4)) + "px";
}

export function closeMenu() {
  $("#ctx").hidden = true;
}

// 关掉弹层,返回原来有没有开着的(Esc 先关弹层,没有弹层才隐藏窗口)
export function closeOverlays(keepBooks = false) {
  const overlays = ["#search", "#quick", "#settings", "#import", "#trash", "#history", ...(keepBooks ? [] : ["#book-manager"])];
  let wasOpen = overlays.some((sel) => !$(sel).hidden) || (!keepBooks && !$("#books").hidden);
  if (closeGroupEditor()) wasOpen = true;
  if (closeTabPopups()) wasOpen = true;
  closeDialog(false);
  // 设置里正在录快捷键:不录了(失去焦点时恢复全局热键)
  document.querySelector(".key-keys.recording")?.blur();
  for (const sel of overlays) $(sel).hidden = true;
  if (!keepBooks) {
    closeBooks();
    closeBookManager();
  }
  closeMenu();
  if (wasOpen) focusEditor();
  return wasOpen;
}
