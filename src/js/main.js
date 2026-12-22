// Minipad Next 前端入口:启动、全局快捷键、按钮
import { api, isMock, isMiniWindow } from "./api.js";
import { $ } from "./dom.js";
import { state, book, current, bookLabel } from "./state.js";
import { toast, dialogOpen, closeDialog, closeMenu, closeOverlays, focusEditor, ask, askText, askWithCheckbox, openMenu } from "./ui.js";
import { markDirty, flushAll, saveMeta, pendingNoteCount, resetActivity } from "./save.js";
import { reload, syncFromDisk, addConflictCopy, showPendingNotice } from "./sync.js";
import { rememberView } from "./page.js";
import { switchTo, newNote, deleteNote, goTo } from "./tabs.js";
import { bindTabBar } from "./tabbar.js";
import { bindGroups } from "./groups.js";
import { toggleBooks, closeBooks, bindBooks, switchBook, createBook, openBooks } from "./notebooks.js";
import { openSearch, bindSearch } from "./search.js";
import { openFind, closeFind, findAgain, bindFind } from "./findbar.js";
import { bindImport, closeImport } from "./importer.js";
import { bindTrash, closeTrash } from "./trash.js";
import { bindHistory, closeHistory } from "./history.js";
import { bindQuick } from "./quickswitch.js";
import { openSettings, saveSettings, applySettings, applyEdgeAppearance, bindSettings, skippedText } from "./settings.js";
import { bindOutline } from "./outline.js";
import { bindBacklinks } from "./backlinkpanel.js";
import { upgradeColorLibrary, refreshSharedColors } from "./sharedcolors.js";
import { createEditor, editorDebug, insertText, toggleTask, markLocalPathMissing } from "./editor.js";
import { setLinkPrompt, setTaskCommand } from "./toolbar.js";
import { setSlashHost } from "./slashmenu.js";
import { pickFiles } from "./images.js";
import { formatDate } from "./datetime.js";
import { initMini, bindMiniMain, closeMini, capturing } from "./mini.js";
import { bindUpdate } from "./update.js";
import { bindSidebar } from "./sidebar.js";
import { bindWebdav, resetWebdavTimers, webdavRun } from "./webdav.js";
import { bindPageLinks } from "./pagelinkapp.js";
import { setExpandHost } from "./expand.js";
import { bindTemplates, openTemplateMenuAtButton } from "./templates.js";
import { bindCapture } from "./capture.js";
import { commandOf } from "./shortcuts.js";
import { bindFullscreen, inFullscreen, setFullscreen } from "./fullscreen.js";

