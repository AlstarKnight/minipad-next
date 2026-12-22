// ---------- 设置 ----------
import { api } from "./api.js";
import { $ } from "./dom.js";
import { state, bookLabel } from "./state.js";
import { toast, closeOverlays } from "./ui.js";
import { flushAll, saveMeta } from "./save.js";
import { reload } from "./sync.js";
import { applyEditorSettings } from "./editor.js";
import { DEFAULT_DATE_FORMAT, formatDate } from "./datetime.js";
// 活跃标签的高亮:顶部线条 / 整个标签 / 整圈边框(见 style.css)
const TAB_STYLES = ["line", "fill", "border"];
// 界面风格(0.4.4):经典是原来的样子,不加 data-ui
const UI_STYLES = ["material", "paper", "starry", "classic"];
const uiStyle = (s) => (UI_STYLES.includes(s.ui_style) ? s.ui_style : "starry");
import { ACCENTS, applyAccent, parseAccent, tidyAccent, gradientOf } from "./accent.js";
import { APP_ICON, paintBall } from "./ballicon.js";
import { applyFindAppearance, findColors } from "./findbar.js";
import { openImport } from "./importer.js";
import { applyOutlineSettings, outlineVars } from "./outline.js";
import { applyBacklinkSettings } from "./backlinkpanel.js";
import { applyTabBarSettings } from "./tabbar.js";
import { applyUpdateCheck } from "./update.js";
import { ALL_ITEMS, DEFAULT_SEL_ITEMS, itemChecklist, orderedItems } from "./formatbar.js";
import { renderTabs } from "./tabs.js";
import { showKeys, keysDraft, bindKeys } from "./keytable.js";
import { keysOf, keyLabel } from "./shortcuts.js";
import { applyFullscreen, FS_WIDTH_MAX } from "./fullscreen.js";
import { makeSharedColorTools, refreshSharedColors, quickLimit, askResetColors } from "./sharedcolors.js";
import { webdavStatus, webdavSavePassword, webdavTest, webdavRun, webdavForget, resetWebdavTimers } from "./webdav.js";
import { DEFAULT_CAPTURE_PAGE, DEFAULT_CAPTURE_NAME } from "./capture.js";
import { DEFAULT_TEMPLATE_BOOK } from "./templates.js";
import { DEFAULT_SNIPPETS } from "./expand.js";

const REPO_URL = "https://github.com/AlstarKnight/minipad-next";

export function applySettings() {
  const s = state.settings;
  const theme =
    s.theme === "system" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : s.theme;
  document.documentElement.dataset.theme = theme;
  const ui = uiStyle(s);
  if (ui === "classic") delete document.documentElement.dataset.ui;
  else document.documentElement.dataset.ui = ui;
  document.documentElement.toggleAttribute("data-stars", s.ui_stars !== false);
  document.documentElement.style.setProperty("--font-size", (s.font_size || 14) + "px");
  $("#btn-pin").classList.toggle("on", s.always_on_top);
  $("#btn-edge").hidden = s.edge_button === false;
  $("#btn-edge").classList.toggle("on", !!s.edge_hide);
  $("#btn-edge").setAttribute("aria-pressed", String(!!s.edge_hide));
  $("#btn-edge").title = s.edge_hide ? "贴边隐藏:开(点一下改成一直显示)" : "一直显示(点一下恢复贴边隐藏)";
  document.documentElement.dataset.pinStyle = ["icon", "tint", "none"].includes(s.pin_style) ? s.pin_style : "icon";
  $("#btn-pin").title = s.always_on_top ? "取消置顶" : "窗口置顶";
  $("#btn-theme").title = theme === "dark" ? "切换到浅色" : "切换到深色";
  applyAccent(s.accent);
  document.documentElement.dataset.tabStyle = TAB_STYLES.includes(s.tab_style) ? s.tab_style : "line";
  applyEdgeAppearance();
  $("#btn-ball").hidden = !s.ball_enabled;
  applyFindAppearance(s);
  // 按钮上提示的快捷键跟着 设置 → 快捷键 里的
  const hint = (id) => keyLabel(keysOf(s, id)[0] || "");
  $("#btn-search").title = "搜索全部页面" + (hint("search") ? ` (${hint("search")})` : "");
  $("#btn-new").title = "新建页面" + (hint("new_page") ? ` (${hint("new_page")})` : "") + ";右键" + (hint("new_from_template") ? `或 ${hint("new_from_template")} ` : "") + "选模板";
  applyFullscreen();
  applyEditorSettings(s);
  applyOutlineSettings(s);
  applyBacklinkSettings(s);
  applyTabBarSettings(s);
  applyUpdateCheck();
  // 分组开关、分组样式变了要重画标签
  renderTabs();
}
// 贴边隐藏的样式:露出的宽度和 Rust 里 edge::strip_for 一致(逻辑像素,Rust 按屏幕缩放换成物理像素)
const EDGE_STYLES = ["arrow", "line", "hover", "arrow-only"];
const EDGE_PEEK_STRIP = 32;
const EDGE_ARROW_STRIP = 18;
const edgeWidth = (s) => Math.min(12, Math.max(1, Number(s.edge_line_width) || 2));
const edgeLength = (s) => Math.min(100, Math.max(10, Number(s.edge_line_length) || 100));
const edgeLengthPx = (s) => Math.min(600, Math.max(24, Number(s.edge_line_length_px) || 120));
const edgeUnit = (s) => s.edge_line_length_unit === "px" ? "px" : "percent";
const edgeCssLength = (s) => edgeUnit(s) === "px" ? `min(100%, ${edgeLengthPx(s)}px)` : `${edgeLength(s)}%`;
let edgeLengthValues = { percent: 100, px: 120 };
export function applyEdgeAppearance() {
  const s = state.settings || {};
  const root = document.documentElement;
  const style = EDGE_STYLES.includes(s.edge_style) ? s.edge_style : "arrow";
  root.dataset.edgeStyle = style;
  const peeking = style === "hover" && root.dataset.edgePeek === "on";
  const lineStrip = edgeWidth(s);
  const strip = peeking ? EDGE_PEEK_STRIP : style === "arrow" || style === "arrow-only" ? EDGE_ARROW_STRIP : lineStrip;
  root.style.setProperty("--edge-peek", strip + "px");
  root.style.setProperty("--edge-line-width", edgeWidth(s) + "px");
  root.style.setProperty("--edge-line-length", edgeCssLength(s));
  root.dataset.edgeGlow = s.edge_line_glow ? "on" : "off";
  // 空着跟随强调色(CSS 里退回 --accent / --accent-grad)
  const c = parseAccent(s.edge_color);
  if (c) {
    root.style.setProperty("--edge-c", c.from);
    root.style.setProperty("--edge-grad", c.to ? gradientOf(c.stops, c.deg, c.positions) : c.from);
  } else {
    root.style.removeProperty("--edge-c");
    root.style.removeProperty("--edge-grad");
  }
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => state.settings && applySettings());

// 后端给的备份情况 { dir, latest, count },还没读到时是 null
let backupInfo = null;

// ---- 分类:点左边(或上面)的分类只显示那一类,下次打开设置还停在上次看的那一类 ----
const PAGES = ["general", "keys", "look", "window", "edit", "data"];
// 0.3.1 分成 10 类,记着的旧分类换成合并后的那一类
const OLD_PAGES = { edge: "window", ball: "window", editor: "edit", outline: "edit", find: "edit", storage: "data", backup: "data", import: "data" };
const PAGE_KEY = "minipad-next-settings-page";
let page = (() => {
  try {
    const saved = localStorage.getItem(PAGE_KEY);
    return PAGES.includes(saved) ? saved : OLD_PAGES[saved] || "general";
  } catch {
    return "general";
  }
})();

