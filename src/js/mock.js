// ---------- 浏览器预览用的模拟后端 ----------
// 数据存在 localStorage 里,命令和真正的后端一一对应
import { toast } from "./ui.js";
import { DEFAULT_DATE_FORMAT } from "./datetime.js";
import { parseAccent, tidyAccent } from "./accent.js";

const KEY = "minipad-next-demo";
const WELCOME =
  "# 欢迎使用 Minipad Next\n\n这是浏览器里的界面预览,真正的程序在 Windows 上运行。选中文字试试上面出来的按钮。\n\n- [ ] 点方框勾选任务\n- [x] 已经做完的事\n\n```js 试试复制\nconsole.log('点右上角的复制按钮试试');\n```\n";
const DEFAULT_SETTINGS = {
  hotkey: "Ctrl+M",
  always_on_top: true,
  edge_hide: true,
  edge_style: "arrow",
  edge_line_width: 2,
  edge_line_length: 100,
  edge_line_length_unit: "percent",
  edge_line_length_px: 120,
  edge_line_glow: false,
  edge_color: "",
  ball_enabled: false,
  ball_size: 48,
  ball_icon: "app",
  ball_color: "",
  ball_opacity: 100,
  ball_open: "click",
  ball_pos: null,
  show_in_taskbar: false,
  autostart: false,
  theme: "system",
  ui_style: "starry",
  ui_tree: true,
  ui_rail: true,
  ui_stars: true,
  font_size: 14,
  notes_dir: "",
  line_numbers: false,
  date_format: DEFAULT_DATE_FORMAT,
  code_line_numbers: true,
  code_lang_menu: true,
  code_title_color: true,
  update_check: true,
  email_auto_link: false,
  local_path_enabled: true,
  local_path_click: "ctrl",
  local_path_color: "",
  local_path_underline: "dashed",
  local_path_missing: true,
  local_path_confirm: true,
  local_path_trusted: [],
  page_links: true,
  page_link_click: "ctrl",
  page_link_suggest: "brackets",
  page_link_cn_brackets: true,
  page_link_rename: "ask",
  page_link_color: "",
  page_link_broken_color: "",
  page_link_brackets: "faint",
  page_link_underline: "hover",
  pinyin_match: true,
  block_enabled: true,
  block_context_menu: "system",
  code_exit_mode: "blank3",
  fold_save_state: true,
  heading_fold: true,
  heading_fold_show: "hover",
  heading_fold_color: "",
  heading_level: true,
  click_below_fill: true,
  slash_menu: true,
  long_page_lazy: true,
  format_bar: true,
  format_bar_hidden: [],
  format_bar_order: [],
  tab_style: "line",
  accent: "",
  book_color_presets: [],
  color_presets: null,
  color_library: null,
  quick_color_count: 5,
  quick_colors: null,
  color_library_rev: 0,
  quick_color_limit: 0,
  quick_gradient_limit: 0,
  quick_material_limit: 0,
  material_library: null,
  color_layout: "tabs",
  color_open_tab: "remember",
  gradient_shape: "square",
  gradient_names: true,
  color_hover_card: true,
  backup_enabled: true,
  backup_keep: 14,
  backup_dir: "",
  ctrl_f: "page",
  find_bar_pos: "top",
  find_color: "",
  conflict_mode: "copy",
  page_history: false,
  webdav_enabled: false,
  webdav_server: "",
  webdav_user: "",
  webdav_folder: "/MinipadNext/",
  webdav_allow_http: false,
  webdav_first_mode: "merge",
  webdav_images: true,
  webdav_on_start: true,
  webdav_after_save: true,
  webdav_delay_seconds: 30,
  webdav_interval_minutes: 5,
  webdav_on_hide: true,
  webdav_status_style: "icon",
  webdav_status_color: "",
  settings_nav: "left",
  outline_enabled: false,
  outline_mode: "hover",
  outline_side: "right",
  outline_depth: 3,
  outline_width: 200,
  outline_opacity: 100,
  outline_color: "",
  tab_overflow: "scroll",
  tab_fade: true,
  tab_list_button: true,
  tab_rows: 4,
  tab_drawer_side: "left",
  tab_drawer_width: 200,
  tab_drawer_hover: false,
  tab_drawer_pinned: false,
  tab_groups: false,
  tab_group_style: "line",
  pin_style: "icon",
  quick_switch_key: "Ctrl+P",
  quick_switch_scope: "all",
  edge_button: true,
  sel_bar: "always",
  sel_bar_items: ["block", "strong", "em", "strike", "code", "link", "sep3", "color", "bg"],
  sel_bar_pos: "above",
  image_paste: true,
  image_size: "full",
  attachment_drop: true,
  attachment_max_mb: 50,
  attachment_label: "size",
  attachment_clip: true,
  attachment_click: true,
  attachment_color: "",
  backlinks: false,
  backlinks_place: "right",
  backlinks_count: true,
  backlinks_color: "",
  mini_enabled: true,
  mini_on_top: true,
  mini_hotkey: "follow",
  mini_opacity: 100,
  mini_restore: true,
  mini_max: 0,
  mini_tab_button: true,
  mini_windows: [],
  capture_enabled: true,
  capture_hotkey: "Ctrl+Alt+M",
  capture_target: "page",
  capture_book: "",
  capture_page: "收集箱",
  capture_name: "快速记录 {{日期}} {{时间:HH.mm}}",
  capture_where: "end",
  capture_format: "paragraph",
  capture_stamp: true,
  capture_position: "remember",
  template_book: "模板",
  new_book_welcome: true,
  snippets: [
    { trigger: ";rq", text: "{{日期}}" },
    { trigger: ";sj", text: "{{时间}}" },
    { trigger: ";xq", text: "{{星期}}" },
  ],
  snippet_key: "tab",
  calc_key: "tab",
  calc_decimals: "auto",
  shortcuts: {},
  fullscreen_enabled: true,
  fullscreen_mode: "screen",
  fullscreen_width: 860,
  fullscreen_font_size: 0,
  fullscreen_tabs: false,
  fullscreen_format_bar: false,
  fullscreen_exit_button: true,
  fullscreen_button: true,
  calc_thousands: false,
};

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const emptyMeta = () => ({ order: [], active: "", modes: {} });