// ---------- 启动 ----------
async function init() {
  setLinkPrompt(() => askText("链接地址", "https://"));
  setTaskCommand(toggleTask);
  // 「/」菜单的图片、附件:设置里关了粘贴图片、拖进文件存附件的,菜单里也不列
  setSlashHost({
    can: (kind) => (kind === "image" ? state.settings?.image_paste : state.settings?.attachment_drop) !== false,
    pick: (kind, view) => pickFiles(view, kind),
  });
  await createEditor({
    // 编辑区里没选中文字时按 Ctrl+B:设成 Ctrl+B 的命令(默认是笔记本列表);没有就照常(接着打的字是粗体)
    // 收起的标题记在哪个名字下(见 headingfold.js):笔记本和页面名
    pageKey: (n) => {
      const book = state.books.find((b) => b.notes.includes(n));
      return book ? JSON.stringify([book.name, n.name]) : null;
    },
    onChange: markDirty, openLink, emptyBold: (e) => {
      const cmd = commandOf(e, state.settings);
      if (cmd) runCommand(cmd, e);
      return !!cmd;
    },
    openLocalPath: (path) => void openLocalPath(path),
    localPathMenu: (path, x, y) => openMenu([
      { id: "open", label: "打开", act: () => void openLocalPath(path) },
      { id: "reveal", label: "在文件夹中显示", act: () => void showLocalPath(path) },
      { id: "copy", label: "复制路径", act: () => navigator.clipboard.writeText(path).catch((e) => toast(String(e))) },
    ], x, y),
    // 附件链接(0.5.6)右键:和本地路径同一个菜单,先换成这台电脑上的完整路径
    linkMenu: (href, x, y) => {
      if (!attachmentLink(href)) return false;
      const withPath = (act) => () => void attachmentPath(href).then((path) => path && act(path));
      openMenu([
        { id: "open", label: "打开", act: withPath(openLocalPath) },
        { id: "reveal", label: "在文件夹中显示", act: withPath(showLocalPath) },
        { id: "copy", label: "复制路径", act: withPath((path) => navigator.clipboard.writeText(path).catch((e) => toast(String(e)))) },
      ], x, y);
      return true;
    },
  });
  bindUi();
  bindPageLinks();
  setExpandHost({ notify: (msg) => toast(msg, 3000), context: () => ({ title: current()?.name || "", book: book() ? bookLabel(book()) : "" }) });
  // 只检查当前可见的路径；节点重建时重新检查，失败时保留普通样式。
  const observedPaths = new WeakMap();
  const pathChecks = new Map();
  // 只看这次新放进页面的节点和换了路径的节点(换页时编辑器会直接改旧节点上的路径),
  // 不每次都把整页的路径找一遍(长页面上每打一个字都会触发);
  // 「路径不存在时变灰」关着的那段时间放进来的没检查过,重新打开后的第一次整页找一遍
  const changedPaths = (records) => records.flatMap((r) => r.type === "attributes" ? [r.target] : [...r.addedNodes].flatMap((node) =>
    node.nodeType !== 1 ? [] : node.matches("[data-local-path]") ? [node] : [...node.querySelectorAll("[data-local-path]")]));
  let pathsSkipped = false;
  const pathObserver = new MutationObserver((records) => {
    if (state.settings?.local_path_missing === false) {
      pathsSkipped = true;
      return;
    }
    const found = pathsSkipped ? document.querySelectorAll("#editor [data-local-path]") : changedPaths(records);
    pathsSkipped = false;
    for (const el of found) {
      const path = el.dataset.localPath;
      if (!path || observedPaths.get(el) === path) continue;
      observedPaths.set(el, path);
      if (path.startsWith("\\\\")) continue; // 网络共享离线时不阻塞存在性检查。
      const cached = pathChecks.get(path);
      const check = cached && cached.until > Date.now() ? cached.check
        : api.invoke("local_path_exists", { path });
      if (!cached || cached.until <= Date.now()) {
        pathChecks.set(path, { check, until: Date.now() + 60_000 });
      }
      Promise.resolve(check)
        .then((exists) => { if (el.isConnected) markLocalPathMissing(path, !exists); })
        .catch(() => { pathChecks.delete(path); });
    }
  });
  pathObserver.observe($("#editor"), { subtree: true, childList: true, attributes: true, attributeFilter: ["data-local-path"] });
  // 小窗:只放一页,别的(托盘退出、贴边隐藏、备份提示……)都归主窗口
  if (isMiniWindow) { bindWebdav(); return initMini(); }
  await reload();
  bindWebdav();
  void upgradeColorLibrary().catch(() => {});
  api.listen("flush", () => { void flushAll().catch(() => {}); });
  api.listen("before-quit", (e) => { void handleQuit(e.payload); });
  api.listen("shown", () => {
    focusEditor();
    showPendingNotice();
    syncFromDisk();
  });
  api.listen("window-focus", () => {
    resetActivity();
    showPendingNotice();
    syncFromDisk();
  });
  // 贴边隐藏也算窗口隐藏,按「窗口隐藏时同步」同步一次
  api.listen("edge-hidden", () => {
    if (state.settings?.webdav_enabled && state.settings?.webdav_on_hide !== false) void webdavRun();
  });
  // 贴边隐藏时,在露出来的那一条上显示标识
  api.listen("edge-hidden", (e) => {
    document.documentElement.dataset.edge = e.payload;
    applyEdgeAppearance();
  });
  // 「细边 + 悬浮按钮」样式:鼠标靠近时按钮浮出(窗口多露出一点),离开后收回
  api.listen("edge-peek", (e) => {
    if (e.payload) document.documentElement.dataset.edgePeek = "on";
    else delete document.documentElement.dataset.edgePeek;
    applyEdgeAppearance();
  });
  api.listen("edge-shown", () => {
    delete document.documentElement.dataset.edge;
    delete document.documentElement.dataset.edgePeek;
  });
  api.listen("backup-error", (e) => toast("自动备份失败:" + e.payload, 5000));
  // 今天的备份里有读不了的文件(比如被别的程序独占打开)没装进去
  api.listen("backup-skipped", (e) => toast(skippedText(e.payload), 9000));
  // 在小窗里改的设置(比如 Ctrl+加号 调字号)
  api.listen("settings-changed", (e) => {
    state.settings = e.payload;
    applySettings();
    // 颜色库可能是从手机同步来的
    refreshSharedColors();
  });
  bindMiniMain();
  bindCapture();
}