export function showSettingsPage(name, { focus = false } = {}) {
  if (!PAGES.includes(name)) return;
  page = name;
  try {
    localStorage.setItem(PAGE_KEY, name);
  } catch {}
  for (const tab of document.querySelectorAll("#set-nav [role=tab]")) {
    const on = tab.dataset.page === name;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    if (on && focus) tab.focus();
    if (on) tab.scrollIntoView({ block: "nearest", inline: "nearest" });
  }
  for (const el of document.querySelectorAll(".set-page")) el.hidden = el.dataset.page !== name;
  $(".set-pages").scrollTop = 0;
}

// 保存时出的错放在下面,同时换到出错的那一类,好看到要改的地方
function pageForError(msg) {
  if (/热键/.test(msg)) return "keys";
  if (/开机启动/.test(msg)) return "general";
  if (/备份|文件夹|笔记/.test(msg)) return "data";
  return page;
}

// 分类放在左边还是上面:选了马上换,取消就回到原来的
function applyNavPos(value) {
  $("#settings").dataset.nav = value === "top" ? "top" : "left";
}

// 界面风格的卡片:标出选中的那张,只显示这种风格自己的开关
function showUiStyle(ui) {
  for (const b of document.querySelectorAll("#set-ui-style button")) b.setAttribute("aria-checked", String(b.dataset.ui === ui));
  for (const row of document.querySelectorAll("[data-ui-only]")) row.hidden = row.dataset.uiOnly !== ui;
}