// 和后端 keep_disk_changes 一样:页面顺序、固定、分组里,磁盘上(d,读出来的笔记本)在前端上次读到(base)
// 以后被别处改了、前端这一项(mine)没改的,保留磁盘上的。固定和分组只看有哪些,不看先后
function keepDiskChanges(d, base, mine) {
  const byKey = ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0);
  const canon = (value) => JSON.stringify(value, (_, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(byKey)) : v);
  const pins = (names) => canon([...names].sort());
  const grouping = (groups, pages) => canon({ groups: Object.fromEntries(groups.map((g) => [g.id, g])), pages: Object.fromEntries(pages) });
  const disk = {
    order: d.notes.map((n) => n.name),
    pinned: d.notes.filter((n) => n.pinned).map((n) => n.name),
    note_groups: d.notes.filter((n) => n.group).map((n) => [n.name, n.group]),
    groups: d.groups,
  };
  const out = { ...mine };
  if (canon(disk.order) !== canon(base.order) && canon(mine.order) === canon(base.order)) out.order = disk.order;
  if (mine.pinned && pins(disk.pinned) !== pins(base.pinned) && pins(mine.pinned) === pins(base.pinned)) out.pinned = disk.pinned;
  if (mine.groups) {
    const before = grouping(base.groups, base.note_groups);
    if (grouping(disk.groups, disk.note_groups) !== before && grouping(mine.groups, Object.entries(mine.note_groups || {})) === before) {
      out.groups = disk.groups;
      out.note_groups = Object.fromEntries(disk.note_groups);
    }
  }
  return out;
}

// 测试会直接往 __mockBooks 里放笔记本,缺的字段补上
function fixBook(b) {
  b.files ||= {};
  b.meta ||= emptyMeta();
  b.meta.order ||= [];
  b.meta.modes ||= {};
  return b;
}

function load() {
  let db = null;
  try {
    db = JSON.parse(localStorage.getItem(KEY));
  } catch (_) {}
  if (!db || typeof db !== "object") db = {};
  // 0.2.0 的数据只有一个笔记本:{ settings, files, meta }
  if (!db.books) db.books = { "": { files: db.files, meta: db.meta } };
  delete db.files;
  delete db.meta;
  // 旧数据里没有的新设置用默认值
  db.settings = { ...DEFAULT_SETTINGS, ...db.settings };
  if (!has(db.books, "")) db.books[""] = {};
  for (const b of Object.values(db.books)) fixBook(b);
  if (typeof db.book !== "string") db.book = "";
  if (!Array.isArray(db.backups)) db.backups = [];
  if (!Array.isArray(db.trash)) db.trash = [];
  if (!db.history || typeof db.history !== "object") db.history = {};
  return db;
}