// 托盘退出确认后，给正常保存最多 10 秒。超时只弹确认，不直接退出。
// 单个请求在取消或退出确认前不会重复弹窗。
let quitInProgress = false;
async function handleQuit(id) {
  if (quitInProgress) return;
  quitInProgress = true;
  try {
    // ack 必须先发，表示 WebView 收到了消息，绝不代表已完成保存。
    if (!(await api.invoke("quit_ack", { id }))) return;
    const timeoutMs = isMock ? (window.__mockControl?.quitTimeoutMs ?? 10000) : 10000;
    let timer;
    const completed = (async () => {
      try {
        await flushAll();
        await saveMeta();
        // 小窗里的页面:让每个小窗自己存好(后端最多等 8 秒)
        const miniErrors = await api.invoke("mini_flush_all");
        if (miniErrors?.length) return { ok: false, error: miniErrors.join("；"), mini: true };
        return { ok: true, error: "" };
      } catch (e) {
        return { ok: false, error: String(e) };
      }
    })();
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, error: "保存等待超过 10 秒" }), timeoutMs);
    });
    const result = await Promise.race([completed, timeout]);
    clearTimeout(timer);
    const pending = pendingNoteCount();
    if (result.ok && !pending) {
      await api.invoke("quit_app");
      return;
    }
    await api.invoke("show_window");
    const detail = result.error || "部分页面仍有未保存的修改";
    const message = pending
      ? `有 ${pending} 页没保存成功（${detail}），仍要退出吗？`
      : result.mini
        ? `小窗里的页面没保存成功（${detail}），仍要退出吗？`
        : `笔记元信息未保存成功（${detail}），仍要退出吗？`;
    if (await ask(message, "仍要退出", true)) {
      await api.invoke("quit_app");
    } else {
      await api.invoke("quit_cancel", { id });
    }
  } catch (e) {
    toast("退出确认失败：" + String(e), 7000);
    await api.invoke("quit_cancel", { id }).catch(() => {});
  } finally {
    quitInProgress = false;
  }
}

// 用系统浏览器打开链接(编辑区里 Ctrl+点击链接);附件链接 assets/… 用关联的程序打开
function openLink(href) {
  if (attachmentLink(href)) void attachmentPath(href).then((path) => path && openLocalPath(path));
  else if (/^(https?:|mailto:)/i.test(href || "")) api.invoke("open_link", { url: href }).catch((err) => toast(String(err)));
}