export function openSettings() {
  closeOverlays();
  const s = state.settings;
  $("#set-top").checked = s.always_on_top;
  $("#set-update-check").checked = s.update_check !== false;
  $("#set-edge").checked = s.edge_hide;
  $("#set-edge-button").checked = s.edge_button !== false;
  $("#set-quick-scope").value = s.quick_switch_scope === "book" ? "book" : "all";
  $("#set-pinyin").checked = s.pinyin_match !== false;
  $("#set-capture").checked = s.capture_enabled !== false;
  $("#set-capture-target").value = s.capture_target === "new" ? "new" : "page";
  fillCaptureBooks(s.capture_book || "");
  $("#set-capture-page").value = s.capture_page || DEFAULT_CAPTURE_PAGE;
  $("#set-capture-name").value = s.capture_name || DEFAULT_CAPTURE_NAME;
  $("#set-capture-where").value = s.capture_where === "start" ? "start" : "end";
  $("#set-capture-format").value = ["list", "task"].includes(s.capture_format) ? s.capture_format : "paragraph";
  $("#set-capture-stamp").checked = s.capture_stamp !== false;
  $("#set-capture-position").value = ["center", "cursor"].includes(s.capture_position) ? s.capture_position : "remember";
  updateCaptureOptions();
  $("#set-pin-style").value = ["icon", "tint", "none"].includes(s.pin_style) ? s.pin_style : "icon";
  $("#set-edge-style").value = EDGE_STYLES.includes(s.edge_style) ? s.edge_style : "arrow";
  $("#set-edge-line-width").value = edgeWidth(s);
  edgeLengthValues = { percent: edgeLength(s), px: edgeLengthPx(s) };
  $("#set-edge-length-unit").value = edgeUnit(s);
  setEdgeLengthInput();
  $("#set-edge-glow").checked = !!s.edge_line_glow;
  edgeColor.show(s.edge_color || "");
  $("#set-taskbar").checked = s.show_in_taskbar;
  $("#set-autostart").checked = s.autostart;
  $("#set-theme").value = s.theme;
  showUiStyle(uiStyle(s));
  $("#set-ui-tree").checked = s.ui_tree !== false;
  $("#set-ui-rail").checked = s.ui_rail !== false;
  $("#set-ui-stars").checked = s.ui_stars !== false;
  $("#set-quick-limit").value = s.quick_color_limit || "";
  $("#set-quick-gradient-limit").value = s.quick_gradient_limit || "";
  $("#set-quick-material-limit").value = s.quick_material_limit || "";
  $("#set-color-layout").value = s.color_layout === "rows" ? "rows" : "tabs";
  $("#set-color-open").value = ["solid", "gradient", "material", "follow"].includes(s.color_open_tab) ? s.color_open_tab : "remember";
  $("#set-gradient-shape").value = ["bar", "round"].includes(s.gradient_shape) ? s.gradient_shape : "square";
  $("#set-gradient-names").checked = s.gradient_names !== false;
  $("#set-color-hover-card").checked = s.color_hover_card !== false;
  accentColor.show(s.accent || "");
  $("#set-mini").checked = s.mini_enabled !== false;
  $("#set-mini-top").checked = s.mini_on_top !== false;
  $("#set-mini-tab-button").checked = s.mini_tab_button !== false;
  $("#set-mini-hotkey").value = s.mini_hotkey === "independent" ? "independent" : "follow";
  $("#set-mini-opacity").value = s.mini_opacity || 100;
  $("#set-mini-restore").checked = s.mini_restore !== false;
  $("#set-mini-max").value = s.mini_max || "";
  updateMiniOptions();
  $("#set-ball").checked = !!s.ball_enabled;
  $("#set-ball-size").value = s.ball_size || 48;
  $("#set-ball-opacity").value = s.ball_opacity || 100;
  $("#set-ball-open").value = s.ball_open === "dblclick" ? "dblclick" : "click";
  for (const r of document.querySelectorAll('input[name="set-ball-icon"]')) r.checked = r.value === (s.ball_icon || "app");
  ballColor.show(s.ball_color || "");
  api
    .invoke("ball_info")
    .then((b) => {
      ballImage = b.image || null;
      document.querySelector('input[name="set-ball-icon"][value="custom"]').checked = s.ball_icon === "custom" && !!ballImage;
      document.querySelector('input[name="set-ball-icon"][value="app"]').checked = !(s.ball_icon === "custom" && ballImage);
      updateBall();
    })
    .catch(() => updateBall());
  $("#set-tab-style").value = TAB_STYLES.includes(s.tab_style) ? s.tab_style : "line";
  $("#set-font").value = s.font_size;
  $("#set-dir").value = s.notes_dir;
  $("#set-migrate-notes").checked = true;
  updateMigration();
  $("#set-dir").placeholder = state.notesDir;
  $("#set-date-format").value = s.date_format;
  updateDatePreview();
  $("#set-code-lines").checked = s.code_line_numbers;
  $("#set-code-lang-menu").checked = s.code_lang_menu !== false;
  $("#set-code-title-color").checked = s.code_title_color !== false;
  $("#set-email-links").checked = s.email_auto_link === true;
  $("#set-local-path").checked = s.local_path_enabled !== false;
  $("#set-local-path-click").value = s.local_path_click === "click" ? "click" : "ctrl";
  $("#set-local-path-underline").value = ["solid", "none"].includes(s.local_path_underline) ? s.local_path_underline : "dashed";
  $("#set-local-path-missing").checked = s.local_path_missing !== false;
  $("#set-local-path-confirm").checked = s.local_path_confirm !== false;
  localPathColor.show(s.local_path_color || "");
  $("#set-attachment-click").checked = s.attachment_click !== false;
  attachmentColor.show(s.attachment_color || "");
  $("#set-page-links").checked = s.page_links !== false;
  $("#set-page-link-click").value = s.page_link_click === "click" ? "click" : "ctrl";
  $("#set-page-link-suggest").value = ["typing", "off"].includes(s.page_link_suggest) ? s.page_link_suggest : "brackets";
  $("#set-page-link-cn").checked = s.page_link_cn_brackets !== false;
  $("#set-page-link-rename").value = ["auto", "off"].includes(s.page_link_rename) ? s.page_link_rename : "ask";
  $("#set-page-link-brackets").value = ["show", "hide"].includes(s.page_link_brackets) ? s.page_link_brackets : "faint";
  $("#set-page-link-underline").value = ["solid", "dashed", "none"].includes(s.page_link_underline) ? s.page_link_underline : "hover";
  pageLinkColor.show(s.page_link_color || "");
  pageLinkBrokenColor.show(s.page_link_broken_color || "");
  $("#set-backlinks").checked = s.backlinks === true;
  $("#set-backlinks-place").value = s.backlinks_place === "bottom" ? "bottom" : "right";
  $("#set-backlinks-count").checked = s.backlinks_count !== false;
  backlinksColor.show(s.backlinks_color || "");
  $("#set-template-book").value = s.template_book || DEFAULT_TEMPLATE_BOOK;
  $("#set-new-book-welcome").checked = s.new_book_welcome !== false;
  $("#set-snippet-key").value = ["space", "off"].includes(s.snippet_key) ? s.snippet_key : "tab";
  showSnippets(Array.isArray(s.snippets) ? s.snippets : DEFAULT_SNIPPETS);
  $("#set-calc-key").value = ["equals", "off"].includes(s.calc_key) ? s.calc_key : "tab";
  $("#set-calc-decimals").value = /^[0-6]$/.test(String(s.calc_decimals)) ? String(s.calc_decimals) : "auto";
  $("#set-calc-thousands").checked = s.calc_thousands === true;
  $("#set-block-enabled").checked = s.block_enabled !== false;
  $("#set-block-context").value = s.block_context_menu === "block" ? "block" : "system";
  $("#set-code-exit").value = ["blank2", "blank3", "ctrl"].includes(s.code_exit_mode) ? s.code_exit_mode : "blank3";
  $("#set-fold-save").checked = s.fold_save_state !== false;
  $("#set-heading-fold").checked = s.heading_fold !== false;
  $("#set-heading-fold-show").value = s.heading_fold_show === "always" ? "always" : "hover";
  headingFoldColor.show(s.heading_fold_color || "");
  $("#set-heading-level").checked = s.heading_level !== false;
  updateHeadingFoldOptions();
  $("#set-click-below").checked = s.click_below_fill !== false;
  $("#set-slash-menu").checked = s.slash_menu !== false;
  $("#set-long-page").checked = s.long_page_lazy !== false;
  $("#set-image-paste").checked = s.image_paste !== false;
  $("#set-image-size").value = ["medium", "small"].includes(s.image_size) ? s.image_size : "full";
  $("#set-attachment-drop").checked = s.attachment_drop !== false;
  $("#set-attachment-max").value = ["10", "25", "100", "200"].includes(String(s.attachment_max_mb)) ? String(s.attachment_max_mb) : "50";
  $("#set-attachment-label").value = s.attachment_label === "name" ? "name" : "size";
  $("#set-attachment-clip").checked = s.attachment_clip !== false;
  $("#set-block-context").disabled = !$("#set-block-enabled").checked;
  $("#set-format-bar").checked = s.format_bar !== false;
  $("#set-outline").checked = !!s.outline_enabled;
  $("#set-outline-mode").value = s.outline_mode === "pinned" ? "pinned" : "hover";
  $("#set-outline-side").value = s.outline_side === "left" ? "left" : "right";
  $("#set-outline-depth").value = String(Math.min(6, Math.max(1, Number(s.outline_depth) || 3)));
  $("#set-outline-width").value = s.outline_width || 200;
  $("#set-outline-opacity").value = s.outline_opacity || 100;
  outlineColor.show(s.outline_color || "");
  $("#set-ctrl-f").value = s.ctrl_f === "all" ? "all" : "page";
  $("#set-find-pos").value = s.find_bar_pos === "bottom" ? "bottom" : "top";
  findColor.show(s.find_color || "");
  $("#set-conflict").value = s.conflict_mode === "overwrite" ? "overwrite" : "copy";
  $("#set-page-history").checked = s.page_history === true;
  $("#set-webdav-enabled").checked = s.webdav_enabled === true;
  $("#set-webdav-server").value = s.webdav_server || "";
  $("#set-webdav-user").value = s.webdav_user || "";
  $("#set-webdav-password").value = "";
  $("#set-webdav-folder").value = s.webdav_folder || "/MinipadNext/";
  $("#set-webdav-http").checked = s.webdav_allow_http === true;
  $("#set-webdav-first").value = ["remote", "local"].includes(s.webdav_first_mode) ? s.webdav_first_mode : "merge";
  $("#set-webdav-images").checked = s.webdav_images !== false;
  $("#set-webdav-start").checked = s.webdav_on_start !== false;
  $("#set-webdav-save").checked = s.webdav_after_save !== false;
  $("#set-webdav-delay").value = s.webdav_delay_seconds ?? 30;
  $("#set-webdav-interval").value = String(s.webdav_interval_minutes ?? 5);
  $("#set-webdav-hide").checked = s.webdav_on_hide !== false;
  $("#set-webdav-display").value = s.webdav_status_style || "icon";
  $("#set-webdav-delete-limit").value = s.webdav_delete_limit ?? 20;
  $("#set-webdav-delete-divisor").value = s.webdav_delete_divisor ?? 3;
  webdavColor.show(s.webdav_status_color || "");
  void webdavStatus().catch(() => {});
  $("#set-backup").checked = s.backup_enabled;
  $("#set-backup-keep").value = s.backup_keep;
  $("#set-backup-dir").value = s.backup_dir;
  $("#set-tab-overflow").value = ["scroll", "wrap", "drawer"].includes(s.tab_overflow) ? s.tab_overflow : "scroll";
  $("#set-tab-fade").checked = s.tab_fade !== false;
  $("#set-tab-list").checked = s.tab_list_button !== false;
  const rows = Math.min(8, Math.max(2, Number(s.tab_rows) || 4));
  $("#set-tab-rows").value = String(rows === 7 ? 8 : rows);
  $("#set-drawer-side").value = s.tab_drawer_side === "right" ? "right" : "left";
  $("#set-drawer-width").value = s.tab_drawer_width || 200;
  $("#set-drawer-hover").checked = !!s.tab_drawer_hover;
  $("#set-drawer-pinned").checked = !!s.tab_drawer_pinned;
  $("#set-tab-groups").checked = !!s.tab_groups;
  $("#set-group-style").value = s.tab_group_style === "tint" ? "tint" : "line";
  updateEdgeOptions();
  updateOutline();
  updateTabOptions();
  $("#set-sel-bar").value = ["always", "nobar", "off"].includes(s.sel_bar) ? s.sel_bar : "always";
  $("#set-sel-pos").value = s.sel_bar_pos === "below" ? "below" : "above";
  showSelItems(Array.isArray(s.sel_bar_items) ? s.sel_bar_items : DEFAULT_SEL_ITEMS);
  showKeys(s);
  $("#set-fs").checked = s.fullscreen_enabled !== false;
  $("#set-fs-mode").value = s.fullscreen_mode === "window" ? "window" : "screen";
  $("#set-fs-width").value = Math.min(FS_WIDTH_MAX, Math.max(480, Number(s.fullscreen_width) || 860));
  $("#set-fs-font").value = s.fullscreen_font_size || "";
  $("#set-fs-tabs").checked = !!s.fullscreen_tabs;
  $("#set-fs-format").checked = !!s.fullscreen_format_bar;
  $("#set-fs-exit").checked = s.fullscreen_exit_button !== false;
  $("#set-fs-button").checked = s.fullscreen_button !== false;
  updateFullscreenOptions();
  $("#set-nav-pos").value = s.settings_nav === "top" ? "top" : "left";
  applyNavPos(s.settings_nav);
  $("#set-error").hidden = true;
  $("#set-version").textContent = state.version ? `Minipad Next ${state.version}` : "Minipad Next";
  backupInfo = null;
  updateBackup();
  $("#settings").hidden = false;
  for (const picker of [accentColor, edgeColor, localPathColor, attachmentColor, pageLinkColor, pageLinkBrokenColor, backlinksColor, webdavColor, findColor, outlineColor, ballColor, headingFoldColor]) picker.reopen();
  showSettingsPage(page, { focus: true });
  api
    .invoke("backup_info")
    .then((info) => {
      backupInfo = info;
      $("#set-backup-dir").placeholder = info.dir;
      updateBackup();
    })
    .catch(() => {});
}