// 把名字变成合法的 Windows 文件名,清理完是空的就用 fallback
function clean(name, fallback) {
  let s = String(name).replace(/[<>:"/\\|?*\u0000-\u001f\u007f-\u009f]/g, "_");
  s = s.trim().replace(/[. ]+$/, "");
  if (s.startsWith(".")) s = "_" + s.slice(1);
  s = [...s].slice(0, 80).join("");
  if (!s) s = fallback;
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s += "_";
  return s;
}

// base 没被占用就用它,否则依次试 "base (2)"、"base (3)"……
function firstFree(base, taken) {
  if (!taken(base)) return base;
  for (let i = 2; ; i++) if (!taken(`${base} (${i})`)) return `${base} (${i})`;
}

// 统一成小写、反斜杠,用来比较路径
const normPath = (p) => p.toLowerCase().replace(/\//g, "\\").replace(/\\+$/, "");

// 只能是几个选项之一的设置:不认识的值换成第一个(和后端的 pick_one 一样)
const pickOne = (value, options) => (options.includes(value) ? value : options[0]);
// 和后端的 tidy_name、tidy_snippets 一样
const tidyName = (value, fallback) => [...String(value ?? "").trim()].slice(0, 80).join("").trimEnd() || fallback;
const tidySnippets = (list) => {
  const seen = new Set();
  return (Array.isArray(list) ? list : [])
    .map((x) => ({ trigger: String(x?.trigger ?? "").trim(), text: [...String(x?.text ?? "")].slice(0, 10000).join("") }))
    .filter((x) => x.trigger && [...x.trigger].length <= 32 && !/\s/.test(x.trigger) && !seen.has(x.trigger) && seen.add(x.trigger))
    .slice(0, 200);
};
// 和 lib.rs 一样：整理、去重，纯色和渐变各自最多 128 个
const perKind = (list) => {
  const count = { solid: 0, gradient: 0 };
  return [...new Set(list.map((v) => tidyAccent(v)).filter(Boolean))]
    .filter((v) => ++count[v.startsWith("linear-gradient(") ? "gradient" : "solid"] <= 128);
};

// 冲突副本的名字,比如「周报 (冲突 2026-10-12 18.30)」;和后端的 notes::conflict_name 一样
function conflictName(name) {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const suffix = ` (冲突 ${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())})`;
  return [...name].slice(0, 80 - [...suffix].length).join("").trimEnd() + suffix;
}

// 历史版本(0.5.14):和 notes.rs 的 keep_history 一样,空白和最近一份一样的不留,十分钟内最多一份(force 时不管),最多 20 份
const HISTORY_GAP = 10 * 60;
function keepHistory(db, book, name, old, force = false) {
  if (!old.trim()) return;
  const list = (db.history[book + "\n" + name] ||= []);
  const now = Math.floor(Date.now() / 1000);
  if (list[0] && (list[0].content === old || (!force && now - list[0].saved < HISTORY_GAP))) return;
  const d = new Date(now * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${pad(list.length + 1)}`;
  list.unshift({ stamp, saved: now, content: old });
  list.length = Math.min(list.length, 20);
}

// 和后端一样整理 F5 的日期格式:去掉首尾空格,最多 64 个字(按字算),空着就用默认的
const tidyDateFormat = (f) => [...String(f ?? "").trim()].slice(0, 64).join("").trimEnd() || DEFAULT_DATE_FORMAT;

export function mockApi() {
  const db = load();
  // 性能测试用 __mockControl.books 直接给出几千页的笔记本(localStorage 放不下),这时不往 localStorage 存
  const big = window.__mockControl?.books;
  if (big) {
    db.books = big;
    for (const b of Object.values(db.books)) fixBook(b);
    db.book = window.__mockControl.book ?? db.book;
    // 长页面的历史版本也放不进 localStorage(0.5.16)
    db.history = window.__mockControl.history ?? db.history;
  }
  const persist = () => {
    if (big) return;
    try {
      localStorage.setItem(KEY, JSON.stringify(db));
    } catch (_) {}
  };

  // 模拟每日自动备份:今天第一次改笔记时记一份,只留最近几份
  const backup = () => {
    if (!db.settings.backup_enabled) return;
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const today = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
    if (db.backups.includes(today)) return;
    db.backups = [...db.backups, today].sort().slice(-Math.max(1, db.settings.backup_keep));
  };

  // 删掉的页面、笔记本放进回收站
  const toTrash = (item) => {
    db.trash.unshift({ id: `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, deleted: Math.floor(Date.now() / 1000), ...item });
  };
  // 导入的暂存区:有页面的笔记本,页面名字去重;content 只在模拟里带着,导入时用
  const stagedBooks = (m) =>
    m.books
      .filter((plan) => plan.pages.length)
      .map((plan) => {
        const taken = [];
        return {
          name: plan.name,
          pages: plan.pages.map(([page, content]) => {
            const name = firstFree(clean(page, "新页面"), (n) => taken.includes(n.toLowerCase()));
            taken.push(name.toLowerCase());
            return { name, chars: [...content].length, preview: content.split(/\s+/).filter(Boolean).join(" ").slice(0, 80), content };
          }),
        };
      });
  // 笔记本文件夹不在了就重新建出来(和真的写文件一样)
  const bookOf = (name) => (has(db.books, name) ? fixBook(db.books[name]) : (db.books[name] = fixBook({})));
  const bookNames = () => Object.keys(db.books).filter((n) => n && !n.startsWith(".")).sort();

  // Windows 文件名不区分大小写,这里也按不区分处理;except 是改名时的原名
  const uniqPage = (b, base, except) => {
    const names = Object.keys(b.files).map((n) => n.toLowerCase());
    const ex = except?.toLowerCase();
    return firstFree(clean(base, "新页面"), (n) => n.toLowerCase() !== ex && names.includes(n.toLowerCase()));
  };
  // 「默认」留给根目录
  const uniqBook = (base, except) => {
    const names = bookNames().map((n) => n.toLowerCase());
    const ex = except?.toLowerCase();
    return firstFree(clean(base, "新笔记本"), (n) => {
      n = n.toLowerCase();
      return n === "默认" || (n !== ex && names.includes(n));
    });
  };

  // 页面的指纹:后端用文件大小和修改时间,这里没有修改时间,用内容算(测试直接改 __mockBooks 也能认出来);
  // 内容没换过的页面用上次算好的(后端看文件属性不花时间,这里几千页时每次都算太慢)
  const stamps = new Map();
  const stamp = (key, text) => {
    const known = stamps.get(key);
    if (known?.text === text) return known.stamp;
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
    const st = `${text.length}-${(h >>> 0).toString(16)}`;
    stamps.set(key, { text, stamp: st });
    return st;
  };
  // 按保存过的顺序读出一个笔记本,新出现的页面排在后面(和后端一样,重复的名字只算一次);
  // known 里指纹没变的页面不给内容(same),only 给了时只要这一页
  const readBook = (name, known = null, only = null) => {
    const { files, meta } = fixBook(db.books[name]);
    const names = Object.keys(files).sort();
    const exists = new Set(names);
    const order = [...new Set(meta.order.filter((n) => exists.has(n)))];
    const placed = new Set(order);
    order.push(...names.filter((n) => !placed.has(n)));
    return {
      name,
      notes: order.filter((n) => !only || n === only).map((n) => {
        const reason = window.__mockControl?.unreadable?.[name]?.[n] || null;
        const g = meta.note_groups?.[n];
        const group = g && (meta.groups || []).some((x) => x.id === g) ? g : "";
        const st = reason ? "" : stamp(name + "\n" + n, files[n]);
        const same = !!st && known?.[n] === st;
        return { name: n, content: same || (reason && !window.__mockControl?.keepUnreadableContent) ? "" : files[n],
          mode: meta.modes[n] || "edit", unreadable: !!reason, reason, group, pinned: (meta.pinned || []).includes(n), stamp: st, same };
      }),
      active: order.includes(meta.active) ? meta.active : (order[0] ?? ""),
      groups: (meta.groups || []).filter((x) => order.some((n) => meta.note_groups?.[n] === x.id)),
      icon: meta.icon || "",
      icon_color: meta.icon_color || "",
    };
  };
  const readBooks = ({ known, only } = {}) => {
    const books = only
      ? (has(db.books, only.book) ? [readBook(only.book, known?.[only.book], only.name)] : [])
      : ["", ...bookNames()].filter((name) => !window.__mockControl?.unreadableBook?.includes(name))
        .map((name) => readBook(name, known?.[name]));
    // 测试用:最近一次读出了哪些页面的内容("笔记本/页面",没变的页面不算)
    if (window.__mockControl) window.__mockControl.lastRead = books.flatMap((b) => b.notes.filter((n) => !n.same).map((n) => `${b.name}/${n.name}`));
    return books;
  };

  // 开着的小窗 [{ book, name }]
  let minis = [];
  // 正在传的附件:编号 → 已经传了多少字节
  const uploads = {};
  const emitMinis = () => window.__mockEmit?.("mini-changed", minis.map((m) => ({ ...m })));
  const cmds = {
    load_state: ({ only } = {}) => {
      // 第一次用(既没有页面也没有笔记本)时放一页说明
      const root = bookOf("");
      if (!Object.keys(root.files).length && !bookNames().length) {
        root.files["欢迎"] = WELCOME;
        root.meta = { order: ["欢迎"], active: "欢迎", modes: {} };
      }
      return {
        settings: db.settings,
        notes_dir: "(浏览器预览)",
        books: readBooks({ only }),
        book: bookNames().includes(db.book) ? db.book : "",
        hotkey_error: null,
        // 测试用 __mockControl.captureError 模拟快速记录的热键注册失败
        capture_error: window.__mockControl?.captureError ?? null,
        settings_error: null,
        // 测试用 __mockControl.settingsNotice 模拟后端的提示(比如设置文件损坏、已改名留底)
        settings_notice: window.__mockControl?.settingsNotice ?? null,
        // 测试用 __mockControl.version 模拟正式版本号(新版本提醒只在版本号像 0.4.3 时检查)
        version: window.__mockControl?.version ?? "预览",
        debug: true,
      };
    },
    read_notes: (args) => readBooks(args),
    // 只列笔记本和页面名(小窗判断链接存不存在、补全用)
    page_index: () => ["", ...bookNames()].map((name) => ({ name, notes: readBook(name).notes.map((n) => n.name) })),
    // 小窗里点的页面链接:让主窗口打开(预览里主窗口和小窗是两个网页,测试用 __mockControl.openedInMain 看)
    open_page_in_main: ({ book, target }) => {
      if (window.__mockControl) (window.__mockControl.openedInMain ||= []).push({ book, target });
      window.__mockEmit?.("open-page", { book, target });
    },
    book_exists: ({ book }) => has(db.books, book),
    // 和后端一样:文件在别处被改过(既不是上次读到的 expected,也不是要写的内容),
    // 先把别处的版本另存成冲突副本(设置里选了直接覆盖就不留)
    save_note: ({ book, name, content, expected }) => {
      backup();
      const b = bookOf(book);
      const now = has(b.files, name) ? b.files[name] : null;
      let conflict = null;
      if (db.settings.conflict_mode !== "overwrite" && expected != null && now != null && now !== expected && now !== content) {
        const copy = uniqPage(b, conflictName(name));
        b.files[copy] = now;
        conflict = { name: copy, content: now };
      }
      if (db.settings.page_history && now != null && now !== content) keepHistory(db, book, name, now);
      b.files[name] = content;
      return { conflict };
    },
    create_note: ({ book, name }) => {
      backup();
      const b = bookOf(book);
      const n = uniqPage(b, name);
      b.files[n] = "";
      return n;
    },
    rename_note: ({ book, old, new: nw }) => {
      const b = has(db.books, book) ? fixBook(db.books[book]) : fixBook({});
      const n = uniqPage(b, nw, old);
      if (n === old) return n;
      if (!has(b.files, old)) throw `找不到页面「${old}」`;
      backup();
      const content = b.files[old];
      delete b.files[old];
      b.files[n] = content;
      return n;
    },
    // 快速记录新建的页面没写东西:直接删掉,不进回收站(只删空的)
    delete_if_empty: ({ book, name }) => {
      if (!has(db.books, book) || !has(db.books[book].files, name) || db.books[book].files[name].trim()) return false;
      delete db.books[book].files[name];
      return true;
    },
    delete_note: ({ book, name }) => {
      backup();
      if (!has(db.books, book) || !has(db.books[book].files, name)) return;
      const content = db.books[book].files[name];
      toTrash({ kind: "page", book, name, preview: content.split(/\s+/).filter(Boolean).join(" ").slice(0, 120), pages: 0, content });
      delete db.books[book].files[name];
    },
    move_note: ({ book, name, target }) => {
      backup();
      if (book === target) return name;
      if (!has(db.books, book) || !has(db.books[book].files, name)) throw `找不到页面「${name}」`;
      const src = db.books[book];
      const dst = bookOf(target);
      const n = uniqPage(dst, name);
      dst.files[n] = src.files[name];
      delete src.files[name];
      // 页面用到的图片和附件也复制过去(和后端一样,原来的留着)
      for (const [, angled, plain] of String(dst.files[n]).matchAll(/\]\((?:<(assets\/[^>\n]+)>|(assets\/[^)\s]+))/g)) {
        const rel = angled || plain;
        const from = db.images?.[book + "\n" + rel];
        if (from && !db.images[target + "\n" + rel]) db.images[target + "\n" + rel] = from;
        const file = db.attachments?.[book + "\n" + rel];
        if (file && !db.attachments[target + "\n" + rel]) db.attachments[target + "\n" + rel] = { ...file };
      }
      return n;
    },
    // 笔记本已经不在了就不写,免得把删掉的笔记本又建出来
    // 带了 groups 才改分组(和 Rust 一样只记还有页面的分组);带了 pinned 才改固定的页面
    save_meta: ({ book, order, active, modes, groups, note_groups, pinned, base }) => {
      if (!has(db.books, book)) return;
      if (base) ({ order, groups, note_groups, pinned } = keepDiskChanges(readBook(book), base, { order, groups, note_groups, pinned }));
      const old = db.books[book].meta || {};
      const meta = { ...old, order, active, modes, groups: old.groups || [], note_groups: old.note_groups || {} };
      if (pinned) meta.pinned = pinned.filter((n, i, a) => order.includes(n) && a.indexOf(n) === i);
      if (groups) {
        const ng = Object.fromEntries(
          Object.entries(note_groups || {}).filter(([n, id]) => id && order.includes(n) && groups.some((g) => g.id === id)),
        );
        meta.groups = groups.filter((g) => g.id && Object.values(ng).includes(g.id));
        meta.note_groups = ng;
      }
      db.books[book].meta = meta;
    },
    create_book: ({ name }) => {
      backup();
      const n = uniqBook(name);
      db.books[n] = fixBook({});
      return n;
    },
    rename_book: ({ old, new: nw }) => {
      backup();
      if (!old) throw "「默认」笔记本不能改名";
      if (!has(db.books, old)) throw `找不到笔记本「${old}」`;
      const n = uniqBook(nw, old);
      if (n !== old) {
        const b = db.books[old];
        delete db.books[old];
        db.books[n] = b;
        if (db.book === old) db.book = n;
      }
      return n;
    },
    set_book_appearance: ({ book, icon, color }) => {
      if (!["book", "folder", "briefcase", "heart", "star", "lightbulb", "code", "bookmark"].includes(icon)) throw "不支持的笔记本图标";
      if (color && !parseAccent(color)) throw "图标颜色格式无效";
      if (!has(db.books, book)) throw "笔记本不存在";
      const meta = bookOf(book).meta;
      meta.icon = icon === "book" ? "" : icon;
      meta.icon_color = tidyAccent(color);
    },
    delete_book: ({ name }) => {
      backup();
      if (!name) throw "「默认」笔记本不能删除";
      if (!has(db.books, name)) return;
      toTrash({ kind: "book", book: "", name, preview: "", pages: Object.keys(db.books[name].files).length, data: db.books[name] });
      delete db.books[name];
      if (db.book === name) db.book = "";
    },
    // 回收站:和后端一样,页面恢复到原来的笔记本(不在了就重新建),重名时加编号
    trash_list: () => db.trash.map(({ content, data, ...item }) => item),
    trash_restore: ({ id }) => {
      const item = db.trash.find((t) => t.id === id);
      if (!item) throw "回收站里已经没有这一项了";
      db.trash = db.trash.filter((t) => t !== item);
      backup();
      if (item.kind === "book") {
        const name = uniqBook(item.name);
        db.books[name] = fixBook(item.data);
        return { book: name, name: "" };
      }
      const b = bookOf(item.book);
      const name = uniqPage(b, item.name);
      b.files[name] = item.content;
      return { book: item.book, name };
    },
    trash_purge: ({ id }) => {
      if (!db.trash.some((t) => t.id === id)) throw "回收站里已经没有这一项了";
      db.trash = db.trash.filter((t) => t.id !== id);
    },
    trash_empty: () => {
      const n = db.trash.length;
      db.trash = [];
      return n;
    },
    page_history: ({ book, name }) => (db.history[book + "\n" + name] || []).map(({ stamp, saved, content }) => ({
      stamp, saved, size: content.length, preview: [...content.split(/\s+/).filter(Boolean).join(" ")].slice(0, 80).join(""),
    })),
    read_history: ({ book, name, stamp }) => {
      const v = (db.history[book + "\n" + name] || []).find((h) => h.stamp === stamp);
      if (!v) throw "这个历史版本已经不在了";
      return v.content;
    },
    restore_history: ({ book, name, stamp }) => {
      const v = (db.history[book + "\n" + name] || []).find((h) => h.stamp === stamp);
      if (!v) throw "这个历史版本已经不在了";
      const b = bookOf(book);
      if (!has(b.files, name)) throw `找不到页面「${name}」`;
      backup();
      // 现在的内容已经在历史里(刚从历史恢复过来)就不再多留
      const list = db.history[book + "\n" + name];
      if (!list.some((h) => h.content === b.files[name])) keepHistory(db, book, name, b.files[name], true);
      b.files[name] = v.content;
    },
    set_current_book: ({ book }) => void (db.book = book),
    // 测试用 __mockControl.backupSkipped 模拟最近一份备份跳过的文件
    backup_info: () => ({ dir: "(浏览器预览)", latest: db.backups.at(-1) ?? null, count: db.backups.length, skipped: window.__mockControl?.backupSkipped ?? [] }),
    open_backup_dir: () => toast("(预览)会在资源管理器里打开备份文件夹"),
    save_settings: ({ settings, migrateNotes }) => {
      if (migrateNotes && window.__mockControl?.migrationError) throw new Error(window.__mockControl.migrationError);
      if (migrateNotes && window.__mockControl) window.__mockControl.migrationRequested = true;
      const s = {
        ...settings,
        hotkey: String(settings.hotkey ?? "").trim(),
        notes_dir: String(settings.notes_dir ?? "").trim(),
        backup_dir: String(settings.backup_dir ?? "").trim(),
        backup_keep: Math.min(365, Math.max(1, Math.round(Number(settings.backup_keep)) || 1)),
        date_format: tidyDateFormat(settings.date_format),
        ctrl_f: pickOne(settings.ctrl_f, ["page", "all"]),
        find_bar_pos: pickOne(settings.find_bar_pos, ["top", "bottom"]),
        block_context_menu: pickOne(settings.block_context_menu, ["system", "block"]),
        code_exit_mode: pickOne(settings.code_exit_mode, ["blank3", "blank2", "ctrl"]),
        heading_fold_show: pickOne(settings.heading_fold_show, ["hover", "always"]),
        heading_fold_color: tidyAccent(settings.heading_fold_color),
        conflict_mode: pickOne(settings.conflict_mode, ["copy", "overwrite"]),
        settings_nav: pickOne(settings.settings_nav, ["left", "top"]),
        color_presets: [...new Set(
          (Array.isArray(settings.color_presets) ? settings.color_presets : settings.book_color_presets || [])
            .map((v) => tidyAccent(v))
            .filter(Boolean)
        )].slice(0, 20),
        color_library: Array.isArray(settings.color_library) ? perKind(settings.color_library) : null,
        quick_color_count: Math.min(128, Math.max(1, Math.round(Number(settings.quick_color_count) || 5))),
        quick_colors: Array.isArray(settings.quick_colors) ? perKind(settings.quick_colors) : null,
        color_library_rev: Math.max(0, Math.round(Number(settings.color_library_rev) || 0)),
        quick_color_limit: Math.min(128, Math.max(0, Math.round(Number(settings.quick_color_limit) || 0))),
        quick_gradient_limit: Math.min(128, Math.max(0, Math.round(Number(settings.quick_gradient_limit) || 0))),
        quick_material_limit: Math.min(128, Math.max(0, Math.round(Number(settings.quick_material_limit) || 0))),
        material_library: Array.isArray(settings.material_library)
          ? [...new Set(settings.material_library.map((v) => tidyAccent(v)).filter(Boolean))].slice(0, 128) : null,
        color_layout: pickOne(settings.color_layout, ["tabs", "rows"]),
        color_open_tab: pickOne(settings.color_open_tab, ["remember", "solid", "gradient", "material", "follow"]),
        gradient_shape: pickOne(settings.gradient_shape, ["square", "bar", "round"]),
        gradient_names: settings.gradient_names !== false,
        color_hover_card: settings.color_hover_card !== false,
        edge_line_length_unit: settings.edge_line_length_unit === "px" ? "px" : "percent",
        edge_line_length: Math.min(100, Math.max(10, Number(settings.edge_line_length) || 100)),
        edge_line_length_px: Math.min(600, Math.max(24, Number(settings.edge_line_length_px) || 120)),
        outline_mode: pickOne(settings.outline_mode, ["hover", "pinned"]),
        outline_side: pickOne(settings.outline_side, ["right", "left"]),
        outline_depth: Math.min(6, Math.max(1, Math.round(Number(settings.outline_depth)) || 3)),
        outline_width: Math.min(360, Math.max(140, Math.round(Number(settings.outline_width)) || 200)),
        outline_opacity: Math.min(100, Math.max(40, Math.round(Number(settings.outline_opacity)) || 100)),
        tab_overflow: pickOne(settings.tab_overflow, ["scroll", "wrap", "drawer"]),
        tab_drawer_side: pickOne(settings.tab_drawer_side, ["left", "right"]),
        tab_group_style: pickOne(settings.tab_group_style, ["line", "tint"]),
        pin_style: pickOne(settings.pin_style, ["icon", "tint", "none"]),
        quick_switch_scope: pickOne(settings.quick_switch_scope, ["all", "book"]),
        page_link_click: pickOne(settings.page_link_click, ["ctrl", "click"]),
        page_link_suggest: pickOne(settings.page_link_suggest, ["brackets", "typing", "off"]),
        page_link_rename: pickOne(settings.page_link_rename, ["ask", "auto", "off"]),
        page_link_brackets: pickOne(settings.page_link_brackets, ["faint", "show", "hide"]),
        page_link_underline: pickOne(settings.page_link_underline, ["hover", "solid", "dashed", "none"]),
        page_link_color: tidyAccent(settings.page_link_color),
        page_link_broken_color: tidyAccent(settings.page_link_broken_color),
        quick_switch_key: [...String(settings.quick_switch_key ?? "").trim()].slice(0, 40).join(""),
        sel_bar: pickOne(settings.sel_bar, ["always", "nobar", "off"]),
        sel_bar_pos: pickOne(settings.sel_bar_pos, ["above", "below"]),
        sel_bar_items: Array.isArray(settings.sel_bar_items)
          ? settings.sel_bar_items.filter((id, i, a) => typeof id === "string" && id && id.length <= 32 && a.indexOf(id) === i).slice(0, 64)
          : DEFAULT_SETTINGS.sel_bar_items,
        tab_rows: Math.min(8, Math.max(2, Math.round(Number(settings.tab_rows)) || 4)),
        tab_drawer_width: Math.min(360, Math.max(140, Math.round(Number(settings.tab_drawer_width)) || 200)),
        mini_hotkey: pickOne(settings.mini_hotkey, ["follow", "independent"]),
        image_size: pickOne(settings.image_size, ["full", "medium", "small"]),
        mini_opacity: Math.min(100, Math.max(40, Math.round(Number(settings.mini_opacity)) || 100)),
        mini_max: Math.min(20, Math.max(0, Math.round(Number(settings.mini_max)) || 0)),
        mini_windows: db.settings.mini_windows || [],
        capture_hotkey: [...String(settings.capture_hotkey ?? "").trim()].slice(0, 40).join(""),
        capture_target: pickOne(settings.capture_target, ["page", "new"]),
        capture_page: tidyName(settings.capture_page, "收集箱"),
        capture_name: tidyName(settings.capture_name, DEFAULT_SETTINGS.capture_name),
        capture_where: pickOne(settings.capture_where, ["end", "start"]),
        capture_format: pickOne(settings.capture_format, ["paragraph", "list", "task"]),
        capture_position: pickOne(settings.capture_position, ["remember", "center", "cursor"]),
        template_book: tidyName(settings.template_book, "模板"),
        snippets: tidySnippets(settings.snippets),
        snippet_key: pickOne(settings.snippet_key, ["tab", "space", "off"]),
        calc_key: pickOne(settings.calc_key, ["tab", "equals", "off"]),
        calc_decimals: pickOne(String(settings.calc_decimals), ["auto", "0", "1", "2", "3", "4", "5", "6"]),
        shortcuts: settings.shortcuts && typeof settings.shortcuts === "object" ? settings.shortcuts : {},
        fullscreen_mode: pickOne(settings.fullscreen_mode, ["screen", "window"]),
        fullscreen_width: Math.min(2000, Math.max(480, Math.round(Number(settings.fullscreen_width)) || 860)),
        fullscreen_font_size: Number(settings.fullscreen_font_size) ? Math.min(40, Math.max(10, Math.round(Number(settings.fullscreen_font_size)))) : 0,
      };
      // 测试用 __mockControl.takenHotkeys:被别的程序占用的全局热键,和后端一样换回原来的、别的设置照常保存
      const taken = (k) => (window.__mockControl?.takenHotkeys || []).some((x) => x.toLowerCase() === String(k).toLowerCase());
      if (s.hotkey !== db.settings.hotkey && taken(s.hotkey)) s.hotkey = db.settings.hotkey;
      if (s.capture_hotkey !== db.settings.capture_hotkey && taken(s.capture_hotkey)) {
        s.capture_hotkey = db.settings.capture_hotkey;
        s.capture_enabled = db.settings.capture_enabled;
      }
      if (s.capture_enabled !== false && s.capture_hotkey && s.capture_hotkey.toLowerCase() === s.hotkey.toLowerCase()) {
        throw "快速记录的热键和呼出热键一样,换一个吧";
      }
      const notes = normPath(s.notes_dir);
      const dest = normPath(s.backup_dir);
      if (s.backup_enabled && notes && dest && (dest === notes || dest.startsWith(notes + "\\"))) {
        throw "备份位置不能放在笔记文件夹里面,请换一个文件夹";
      }
      return (db.settings = s);
    },
    pause_hotkey: () => {},
    resume_hotkey: () => {},
    probe_hotkey: ({ combo }) => {
      if ((window.__mockControl?.takenHotkeys || []).some((x) => x.toLowerCase() === combo.toLowerCase())) throw "HotKey already registered";
    },
    // 测试用:导出的文字记在 __mockControl.exported;导入时读 __mockControl.importText(没有就是取消)
    export_shortcuts: ({ text }) => {
      if (window.__mockControl) window.__mockControl.exported = text;
      return true;
    },
    import_shortcuts: () => window.__mockControl?.importText ?? null,
    set_fullscreen: ({ on }) => {
      if (window.__mockControl) window.__mockControl.fullscreen = on;
    },
    note_activity: () => {},
    start_window_drag: () => {
      if (window.__mockControl) window.__mockControl.dragStarted = (window.__mockControl.dragStarted || 0) + 1;
    },
    // 测试可以用 __mockControl.pickFolder 指定"选中"的文件夹
    pick_folder: ({ title }) => {
      if (window.__mockControl && has(window.__mockControl, "pickFolder")) return window.__mockControl.pickFolder;
      toast(`(预览)会弹出「${title || "选择文件夹"}」对话框`);
      return null;
    },
    // 从 minipad2 导入:浏览器里读不了文件,测试用 __mockControl.minipad2 = { path, preview, books, skipped, warnings } 模拟
    minipad2_preview: ({ path }) => {
      const m = window.__mockControl?.minipad2;
      if (!m || normPath(path) !== normPath(m.path)) {
        throw `「${path}」里没有找到 minipad2 的数据。请选 minipad2 的程序文件夹(里面有 data 文件夹),或者它的 data 文件夹`;
      }
      return { folder: m.path, warnings: [], ...m.preview };
    },
    // 暂存区:m.books 里有页面的笔记本,页面重名时加编号(和后端一样)
    minipad2_stage: ({ path, options }) => {
      const m = window.__mockControl?.minipad2;
      if (!m || normPath(path) !== normPath(m.path)) throw `「${path}」里没有找到 minipad2 的数据`;
      m.stagedOptions = options;
      return { books: stagedBooks(m), skipped: m.skipped ?? 0, warnings: m.importWarnings ?? [] };
    },
    minipad2_import: ({ path, options, leave }) => {
      const m = window.__mockControl?.minipad2;
      if (!m || normPath(path) !== normPath(m.path)) throw `「${path}」里没有找到 minipad2 的数据`;
      m.options = options;
      m.leave = leave;
      backup();
      const books = [];
      let pages = 0;
      stagedBooks(m).forEach((plan, i) => {
        if (leave?.books?.includes(i)) return;
        const picked = plan.pages.filter((_, j) => !leave?.pages?.some(([bi, pj]) => bi === i && pj === j));
        if (!picked.length) return;
        const name = uniqBook(plan.name);
        const b = (db.books[name] = fixBook({}));
        for (const p of picked) {
          b.files[p.name] = p.content;
          b.meta.order.push(p.name);
          pages++;
        }
        b.meta.active = b.meta.order[0];
        books.push(name);
      });
      return { books, pages, skipped: m.skipped ?? 0, warnings: m.importWarnings ?? [] };
    },
    hide_window: () => toast("(预览)窗口会隐藏到托盘,按 Ctrl+M 再呼出"),
    expand_edge: () => window.__mockEmit?.("edge-shown"),
    ball_info: () => {
      const s = db.settings || DEFAULT_SETTINGS;
      return { size: s.ball_size ?? 48, icon: s.ball_icon || "app", color: s.ball_color || "", opacity: s.ball_opacity ?? 100, open: s.ball_open || "click", image: window.__mockControl?.ballImage || null };
    },
    pick_ball_icon: () => window.__mockControl?.pickBallImage ?? null,
    refresh_ball_icon: () => window.__mockControl?.ballImage || null,
    collapse_to_ball: () => {
      if (window.__mockControl) window.__mockControl.collapsed = (window.__mockControl.collapsed || 0) + 1;
      toast("(预览)窗口会缩成悬浮图标,点图标再放出来");
    },
    expand_from_ball: () => {},
    open_notes_dir: () => toast("(预览)会在资源管理器里打开笔记文件夹"),
    open_link: ({ url }) => void window.open(url, "_blank", "noopener"),
    // 新版本提醒(0.5.13):测试用 __mockControl.latestRelease 给出 GitHub 上最新版本的标签,latestAsked 数问了几次
    latest_release: () => {
      const control = window.__mockControl;
      if (control) control.latestAsked = (control.latestAsked || 0) + 1;
      return control?.latestRelease ?? null;
    },
    webdav_test: (draft = {}) => {
      if (window.__mockControl?.webdavTestError) throw window.__mockControl.webdavTestError;
      if (!draft.server && !db.settings?.webdav_server) throw "请先填写服务器地址";
      return "连接成功，目录读取和写入测试通过（预览模拟）";
    },
    webdav_set_password: () => {},
    webdav_status: () => window.__mockControl?.webdavStatus || ({
      state: db.settings?.webdav_enabled ? "synced" : "off",
      message: db.settings?.webdav_enabled ? "已同步（预览模拟）" : "WebDAV 尚未开启",
      last_time: "", history: [],
    }),
    webdav_sync_now: () => {
      const control = window.__mockControl;
      if (control) control.webdavSyncCalls = (control.webdavSyncCalls || 0) + 1;
      return { uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0,
        changed: [], rescan_needed: control?.webdavRescanNeeded || false };
    },
    webdav_forget: () => { db.settings.webdav_enabled = false; persist(); },
    local_path_exists: async ({ path }) => {
      const control = window.__mockControl;
      if (control?.slowLocalPathMs) await new Promise(resolve => setTimeout(resolve, control.slowLocalPathMs));
      return !!control?.existingLocalPaths?.includes(path);
    },
    open_path: ({ path, reveal, confirmed }) => {
      if (window.__mockControl) (window.__mockControl.openedPaths ||= []).push({ path, reveal, confirmed });
      toast("(预览)本地路径：" + path);
    },
    quit_ack: () => true,
    quit_cancel: () => {},
    show_window: () => {},
    quit_app: () => {},
    // 小窗:预览里不真的开窗口,只记下来并像后端一样发 mini-changed;
    // 小窗那边用 index.html?mini=1&book=&page= 打开(mini_self 从网址里读)
    // capture:快速记录,不受小窗开关和个数的限制
    mini_open: ({ book, name, x, y, capture }) => {
      const s = db.settings;
      if (!capture && !s.mini_enabled) throw "小窗已经关掉了,可以在 设置 → 窗口 里打开";
      if (!capture && s.mini_max && minis.length >= s.mini_max) throw `最多同时开 ${s.mini_max} 个小窗,先关掉一个吧(设置 → 窗口 可以改)`;
      if (!has(db.books, book) || !has(db.books[book].files, name)) throw `找不到页面「${name}」`;
      if (window.__mockControl) (window.__mockControl.miniOpened ||= []).push(capture ? { book, name, x, y, capture } : { book, name, x, y });
      if (!minis.some((m) => m.book === book && m.name === name)) minis.push({ book, name });
      emitMinis();
    },
    mini_self: () => {
      const q = new URLSearchParams(location.search);
      if (!q.has("mini")) return null;
      const s = db.settings;
      return { book: q.get("book") || "", name: q.get("page") || "", top: s.mini_on_top, opacity: s.mini_opacity, capture: q.has("capture") };
    },
    mini_list: () => minis.map((m) => ({ ...m })),
    mini_focus: ({ book, name }) => {
      if (window.__mockControl) (window.__mockControl.miniFocused ||= []).push(name);
      return minis.some((m) => m.book === book && m.name === name);
    },
    mini_recall: ({ book, name }) => {
      if (window.__mockControl) (window.__mockControl.miniRecalled ||= []).push(name);
      return minis.some((m) => m.book === book && m.name === name);
    },
    mini_close: ({ back }) => {
      if (window.__mockControl) (window.__mockControl.miniClosed ||= []).push(back);
    },
    mini_set: ({ top, opacity }) => {
      if (window.__mockControl) (window.__mockControl.miniSet ||= []).push({ top, opacity });
    },
    mini_restore: () => {},
    // 图片:存成 data: 网址放在 db.images 里,显示时用 __mockImage 取回
    save_image: (bytes, { headers } = {}) => {
      const { book, ext } = JSON.parse(decodeURIComponent(headers?.["x-image"] || ""));
      if (!db.settings.image_paste) throw "粘贴图片已经关掉了,可以在 设置 → 编辑 里打开";
      if (!has(db.books, book)) throw "找不到这个笔记本";
      const type = { jpg: "jpeg" }[ext] || ext;
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      db.images ||= {};
      let n = 1;
      const stamp = window.__mockControl?.imageStamp || "20261016-101500";
      let path = `assets/img-${stamp}.${ext}`;
      while (db.images[book + "\n" + path]) path = `assets/img-${stamp}-${++n}.${ext}`;
      db.images[book + "\n" + path] = `data:image/${type};base64,${btoa(bin)}`;
      return path;
    },
    // 附件(0.5.6):拖进来的文件一块一块传,最后一块到了记进 db.attachments(只记名字和大小)
    save_attachment: (bytes, { headers } = {}) => {
      const { book, name, id, offset, last } = JSON.parse(decodeURIComponent(headers?.["x-attachment"] || ""));
      const s = db.settings;
      if (!s.attachment_drop) throw "拖进来的文件存成附件已经关掉了,可以在 设置 → 编辑 里打开";
      if (!has(db.books, book)) throw "找不到这个笔记本";
      const control = window.__mockControl;
      if (control) (control.attachmentChunks ||= []).push({ name, offset, size: bytes.length, last });
      uploads[id] = (offset ? uploads[id] || 0 : 0) + bytes.length;
      if (uploads[id] > (s.attachment_max_mb || 50) * 1024 * 1024) {
        delete uploads[id];
        throw `文件太大了(超过 ${s.attachment_max_mb} MB)`;
      }
      if (control?.attachmentError) {
        delete uploads[id];
        throw control.attachmentError;
      }
      if (!last) return "";
      db.attachments ||= {};
      const clean = name.replace(/[<>:"/\\|?*]/g, "_");
      const dot = clean.lastIndexOf(".");
      const [stem, ext] = dot > 0 ? [clean.slice(0, dot), clean.slice(dot)] : [clean, ""];
      let rel = `assets/${clean}`;
      for (let n = 2; db.attachments[book + "\n" + rel.toLowerCase()] || Object.keys(db.attachments).some((k) => k.toLowerCase() === (book + "\n" + rel).toLowerCase()); n++) rel = `assets/${stem}-${n}${ext}`;
      db.attachments[book + "\n" + rel] = { size: uploads[id] };
      delete uploads[id];
      persist();
      return rel;
    },
    discard_attachment: ({ id }) => {
      delete uploads[id];
      if (window.__mockControl) (window.__mockControl.attachmentsDiscarded ||= []).push(id);
    },
    attachment_path: ({ book, path }) => {
      let rel = path.replace(/^\.\//, "");
      if (!db.attachments?.[book + "\n" + rel]) {
        try { rel = decodeURIComponent(rel); } catch { /* 原样 */ }
      }
      if (!/^assets\/[^/]/.test(rel) || rel.split("/").some((p) => p === ".." || p.startsWith(".")) || !db.attachments?.[book + "\n" + rel]) {
        throw "找不到这个附件,可能已经删掉或者改了名字";
      }
      return ["C:\\Users\\me\\Minipad", book, ...rel.split("/")].filter(Boolean).join("\\");
    },
    mini_flush_all: () => window.__mockControl?.miniFlushErrors ?? [],
    mini_flushed: ({ error }) => {
      if (window.__mockControl) (window.__mockControl.miniFlushed ||= []).push(error);
    },
  };

  // 方便在浏览器控制台(和界面测试)里模拟"文件在别处被改了":直接改这两个对象,不要整个换掉
  window.__mockBooks = db.books;
  window.__mockImage = (book, path) => db.images?.[book + "\n" + path.replace(/^\.\//, "")] || "";
  // 附件:"笔记本\nassets/名字" → { size },测试里可以直接放进去
  window.__mockAttachments = (db.attachments ||= {});
  window.__mockFiles = db.books[""].files;
  // 模拟后端发来的事件(比如贴边隐藏):window.__mockEmit("edge-hidden", "top")
  const listeners = {};
  window.__mockEmit = (ev, payload) => (listeners[ev] || []).forEach((cb) => cb({ event: ev, payload }));
  // 测试里模拟小窗关掉:window.__mockMiniClosed("", "页面", true) 和后端一样先发 mini-changed 再发 mini-returned
  window.__mockMiniClosed = (book, name, back = false) => {
    minis = minis.filter((m) => !(m.book === book && m.name === name));
    emitMinis();
    window.__mockEmit("mini-returned", { book, name, back });
  };
  return {
    invoke: async (cmd, args = {}, options = {}) => {
      // 测试专用：在页面控制台可模拟慢磁盘与写入失败。
      const test = window.__mockControl;
      if (Array.isArray(test?.calls)) test.calls.push(cmd);
      if (test?.delay?.[cmd]) await new Promise((resolve) => setTimeout(resolve, test.delay[cmd]));
      if (test?.fail?.[cmd]) throw new Error(test.fail[cmd]);
      if (cmd === "save_note" && test?.failNote?.[args.name]) throw new Error(test.failNote[args.name]);
      try {
        return cmds[cmd](args, options);
      } finally {
        persist();
      }
    },
    listen: async (ev, cb) => {
      (listeners[ev] ||= []).push(cb);
      return () => (listeners[ev] = listeners[ev].filter((c) => c !== cb));
    },
  };
}