// 附件链接(0.5.6):指向这个笔记本 assets 里的文件,设置里「附件链接可点击」关掉时当普通文字
const attachmentLink = (href) => state.settings?.attachment_click !== false && /^(\.\/)?assets\//i.test(href || "");
// 换成完整路径(后端只认这个笔记本自己 assets 里的文件),找不到时提示一下、返回空
async function attachmentPath(href) {
  try {
    return await api.invoke("attachment_path", { book: book()?.name ?? "", path: href });
  } catch (e) {
    toast(String(e));
    return "";
  }
}

// 后端再次检查路径是否存在，并阻止未确认的可执行文件运行。
async function openLocalPath(path) {
  try {
    const trusted = state.settings?.local_path_trusted || [];
    const danger = /\.(exe|bat|cmd|ps1|vbs|js|msi|lnk|scr|com|pif|cpl|hta|wsf|wsh|jse|vbe|reg|msc|url|appref-ms)$/i.test(path);
    let confirmed = false;
    if (danger && state.settings?.local_path_confirm !== false && !trusted.includes(path)) {
      const choice = await askWithCheckbox("将要运行以下文件，是否继续？\n" + path, "运行", "这个文件以后不再问");
      if (!choice.ok) return;
      confirmed = true;
      if (choice.checked) await saveSettings({ ...state.settings, local_path_trusted: [...trusted, path] });
    }
    await api.invoke("open_path", { path, reveal: false, confirmed });
  } catch (e) { toast(String(e)); }
}
async function showLocalPath(path) {
  try {
    await api.invoke("open_path", { path, reveal: true, confirmed: false });
  } catch (e) { toast(String(e)); }
}

// 有没有开着的弹层、菜单或对话框
function anyOverlay() {
  return dialogOpen() || ["#search", "#quick", "#settings", "#import", "#trash", "#history", "#books", "#book-manager", "#ctx"].some((sel) => !$(sel).hidden);
}

// 顶栏的 Aa 按钮、格式栏右边的收起按钮:显示 / 收起格式栏,记在设置里
async function toggleFormatBar() {
  try {
    await saveSettings({ ...state.settings, format_bar: state.settings.format_bar === false });
  } catch (e) {
    toast(String(e));
  }
  focusEditor();
}

async function hideWindow() {
  rememberView();
  try {
    await flushAll();
    await saveMeta();
    await api.invoke("hide_window");
  } catch (e) {
    toast("保存失败：" + String(e), 5000);
  }
}

// ---------- 快捷键对应的命令(按键在 设置 → 快捷键 里改,见 shortcuts.js) ----------
const fontStep = (d) => {
  const fs = Math.min(28, Math.max(10, (state.settings.font_size || 14) + d));
  saveSettings({ ...state.settings, font_size: fs }).catch(() => {});
};
// 在编辑区打字时用的命令:弹层、对话框开着或者焦点在输入框里时什么也不做
const typing = (e) => !anyOverlay() && !e.target.closest?.("input, textarea, select") && current();
const COMMAND_RUN = {
  books: () => toggleBooks(),
  new_page: () => newNote(),
  new_from_template: () => openTemplateMenuAtButton(),
  // Ctrl+F 在当前页面里查找还是搜索全部页面,设置里选(见 shortcuts.js 的默认键)
  find: () => openFind(),
  search: () => openSearch(),
  replace: () => openFind({ replace: true }),
  // 在当前页面里找下一个 / 上一个(查找栏没开时先打开)
  find_next: () => !anyOverlay() && current() && findAgain(1),
  find_prev: () => !anyOverlay() && current() && findAgain(-1),
  next_page: () => stepPage(1),
  prev_page: () => stepPage(-1),
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((n) => [`page_${n}`, () => switchTo(n - 1)])),
  last_page: () => switchTo(book().notes.length - 1),
  delete_page: () => deleteNote(current()),
  save: () => void flushAll().catch(() => {}),
  // 和记事本一样在光标处插入当前的日期时间
  insert_date: (e) => typing(e) && insertText(formatDate(new Date(), state.settings?.date_format)),
  font_bigger: () => fontStep(1),
  font_smaller: () => fontStep(-1),
  fullscreen: () => setFullscreen(!inFullscreen()),
};
// 小窗里只有这一页:换页、新建、删除、笔记本列表、全屏这些都不用(按了也什么都不做);搜索全部页面换成在这一页里找
const MINI_RUN = {
  find: COMMAND_RUN.find, search: COMMAND_RUN.find, replace: COMMAND_RUN.replace, find_next: COMMAND_RUN.find_next,
  find_prev: COMMAND_RUN.find_prev, save: COMMAND_RUN.save, insert_date: COMMAND_RUN.insert_date,
  font_bigger: COMMAND_RUN.font_bigger, font_smaller: COMMAND_RUN.font_smaller,
};
function runCommand(cmd, e) {
  if (isMiniWindow) return void MINI_RUN[cmd]?.(e);
  COMMAND_RUN[cmd]?.(e);
  // 用了别的快捷键就收起笔记本列表
  if (cmd !== "books") closeBooks();
}
// Ctrl+Tab / Ctrl+Shift+Tab:跳过在小窗里编辑的页面
function stepPage(d) {
  const b = book();
  const len = b.notes.length;
  let i = b.active;
  for (let step = 0; step < len; step++) {
    i = (i + d + len) % len;
    if (!b.notes[i].mini) break;
  }
  switchTo(i);
}