// 设置页打开时，颜色库按正在填的选项预览（还没保存）
const colorPreview = () => $("#settings").hidden ? null : {
  quick_color_limit: $("#set-quick-limit").value,
  quick_gradient_limit: $("#set-quick-gradient-limit").value,
  quick_material_limit: $("#set-quick-material-limit").value,
  color_layout: $("#set-color-layout").value,
  color_open_tab: $("#set-color-open").value,
  gradient_shape: $("#set-gradient-shape").value,
  gradient_names: $("#set-gradient-names").checked,
  color_hover_card: $("#set-color-hover-card").checked,
};
// ---- 颜色选择:预设色块 + 共用的单一多节点自定义编辑器 ----
// 强调色和贴边标识的颜色共用。空字符串是第一个色块(默认橙色 / 跟随强调色)
function colorPicker(prefix, box, options, firstSwatch, onChange) {
  const picker = { value: "" };
  let sharedTool = null;
  picker.install = () => {
    if (sharedTool) return;
    sharedTool = makeSharedColorTools({
      id: "settings-" + prefix,
      getValue: () => picker.value || state.settings?.accent || getComputedStyle(document.documentElement).getPropertyValue("--style-accent").trim() || "#d9822b",
      onApply: (value) => picker.show(value),
      getPreview: colorPreview,
      compact: true,
    });
    $(box).after(sharedTool.root);
  };
  picker.show = (value) => {
    picker.value = tidyAccent(value);
    const el = $(box);
    if (!el.childElementCount) {
      // 默认/跟随入口独立保留，其他颜色全部来自可编辑颜色库。
      for (const a of options.filter((x) => !x.value)) {
        const b = document.createElement("button");
        b.type = "button";
        b.title = a.name;
        b.dataset.color = a.value;
        b.style.setProperty("--sw", a.value || firstSwatch);
        b.addEventListener("click", () => picker.show(a.value));
        el.appendChild(b);
      }
    }
    for (const b of el.children) b.classList.toggle("on", b.dataset.color === picker.value);
    onChange?.();
    sharedTool?.sync();
  };
  picker.reopen = () => sharedTool?.reopen();
  return picker;
}
const accentColor = colorPicker("accent", "#set-accent", ACCENTS, "var(--style-accent)", () => {
  updateFindPreview();
  updateEdgeLinePreview();
});
const edgeColor = colorPicker(
  "edge",
  "#set-edge-color",
  [{ name: "跟随强调色", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--accent-grad)",
  () => updateEdgeLinePreview(),
);

const webdavColor = colorPicker(
  "webdav",
  "#set-webdav-color",
  [{ name: "跟随强调色", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--accent-grad)",
);

const localPathColor = colorPicker(
  "local-path",
  "#set-local-path-color",
  [{ name: "跟随链接", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--accent-grad)",
);

// 附件链接 [📎 文件](assets/…) 的颜色(0.5.6),默认跟随链接
const attachmentColor = colorPicker(
  "attachment",
  "#set-attachment-color",
  [{ name: "跟随链接", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--accent-grad)",
);
// 反向链接面板里页面名的颜色(0.5.6),默认跟随正文
const backlinksColor = colorPicker(
  "backlinks",
  "#set-backlinks-color",
  [{ name: "跟随正文", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--text)",
);

// 页面链接 [[页面名]] 的颜色;还没有的页面默认灰色
const pageLinkColor = colorPicker(
  "page-link",
  "#set-page-link-color",
  [{ name: "跟随强调色", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--accent-grad)",
);
const pageLinkBrokenColor = colorPicker(
  "page-link-broken",
  "#set-page-link-broken-color",
  [{ name: "灰色", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--muted)",
);

// 查找高亮的颜色,上面那句话是预览
const findColor = colorPicker(
  "find",
  "#set-find-color",
  [{ name: "跟随强调色", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--accent-grad)",
  () => updateFindPreview(),
);
// 跟随强调色时,预览用这里正在选的强调色
function updateFindPreview() {
  findColors($("#set-find-preview"), findColor.value || accentColor.value);
}

// 标题折叠三角的颜色(0.5.10),默认跟随文字灰
const headingFoldColor = colorPicker(
  "heading-fold",
  "#set-heading-fold-color",
  [{ name: "跟随文字灰", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--muted)",
);
// 关掉标题折叠时,三角的两项变灰、点不了;「显示标题级别」不跟着折叠开关。
// 用 inert:颜色库打开、换一类时会重画色块,逐个设 disabled 管不住
function updateHeadingFoldOptions() {
  const off = !$("#set-heading-fold").checked;
  for (const el of document.querySelectorAll(".hfold-option")) {
    el.classList.toggle("off", off);
    el.inert = off;
  }
}

// 目录里当前标题的颜色,上面是预览
const outlineColor = colorPicker(
  "outline",
  "#set-outline-color",
  [{ name: "跟随强调色", value: "" }, ...ACCENTS.filter((a) => a.value)],
  "var(--accent-grad)",
  () => updateOutline(),
);
// 目录的选项只在打开目录时能改;预览跟着宽度、不透明度、颜色实时变
function updateOutline() {
  const off = !$("#set-outline").checked;
  for (const el of document.querySelectorAll(".outline-option")) el.classList.toggle("off", off);
  for (const el of document.querySelectorAll(".outline-option input, .outline-option select, .outline-option button")) el.disabled = off;
  const width = Number($("#set-outline-width").value) || 200;
  const opacity = Number($("#set-outline-opacity").value) || 100;
  $("#set-outline-width-val").textContent = width + " 像素";
  $("#set-outline-opacity-val").textContent = opacity + "%";
  outlineVars($("#set-outline-preview"), { width, opacity, color: outlineColor.value });
}

// 标签栏:只显示选中的那种方式的选项,预览跟着变;分组的样式只在打开分组时能改
function updateTabOptions() {
  const mode = $("#set-tab-overflow").value;
  for (const el of document.querySelectorAll(".tab-option")) el.hidden = el.dataset.for !== mode;
  const p = $("#set-tabs-preview");
  p.dataset.mode = mode;
  p.dataset.side = $("#set-drawer-side").value;
  p.classList.toggle("no-fade", !$("#set-tab-fade").checked);
  p.classList.toggle("no-list", !$("#set-tab-list").checked);
  $("#set-drawer-width-val").textContent = (Number($("#set-drawer-width").value) || 200) + " 像素";
  const off = !$("#set-tab-groups").checked;
  for (const el of document.querySelectorAll(".group-option")) el.classList.toggle("off", off);
  $("#set-group-style").disabled = off;
}

// 悬浮工具栏的按钮:勾选的按顺序排在前面,没勾的按默认顺序跟在后面
let selItems = DEFAULT_SEL_ITEMS;
function showSelItems(items) {
  selItems = items.slice();
  const known = new Set(ALL_ITEMS.map((it) => it.id));
  const order = [...selItems.filter((id) => known.has(id)), ...orderedItems([]).map((it) => it.id).filter((id) => !selItems.includes(id))];
  const hidden = order.filter((id) => !selItems.includes(id));
  $("#set-sel-items").replaceChildren(
    itemChecklist(order, hidden, (ids, off) => {
      selItems = ids.filter((id) => !off.includes(id));
      updateSelOptions();
    }),
  );
  updateSelOptions();
}
// 不弹出时其他选项变灰;上面是按钮的预览
function updateSelOptions() {
  const off = $("#set-sel-bar").value === "off";
  for (const el of document.querySelectorAll(".sel-option")) el.classList.toggle("off", off);
  for (const el of document.querySelectorAll(".sel-option input, .sel-option select, .sel-option button")) el.disabled = off;
  const byId = new Map(ALL_ITEMS.map((it) => [it.id, it]));
  const parts = [];
  for (const id of selItems) {
    const it = byId.get(id);
    if (!it || (it.sep && (!parts.length || parts.at(-1).sep))) continue;
    parts.push(it);
  }
  while (parts.at(-1)?.sep) parts.pop();
  $("#set-sel-preview").innerHTML = parts.length
    ? parts.map((it) => (it.sep ? '<span class="sep"></span>' : `<span class="b">${it.block ? "正文" : it.label}</span>`)).join("")
    : '<span class="muted">没有按钮</span>';
}

const ballColor = colorPicker(
  "ball",
  "#set-ball-color",
  [{ name: "原色", value: "" }, ...ACCENTS.filter((a) => a.value)],
  `url(${APP_ICON}) center / cover`,
  () => updateBall(),
);

// ---- 悬浮图标:开关、大小、图标、颜色,左边实时预览 ----
let ballImage = null; // 自定义图片(data: 网址)
function ballIcon() {
  return document.querySelector('input[name="set-ball-icon"]:checked')?.value || "app";
}
function updateBall() {
  const off = !$("#set-ball").checked;
  for (const el of document.querySelectorAll(".ball-option")) el.classList.toggle("off", off);
  for (const el of document.querySelectorAll(".ball-option input, .ball-option button, .ball-option select")) el.disabled = off;
  // 还没选过图片时不能选"自定义图片"
  const custom = document.querySelector('input[name="set-ball-icon"][value="custom"]');
  if (!ballImage) {
    custom.disabled = true;
    if (custom.checked) document.querySelector('input[name="set-ball-icon"][value="app"]').checked = true;
  }
  const size = Number($("#set-ball-size").value) || 48;
  const opacity = Number($("#set-ball-opacity").value) || 100;
  $("#set-ball-size-val").textContent = size + " 像素";
  $("#set-ball-opacity-val").textContent = opacity + "%";
  paintBall($("#set-ball-preview"), { size, opacity, icon: ballIcon(), color: ballColor.value, image: ballImage });
}
async function pickBallIcon() {
  try {
    const img = await api.invoke("pick_ball_icon");
    if (!img) return;
    ballImage = img;
    document.querySelector('input[name="set-ball-icon"][value="custom"]').disabled = false;
    document.querySelector('input[name="set-ball-icon"][value="custom"]').checked = true;
    updateBall();
  } catch (e) {
    toast(String(e), 5000);
  }
}

// 全屏编辑关着时别的选项灰掉;正文宽度拉到最右是不限
function updateFullscreenOptions() {
  const off = !$("#set-fs").checked;
  for (const el of document.querySelectorAll(".fs-option")) el.classList.toggle("off", off);
  for (const el of document.querySelectorAll(".fs-option input, .fs-option select")) el.disabled = off;
  const width = Number($("#set-fs-width").value);
  $("#set-fs-width-val").textContent = width >= FS_WIDTH_MAX ? "不限" : width + " 像素";
}

// 快速记录关掉时其他选项变灰;「写到」只显示选中的那一种的选项
function updateCaptureOptions() {
  const off = !$("#set-capture").checked;
  const target = $("#set-capture-target").value;
  for (const el of document.querySelectorAll(".capture-option")) {
    el.classList.toggle("off", off);
    if (el.dataset.captureTarget) el.hidden = el.dataset.captureTarget !== target;
  }
  for (const el of document.querySelectorAll(".capture-option input, .capture-option select")) el.disabled = off;
}
// 快速记录写到哪个笔记本:列出现有的笔记本,设的那个不在了就选默认笔记本
function fillCaptureBooks(value) {
  const select = $("#set-capture-book");
  select.replaceChildren(...state.books.map((b) => new Option(bookLabel(b), b.name)));
  select.value = state.books.some((b) => b.name === value) ? value : "";
}

// ---- 片段:每一行是触发词、内容(可以多行)和删除按钮 ----
function snippetRow({ trigger = "", text = "" } = {}) {
  const row = document.createElement("div");
  row.className = "snippet-row";
  const key = document.createElement("input");
  key.type = "text";
  key.className = "snippet-trigger";
  key.maxLength = 32;
  key.spellcheck = false;
  key.placeholder = "触发词";
  key.value = trigger;
  // 触发词里不能有空格
  key.addEventListener("input", () => {
    if (/\s/.test(key.value)) key.value = key.value.replace(/\s+/g, "");
  });
  const body = document.createElement("textarea");
  body.className = "snippet-text";
  body.spellcheck = false;
  body.placeholder = "展开成什么";
  body.value = text;
  // 有几行就显示几行(最多 6 行,再多就滚动)
  const fit = () => (body.rows = Math.min(6, Math.max(1, body.value.split("\n").length)));
  body.addEventListener("input", fit);
  fit();
  const del = document.createElement("button");
  del.type = "button";
  del.className = "snippet-del";
  del.title = "删除这个片段";
  del.textContent = "×";
  del.addEventListener("click", () => row.remove());
  row.append(key, body, del);
  return row;
}
function showSnippets(list) {
  $("#set-snippets").replaceChildren(...list.map((x) => snippetRow(x)));
}
const collectSnippets = () =>
  [...document.querySelectorAll("#set-snippets .snippet-row")]
    .map((row) => ({ trigger: row.querySelector(".snippet-trigger").value.trim(), text: row.querySelector(".snippet-text").value }))
    .filter((x) => x.trigger);

// 箭头独立模式不显示细线控制；其余三种模式都能调细线长度、粗细。
function updateMiniOptions() {
  const off = !$("#set-mini").checked;
  for (const el of document.querySelectorAll(".mini-option")) el.classList.toggle("off", off);
  for (const el of document.querySelectorAll(".mini-option select, .mini-option input")) el.disabled = off;
  $("#set-mini-opacity-val").textContent = ($("#set-mini-opacity").value || 100) + "%";
}

function updateEdgeOptions() {
  const off = !$("#set-edge").checked;
  const onlyArrow = $("#set-edge-style").value === "arrow-only";
  for (const el of document.querySelectorAll(".edge-option")) el.classList.toggle("off", off);
  for (const el of document.querySelectorAll(".edge-option select, .edge-option input, .edge-option button")) el.disabled = off;
  for (const el of document.querySelectorAll(".edge-line-option")) {
    el.hidden = onlyArrow;
    for (const input of el.querySelectorAll("input")) input.disabled = off || onlyArrow;
  }
  updateEdgeLinePreview();
}

function setEdgeLengthInput() {
  const unit = $("#set-edge-length-unit").value;
  const input = $("#set-edge-line-length");
  const number = $("#set-edge-length-number");
  const fixed = unit === "px";
  const min = fixed ? 24 : 10;
  const max = fixed ? 600 : 100;
  input.min = number.min = String(min);
  input.max = number.max = String(max);
  input.step = fixed ? "1" : "5";
  number.step = "1";
  input.value = number.value = String(edgeLengthValues[unit]);
  updateEdgeLinePreview();
}

function updateEdgeLinePreview() {
  const width = Math.min(12, Math.max(1, Number($("#set-edge-line-width").value) || 2));
  const unit = $("#set-edge-length-unit").value;
  const value = Number($("#set-edge-line-length").value);
  const length = unit === "px" ? Math.min(600, Math.max(24, value || 120)) : Math.min(100, Math.max(10, value || 100));
  edgeLengthValues[unit] = length;
  $("#set-edge-line-width-val").textContent = width + " 像素";
  $("#set-edge-line-length-val").textContent = unit === "px" ? "px" : length + "%";
  $("#set-edge-length-number").value = String(length);
  const preview = $("#set-edge-line-preview");
  preview.style.setProperty("--edge-line-width", width + "px");
  preview.style.setProperty("--edge-line-length", unit === "px" ? `min(100%, ${length}px)` : length + "%");
  preview.classList.toggle("glow", $("#set-edge-glow").checked);
  const picked = edgeColor.value || accentColor.value;
  const col = parseAccent(picked);
  preview.style.setProperty("--preview-edge-color", col ? (col.to ? gradientOf(col.stops, col.deg, col.positions) : col.from) : "var(--accent-grad)");
  preview.style.setProperty("--preview-glow-color", col?.from || "var(--accent)");
}

// 现在按 F5 会插入什么,跟着输入框实时变;空着就是默认格式
function updateDatePreview() {
  $("#set-date-preview").textContent = "现在按 F5 会插入:" + formatDate(new Date(), $("#set-date-format").value.trim());
}

// 备份的几个输入框跟着勾选框启用 / 停用,说明文字也跟着变
function updateBackup() {
  const on = $("#set-backup").checked;
  for (const id of ["#set-backup-keep", "#set-backup-dir", "#set-pick-backup"]) $(id).disabled = !on;
  const info = backupInfo;
  let text = "";
  if (!on) text = "自动备份已关闭";
  else if (info?.latest) text = `最近一次:${info.latest},共 ${info.count} 份`;
  else if (info) text = "还没有备份,今天第一次保存时会自动备份";
  $("#set-backup-info").textContent = text;
  const skipped = on && info?.skipped?.length ? info.skipped : [];
  $("#set-backup-skipped").textContent = skipped.length ? skippedText(skipped) : "";
  $("#set-backup-skipped").hidden = !skipped.length;
}

// 备份时跳过的文件:说明 + 每行一个(太多时只列前 20 个)
export function skippedText(files) {
  const list = files.slice(0, 20).map((f) => "· " + f);
  if (files.length > 20) list.push(`还有 ${files.length - 20} 个`);
  return `今天的备份跳过了 ${files.length} 个读不了的文件或文件夹(可能被别的程序占用),其余的都备份好了:\n${list.join("\n")}`;
}

// UI 操作可能在上一笔设置仍在保存时继续发生。按触发时的状态计算差异，
// 串行合并到最新已保存的设置，避免旧快照将刚刚改变的选项覆盖。
let settingsQueue = Promise.resolve();
export function saveSettings(next, { migrateNotes = false } = {}) {
  const baseline = state.settings;
  const changed = Object.fromEntries(Object.entries(next).filter(([key, value]) =>
    JSON.stringify(value) !== JSON.stringify(baseline[key])
  ));
  const save = async () => {
    if (!Object.keys(changed).length) return state.settings;
    const merged = { ...state.settings, ...changed };
    const dirChanged = merged.notes_dir.trim() !== (state.settings.notes_dir || "").trim();
    // 小窗还在按原来的文件夹存页面
    if (dirChanged && state.minis.length) throw "还有页面在小窗里编辑,先把小窗都关掉再换笔记文件夹";
    if (dirChanged) {
      await flushAll();
      await saveMeta();
    }
    state.settings = await api.invoke("save_settings", { settings: merged, migrateNotes: dirChanged && migrateNotes });
    applySettings();
    // 换了笔记文件夹时可能换上了那边的颜色库
    if (dirChanged || ["quick_color_limit", "quick_gradient_limit", "quick_material_limit", "color_layout", "gradient_shape", "gradient_names", "color_hover_card"].some((key) => key in changed)) refreshSharedColors();
    // 颜色库存进了笔记文件夹，过一会儿同步到手机
    if (["color_library", "material_library", "quick_colors"].some((key) => key in changed)) document.dispatchEvent(new Event("webdav-saved"));
    if (dirChanged) await reload();
    return state.settings;
  };
  const task = settingsQueue.then(save);
  settingsQueue = task.catch(() => {});
  return task;
}

async function submitSettings() {
  const next = {
    ...state.settings,
    always_on_top: $("#set-top").checked,
    update_check: $("#set-update-check").checked,
    edge_hide: $("#set-edge").checked,
    edge_button: $("#set-edge-button").checked,
    quick_switch_scope: $("#set-quick-scope").value,
    pin_style: $("#set-pin-style").value,
    edge_style: $("#set-edge-style").value,
    edge_line_width: Number($("#set-edge-line-width").value) || 2,
    edge_line_length: edgeLengthValues.percent,
    edge_line_length_unit: $("#set-edge-length-unit").value,
    edge_line_length_px: edgeLengthValues.px,
    edge_line_glow: $("#set-edge-glow").checked,
    edge_color: edgeColor.value,
    ball_enabled: $("#set-ball").checked,
    ball_size: Number($("#set-ball-size").value) || 48,
    ball_icon: ballIcon(),
    ball_color: ballColor.value,
    ball_opacity: Number($("#set-ball-opacity").value) || 100,
    ball_open: $("#set-ball-open").value,
    mini_enabled: $("#set-mini").checked,
    mini_on_top: $("#set-mini-top").checked,
    mini_tab_button: $("#set-mini-tab-button").checked,
    mini_hotkey: $("#set-mini-hotkey").value,
    mini_opacity: Number($("#set-mini-opacity").value) || 100,
    mini_restore: $("#set-mini-restore").checked,
    mini_max: Math.min(20, Math.max(0, Math.round(Number($("#set-mini-max").value)) || 0)),
    show_in_taskbar: $("#set-taskbar").checked,
    autostart: $("#set-autostart").checked,
    theme: $("#set-theme").value,
    ui_style: $("#set-ui-style [aria-checked=\"true\"]")?.dataset.ui || "starry",
    ui_tree: $("#set-ui-tree").checked,
    ui_rail: $("#set-ui-rail").checked,
    ui_stars: $("#set-ui-stars").checked,
    accent: accentColor.value,
    quick_color_limit: quickLimit($("#set-quick-limit").value),
    quick_gradient_limit: quickLimit($("#set-quick-gradient-limit").value),
    quick_material_limit: quickLimit($("#set-quick-material-limit").value),
    color_layout: $("#set-color-layout").value,
    color_open_tab: $("#set-color-open").value,
    gradient_shape: $("#set-gradient-shape").value,
    gradient_names: $("#set-gradient-names").checked,
    color_hover_card: $("#set-color-hover-card").checked,
    tab_style: $("#set-tab-style").value,
    font_size: Math.min(28, Math.max(10, Number($("#set-font").value) || 14)),
    notes_dir: $("#set-dir").value.trim(),
    date_format: $("#set-date-format").value.trim(),
    code_line_numbers: $("#set-code-lines").checked,
    code_lang_menu: $("#set-code-lang-menu").checked,
    code_title_color: $("#set-code-title-color").checked,
    email_auto_link: $("#set-email-links").checked,
    local_path_enabled: $("#set-local-path").checked,
    local_path_click: $("#set-local-path-click").value,
    local_path_color: localPathColor.value,
    local_path_underline: $("#set-local-path-underline").value,
    local_path_missing: $("#set-local-path-missing").checked,
    local_path_confirm: $("#set-local-path-confirm").checked,
    attachment_click: $("#set-attachment-click").checked,
    attachment_color: attachmentColor.value,
    page_links: $("#set-page-links").checked,
    page_link_click: $("#set-page-link-click").value,
    page_link_suggest: $("#set-page-link-suggest").value,
    page_link_cn_brackets: $("#set-page-link-cn").checked,
    page_link_rename: $("#set-page-link-rename").value,
    page_link_color: pageLinkColor.value,
    page_link_broken_color: pageLinkBrokenColor.value,
    page_link_brackets: $("#set-page-link-brackets").value,
    page_link_underline: $("#set-page-link-underline").value,
    backlinks: $("#set-backlinks").checked,
    backlinks_place: $("#set-backlinks-place").value,
    backlinks_count: $("#set-backlinks-count").checked,
    backlinks_color: backlinksColor.value,
    pinyin_match: $("#set-pinyin").checked,
    capture_enabled: $("#set-capture").checked,
    capture_target: $("#set-capture-target").value,
    capture_book: $("#set-capture-book").value,
    capture_page: $("#set-capture-page").value.trim(),
    capture_name: $("#set-capture-name").value.trim(),
    capture_where: $("#set-capture-where").value,
    capture_format: $("#set-capture-format").value,
    capture_stamp: $("#set-capture-stamp").checked,
    capture_position: $("#set-capture-position").value,
    template_book: $("#set-template-book").value.trim(),
    new_book_welcome: $("#set-new-book-welcome").checked,
    snippets: collectSnippets(),
    snippet_key: $("#set-snippet-key").value,
    calc_key: $("#set-calc-key").value,
    calc_decimals: $("#set-calc-decimals").value,
    calc_thousands: $("#set-calc-thousands").checked,
    block_enabled: $("#set-block-enabled").checked,
    block_context_menu: $("#set-block-context").value,
    code_exit_mode: $("#set-code-exit").value,
    fold_save_state: $("#set-fold-save").checked,
    heading_fold: $("#set-heading-fold").checked,
    heading_fold_show: $("#set-heading-fold-show").value,
    heading_fold_color: headingFoldColor.value,
    heading_level: $("#set-heading-level").checked,
    click_below_fill: $("#set-click-below").checked,
    slash_menu: $("#set-slash-menu").checked,
    long_page_lazy: $("#set-long-page").checked,
    image_paste: $("#set-image-paste").checked,
    image_size: $("#set-image-size").value,
    attachment_drop: $("#set-attachment-drop").checked,
    attachment_max_mb: Number($("#set-attachment-max").value),
    attachment_label: $("#set-attachment-label").value,
    attachment_clip: $("#set-attachment-clip").checked,
    format_bar: $("#set-format-bar").checked,
    outline_enabled: $("#set-outline").checked,
    outline_mode: $("#set-outline-mode").value,
    outline_side: $("#set-outline-side").value,
    outline_depth: Number($("#set-outline-depth").value) || 3,
    outline_width: Number($("#set-outline-width").value) || 200,
    outline_opacity: Number($("#set-outline-opacity").value) || 100,
    outline_color: outlineColor.value,
    ctrl_f: $("#set-ctrl-f").value,
    find_bar_pos: $("#set-find-pos").value,
    find_color: findColor.value,
    conflict_mode: $("#set-conflict").value,
    page_history: $("#set-page-history").checked,
    webdav_enabled: $("#set-webdav-enabled").checked,
    webdav_server: $("#set-webdav-server").value.trim(),
    webdav_user: $("#set-webdav-user").value.trim(),
    webdav_folder: $("#set-webdav-folder").value.trim() || "/MinipadNext/",
    webdav_allow_http: $("#set-webdav-http").checked,
    webdav_first_mode: $("#set-webdav-first").value,
    webdav_images: $("#set-webdav-images").checked,
    webdav_on_start: $("#set-webdav-start").checked,
    webdav_after_save: $("#set-webdav-save").checked,
    webdav_delay_seconds: Math.min(300, Math.max(10, Number($("#set-webdav-delay").value) || 30)),
    webdav_interval_minutes: Number($("#set-webdav-interval").value),
    webdav_on_hide: $("#set-webdav-hide").checked,
    webdav_status_style: $("#set-webdav-display").value,
    webdav_delete_limit: Math.max(1, Math.min(1000, Math.round(Number($("#set-webdav-delete-limit").value) || 20))),
    webdav_delete_divisor: Math.max(1, Math.min(10, Math.round(Number($("#set-webdav-delete-divisor").value) || 3))),
    webdav_status_color: webdavColor.value,
    settings_nav: $("#set-nav-pos").value,
    tab_overflow: $("#set-tab-overflow").value,
    tab_fade: $("#set-tab-fade").checked,
    tab_list_button: $("#set-tab-list").checked,
    tab_rows: Number($("#set-tab-rows").value) || 4,
    tab_drawer_side: $("#set-drawer-side").value,
    tab_drawer_width: Number($("#set-drawer-width").value) || 200,
    tab_drawer_hover: $("#set-drawer-hover").checked,
    tab_drawer_pinned: $("#set-drawer-pinned").checked,
    tab_groups: $("#set-tab-groups").checked,
    tab_group_style: $("#set-group-style").value,
    sel_bar: $("#set-sel-bar").value,
    sel_bar_pos: $("#set-sel-pos").value,
    sel_bar_items: selItems,
    backup_enabled: $("#set-backup").checked,
    backup_keep: Math.min(365, Math.max(1, Math.round(Number($("#set-backup-keep").value)) || 14)),
    backup_dir: $("#set-backup-dir").value.trim(),
    ...keysDraft(),
    fullscreen_enabled: $("#set-fs").checked,
    fullscreen_mode: $("#set-fs-mode").value,
    fullscreen_width: Number($("#set-fs-width").value) || 860,
    fullscreen_font_size: Math.min(40, Math.max(0, Math.round(Number($("#set-fs-font").value)) || 0)),
    fullscreen_tabs: $("#set-fs-tabs").checked,
    fullscreen_format_bar: $("#set-fs-format").checked,
    fullscreen_exit_button: $("#set-fs-exit").checked,
    fullscreen_button: $("#set-fs-button").checked,
  };
  try {
    await saveSettings(next, { migrateNotes: $("#set-migrate-notes").checked });
    if ($("#set-webdav-password").value) {
      await webdavSavePassword($("#set-webdav-password").value);
      $("#set-webdav-password").value = "";
    }
    resetWebdavTimers();
    closeOverlays();
    const kept = keptHotkeys(next, state.settings);
    toast(kept || "设置已保存", kept ? 9000 : undefined);
  } catch (e) {
    const err = $("#set-error");
    err.textContent = String(e);
    err.hidden = false;
    showSettingsPage(pageForError(String(e)));
  }
}

// 新的全局热键被系统或别的程序占用了:后端换回了原来的,别的设置照常保存了
function keptHotkeys(sent, saved) {
  const lost = [];
  if (sent.hotkey !== saved.hotkey) lost.push(`呼出热键 ${keyLabel(sent.hotkey)} 被系统或别的程序占用了,还是用 ${keyLabel(saved.hotkey)}`);
  if (sent.capture_enabled !== saved.capture_enabled || sent.capture_hotkey !== saved.capture_hotkey) {
    lost.push(saved.capture_enabled && saved.capture_hotkey
      ? `快速记录的热键 ${keyLabel(sent.capture_hotkey)} 被占用了,还是用 ${keyLabel(saved.capture_hotkey)}`
      : `快速记录的热键 ${keyLabel(sent.capture_hotkey)} 被占用了,快速记录没打开`);
  }
  return lost.length ? lost.join(";") + "。其他设置已保存" : "";
}

async function pickFolder(input, title) {
  try {
    const dir = await api.invoke("pick_folder", { title });
    if (dir) {
      $(input).value = dir;
      if (input === "#set-dir") updateMigration();
    }
  } catch (e) {
    toast(String(e));
  }
}

function updateMigration() {
  const currentDir = state.settings?.notes_dir || "";
  const changing = $("#set-dir").value.trim() !== currentDir;
  $("#set-migrate-notes").disabled = !changing;
}

export function bindSettings() {
  for (const picker of [accentColor, edgeColor, localPathColor, attachmentColor, pageLinkColor, pageLinkBrokenColor, backlinksColor, webdavColor, findColor, outlineColor, ballColor, headingFoldColor]) picker.install();
  bindKeys();
  for (const id of ["#set-capture", "#set-capture-target"]) $(id).addEventListener("input", updateCaptureOptions);
  for (const id of ["#set-fs", "#set-fs-width"]) $(id).addEventListener("input", updateFullscreenOptions);
  $("#set-snippet-add").addEventListener("click", () => {
    const row = snippetRow();
    $("#set-snippets").append(row);
    row.querySelector("input").focus();
  });
  $("#set-snippet-reset").addEventListener("click", () => showSnippets(DEFAULT_SNIPPETS));
  $("#set-save").addEventListener("click", submitSettings);
  $("#set-block-enabled").addEventListener("change", () => { $("#set-block-context").disabled = !$("#set-block-enabled").checked; });
  $("#set-heading-fold").addEventListener("change", updateHeadingFoldOptions);
  for (const id of ["#set-quick-limit", "#set-quick-gradient-limit", "#set-quick-material-limit", "#set-color-layout", "#set-gradient-shape", "#set-gradient-names", "#set-color-hover-card"]) {
    $(id).addEventListener("input", refreshSharedColors);
  }
  // 分类:点一下换过去;焦点在分类上时,上下(分类在上面时左右)方向键换到相邻的一类,Home / End 换到第一类和最后一类
  const nav = $("#set-nav");
  nav.addEventListener("click", (e) => {
    const tab = e.target.closest("[role=tab]");
    if (tab) showSettingsPage(tab.dataset.page);
  });
  nav.addEventListener("keydown", (e) => {
    const i = PAGES.indexOf(page);
    const step = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }[e.key];
    let next = null;
    if (step) next = PAGES[(i + step + PAGES.length) % PAGES.length];
    else if (e.key === "Home") next = PAGES[0];
    else if (e.key === "End") next = PAGES[PAGES.length - 1];
    if (!next) return;
    e.preventDefault();
    showSettingsPage(next, { focus: true });
  });
  // 分类排成一排放不下时,滚轮也能左右滑动
  nav.addEventListener(
    "wheel",
    (e) => {
      const row = getComputedStyle(nav).flexDirection === "row";
      if (!row || nav.scrollWidth <= nav.clientWidth || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      e.preventDefault();
      nav.scrollLeft += e.deltaY;
    },
    { passive: false },
  );
  $("#set-nav-pos").addEventListener("change", () => applyNavPos($("#set-nav-pos").value));
  $("#set-edge").addEventListener("change", updateEdgeOptions);
  $("#set-edge-style").addEventListener("change", updateEdgeOptions);
  for (const id of ["#set-edge-line-width", "#set-edge-line-length", "#set-edge-glow"]) $(id).addEventListener("input", updateEdgeLinePreview);
  $("#set-edge-length-unit").addEventListener("change", setEdgeLengthInput);
  $("#set-edge-length-number").addEventListener("change", (e) => {
    const slider = $("#set-edge-line-length");
    const val = Math.min(Number(slider.max), Math.max(Number(slider.min), Number(e.target.value)));
    slider.value = String(val);
    updateEdgeLinePreview();
  });
  $("#set-dir").addEventListener("input", updateMigration);
  $("#set-cancel").addEventListener("click", () => closeOverlays());
  for (const b of document.querySelectorAll("#set-ui-style button")) b.addEventListener("click", () => showUiStyle(b.dataset.ui));
  for (const id of ["#set-outline", "#set-outline-width", "#set-outline-opacity"]) $(id).addEventListener("input", updateOutline);
  for (const id of ["#set-tab-overflow", "#set-tab-fade", "#set-tab-list", "#set-drawer-side", "#set-drawer-width", "#set-tab-groups"]) $(id).addEventListener("input", updateTabOptions);
  $("#set-sel-bar").addEventListener("input", updateSelOptions);
  $("#set-sel-reset").addEventListener("click", () => showSelItems(DEFAULT_SEL_ITEMS));
  for (const [id, kinds] of [["#set-colors-reset", undefined], ["#set-colors-reset-solid", ["solid"]], ["#set-colors-reset-gradient", ["gradient"]], ["#set-colors-reset-material", ["material"]]]) {
    $(id).addEventListener("click", () => void askResetColors(kinds).catch((e) => toast(String(e))));
  }
  $("#set-import").addEventListener("click", openImport);
  for (const id of ["#set-ball", "#set-ball-size", "#set-ball-opacity"]) $(id).addEventListener("input", updateBall);
  for (const id of ["#set-mini", "#set-mini-opacity"]) $(id).addEventListener("input", updateMiniOptions);
  for (const r of document.querySelectorAll('input[name="set-ball-icon"]')) r.addEventListener("change", updateBall);
  $("#set-ball-pick").addEventListener("click", pickBallIcon);
  $("#set-ball-refresh").addEventListener("click", async () => {
    try {
      ballImage = await api.invoke("refresh_ball_icon");
      updateBall();
    } catch (e) { toast(String(e)); }
  });
  $("#set-pick-dir").addEventListener("click", () => pickFolder("#set-dir", "选择笔记文件夹"));
  $("#set-open-dir").addEventListener("click", () => api.invoke("open_notes_dir").catch((e) => toast(String(e))));
  $("#set-date-format").placeholder = DEFAULT_DATE_FORMAT;
  $("#set-date-format").addEventListener("input", updateDatePreview);
  $("#set-backup").addEventListener("change", updateBackup);
  $("#set-webdav-preset").addEventListener("change", () => {
    const preset = $("#set-webdav-preset").value;
    if (preset === "jianguoyun") $("#set-webdav-server").value = "https://dav.jianguoyun.com/dav/";
    else if (preset === "infinicloud") $("#set-webdav-server").value = "https://webdav.teracloud.jp/";
    else if (preset === "nextcloud") $("#set-webdav-server").placeholder = "https://域名/remote.php/dav/files/用户名/";
  });
  $("#set-webdav-enabled").addEventListener("change", () => {
    const dir = $("#set-dir").value || state.settings?.notes_dir || "";
    if ($("#set-webdav-enabled").checked &&
        /(?:onedrive|百度网盘|baidunetdisk|dropbox|坚果云)/i.test(dir)) {
      toast("当前笔记文件夹位于同步盘，同时开启 WebDAV 可能产生冲突。", 6000);
    }
  });
  $("#set-webdav-test").addEventListener("click", async () => {
    try {
      await webdavTest({
        server: $("#set-webdav-server").value.trim(),
        username: $("#set-webdav-user").value.trim(),
        folder: $("#set-webdav-folder").value.trim(),
        allowHttp: $("#set-webdav-http").checked,
        password: $("#set-webdav-password").value,
      });
    } catch (e) { toast(String(e), 6000); }
  });
  $("#set-webdav-sync").addEventListener("click", () => void webdavRun());
  $("#set-webdav-forget").addEventListener("click", async () => {
    try {
      if (await webdavForget()) $("#set-webdav-enabled").checked = false;
    } catch (e) { toast(String(e)); }
  });
  $("#set-pick-backup").addEventListener("click", () => pickFolder("#set-backup-dir", "选择备份位置"));
  $("#set-open-backup").addEventListener("click", () => api.invoke("open_backup_dir").catch((e) => toast(String(e))));
  $("#set-repo").addEventListener("click", () => api.invoke("open_link", { url: REPO_URL }).catch((e) => toast(String(e))));
}