function bindUi() {
  $("#btn-book").addEventListener("click", () => toggleBooks());
  $("#btn-new").addEventListener("click", newNote);
  $("#btn-search").addEventListener("click", openSearch);
  $("#btn-settings").addEventListener("click", openSettings);
  bindUpdate();
  bindSidebar({ switchBook, goTo, createBook, openBooks: () => openBooks() });
  $("#btn-hide").addEventListener("click", hideWindow);
  // 缩成悬浮图标(设置里开了悬浮图标才有这个按钮)
  $("#btn-ball").addEventListener("click", () => api.invoke("collapse_to_ball").catch((e) => toast(String(e))));
  $("#edge-expand").addEventListener("click", () => api.invoke("expand_edge").catch((e) => toast(String(e))));
  $("#btn-format").addEventListener("click", toggleFormatBar);
  // 太阳 / 月亮按钮:在浅色和深色之间切换(设置里的"跟随系统"也会换成选中的这个)
  $("#btn-theme").addEventListener("click", async () => {
    const dark = document.documentElement.dataset.theme === "dark";
    try {
      await saveSettings({ ...state.settings, theme: dark ? "light" : "dark" });
    } catch (e) {
      toast(String(e));
    }
  });
  document.addEventListener("hide-format-bar", toggleFormatBar);
  document.addEventListener("format-bar-items", (e) =>
    saveSettings({ ...state.settings, ...e.detail }).catch((err) => toast(String(err)))
  );
  // 贴边隐藏的开关:关掉就一直显示(正贴边藏着时马上放出来),再点一下恢复
  $("#btn-edge").addEventListener("click", async () => {
    try {
      await saveSettings({ ...state.settings, edge_hide: !state.settings.edge_hide });
      toast(state.settings.edge_hide ? "已打开贴边隐藏" : "一直显示,靠边也不隐藏");
    } catch (e) {
      toast(String(e));
    }
  });
  $("#btn-pin").addEventListener("click", async () => {
    try {
      await saveSettings({ ...state.settings, always_on_top: !state.settings.always_on_top });
    } catch (e) {
      toast(String(e));
    }
  });

  // Alt + 鼠标左键可以从窗口任意非弹层位置拖动，不占用编辑区普通点击和选中。
  document.addEventListener("mousedown", (e) => {
    if (!e.altKey || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.target.closest(".overlay, #ctx, #books, #pages-menu")) return;
    e.preventDefault();
    api.invoke("start_window_drag").catch((err) => toast("拖动窗口失败：" + err));
  }, true);

  bindBooks();
  bindSearch();
  bindFind();
  bindSettings();
  bindImport();
  bindTrash();
  bindHistory();
  bindQuick();
  bindOutline();
  bindBacklinks();
  bindTabBar();
  bindGroups();
  bindTemplates();
  bindFullscreen();
  // 保存时发现这一页在别处也改过:那边的版本已经另存成冲突副本,放到这一页后面
  document.addEventListener("conflict-copy", (e) => addConflictCopy(e.detail));
  // 格式栏上的查找按钮
  document.addEventListener("open-find", () => openFind());

  $("#dialog-ok").addEventListener("click", () => closeDialog(true));
  $("#dialog-cancel").addEventListener("click", () => closeDialog(false));

  document.querySelectorAll(".overlay").forEach((o) =>
    o.addEventListener("mousedown", (e) => {
      if (e.target !== o) return;
      // 点对话框外面只取消对话框,底下的笔记本列表留着;导入窗口也只关它自己,底下的设置留着
      if (o.id === "dialog") closeDialog(false);
      else if (o.id === "import") closeImport();
      else if (o.id === "trash") closeTrash();
      else if (o.id === "history") closeHistory();
      else closeOverlays();
    })
  );

  document.addEventListener("mousedown", (e) => {
    if (!e.target.closest("#ctx")) closeMenu();
    if (!e.target.closest("#books, #btn-book, #ctx, #dialog")) closeBooks();
  });
  // 只在编辑区、输入框和阅读区保留系统右键菜单
  document.addEventListener("contextmenu", (e) => {
    if (!e.target.closest("#editor, textarea, input")) e.preventDefault();
  });

  document.addEventListener("keydown", (e) => {
    // 输入法正在拼字时按的回车、Esc 是给输入法的
    if (e.isComposing || e.keyCode === 229) return;
    // 编辑器自己处理过的按键(Ctrl+Z、选中文字时的 Ctrl+B 加粗……)不再算窗口的
    const cmd = e.defaultPrevented ? null : commandOf(e, state.settings);
    const ctrl = e.ctrlKey || e.metaKey;
    const k = e.key.toLowerCase();
    // 浏览器自带的刷新(F5)、F3,正式版里还有 Ctrl+R 刷新、Ctrl+P 打印:没设成别的命令时也拦下来,免得误按
    if (e.key === "F5" || e.key === "F3" || (!state.debug && ctrl && (k === "r" || k === "p"))) e.preventDefault();
    if (dialogOpen()) {
      if (e.key === "Escape" || e.key === "Enter") {
        e.preventDefault();
        // 焦点在"取消"上时按回车也是取消
        closeDialog(e.key === "Enter" && e.target !== $("#dialog-cancel"));
      }
      return;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      // 一次关一层:先关右键菜单,再关弹层,然后是查找栏、全屏编辑,都没有才隐藏窗口
      if (!$("#ctx").hidden) closeMenu();
      else if (!closeImport() && !closeTrash() && !closeHistory() && !closeOverlays() && !closeFind()) {
        // 快速记录的小窗按 Esc 存好就收起;别的小窗不管
        if (isMiniWindow) {
          if (capturing()) void closeMini(false);
        } else if (inFullscreen()) setFullscreen(false);
        else hideWindow();
      }
      return;
    }
    if (!cmd) return;
    e.preventDefault();
    runCommand(cmd, e);
  });

  window.addEventListener("blur", () => {
    rememberView();
    void flushAll().catch(() => {});
  });
  window.addEventListener("beforeunload", () => {
    void flushAll().catch(() => {});
    void saveMeta().catch(() => {});
  });
}

// 浏览器预览里给界面测试用
if (isMock) {
  window.__minipad = {
    state,
    sync: () => syncFromDisk(true),
    editor: editorDebug,
    // 马上把还没保存的页面和元信息存掉(不等防抖)
    flush: () => Promise.allSettled([flushAll(), saveMeta()]),
  };
}

init();
