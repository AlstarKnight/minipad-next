// Browser-level Android-shell regression tests. The native IPC boundary is mocked;
// Android CI additionally compiles the real Rust backend and signs the APK.
import { before, after, test } from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { serve } from "../scripts/serve.mjs";

let browser, server, url;
const root = fileURLToPath(new URL("../mobile-dist/", import.meta.url));
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nP7sAAAAASUVORK5CYII=",
  "base64",
);

before(async () => {
  server = await serve(root);
  url = `http://127.0.0.1:${server.address().port}/mobile.html`;
  browser = await chromium.launch({ headless: true });
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  if (server) await new Promise((done) => server.close(done));
});

async function chooseNote(page, name) {
  await page.click("#open-drawer");
  await page.locator("#note-filter").fill("");
  await page.locator("#notes-list button").filter({ hasText: name }).click();
}

// look: the saved appearance (0.4.4). Older tests were written for the original look, so they get "classic".
// They were also written for the 0.5.2 layout, so a look without a layout gets layout "classic" (0.5.4);
// look: null is a fresh install (the clean layout).
// sharedColors: the color library file already in the notes folder (synced from the desktop).
// share (0.5.5): gives the page the Android MinipadShare bridge; an object is a share the app was opened with.
// 0.5.6: setOptions records the share settings (enabled keeps the text switch), openFile and discard record their calls.
async function open({ colorScheme, keyboard, look = { ui: "classic" }, sharedColors = null, share = undefined } = {}) {
  const context = await browser.newContext({ viewport: { width: 390, height: 740 }, colorScheme });
  if (share !== undefined) {
    await context.addInitScript((first) => {
      const queue = first ? [JSON.stringify(first)] : [];
      window.__share = { queue, done: [], enabled: [], options: [], opened: [], discarded: [], openResult: "" };
      window.MinipadShare = {
        take: () => queue.shift() ?? null,
        done: (message, back) => window.__share.done.push({ message, back }),
        setOptions: (json) => {
          const options = JSON.parse(json);
          window.__share.options.push(options);
          window.__share.enabled.push(options.text);
        },
        openFile: (path) => { window.__share.opened.push(path); return window.__share.openResult; },
        discard: (json) => window.__share.discarded.push(...JSON.parse(json)),
      };
    }, share);
  }
  if (sharedColors) await context.addInitScript((c) => { window.__sharedColors = c; }, sharedColors);
  if (look && !look.layout) look = { layout: "classic", ...look };
  if (look) await context.addInitScript((v) => { if (!localStorage.getItem("minipad-mobile-look")) localStorage.setItem("minipad-mobile-look", v); }, JSON.stringify(look));
  if (keyboard) {
    // Android WebViews can shrink only the visual viewport when the soft keyboard opens.
    await context.addInitScript(() => {
      const fake = Object.assign(new EventTarget(), { width: innerWidth, height: innerHeight, offsetTop: 0, scale: 1 });
      Object.defineProperty(window, "visualViewport", { value: fake, configurable: true });
    });
  }
  await context.addInitScript(() => {
    const disk = [
      { name: "", notes: [
        { name: "一", content: "# 标题\n\n第一段", unreadable: false },
        { name: "二", content: "第二页", unreadable: false },
      ] },
    ];
    const writes = [];
    const images = {};
    const calls = { list: 0, read: 0, commands: [] };
    const listeners = {};
    // Android 返回键(Tauri 的 onBackButtonPress):登记了才由页面处理,back() 模拟按一次
    const backHandlers = [];
    window.__mobileTest = { disk, writes, images, calls, failSaves: 0, readDelay: 0, conflictNext: false,
      colors: window.__sharedColors ?? null, colorWrites: [],
      emit: (name, payload) => listeners[name]?.({ payload }),
      backListeners: () => backHandlers.length,
      back: () => { for (const handler of [...backHandlers]) handler({ canGoBack: false }); } };
    window.__TAURI__ = { event: { listen: async (name, handler) => { listeners[name] = handler; return () => {}; } },
    app: {
      async onBackButtonPress(handler) {
        backHandlers.push(handler);
        return { unregister: async () => { backHandlers.splice(backHandlers.indexOf(handler), 1); } };
      },
    }, core: {
      async invoke(command, args = {}) {
        calls.commands.push(command);
        const book = disk.find((b) => b.name === args.book) || disk[0];
        if (command === "mobile_list_books") {
          calls.list++;
          return disk.map((b) => ({ name: b.name, notes: b.notes.map((n) => n.name), icon: b.icon || "", icon_color: b.icon_color || "" }));
        }
        if (command === "mobile_read_note") {
          calls.read++;
          if (window.__mobileTest.readDelay) await new Promise((r) => setTimeout(r, window.__mobileTest.readDelay));
          const { content, unreadable } = book.notes.find((n) => n.name === args.name);
          return { content, unreadable, reason: null };
        }
        if (command === "mobile_save_note") {
          if (window.__mobileTest.failSaves-- > 0) throw new Error("disk full");
          const note = book.notes.find((n) => n.name === args.name);
          if (note.content !== args.expected) throw new Error("stale expected content");
          note.content = args.content;
          writes.push({ ...args });
          if (window.__mobileTest.conflictNext) {
            window.__mobileTest.conflictNext = false;
            book.notes.push({ name: args.name + " 冲突副本", content: "旧内容", unreadable: false });
            return { conflict_name: args.name + " 冲突副本" };
          }
          return { conflict_name: null };
        }
        if (command === "mobile_create_book") {
          disk.push({ name: args.name, notes: [] });
          return args.name;
        }
        if (command === "mobile_create_note") {
          book.notes.push({ name: args.name, content: "", unreadable: false });
          return args.name;
        }
        if (command === "mobile_rename_book") {
          disk.find((b) => b.name === args.old).name = args.new;
          return args.new;
        }
        if (command === "mobile_delete_book") {
          disk.splice(disk.findIndex((b) => b.name === args.name), 1);
          return null;
        }
        if (command === "mobile_set_book_appearance") {
          Object.assign(book, { icon: args.icon === "book" ? "" : args.icon, icon_color: args.color });
          return null;
        }
        if (command === "mobile_set_page_order") {
          window.__mobileTest.orders = [...(window.__mobileTest.orders || []), args.order];
          book.notes.sort((a, b) => args.order.indexOf(a.name) - args.order.indexOf(b.name));
          return null;
        }
        if (command === "mobile_link_pages") {
          return disk.flatMap((b) => b.notes.filter((n) => n.content.includes("[[")).map((n) => [b.name, n.name]));
        }
        if (command === "mobile_link_bodies") {
          calls.linkBodies = (calls.linkBodies || 0) + 1;
          return disk.flatMap((b) => b.notes.filter((n) => n.content.includes("[[")).map((n) => ({ book: b.name, name: n.name, content: n.content })));
        }
        // 搜索正文(0.5.12):和 Rust 一样不分大小写,当前笔记本在前,每页最多 3 行,nth 是这一页前面一共有几处
        if (command === "mobile_search_text") {
          calls.textSearches = (calls.textSearches || 0) + 1;
          const q = args.query.trim().toLowerCase();
          const hits = [];
          if (!q) return hits;
          for (const b of [...disk].sort((x, y) => (x.name !== args.book) - (y.name !== args.book))) {
            for (const n of b.notes) {
              let nth = 0;
              let kept = 0;
              n.content.split("\n").forEach((line, i) => {
                const count = line.toLowerCase().split(q).length - 1;
                if (!count) return;
                if (kept++ < 3) hits.push({ book: b.name, name: n.name, line: i + 1, nth, text: line.trim() });
                nth += count;
              });
            }
          }
          return hits.slice(0, 100);
        }
        // 历史版本(0.5.14):测试里直接放进 history["笔记本\n页面"],新的在前;恢复时先把现在的内容留一份
        if (command === "mobile_page_history") {
          return ((window.__mobileTest.history ||= {})[args.book + "\n" + args.name] || []).map(({ content, ...h }) => h);
        }
        if (command === "mobile_read_history") {
          const version = ((window.__mobileTest.history ||= {})[args.book + "\n" + args.name] || []).find((h) => h.stamp === args.stamp);
          if (!version) throw new Error("没有这个版本");
          return version.content;
        }
        if (command === "mobile_restore_history") {
          const list = (window.__mobileTest.history ||= {})[args.book + "\n" + args.name] || [];
          const version = list.find((h) => h.stamp === args.stamp);
          if (!version) throw new Error("没有这个版本");
          const note = disk.find((b) => b.name === args.book).notes.find((n) => n.name === args.name);
          list.unshift({ stamp: "20261221-180000-01", saved: 1797000000, size: note.content.length, preview: note.content, content: note.content });
          note.content = version.content;
          (window.__mobileTest.restored ||= []).push(args);
          return null;
        }
        if (command === "mobile_read_colors") return window.__mobileTest.colors;
        if (command === "mobile_write_colors") {
          const changed = JSON.stringify(window.__mobileTest.colors) !== JSON.stringify(args.colors);
          window.__mobileTest.colors = args.colors;
          window.__mobileTest.colorWrites.push(args.colors);
          return changed;
        }
        if (command === "mobile_delete_note") {
          book.notes.splice(book.notes.findIndex((n) => n.name === args.name), 1);
          (window.__mobileTest.deleted ||= []).push(args.name);
          return null;
        }
        if (command === "mobile_save_image") {
          images["assets/test.png"] = { mime: args.mime, data: args.data };
          return "assets/test.png";
        }
        // 分享来的文件(0.5.6):像 Rust 那样起名字(图片 img-日期-时间,文件留着名字,重名加 -2)放进 assets;
        // 文件带着 fail 时当成没放成。assets 里的图片放一张 1×1 的 png,页面里能显示
        if (command === "mobile_place_shared") {
          const assets = (window.__mobileTest.assets ||= {});
          (window.__mobileTest.placed ||= []).push(args);
          return args.files.map((f) => {
            if (f.fail) return { rel: "", image: false, size: 0, name: f.name, error: f.fail };
            const ext = { "image/jpeg": ".jpg", "image/png": ".png", "image/gif": ".gif", "image/webp": ".webp", "image/svg+xml": ".svg" }[f.mime];
            const [stem, tail] = ext ? ["img-20261101-130501", ext] : [f.name.replace(/\.[^.]+$/, ""), f.name.match(/\.[^.]+$/)?.[0] ?? ""];
            let rel = `assets/${stem}${tail}`;
            for (let n = 2; assets[args.book + "\n" + rel]; n++) rel = `assets/${stem}-${n}${tail}`;
            assets[args.book + "\n" + rel] = f;
            if (ext) images[rel] = { mime: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nP7sAAAAASUVORK5CYII=" };
            return { rel, image: !!ext, size: f.size, name: f.name, error: null };
          });
        }
        if (command === "mobile_remove_assets") {
          (window.__mobileTest.removed ||= []).push(args);
          for (const rel of args.paths) delete window.__mobileTest.assets?.[args.book + "\n" + rel];
          return null;
        }
        if (command === "mobile_attachment_path") {
          if (!window.__mobileTest.assets?.[args.book + "\n" + args.path]) throw "找不到这个附件,可能已经删掉或者改了名字";
          return `/data/user/0/io.github.alstarknight.minipadnext/notes/${args.book ? args.book + "/" : ""}${args.path}`;
        }
        if (command === "mobile_open_url") {
          (window.__mobileTest.opened ||= []).push(args);
          return null;
        }
        if (command === "mobile_webdav_status") {
          return { state: window.__mobileTest.webdavState ?? "synced", last_time: window.__mobileTest.webdavLast ?? "", message: "已同步（测试）", history: [] };
        }
        if (command === "mobile_webdav_set_password") {
          window.__mobileTest.savedWebdavPassword = args.password;
          return null;
        }
        if (command === "mobile_webdav_test") {
          window.__mobileTest.lastTest = args;
          if (!args.config.server) throw new Error("地址不能为空");
          return "连接测试成功";
        }
        if (command === "mobile_webdav_sync_now") {
          window.__mobileTest.syncCalls = (window.__mobileTest.syncCalls || 0) + 1;
          if (window.__mobileTest.syncDelay) await new Promise(r => setTimeout(r, window.__mobileTest.syncDelay));
          window.__mobileTest.lastSync = args;
          if (window.__mobileTest.bigDelete && !args.confirmDeletes) throw new Error("WEB_DAV_CONFIRM_DELETE:30:60:12:3");
          return { uploaded: 0, downloaded: 0, deleted: 0, conflicts: 0, changed: [] };
        }
        if (command === "mobile_webdav_forget") {
          window.__mobileTest.savedWebdavPassword = null;
          return null;
        }
        throw new Error("Unknown command " + command);
      },
    } };
  });
  // 笔记本 assets 里的图片走 note 协议(http://note.localhost/img?book=…&path=…),这里用模拟磁盘上存的图片回应
  const imageRequests = [];
  await context.route("http://note.localhost/**", async (route) => {
    const query = new URL(route.request().url()).searchParams;
    imageRequests.push({ book: query.get("book"), path: query.get("path") });
    const saved = await route.request().frame().evaluate((path) => window.__mobileTest.images[path] ?? null, query.get("path"));
    if (!saved) return route.fulfill({ status: 404, body: "" });
    await route.fulfill({ status: 200, contentType: saved.mime, body: Buffer.from(saved.data, "base64") });
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  // 0.4.5 起手机上只用应用内对话框:系统的 prompt / confirm / alert 一出现就算错
  page.on("dialog", (dialog) => {
    errors.push(`system ${dialog.type()} dialog: ${dialog.message()}`);
    void dialog.dismiss();
  });
  await page.goto(url);
  try {
    await page.locator("#editor .ProseMirror h1").waitFor({ timeout: 3500 });
  } catch (error) {
    const status = await page.locator("#status").textContent();
    const snippet = await page.locator("#editor").innerHTML();
    throw new Error("Android editor did not initialize: " +
      JSON.stringify({ status, errors, snippet: snippet.slice(0, 500), reason: String(error) }));
  }
  return { context, page, errors, imageRequests };
}

const NOTE_IMAGE = (path, book = "") =>
  `http://note.localhost/img?book=${encodeURIComponent(book)}&path=${encodeURIComponent(path)}`;
// 图片真的显示出来了(解码成功,不是坏图)
const imageLoaded = (img) => img.evaluate((el) => el.complete && el.naturalWidth > 0 && !el.classList.contains("broken"));
// 应用内对话框:给了文字就填进输入框,然后点确定
async function answerDialog(page, text) {
  await page.locator("#dialog").waitFor({ state: "visible" });
  if (text != null) await page.fill("#dialog-input", text);
  await page.click("#dialog-ok");
  await page.locator("#dialog").waitFor({ state: "hidden" });
}

test("mobile Milkdown renders notes, saves edits and switches pages", async () => {
  const { context, page, errors } = await open();
  try {
    assert.equal(await page.locator(".ProseMirror h1").textContent(), "标题");
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("追加");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("第一段追加"));
    assert.equal(await page.locator("#status").textContent(), "已保存");
    await chooseNote(page, "二");
    await page.locator(".ProseMirror p").filter({ hasText: "第二页" }).waitFor();
    await chooseNote(page, "一");
    await page.locator(".ProseMirror p").filter({ hasText: "第一段追加" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("touch formatting and reading mode do not mutate the file", async () => {
  const { context, page, errors } = await open();
  try {
    await page.locator(".ProseMirror p").first().click();
    await page.click('#format-bar [data-cmd="block"]');
    await page.click('#ctx [data-act="h2"]');
    await page.locator(".ProseMirror h2").filter({ hasText: "第一段" }).waitFor();
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("## 第一段"));
    const saved = await page.evaluate(() => window.__mobileTest.disk[0].notes[0].content);
    await page.click("#mode");
    assert.equal(await page.locator(".ProseMirror").getAttribute("contenteditable"), "false");
    assert.equal(await page.locator("#mobile-dock").isVisible(), false);
    await page.click("#mode");
    assert.equal(await page.locator(".ProseMirror").getAttribute("contenteditable"), "true");
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes[0].content), saved);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("picker image is stored under assets and Markdown keeps a relative path", async () => {
  const { context, page, errors } = await open();
  try {
    await page.locator(".ProseMirror p").first().click();
    await page.locator("#image-file").setInputFiles({
      name: "example.png", mimeType: "image/png", buffer: TINY_PNG,
    });
    await page.locator(".ProseMirror img:not(.ProseMirror-separator)").waitFor({ timeout: 10000 });
    await page.waitForFunction(() =>
      window.__mobileTest.disk[0].notes[0].content.includes("assets/test.png"));
    const content = await page.evaluate(() => window.__mobileTest.disk[0].notes[0].content);
    assert.match(content, /!\[example\]\(assets\/test\.png\)/);
    const img = page.locator(".ProseMirror img:not(.ProseMirror-separator)");
    assert.equal(await img.getAttribute("src"), NOTE_IMAGE("assets/test.png"));
    await page.waitForFunction(() => document.querySelector(".ProseMirror img:not(.ProseMirror-separator)")?.naturalWidth > 0);
    assert.equal(await imageLoaded(img), true);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("desktop code titles and fold blocks use the shared rich editor without metadata loss", async () => {
  const { context, page, errors } = await open();
  try {
    const content = "> [!fold]- 标题\n>\n> 内容\n\n```python 描述\nprint(1)\n```";
    await page.evaluate((content) => window.__mobileTest.disk[0].notes.push({
      name: "扩展语法", content, unreadable: false,
    }), content);
    await page.click("#refresh");
    await chooseNote(page, "扩展语法");
    try {
      await page.locator(".ProseMirror .fold-block").waitFor({ timeout: 2500 });
    } catch {
      const state = await page.evaluate(() => ({
        html: document.querySelector("#editor")?.innerHTML.slice(0, 3500),
        source: document.getElementById("source")?.value,
        sourceVisible: !document.getElementById("source")?.hidden,
        savedContent: window.__mobileTest.disk[0].notes[2].content,
        status: document.getElementById("status")?.textContent,
      }));
      throw new Error("Fold block missing: " + JSON.stringify(state));
    }
    await page.locator(".codeblock .cb-title").waitFor();
    assert.equal(await page.locator("#source").isVisible(), false);
    assert.equal(await page.locator(".codeblock .cb-title").inputValue(), "描述");
    assert.equal(await page.locator(".codeblock .cb-lang").inputValue(), "python");
    const before = await page.evaluate(() => window.__mobileTest.disk[0].notes[2].content);
    await page.click("#mode");
    await page.click("#mode");
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes[2].content), before);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("unknown HTML keeps the lossless Markdown source fallback", async () => {
  const { context, page, errors } = await open();
  try {
    const content = "<div class='custom'>自定义 HTML</div>";
    await page.evaluate((content) => window.__mobileTest.disk[0].notes.push({
      name: "自定义语法", content, unreadable: false,
    }), content);
    await page.click("#refresh");
    await chooseNote(page, "自定义语法");
    await page.locator("#source").waitFor({ state: "visible" });
    assert.equal(await page.locator("#source").inputValue(), content);
    // 0.5.9:源码就在正文最上面,不会被空着的编辑区挤到一屏以下
    const [source, text] = [await page.locator("#source").boundingBox(), await page.locator("#page").boundingBox()];
    assert.ok(source.y - text.y < 20, `the source starts at the top: ${source.y} / ${text.y}`);
    await page.locator("#source").fill(content + "\n新的说明");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[2].content.endsWith("新的说明"));
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes[2].content), content + "\n新的说明");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("drawer search finds page names by pinyin and body text in every notebook; tapping a line jumps to it", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => {
      const disk = window.__mobileTest.disk;
      disk[0].notes.push({ name: "会议记录", content: "讨论\n这次 发布 时间", unreadable: false });
      disk.push({ name: "工作", notes: [{ name: "开发计划", content: "下周发布\n其他", unreadable: false }] });
    });
    await page.click("#refresh");
    await page.click("#open-drawer");
    const pages = () => page.locator("#notes-list button[data-page]").evaluateAll((rows) => rows.map((r) => r.dataset.page));
    const hitRows = () => page.locator("#text-hits .th-where").allTextContents();

    // 页面名:打拼音首字母也能找到
    await page.fill("#note-filter", "hyjl");
    assert.deepEqual(await pages(), ["会议记录"]);

    // 正文:全部笔记本都找,当前笔记本在前;别的笔记本写上名字,搜的字标出来
    await page.fill("#note-filter", "发布");
    await page.locator("#text-hits .text-hit").nth(1).waitFor();
    assert.deepEqual(await hitRows(), ["会议记录 · 第 2 行", "开发计划 · 工作 · 第 1 行"]);
    assert.deepEqual(await page.locator("#text-hits mark").allTextContents(), ["发布", "发布"]);

    // 别的笔记本里名字对得上的页面也列出来
    await page.fill("#note-filter", "kfjh");
    await page.waitForFunction(() => document.querySelector("#text-hits .th-where")?.textContent === "开发计划 · 工作 · 页面名");
    assert.deepEqual(await pages(), []);

    // 点正文里的一行:换到那个笔记本的那一页,抽屉关上,查找栏选中那一处(不弹键盘)
    await page.fill("#note-filter", "发布");
    await page.locator("#text-hits .text-hit").filter({ hasText: "开发计划" }).click();
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "开发计划");
    assert.equal(await page.locator("#mobile-drawer").isVisible(), false);
    assert.equal(await page.locator("#find-panel").isVisible(), true);
    assert.equal(await page.inputValue("#find-input"), "发布");
    assert.equal(await page.locator("#find-count").textContent(), "1 / 1");
    assert.notEqual(await page.evaluate(() => document.activeElement?.id), "find-input");

    // 清空搜索框:正文这一块收起来
    await page.click("#open-drawer");
    await page.fill("#note-filter", "");
    assert.equal(await page.locator("#text-hits").isVisible(), false);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("touch drawer navigates notes without covering the editor permanently", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    assert.equal(await page.locator("#mobile-drawer").isVisible(), true);
    await page.locator("#note-filter").fill("二");
    await page.locator('#notes-list button').filter({hasText:"二"}).click();
    await page.locator(".ProseMirror p").filter({hasText:"第二页"}).waitFor();
    assert.equal(await page.locator("#mobile-drawer").isVisible(), false);
    assert.equal(await page.locator("#page-title").textContent(), "二");
    assert.equal(await page.locator('#format-bar [data-cmd="codeblock"]').count(), 1);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("switching pages lists names and reads only the opened page", async () => {
  const { context, page, errors } = await open();
  try {
    const before = await page.evaluate(() => ({ ...window.__mobileTest.calls }));
    assert.equal(before.read, 1, "startup reads only the first page");
    await chooseNote(page, "二");
    await page.locator(".ProseMirror p").filter({ hasText: "第二页" }).waitFor();
    const after = await page.evaluate(() => ({ ...window.__mobileTest.calls }));
    assert.equal(after.read, 2);
    assert.equal(after.list, before.list + 1);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("HTML tags inside code stay in the rich editor, real HTML still falls back to source", async () => {
  const { context, page, errors } = await open();
  try {
    const content = "```prompt\n<example type=\"good\">x</example>\n```\n\n行内 `<br>` 和\n\n~~~\n<div>\n~~~";
    await page.evaluate((content) => window.__mobileTest.disk[0].notes.push({
      name: "代码里的标签", content, unreadable: false,
    }), content);
    await page.click("#refresh");
    await chooseNote(page, "代码里的标签");
    await page.locator(".ProseMirror .codeblock").first().waitFor();
    assert.equal(await page.locator("#source").isVisible(), false);
    const mixed = content + "\n\n<div>真的 HTML</div>";
    await page.evaluate((mixed) => window.__mobileTest.disk[0].notes.push({
      name: "混合", content: mixed, unreadable: false,
    }), mixed);
    await page.click("#refresh");
    await chooseNote(page, "混合");
    await page.locator("#source").waitFor({ state: "visible" });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("a failed autosave is retried without another edit", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => { window.__mobileTest.failSaves = 1; });
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("重试");
    await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("保存失败"));
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("第一段重试"),
      null, { timeout: 9000 });
    assert.equal(await page.locator("#status").textContent(), "已保存");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("images are shown from their note protocol address and never read over IPC", async () => {
  const { context, page, errors, imageRequests } = await open();
  try {
    await page.locator(".ProseMirror p").first().click();
    await page.locator("#image-file").setInputFiles({
      name: "example.png", mimeType: "image/png", buffer: TINY_PNG,
    });
    await page.locator(".ProseMirror img:not(.ProseMirror-separator)").waitFor({ timeout: 10000 });
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("assets/test.png"));
    await page.waitForFunction(() => document.querySelector(".ProseMirror img:not(.ProseMirror-separator)")?.naturalWidth > 0);
    const shown = imageRequests.length;
    assert.ok(shown >= 1, "the inserted image was read from its address");
    await chooseNote(page, "二");
    await page.locator(".ProseMirror p").filter({ hasText: "第二页" }).waitFor();
    await chooseNote(page, "一");
    const img = page.locator(".ProseMirror img:not(.ProseMirror-separator)");
    await img.waitFor();
    assert.equal(await img.getAttribute("src"), NOTE_IMAGE("assets/test.png"));
    await page.waitForFunction(() => document.querySelector(".ProseMirror img:not(.ProseMirror-separator)")?.naturalWidth > 0);
    assert.equal(await imageLoaded(img), true);
    // 切回来时 Chromium 可能直接用它手里同一地址的图片,不一定再发一次请求,所以这里不数请求次数
    assert.deepEqual(imageRequests.at(-1), { book: "", path: "assets/test.png" });
    // 存图片是唯一和图片有关的 IPC;显示图片不经过 IPC
    const imageCommands = await page.evaluate(() => window.__mobileTest.calls.commands.filter((c) => /image/i.test(c)));
    assert.deepEqual(imageCommands, ["mobile_save_image"]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("a missing local image shows as broken and says which file is missing", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => window.__mobileTest.disk[0].notes.push(
      { name: "三", content: "![坏图](assets/missing.png)\n\n文字", unreadable: false }));
    await page.click("#refresh");
    await chooseNote(page, "三");
    const img = page.locator(".ProseMirror img:not(.ProseMirror-separator)");
    await img.waitFor();
    assert.equal(await img.getAttribute("src"), NOTE_IMAGE("assets/missing.png"));
    await page.waitForFunction(() => document.querySelector(".ProseMirror img:not(.ProseMirror-separator)")?.classList.contains("broken"));
    assert.equal(await img.getAttribute("title"), "找不到本地图片：assets/missing.png");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("a new notebook gets its own first page and shows an empty editor", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    await page.click("#add-book");
    await answerDialog(page, "工作");
    await page.waitForFunction(() => document.getElementById("book-title").textContent.startsWith("工作"));
    await page.waitForFunction(() => document.querySelector("#editor .ProseMirror")?.textContent === "");
    assert.equal(await page.locator("#page-title").textContent(), "空笔记本");
    assert.match(await page.locator("#hint").textContent(), /新建/);
    assert.equal(await page.locator(".ProseMirror").getAttribute("contenteditable"), "false");
    await page.click("#add-note");
    await answerDialog(page, "第一页");
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "第一页");
    const disk = await page.evaluate(() => window.__mobileTest.disk.map((b) => [b.name, b.notes.map((n) => n.name)]));
    assert.deepEqual(disk, [["", ["一", "二"]], ["工作", ["第一页"]]]);
    assert.equal(await page.locator(".ProseMirror").getAttribute("contenteditable"), "true");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("the old page is read-only while another page loads", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => { window.__mobileTest.readDelay = 600; });
    await page.click("#open-drawer");
    await page.locator("#notes-list button").filter({ hasText: "二" }).click();
    assert.equal(await page.locator(".ProseMirror").getAttribute("contenteditable"), "false");
    await page.locator(".ProseMirror p").filter({ hasText: "第二页" }).waitFor();
    assert.equal(await page.locator(".ProseMirror").getAttribute("contenteditable"), "true");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("switching pages right after a failed save keeps the edit and retries it", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => { window.__mobileTest.failSaves = 1; });
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("别丢");
    await chooseNote(page, "二");
    await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("无法切换"));
    assert.equal(await page.locator("#page-title").textContent(), "一");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("第一段别丢"),
      null, { timeout: 9000 });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("Markdown autolinks stay in the rich editor", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => window.__mobileTest.disk[0].notes.push({
      name: "链接", content: "见 <https://example.com> 或 <me@example.com>", unreadable: false,
    }));
    await page.click("#refresh");
    await chooseNote(page, "链接");
    await page.locator(".ProseMirror p").filter({ hasText: "见" }).waitFor();
    assert.equal(await page.locator("#source").isVisible(), false);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("a conflict copy shows up in the page list right away", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => { window.__mobileTest.conflictNext = true; });
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("改动");
    await page.waitForFunction(() => document.getElementById("status").textContent.includes("冲突副本"));
    await page.click("#open-drawer");
    await page.locator("#notes-list button").filter({ hasText: "一 冲突副本" }).waitFor();
    assert.equal(await page.locator("#page-title").textContent(), "一");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("tapping the notebook already on screen keeps the open page", async () => {
  const { context, page, errors } = await open();
  try {
    await chooseNote(page, "二");
    await page.locator(".ProseMirror p").filter({ hasText: "第二页" }).waitFor();
    await page.click("#open-drawer");
    await page.locator("#books-list button.active").click();
    await page.locator("#mobile-drawer").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#page-title").textContent(), "二");
    assert.equal(await page.evaluate(() => window.__mobileTest.calls.read), 2);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("reopening the app goes back to the notebook and page that were open", async () => {
  const { context, page, errors } = await open();
  // The mocked notes folder is rebuilt on every start: this notebook is there after each restart,
  // pages and notebooks created in the app are not (like ones deleted on another device meanwhile).
  await context.addInitScript(() => window.__mobileTest.disk.push({ name: "工作", notes: [
    { name: "甲", content: "甲页", unreadable: false },
    { name: "乙", content: "乙页", unreadable: false },
  ] }));
  const restart = async (text, title) => {
    await page.reload();
    await page.locator(".ProseMirror p").filter({ hasText: text }).waitFor();
    assert.equal(await page.locator("#page-title").textContent(), title);
  };
  try {
    await restart("第一段", "一");
    await page.click("#open-drawer");
    await page.locator("#books-list button").filter({ hasText: "工作" }).click();
    await chooseNote(page, "乙");
    await page.locator(".ProseMirror p").filter({ hasText: "乙页" }).waitFor();
    await restart("乙页", "乙");
    // the page is gone: that notebook's first page
    await page.click("#open-drawer");
    await page.click("#add-note");
    await answerDialog(page, "丙");
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "丙");
    await restart("甲页", "甲");
    // the notebook is gone: the first notebook's first page
    await page.click("#open-drawer");
    await page.click("#add-book");
    await answerDialog(page, "新书");
    await page.waitForFunction(() => document.getElementById("book-title").textContent.startsWith("新书"));
    await restart("第一段", "一");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("the toolbar stays visible while another page loads", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => {
      window.__mobileTest.readDelay = 600;
      window.__toolbarHidden = [];
      new MutationObserver(() => window.__toolbarHidden.push(document.getElementById("mobile-dock").hidden))
        .observe(document.getElementById("mobile-dock"), { attributes: true, attributeFilter: ["hidden"] });
    });
    await chooseNote(page, "二");
    await page.locator(".ProseMirror p").filter({ hasText: "第二页" }).waitFor();
    assert.deepEqual(await page.evaluate(() => window.__toolbarHidden), []);
    assert.equal(await page.evaluate(() => document.getElementById("mobile-dock").hidden), false);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("a notebook created while a page is loading is still opened", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => { window.__mobileTest.readDelay = 600; });
    await page.click("#open-drawer");
    await page.locator("#notes-list button").filter({ hasText: "二" }).click();
    await page.click("#add-book");
    await answerDialog(page, "新书");
    await page.waitForFunction(() => document.getElementById("book-title").textContent.startsWith("新书"),
      null, { timeout: 8000 });
    assert.equal(await page.locator("#page-title").textContent(), "空笔记本");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("a refresh requested during a page switch does not switch back to the old page", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => { window.__mobileTest.readDelay = 500; });
    await chooseNote(page, "二");
    await page.evaluate(() => document.getElementById("refresh").click());
    // The queued refresh starts its read after the first switch, then takes readDelay to finish.
    await page.waitForFunction(() => window.__mobileTest.calls.read === 3, null, { timeout: 8000 });
    await page.waitForFunction(() => document.getElementById("mobile-drawer").hidden, null, { timeout: 8000 });
    await page.waitForTimeout(900);
    assert.equal(await page.locator("#page-title").textContent(), "二");
    await page.locator(".ProseMirror p").filter({ hasText: "第二页" }).waitFor();
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("dark mode themes the block menu and the shared bars", async () => {
  const { context, page, errors } = await open({ colorScheme: "dark" });
  try {
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
    await page.locator(".ProseMirror p").first().click();
    await page.click("#block-actions");
    await page.locator("#ctx").waitFor({ state: "visible" });
    const [r, g, b] = (await page.evaluate(() => getComputedStyle(document.getElementById("ctx")).backgroundColor))
      .match(/\d+/g).map(Number);
    assert.ok((r + g + b) / 3 < 90, `block menu should be dark, got rgb(${r}, ${g}, ${b})`);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("light mode keeps the light block menu", async () => {
  const { context, page, errors } = await open({ colorScheme: "light" });
  try {
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "light");
    await page.locator(".ProseMirror p").first().click();
    await page.click("#block-actions");
    await page.locator("#ctx").waitFor({ state: "visible" });
    const [r, g, b] = (await page.evaluate(() => getComputedStyle(document.getElementById("ctx")).backgroundColor))
      .match(/\d+/g).map(Number);
    assert.ok((r + g + b) / 3 > 200, `block menu should be light, got rgb(${r}, ${g}, ${b})`);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("the toolbar stays above the soft keyboard", async () => {
  const { context, page, errors } = await open({ keyboard: true });
  try {
    const layout = () => page.evaluate(() => ({
      body: document.body.getBoundingClientRect().height,
      dockBottom: document.getElementById("mobile-dock").getBoundingClientRect().bottom,
      footerShown: getComputedStyle(document.querySelector(".bottom-status")).display !== "none",
      keyboard: document.documentElement.hasAttribute("data-keyboard"),
    }));
    const closed = await layout();
    assert.equal(closed.keyboard, false);
    assert.equal(closed.footerShown, true);
    await page.evaluate(() => {
      window.visualViewport.height = innerHeight - 300;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    const open = await layout();
    assert.equal(open.keyboard, true);
    assert.equal(open.footerShown, false);
    assert.equal(open.body, 740 - 300);
    assert.ok(open.dockBottom <= 740 - 300, `dock bottom ${open.dockBottom} is under the keyboard`);
    await page.evaluate(() => {
      window.visualViewport.height = innerHeight;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    const after = await layout();
    assert.equal(after.keyboard, false);
    assert.equal(after.body, 740);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("selecting text shows a floating format bar below the selection and it formats", async () => {
  const { context, page, errors } = await open();
  try {
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Shift+End");
    await page.locator("#toolbar").waitFor({ state: "visible" });
    const geometry = await page.evaluate(() => {
      const bar = document.getElementById("toolbar").getBoundingClientRect();
      const p = document.querySelector(".ProseMirror p").getBoundingClientRect();
      return { barTop: bar.top, paragraphBottom: p.bottom, barWidth: bar.width };
    });
    assert.ok(geometry.barTop >= geometry.paragraphBottom - 4, "the bar sits below the selected line");
    assert.ok(geometry.barWidth <= 390, "the bar fits the screen width");
    const size = await page.locator('#toolbar [data-cmd="strong"]').boundingBox();
    assert.ok(size.width >= 40 && size.height >= 40, "buttons are finger-sized");
    await page.click('#toolbar [data-cmd="strong"]');
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("**第一段**"));
    // Collapsing the selection hides the bar again.
    await page.keyboard.press("ArrowRight");
    await page.locator("#toolbar").waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("pinch-zooming is not mistaken for the soft keyboard", async () => {
  const { context, page, errors } = await open({ keyboard: true });
  try {
    await page.evaluate(() => {
      Object.assign(window.visualViewport, { scale: 2, width: innerWidth / 2, height: innerHeight / 2 });
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    const zoomed = await page.evaluate(() => ({
      body: document.body.getBoundingClientRect().height,
      keyboard: document.documentElement.hasAttribute("data-keyboard"),
    }));
    assert.equal(zoomed.keyboard, false);
    assert.equal(zoomed.body, 740);
    // Zoomed 2x with a 300px keyboard and the view panned 50px: offsetTop is not scaled.
    const inset = await page.evaluate(() => {
      Object.assign(window.visualViewport, { height: (innerHeight - 300) / 2, offsetTop: 50 });
      window.visualViewport.dispatchEvent(new Event("resize"));
      return document.documentElement.style.getPropertyValue("--keyboard-inset");
    });
    assert.equal(inset, "250px");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

// ---------- 0.4.4 interface styles ----------
const shown = (page, selector) => page.locator(selector).first().evaluate((e) => getComputedStyle(e).display !== "none" && !e.closest("[hidden]"));
const rootAttr = (page, name) => page.evaluate((n) => document.documentElement.getAttribute(n), name);

test("classic layout, starry style: reading | editing segment and the categorized toolbar", async () => {
  const { context, page, errors } = await open({ look: { layout: "classic" } });
  try {
    assert.equal(await rootAttr(page, "data-ui"), "starry");
    assert.equal(await shown(page, "#mode"), false, "the single mode button gives way to the segment");
    const pressed = () => page.$$eval("#mode-seg button", (bs) => bs.map((b) => b.dataset.mode + ":" + b.getAttribute("aria-pressed")));
    assert.deepEqual(await pressed(), ["read:false", "edit:true"]);
    assert.equal(await shown(page, '#format-bar [data-cmd="strong"]'), true);
    assert.equal(await shown(page, '#format-bar [data-cmd="list"]'), false, "lists live under 段落");
    await page.click('#dock-cats [data-cat="para"]');
    assert.equal(await shown(page, '#format-bar [data-cmd="list"]'), true);
    assert.equal(await shown(page, '#format-bar [data-cmd="strong"]'), false);
    await page.click('#dock-cats [data-cat="color"]');
    assert.deepEqual(await page.$$eval("#format-bar [data-cmd]", (bs) => bs.filter((b) => getComputedStyle(b).display !== "none").map((b) => b.dataset.cmd)), ["color", "bg"]);
    await page.click('#mode-seg [data-mode="read"]');
    assert.deepEqual(await pressed(), ["read:true", "edit:false"]);
    assert.equal(await page.locator("#mobile-dock").isHidden(), true, "reading hides the toolbar");
    // tapping the side already chosen changes nothing
    await page.click('#mode-seg [data-mode="read"]');
    assert.deepEqual(await pressed(), ["read:true", "edit:false"]);
    await page.click('#mode-seg [data-mode="edit"]');
    assert.deepEqual(await pressed(), ["read:false", "edit:true"]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("appearance settings switch style, light/dark and accent at once and are remembered", async () => {
  const { context, page, errors } = await open({ look: { layout: "classic" }, colorScheme: "light" });
  try {
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator("#mobile-drawer").isHidden(), true, "the drawer makes way for the sheet");
    const checked = () => page.$$eval("#ui-styles [aria-checked=true]", (bs) => bs.map((b) => b.dataset.ui));
    assert.deepEqual(await checked(), ["starry"]);
    assert.equal(await page.locator("#look-stars").isVisible(), true, "starry shows its own switches");
    await page.click('#ui-styles [data-ui="material"]');
    assert.equal(await rootAttr(page, "data-ui"), "material");
    assert.equal(await page.locator("#look-stars").isVisible(), false);
    await page.click('#look-theme [data-theme-choice="dark"]');
    assert.equal(await rootAttr(page, "data-theme"), "dark", "dark even though the phone is light");
    const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--accent").trim());
    assert.equal(await accent(), "#c3c0ff", "the Material dark primary");
    await page.click('#look-accent [data-color="#16a34a"]');
    assert.equal(await accent(), "#16a34a");
    assert.deepEqual(await page.$$eval("#look-accent [aria-checked=true]", (bs) => bs.map((b) => b.dataset.color)), ["#16a34a"]);
    await page.click('#ui-styles [data-ui="classic"]');
    assert.equal(await rootAttr(page, "data-ui"), null, "classic has no style attribute");
    assert.equal(await accent(), "#16a34a", "the picked accent survives a style change");
    await page.click('#look-accent [data-color=""]');
    assert.equal(await accent(), "#b6d1b8", "follow the style: the original dark green");
    await page.click('#look-theme [data-theme-choice="system"]');
    assert.equal(await rootAttr(page, "data-theme"), "light");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#mobile-settings").isHidden(), true);
    await page.click('#open-drawer');
    await page.click("#open-settings");
    await page.click('#ui-styles [data-ui="starry"]');
    await page.uncheck("#look-stars");
    await page.reload();
    await page.locator("#editor .ProseMirror h1").waitFor();
    assert.equal(await rootAttr(page, "data-ui"), "starry", "remembered after a restart");
    assert.equal(await rootAttr(page, "data-stars"), null);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("paper: the drawer is an outline tree and keeps the drawer open while changing notebooks", async () => {
  const { context, page, errors } = await open({ look: { ui: "paper" } });
  try {
    await page.evaluate(() => window.__mobileTest.disk.push({ name: "工作", notes: [{ name: "周报", content: "# 周报", unreadable: false }] }));
    await page.click("#refresh");
    await page.click("#open-drawer");
    const rows = () => page.$$eval("#notes-list button", (bs) => bs.map((b) => b.className + ":" + b.textContent));
    await page.waitForFunction(() => document.querySelectorAll("#notes-list .tree-book").length === 2);
    assert.deepEqual(await rows(), ["tree-book open:默认笔记本", "tree-page active:一", "tree-page:二", "tree-book:工作"]);
    assert.equal(await page.locator("#pages-heading").textContent(), "目录");
    await page.locator("#notes-list .tree-book").filter({ hasText: "工作" }).click();
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "周报");
    assert.equal(await page.locator("#mobile-drawer").isHidden(), false, "the drawer stays to pick a page");
    assert.deepEqual(await rows(), ["tree-book:默认笔记本", "tree-book open:工作", "tree-page active:周报"]);
    await page.locator("#notes-list .tree-book").filter({ hasText: "默认笔记本" }).click();
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "一");
    await page.locator("#notes-list .tree-page").filter({ hasText: "二" }).click();
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "二");
    assert.equal(await page.locator("#mobile-drawer").isHidden(), true, "picking a page closes the drawer");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("the hide-keyboard button shows while the keyboard is up and takes the focus away", async () => {
  const { context, page, errors } = await open({ keyboard: true, look: { layout: "classic" } });
  try {
    await page.locator(".ProseMirror p").first().click();
    assert.equal(await page.locator("#hide-keyboard").isVisible(), false);
    await page.evaluate(() => {
      window.visualViewport.height = innerHeight - 300;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    await page.click("#hide-keyboard");
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest(".ProseMirror")), false);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("a WebView that resizes the page for the keyboard and also shrinks the visual viewport leaves no gap", async () => {
  const { context, page, errors } = await open({ keyboard: true });
  try {
    // The page itself got 300px shorter, and the visual viewport reports another 300px on top.
    await page.setViewportSize({ width: 390, height: 440 });
    await page.evaluate(() => {
      window.visualViewport.height = innerHeight - 300;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    const layout = await page.evaluate(() => ({
      body: document.body.getBoundingClientRect().height,
      dockBottom: Math.ceil(document.getElementById("mobile-dock").getBoundingClientRect().bottom),
      keyboard: document.documentElement.hasAttribute("data-keyboard"),
      inset: document.documentElement.style.getPropertyValue("--keyboard-inset"),
    }));
    const { dockBottom, ...rest } = layout;
    assert.deepEqual(rest, { body: 440, keyboard: true, inset: "0px" });
    assert.ok(dockBottom >= 436 && dockBottom <= 440, `the toolbar ends at the keyboard (${dockBottom})`);
    await page.setViewportSize({ width: 390, height: 740 });
    await page.evaluate(() => {
      window.visualViewport.height = innerHeight;
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    assert.equal(await rootAttr(page, "data-keyboard"), null);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("the floating new-page button creates a page, steps aside for the keyboard and can be turned off", async () => {
  for (const ui of ["starry", "material", "paper", "classic"]) {
    const { context, page, errors } = await open({ keyboard: true, look: { ui } });
    try {
      const fab = page.locator("#new-page");
      await fab.waitFor({ state: "visible" });
      const box = await fab.boundingBox();
      const dockTop = await page.locator("#mobile-dock").evaluate((d) => d.getBoundingClientRect().top);
      assert.ok(box.y + box.height <= dockTop - 8, `${ui}: the button sits above the toolbar`);
      assert.ok(box.width >= 44 && box.height >= 44, `${ui}: finger-sized`);
      await fab.click();
      await answerDialog(page, "三");
      await page.waitForFunction(() => document.getElementById("page-title").textContent === "三");
      assert.deepEqual(await page.evaluate(() => window.__mobileTest.disk[0].notes.map((n) => n.name)), ["一", "二", "三"]);
      await page.evaluate(() => {
        window.visualViewport.height = innerHeight - 300;
        window.visualViewport.dispatchEvent(new Event("resize"));
      });
      assert.equal(await fab.isVisible(), false, `${ui}: hidden while typing`);
      await page.evaluate(() => {
        window.visualViewport.height = innerHeight;
        window.visualViewport.dispatchEvent(new Event("resize"));
      });
      await fab.waitFor({ state: "visible" });
      await page.click("#open-drawer");
      await page.click("#open-settings");
      await page.click('#look-new-page [data-new-page="off"]');
      await page.click("#close-settings");
      assert.equal(await fab.isVisible(), false, `${ui}: turned off`);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }
});

test("when the WebView pans the visual viewport down for the keyboard, the page follows it", async () => {
  const { context, page, errors } = await open({ keyboard: true });
  try {
    // Only the visual viewport shrank, and it was scrolled down 300px to show the caret.
    await page.evaluate(() => {
      Object.assign(window.visualViewport, { height: innerHeight - 300, offsetTop: 300 });
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    const layout = () => page.evaluate(() => ({
      top: Math.round(document.body.getBoundingClientRect().top),
      header: Math.round(document.querySelector(".app-header").getBoundingClientRect().top),
      dockBottom: Math.ceil(document.getElementById("mobile-dock").getBoundingClientRect().bottom),
    }));
    let now = await layout();
    assert.equal(now.top, 300, "the page starts where the visible area starts");
    assert.ok(now.header >= 300 && now.header <= 302, `the header stays in sight (${now.header})`);
    assert.ok(now.dockBottom >= 736 && now.dockBottom <= 740, `the toolbar ends at the keyboard (${now.dockBottom})`);
    // The pan moves without a resize: the visual viewport's scroll event alone moves the page.
    await page.evaluate(() => {
      window.visualViewport.offsetTop = 120;
      window.visualViewport.dispatchEvent(new Event("scroll"));
    });
    now = await layout();
    assert.equal(now.top, 120);
    await page.evaluate(() => {
      Object.assign(window.visualViewport, { height: innerHeight, offsetTop: 0 });
      window.visualViewport.dispatchEvent(new Event("resize"));
    });
    assert.equal((await layout()).top, 0, "back in place once the keyboard closes");
    // The debug readout, switched on in the appearance sheet, shows the numbers behind it.
    await page.click("#open-drawer");
    await page.click("#open-settings");
    await page.check("#look-debug");
    await page.click("#close-settings");
    await page.locator("#viewport-debug").waitFor();
    assert.match(await page.locator("#viewport-debug").textContent(), /innerHeight 740[\s\S]*visualViewport 740/);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("WebDAV settings stay on this phone and never put the password in localStorage", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    await page.locator("#mobile-webdav-settings").waitFor();
    assert.equal(await page.locator("#ms-enable").isChecked(), false);
    await page.locator("#ms-enable").check();
    await page.fill("#ms-server", "https://dav.example.com/dav/");
    await page.fill("#ms-user", "tester");
    await page.fill("#ms-password", "private-test-password");
    await page.selectOption("#ms-first", "merge");
    await page.click("#ms-save-config");
    await page.waitForFunction(() => !!localStorage.getItem("minipad-mobile-webdav"));
    const stored = await page.evaluate(() => localStorage.getItem("minipad-mobile-webdav"));
    assert.equal(stored.includes("private-test-password"), false);
    assert.equal(JSON.parse(stored).enabled, true);
    assert.equal(await page.locator("#ms-password").inputValue(), "");
    assert.equal(await page.evaluate(() => window.__mobileTest.savedWebdavPassword), "private-test-password");
    await page.click("#ms-test");
    await page.waitForFunction(() => document.getElementById("ms-result").textContent.includes("连接测试成功"));
    await page.click("#ms-run");
    await page.waitForFunction(() => window.__mobileTest.lastSync?.config?.server === "https://dav.example.com/dav/");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Android WebDAV connection test uses the unsaved form and saves nothing", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    await page.locator("#ms-enable").check();
    await page.fill("#ms-server", "https://dav.example.com/dav/");
    await page.fill("#ms-user", "tester");
    await page.fill("#ms-password", "draft-password");
    await page.click("#ms-test");
    await page.waitForFunction(() => document.getElementById("ms-result").textContent.includes("连接测试成功"));
    const sent = await page.evaluate(() => window.__mobileTest.lastTest);
    assert.equal(sent.config.server, "https://dav.example.com/dav/");
    assert.equal(sent.config.user, "tester");
    assert.equal(sent.password, "draft-password");
    assert.equal(await page.evaluate(() => localStorage.getItem("minipad-mobile-webdav")), null);
    assert.equal(await page.evaluate(() => window.__mobileTest.savedWebdavPassword), undefined);
    assert.equal(await page.locator("#ms-password").inputValue(), "draft-password");
    await page.fill("#ms-server", "");
    await page.click("#ms-test");
    await page.waitForFunction(() => document.getElementById("ms-result").textContent.includes("地址不能为空"));
    assert.equal(await page.evaluate(() => localStorage.getItem("minipad-mobile-webdav")), null);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Android lists pages WebDAV downloaded while a page is being edited and keeps the edit", async () => {
  const { context, page, errors } = await open();
  try {
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("手机上的改动");
    // 还没保存的时候，网盘同步下来一页新页面
    const reads = await page.evaluate(() => {
      window.__mobileTest.disk[0].notes.push({ name: "电脑新建", content: "电脑上写的", unreadable: false });
      const before = window.__mobileTest.calls.read;
      return window.__mobileTest.emit("webdav-changed", ["电脑新建.md"]).then(() => before);
    });
    await page.locator("#notes-list button").filter({ hasText: "电脑新建" }).waitFor({ state: "attached" });
    assert.equal(await page.evaluate(() => window.__mobileTest.calls.read), reads, "the page being edited is not reloaded");
    assert.match(await page.locator(".ProseMirror").textContent(), /第一段手机上的改动/);
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("第一段手机上的改动"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("Android sync status color uses the shared solid, gradient and material library", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    const tool = page.locator("#mobile-webdav-settings .shared-colors");
    await tool.waitFor();
    assert.deepEqual(await tool.locator(".uc-kind").allTextContents(), ["纯色", "渐变", "材质"]);
    await tool.locator('.uc-kind[data-kind="material"]').click();
    const material = await tool.locator(".uc-swatch").first().getAttribute("data-color");
    assert.match(material, /^linear-gradient/);
    await tool.locator(".uc-swatch").first().click();
    assert.equal(await page.locator("#ms-color button").first().getAttribute("aria-checked"), "false");
    await page.locator("#ms-enable").check();
    await page.fill("#ms-server", "https://dav.example.com/");
    await page.fill("#ms-user", "tester");
    await page.click("#ms-save-config");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("minipad-mobile-webdav") || "{}").enabled);
    assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("minipad-mobile-webdav"))).status_color, material);
    assert.match(await page.locator("#mobile-sync-state").evaluate((node) => node.style.backgroundImage), /^linear-gradient\(135deg, rgb\(142, 158, 171\) 0%/);

    // 存进颜色库的颜色留在手机上，重开应用后还在；「跟随强调色」清掉自选颜色。
    await tool.locator('.uc-kind[data-kind="solid"]').click();
    await tool.locator(".uc-more").click();
    await tool.locator(".uc-actions button", { hasText: "自定义" }).click();
    await tool.locator(".uc-editor select").selectOption("solid");
    await tool.locator('.uc-stop input[type="color"]').fill("#123456");
    await tool.locator(".uc-actions button", { hasText: /^保存$/ }).click();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("minipad-mobile-colors") || "{}").color_library?.includes("#123456"));
    await page.locator("#ms-color button").first().click();
    await page.click("#ms-save-config");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("minipad-mobile-webdav")).status_color === "");
    await page.reload();
    await page.locator("#editor .ProseMirror").waitFor();
    // 笔记文件夹里还没有颜色库：手机改过的颜色库写进去，同步给电脑
    await page.waitForFunction(() => window.__mobileTest.colors?.color_library?.includes("#123456"));
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    await tool.locator('.uc-kind[data-kind="solid"]').click();
    await tool.locator(".uc-more").click();
    assert.equal(await tool.locator('.uc-swatch[data-color="#123456"]').count(), 1);
    assert.equal(await page.locator("#ms-color button").first().getAttribute("aria-checked"), "true");
    await tool.locator(".uc-reset").click();
    await answerDialog(page);
    await page.waitForFunction(() => !JSON.parse(localStorage.getItem("minipad-mobile-colors")).color_library.includes("#123456"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("the color library comes from the notes folder, so the phone and the desktop share it", async () => {
  const desktop = { color_library: ["#abcdef", "#222222"], material_library: null, quick_colors: ["#abcdef"], color_library_rev: 1 };
  const { context, page, errors } = await open({ sharedColors: desktop });
  try {
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("minipad-mobile-colors") || "{}").color_library?.[0] === "#abcdef");
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    const tool = page.locator("#mobile-webdav-settings .shared-colors");
    await tool.locator('.uc-kind[data-kind="solid"]').click();
    await tool.locator(".uc-more").click();
    const shown = () => tool.locator(".uc-swatch").evaluateAll((nodes) => [...new Set(nodes.map((n) => n.dataset.color))].sort());
    assert.deepEqual(await shown(), ["#222222", "#abcdef"]);
    // 电脑上加的颜色同步下来，打开着的颜色库马上换上
    await page.evaluate(() => {
      window.__mobileTest.colors = { ...window.__mobileTest.colors, color_library: ["#abcdef", "#222222", "#fedcba"] };
      return window.__mobileTest.emit("webdav-changed", [".minipad-colors.json"]);
    });
    await tool.locator('.uc-swatch[data-color="#fedcba"]').waitFor();
    // 手机上改的写回笔记文件夹
    await tool.locator(".uc-actions button", { hasText: "自定义" }).click();
    await tool.locator(".uc-editor select").selectOption("solid");
    await tool.locator('.uc-stop input[type="color"]').fill("#123456");
    await tool.locator(".uc-actions button", { hasText: /^保存$/ }).click();
    await page.waitForFunction(() => window.__mobileTest.colors.color_library.includes("#123456"));
    const saved = await page.evaluate(() => window.__mobileTest.colors);
    assert.deepEqual(saved.color_library.filter((c) => c !== "#123456"), ["#abcdef", "#222222", "#fedcba"]);
    assert.equal(saved.color_library_rev, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("WebDAV queues a second Android sync instead of dropping it", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    await page.locator("#ms-enable").check();
    await page.fill("#ms-server", "https://dav.example.com/");
    await page.fill("#ms-user", "tester");
    await page.click("#ms-save-config");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("minipad-mobile-webdav") || "{}").enabled);
    await page.evaluate(() => { window.__mobileTest.syncDelay = 350; });
    await page.click("#ms-run");
    await page.click("#ms-run");
    await page.waitForFunction(() => window.__mobileTest.syncCalls === 2, { timeout: 6000 });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("refresh button uses WebDAV when enabled and keeps local refresh when disabled", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#refresh");
    assert.equal(await page.evaluate(() => window.__mobileTest.syncCalls || 0), 0);
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    await page.locator("#ms-enable").check();
    await page.fill("#ms-server", "https://dav.example.com/");
    await page.fill("#ms-user", "tester");
    await page.click("#ms-save-config");
    await page.click("#close-sync-settings");
    await page.click("#refresh");
    await page.waitForFunction(() => window.__mobileTest.syncCalls === 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("WebDAV settings are visible in all four Android interface styles", async () => {
  for (const style of ["classic", "starry", "material", "paper"]) {
    const { context, page, errors } = await open({ look: { ui: style } });
    try {
      await page.click("#open-drawer");
      await page.click("#open-sync-settings");
      assert.equal(await page.locator("#mobile-webdav-settings").isVisible(), true, style);
      assert.equal(await page.locator("#ms-server").isVisible(), true, style);
      assert.equal(await page.locator("#ms-save-config").isVisible(), true, style);
      assert.deepEqual(errors, [], style);
    } finally { await context.close(); }
  }
});

test("Android local path option stays optional and changing appearance keeps editor usable", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator("#look-local-path").isChecked(), false);
    await page.locator("#look-local-path").check();
    await page.click("#close-settings");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).local_path_enabled), true);
    await page.locator("#editor .ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type("继续编辑");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("继续编辑"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.10: blank lines (written as <br /> lines, also in quotes and lists) open in the rich editor and save back unchanged; <br /> in a table cell still uses the source", async () => {
  const { context, page, errors } = await open();
  try {
    const content = "第一段\n\n<br />\n\n<br />\n\n> 引用\n>\n> <br />\n>\n> 下一段\n\n- 一项\n- <br />\n- [ ] <br />\n\n1. 一\n2. <br />\n\n末尾";
    await page.evaluate((content) => window.__mobileTest.disk[0].notes.push(
      { name: "空行", content, unreadable: false },
      { name: "表格", content: "| a | b |\n| - | - |\n| <br /> | x |", unreadable: false },
    ), content);
    await page.click("#refresh");
    await chooseNote(page, "空行");
    await page.locator(".ProseMirror p").filter({ hasText: "末尾" }).waitFor();
    assert.equal(await page.locator("#source").isHidden(), true, "blank lines are not HTML");
    await page.locator(".ProseMirror p").filter({ hasText: "末尾" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes.find((n) => n.name === "空行").content.endsWith("末尾!"));
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes.find((n) => n.name === "空行").content), content + "!");
    // 表格格子里的 <br /> 编辑器留不住,还是用源码
    await chooseNote(page, "表格");
    await page.locator("#source").waitFor({ state: "visible" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a literal \\<a href> typed as text stays in the rich editor, an unescaped one still uses the source", async () => {
  const { context, page, errors } = await open();
  try {
    const escaped = "\\<a href =\"某网页的链接地址\">你想要显示的文字\\</a>\n\n使用地址:https\\://dx.jihuo.plus";
    await page.evaluate((content) => window.__mobileTest.disk[0].notes.push(
      { name: "转义", content, unreadable: false },
      { name: "标签", content: "\\\\<b>真的标签", unreadable: false },
    ), escaped);
    await page.click("#refresh");
    await chooseNote(page, "转义");
    await page.locator("#editor .ProseMirror").waitFor({ state: "visible" });
    assert.equal(await page.locator("#source").isHidden(), true, "escaped < is text, not HTML");
    await chooseNote(page, "标签");
    await page.locator("#source").waitFor({ state: "visible" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a page can be deleted from the list: it asks first, moves to the next page and never touches other pages", async () => {
  const { context, page, errors } = await open();
  try {
    const deleteButton = async () => {
      if (await page.locator("#mobile-drawer").isHidden()) await page.click("#open-drawer");
      await page.click("#delete-note");
    };
    await chooseNote(page, "一");
    await deleteButton();
    await page.locator("#dialog").waitFor({ state: "visible" });
    assert.match(await page.locator("#dialog-msg").textContent(), /删除页面「一」/);
    await page.click("#dialog-cancel");
    assert.equal(await page.evaluate(() => window.__mobileTest.deleted || null), null, "cancel deletes nothing");
    await deleteButton();
    await page.click("#dialog-ok");
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "二");
    assert.deepEqual(await page.evaluate(() => window.__mobileTest.deleted), ["一"]);
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes.map((n) => n.name).join()), "二");
    await deleteButton();
    await page.click("#dialog-ok");
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "空笔记本");
    assert.equal(await page.locator("#delete-note").isDisabled(), true, "nothing left to delete");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("long-pressing a page offers delete; deleting another page keeps the open one", async () => {
  const { context, page, errors } = await open();
  try {
    await chooseNote(page, "一");
    await page.click("#open-drawer");
    const row = page.locator('#notes-list button[data-page="二"]');
    await row.dispatchEvent("contextmenu");
    await page.locator("#ctx").waitFor({ state: "visible" });
    assert.deepEqual(await page.locator("#ctx button").allTextContents(), ["打开", "调整顺序", "删除页面"]);
    await page.click('#ctx [data-act="delete"]');
    await page.click("#dialog-ok");
    await page.waitForFunction(() => (window.__mobileTest.deleted || []).includes("二"));
    await page.waitForFunction(() => !document.querySelector('#notes-list button[data-page="二"]'));
    assert.equal(await page.locator("#page-title").textContent(), "一", "the open page stays");
    // a real long press (pointer held still) opens the menu too, and the release does not open the page
    await page.evaluate(() => window.__mobileTest.disk[0].notes.push({ name: "三", content: "第三页", unreadable: false }));
    await page.click("#close-drawer");
    await page.click("#refresh");
    await page.click("#open-drawer");
    const box = await page.locator('#notes-list button[data-page="三"]').boundingBox();
    await page.mouse.move(box.x + 30, box.y + box.height / 2);
    await page.mouse.down();
    await page.locator("#ctx").waitFor({ state: "visible" });
    await page.mouse.up();
    assert.equal(await page.locator("#page-title").textContent(), "一");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("pages can be reordered by dragging the handle; the order is saved and the filter is off while sorting", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => window.__mobileTest.disk[0].notes.push({ name: "三", content: "第三页", unreadable: false }));
    await page.click("#refresh");
    await page.click("#open-drawer");
    await page.fill("#note-filter", "一");
    await page.click("#sort-notes");
    assert.equal(await page.locator("#sort-notes").textContent(), "完成");
    assert.equal(await page.locator("#note-filter").isDisabled(), true);
    assert.deepEqual(await page.locator("#notes-list button[data-page]").evaluateAll((rows) => rows.map((r) => r.dataset.page)), ["一", "二", "三"]);
    const handle = page.locator('#notes-list button[data-page="一"] .drag-handle');
    const from = await handle.boundingBox();
    const to = await page.locator('#notes-list button[data-page="三"]').boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2, to.y + to.height - 2, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => (window.__mobileTest.orders || []).length === 1);
    assert.deepEqual(await page.evaluate(() => window.__mobileTest.orders[0]), ["二", "三", "一"]);
    assert.deepEqual(await page.locator("#notes-list button[data-page]").evaluateAll((rows) => rows.map((r) => r.dataset.page)), ["二", "三", "一"]);
    // tapping a row while sorting does not open it
    await page.click('#notes-list button[data-page="三"] span');
    assert.equal(await page.locator("#page-title").textContent(), "一");
    await page.click("#sort-notes");
    assert.equal(await page.locator("#note-filter").isDisabled(), false);
    assert.equal(await page.locator(".drag-handle").count(), 0);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("notebook management: icon and color, rename (links follow), delete; 默认 cannot be renamed or deleted", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => {
      const t = window.__mobileTest;
      t.disk.push({ name: "工作", notes: [{ name: "计划", content: "下周", unreadable: false }] });
      t.disk[0].notes.push({ name: "索引", content: "看 [[工作/计划]] 和 [[二]]", unreadable: false });
    });
    await page.click("#refresh");
    await page.click("#open-drawer");
    await page.click("#manage-books");
    await page.locator("#mobile-books").waitFor({ state: "visible" });
    assert.equal(await page.locator("#mobile-drawer").isHidden(), true);
    assert.deepEqual(await page.locator("#mb-list .mb-name").allTextContents(), ["默认笔记本", "工作"]);
    assert.equal(await page.locator("#mb-rename").isDisabled(), true);
    assert.equal(await page.locator("#mb-delete").isDisabled(), true);

    await page.click('#mb-list [data-book="工作"]');
    assert.equal(await page.locator("#mb-selected").textContent(), "工作");
    await page.click('#mb-icons [data-icon="star"]');
    await page.waitForFunction(() => window.__mobileTest.disk[1].icon === "star");
    assert.equal(await page.locator('#mb-icons [data-icon="star"]').getAttribute("aria-checked"), "true");
    await page.locator("#mobile-books .uc-presets button").first().click();
    await page.waitForFunction(() => !!window.__mobileTest.disk[1].icon_color);
    assert.equal(await page.locator('#mb-colors [data-color=""]').getAttribute("aria-checked"), "false");
    await page.click('#mb-colors [data-color=""]');
    await page.waitForFunction(() => window.__mobileTest.disk[1].icon_color === "");

    await page.click("#mb-rename");
    await page.fill("#dialog-input", "项目");
    await page.click("#dialog-ok");
    await page.waitForFunction(() => window.__mobileTest.disk[1].name === "项目");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes.find((n) => n.name === "索引").content.includes("[[项目/计划]]"));
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes.find((n) => n.name === "索引").content), "看 [[项目/计划]] 和 [[二]]");
    assert.deepEqual(await page.locator("#mb-list .mb-name").allTextContents(), ["默认笔记本", "项目"]);
    assert.equal(await page.locator("#mb-selected").textContent(), "项目");

    await page.click("#mb-delete");
    assert.match(await page.locator("#dialog-msg").textContent(), /删除笔记本「项目」和里面的 1 个页面/);
    await page.click("#dialog-ok");
    await page.waitForFunction(() => window.__mobileTest.disk.length === 1);
    assert.deepEqual(await page.locator("#mb-list .mb-name").allTextContents(), ["默认笔记本"]);

    // the back button closes the manager
    assert.equal(await page.evaluate(() => window.__mobileTest.backListeners()), 1);
    await page.evaluate(() => window.__mobileTest.back());
    await page.locator("#mobile-books").waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("long-pressing a notebook opens its management page, and notebook icons show in the list", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => window.__mobileTest.disk.push({ name: "读书", icon: "heart", icon_color: "#ff3366", notes: [] }));
    await page.click("#refresh");
    await page.click("#open-drawer");
    const row = page.locator("#books-list button").filter({ hasText: "读书" });
    assert.equal(await row.locator(".book-mark svg").count(), 1);
    assert.equal(await row.locator(".book-mark").evaluate((m) => m.style.color), "rgb(255, 51, 102)");
    await row.dispatchEvent("contextmenu");
    await page.locator("#mobile-books").waitFor({ state: "visible" });
    assert.equal(await page.locator("#mb-selected").textContent(), "读书");
    assert.equal(await page.locator('#mb-icons [data-icon="heart"]').getAttribute("aria-checked"), "true");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("the sync state lives on the sync button at the bottom right: it spins while syncing and follows the display setting", async () => {
  const { context, page, errors } = await open();
  try {
    // 0.5.4: the button shows the desktop status-bar glyphs (✓ ⟳ ! ? ○) instead of an arrows icon with a corner dot
    const sync = () => page.evaluate(() => {
      const b = document.getElementById("refresh");
      const glyph = document.getElementById("sync-glyph");
      const label = document.getElementById("sync-label");
      return { state: b.dataset.sync ?? null, mark: glyph.textContent + (glyph.classList.contains("idle") ? " idle" : ""),
        label: label.hidden ? null : label.textContent, spinning: getComputedStyle(glyph).animationName };
    });
    assert.equal(await page.locator("#refresh svg, #sync-mark").count(), 0, "no arrows icon and no corner dot");
    assert.deepEqual(await sync(), { state: null, mark: "⟳ idle", label: null, spinning: "none" }, "a still grey ⟳ (reload) while sync is off");
    assert.equal(await page.locator(".context-strip #sync-badge").count(), 0, "nothing at the top any more");
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    await page.locator("#ms-enable").check();
    await page.fill("#ms-server", "https://dav.example.com/");
    await page.fill("#ms-user", "tester");
    await page.selectOption("#ms-display", "icon");
    await page.click("#ms-save-config");
    await page.click("#close-sync-settings");
    await page.waitForFunction(() => document.getElementById("refresh").dataset.sync === "synced");
    assert.deepEqual(await sync(), { state: "synced", mark: "✓", label: null, spinning: "none" });
    assert.equal(await page.locator("#refresh").getAttribute("aria-label"), "立即同步（已同步）");
    await page.evaluate(() => { window.__mobileTest.syncDelay = 600; });
    await page.click("#refresh");
    await page.waitForFunction(() => document.getElementById("refresh").dataset.sync === "syncing");
    assert.deepEqual(await sync(), { state: "syncing", mark: "⟳", label: null, spinning: "webdav-rotate" });
    await page.waitForFunction(() => document.getElementById("refresh").dataset.sync === "synced");
    assert.equal(await page.locator("#sync-glyph").evaluate((m) => m.classList.contains("pop")), true, "the result pops in after a sync");
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    await page.selectOption("#ms-display", "text");
    await page.click("#ms-save-config");
    assert.deepEqual(await sync(), { state: "synced", mark: "✓", label: "已同步", spinning: "sync-pop" });
    await page.selectOption("#ms-display", "none");
    await page.click("#ms-save-config");
    assert.deepEqual(await sync(), { state: null, mark: "⟳ idle", label: null, spinning: "none" });
    assert.equal(await page.locator("#refresh").getAttribute("aria-label"), "立即同步");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("new pages and notebooks are named in the in-app dialog: Enter creates, cancel, Esc and outside taps do not", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    await page.click("#add-note");
    await page.locator("#dialog").waitFor({ state: "visible" });
    assert.equal(await page.locator("#dialog-msg").textContent(), "新页面名称");
    assert.equal(await page.locator("#dialog-ok").textContent(), "新建");
    assert.equal(await page.evaluate(() => document.activeElement.id), "dialog-input", "the keyboard comes up for the name");
    await page.keyboard.type("四");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "四");
    assert.equal(await page.locator("#dialog").isHidden(), true);

    const cancelWays = [
      () => page.click("#dialog-cancel"),
      () => page.keyboard.press("Escape"),
      () => page.mouse.click(8, 8), // outside the panel
    ];
    for (const cancel of cancelWays) {
      await page.click("#add-book");
      await page.locator("#dialog").waitFor({ state: "visible" });
      await page.fill("#dialog-input", "不要");
      await cancel();
      await page.locator("#dialog").waitFor({ state: "hidden" });
    }
    assert.equal(await page.locator("#mobile-drawer").isVisible(), true, "cancelling keeps the drawer open");
    const state = await page.evaluate(() => ({
      books: window.__mobileTest.disk.map((b) => b.name),
      created: window.__mobileTest.calls.commands.filter((c) => c === "mobile_create_book").length,
    }));
    assert.deepEqual(state, { books: [""], created: 0 });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("a sync that deletes many pages and disconnecting sync ask in the in-app dialog", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    await page.locator("#ms-enable").check();
    await page.fill("#ms-server", "https://dav.example.com/");
    await page.fill("#ms-user", "tester");
    await page.click("#ms-save-config");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("minipad-mobile-webdav") || "{}").enabled);
    await page.evaluate(() => { window.__mobileTest.bigDelete = true; });

    await page.click("#ms-run");
    await page.locator("#dialog").waitFor({ state: "visible" });
    assert.match(await page.locator("#dialog-msg").textContent(), /手机 12 页移进回收站，网盘 3 页移进 \.trash/);
    assert.equal(await page.locator("#dialog-ok").textContent(), "继续同步");
    assert.equal(await page.locator("#dialog-ok").evaluate((b) => b.classList.contains("danger")), true);
    assert.equal(await page.locator("#dialog-input").isHidden(), true);
    await page.click("#dialog-cancel");
    await page.locator("#dialog").waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => window.__mobileTest.syncCalls), 1, "cancelling does not sync again");

    await page.click("#ms-run");
    await answerDialog(page);
    await page.waitForFunction(() => window.__mobileTest.syncCalls === 3);
    assert.equal(await page.evaluate(() => window.__mobileTest.lastSync.confirmDeletes), true);

    await page.click("#ms-forget");
    await page.locator("#dialog").waitFor({ state: "visible" });
    assert.match(await page.locator("#dialog-msg").textContent(), /清除当前账号的同步密码与记录/);
    assert.equal(await page.locator("#dialog-ok").textContent(), "断开");
    await page.click("#dialog-ok");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("minipad-mobile-webdav")).enabled === false);
    assert.equal(await page.locator("#ms-enable").isChecked(), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("the in-app dialog sits above the soft keyboard in every interface style, light and dark", async () => {
  for (const ui of ["starry", "material", "paper", "classic"]) {
    for (const colorScheme of ["light", "dark"]) {
      const label = `${ui} ${colorScheme}`;
      const { context, page, errors } = await open({ keyboard: true, colorScheme, look: { ui } });
      try {
        await page.click("#open-drawer");
        await page.click("#add-note");
        await page.locator("#dialog").waitFor({ state: "visible" });
        // the name field has the focus, so the keyboard comes up and covers the lower part of the screen
        const visible = await page.evaluate(() => {
          window.visualViewport.height = innerHeight - 320;
          window.visualViewport.dispatchEvent(new Event("resize"));
          return window.visualViewport.height;
        });
        const box = await page.locator("#dialog .panel").boundingBox();
        assert.ok(box.y >= 0 && box.y + box.height <= visible, `${label}: the dialog is above the keyboard`);
        for (const button of ["#dialog-ok", "#dialog-cancel"]) {
          assert.ok((await page.locator(button).boundingBox()).height >= 44, `${label}: ${button} is finger-sized`);
        }
        const look = await page.locator("#dialog .panel").evaluate((panel) => {
          const lightness = (color) => { const [r, g, b] = color.match(/\d+(\.\d+)?/g).map(Number); return (r + g + b) / 3; };
          const style = getComputedStyle(panel);
          return { background: lightness(style.backgroundColor), text: lightness(getComputedStyle(document.getElementById("dialog-msg")).color) };
        });
        if (colorScheme === "dark") assert.ok(look.background < 100 && look.text > 150, `${label}: dark panel, light text`);
        else assert.ok(look.background > 200 && look.text < 100, `${label}: light panel, dark text`);
        await page.keyboard.type("五");
        await page.keyboard.press("Enter");
        await page.waitForFunction(() => document.getElementById("page-title").textContent === "五");
        assert.deepEqual(errors, [], label);
      } finally { await context.close(); }
    }
  }
});

test("the format bar's link and task buttons work on the phone", async () => {
  const { context, page, errors } = await open();
  try {
    const paragraph = page.locator("#editor .ProseMirror p").first();
    await paragraph.click();
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Home");
    await page.click('#format-bar button[data-cmd="link"]');
    await page.locator("#dialog").waitFor({ state: "visible" });
    assert.equal(await page.locator("#dialog-msg").textContent(), "链接地址");
    assert.equal(await page.locator("#dialog-input").inputValue(), "https://");
    await page.fill("#dialog-input", "https://example.com/");
    await page.click("#dialog-ok");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("[第一段](https://example.com/)"));
    await paragraph.click();
    await page.click('#format-bar button[data-cmd="task"]');
    await page.waitForFunction(() => /^- \[ \] \[第一段\]\(https:\/\/example\.com\/\)$/m.test(window.__mobileTest.disk[0].notes[0].content));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("the format bar's customization is remembered on the phone", async () => {
  const { context, page, errors } = await open();
  try {
    const shown = () => page.locator("#format-bar .fb-items > button[data-cmd]:not([hidden])")
      .evaluateAll((list) => list.map((b) => b.dataset.cmd));
    assert.ok((await shown()).includes("strike"));
    await page.click("#format-bar .fb-more");
    await page.locator('.fb-checks input[value="strike"]').uncheck();
    assert.ok(!(await shown()).includes("strike"));
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")));
    assert.deepEqual(saved.format_bar_hidden, ["strike"]);
    assert.ok(saved.format_bar_order.includes("strike") && saved.format_bar_order.includes("link"));

    // a reordered bar (dragging in the same list saves the order the same way) comes back in that order
    const reversed = [...saved.format_bar_order].reverse();
    await page.evaluate((order) => {
      const look = JSON.parse(localStorage.getItem("minipad-mobile-look"));
      localStorage.setItem("minipad-mobile-look", JSON.stringify({ ...look, format_bar_order: order }));
    }, reversed);
    await page.reload();
    await page.locator("#editor .ProseMirror h1").waitFor();
    const buttons = await page.locator("#format-bar .fb-items > button[data-cmd]")
      .evaluateAll((list) => list.map((b) => b.dataset.cmd));
    assert.deepEqual(buttons, reversed.filter((id) => buttons.includes(id)));
    assert.ok(!(await shown()).includes("strike"), "the hidden button stays hidden after a restart");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("links open in the system or in-app browser and never take the app away from its page", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => {
      window.__windowOpened = [];
      window.open = (...args) => { window.__windowOpened.push(args); return null; };
      window.__mobileTest.disk[0].notes.push({ name: "链接", unreadable: false,
        content: "[示例](https://example.com/) [邮件](mailto:a@example.com) [本地](notes/x.md)" });
    });
    await page.click("#refresh");
    await chooseNote(page, "链接");
    await page.locator("#editor a", { hasText: "示例" }).waitFor();
    const opened = () => page.evaluate(() => window.__mobileTest.opened || []);
    const link = (text) => page.locator("#editor a", { hasText: text });

    // editing: a tap only puts the caret in the link (default); Ctrl+tap still opens it
    await link("示例").click();
    assert.deepEqual(await opened(), []);
    await link("示例").click({ modifiers: ["Control"] });
    assert.deepEqual(await opened(), [{ url: "https://example.com/", inApp: false }]);

    // reading: a tap opens web and mail links; other links only say why not
    await page.click("#mode");
    await link("邮件").click();
    assert.deepEqual((await opened()).at(-1), { url: "mailto:a@example.com", inApp: false });
    await link("本地").click();
    assert.equal(await page.locator("#status").textContent(), "这个链接不能在手机上打开");
    assert.equal((await opened()).length, 2);

    // the in-app browser and tap-to-open while editing are settings that are remembered
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator('[data-link-open="system"]').getAttribute("aria-pressed"), "true");
    await page.click('[data-link-open="inapp"]');
    await page.locator("#look-link-tap-edit").check();
    await page.click("#close-settings");
    await page.click("#mode");
    await link("示例").click();
    assert.deepEqual((await opened()).at(-1), { url: "https://example.com/", inApp: true });
    assert.equal((await opened()).length, 3);
    assert.ok(page.url().endsWith("/mobile.html"), "the app stays on its own page");
    assert.deepEqual(await page.evaluate(() => window.__windowOpened), []);

    await page.reload();
    await page.locator("#editor .ProseMirror h1").waitFor();
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator('[data-link-open="inapp"]').getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#look-link-tap-edit").isChecked(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("the back button closes the top layer first and is left to the system when nothing is open", async () => {
  const { context, page, errors } = await open();
  try {
    const listeners = () => page.evaluate(() => window.__mobileTest.backListeners());
    const back = () => page.evaluate(() => window.__mobileTest.back());
    const released = () => page.waitForFunction(() => window.__mobileTest.backListeners() === 0);
    assert.equal(await listeners(), 0, "nothing open: the system handles Back");

    // dialog on top of the drawer: one press each
    await page.click("#open-drawer");
    await page.click("#add-note");
    await page.locator("#dialog").waitFor({ state: "visible" });
    assert.equal(await listeners(), 1);
    await back();
    await page.locator("#dialog").waitFor({ state: "hidden" });
    assert.equal(await page.locator("#mobile-drawer").isVisible(), true);
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes.length), 2, "Back cancels the dialog");
    await back();
    await page.locator("#mobile-drawer").waitFor({ state: "hidden" });
    await released();

    // appearance settings, sync settings, find panel, block menu and format bar popup
    const layers = [
      ["#open-settings", "#mobile-settings"],
      ["#open-sync-settings", "#mobile-webdav-settings"],
    ];
    for (const [button, layer] of layers) {
      await page.click("#open-drawer");
      await page.click(button);
      await page.locator(layer).waitFor({ state: "visible" });
      await back();
      await page.locator(layer).waitFor({ state: "hidden" });
      assert.equal(await page.locator("#mobile-drawer").isVisible(), false);
      await released();
    }
    await page.locator("#editor .ProseMirror p").first().click();
    await page.click("#find-open");
    await page.locator("#find-panel").waitFor({ state: "visible" });
    await back();
    await page.locator("#find-panel").waitFor({ state: "hidden" });
    await released();
    await page.click("#block-actions");
    await page.locator("#ctx").waitFor({ state: "visible" });
    await back();
    await page.locator("#ctx").waitFor({ state: "hidden" });
    await released();
    await page.locator("#editor .ProseMirror p").first().click();
    await page.click('#format-bar button[data-cmd="color"]');
    const pop = page.locator(".fb-pop");
    await pop.waitFor({ state: "visible" });
    await back();
    await pop.waitFor({ state: "hidden" });
    await released();
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

// ---------- 0.4.5:几千页时换页不重建抽屉 ----------
// 抽屉里的行和页面选择框的选项打上记号:换页以后还带着记号,说明没有重建
const markDrawer = (page) => page.evaluate(() => {
  for (const x of document.querySelectorAll("#notes-list button, #note option")) x.dataset.kept = "1";
});
const drawerRows = (page) => page.$$eval("#notes-list button", (bs) =>
  bs.map((b) => (b.dataset.kept ? "" : "new ") + b.className + ":" + b.textContent));
const pickerOptions = (page) => page.$$eval("#note option", (os) => os.map((o) => (o.dataset.kept ? "" : "new ") + o.value));

test("switching pages keeps the drawer rows and the page picker and only moves the highlight", async () => {
  const { context, page, errors } = await open();
  try {
    await page.click("#open-drawer");
    await markDrawer(page);
    await page.locator("#notes-list button").filter({ hasText: "二" }).click();
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "二");
    await page.click("#open-drawer");
    assert.deepEqual(await drawerRows(page), [":一", "active:二"]);
    assert.deepEqual(await page.$$eval('#notes-list [aria-current="page"]', (bs) => bs.map((b) => b.textContent)), ["二"]);
    assert.deepEqual(await pickerOptions(page), ["一", "二"]);
    assert.equal(await page.inputValue("#note"), "二");

    // 筛选、清空筛选:列表跟着变,高亮还在当前页上
    await page.locator("#note-filter").fill("一");
    assert.deepEqual(await drawerRows(page), ["new :一"]);
    await page.locator("#note-filter").fill("");
    assert.deepEqual(await drawerRows(page), ["new :一", "new active:二"]);

    // 别处新建的页面:列表和选择框都要有它
    await page.click("#close-drawer");
    await page.evaluate(() => window.__mobileTest.disk[0].notes.push({ name: "三", content: "第三页", unreadable: false }));
    await page.click("#refresh");
    await page.waitForFunction(() => [...document.querySelectorAll("#note option")].some((o) => o.value === "三"));
    await page.click("#open-drawer");
    assert.deepEqual((await drawerRows(page)).map((r) => r.replace(/^new /, "")), [":一", "active:二", ":三"]);
    assert.deepEqual((await pickerOptions(page)).map((o) => o.replace(/^new /, "")), ["一", "二", "三"]);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("paper: the outline tree keeps its rows while switching pages and is redrawn for another style", async () => {
  const { context, page, errors } = await open({ look: { ui: "paper" } });
  try {
    await page.click("#open-drawer");
    await markDrawer(page);
    await page.locator("#notes-list .tree-page").filter({ hasText: "二" }).click();
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "二");
    await page.click("#open-drawer");
    assert.deepEqual(await drawerRows(page), ["tree-book open:默认笔记本", "tree-page:一", "tree-page active:二"]);
    await page.click("#open-settings");
    await page.click('#ui-styles [data-ui="starry"]');
    await page.keyboard.press("Escape");
    await page.click("#open-drawer");
    assert.deepEqual(await drawerRows(page), ["new :一", "new active:二"]);
    assert.equal(await page.locator("#pages-heading").textContent(), "页面");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("page links on the phone: shown, opened by a tap in reading mode, created when missing, completed while typing", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => {
      window.__mobileTest.disk.push({ name: "工作", notes: [{ name: "计划", content: "工作计划", unreadable: false }] });
      window.__mobileTest.disk[0].notes[1].content = "去 [[一]] 和 [[工作/计划]],还有 [[新页]]";
    });
    await page.click("#refresh");
    await chooseNote(page, "二");
    const shown = () => page.$$eval("#editor .page-link:not(.page-link-mark)", (els) => els.map((e) => (e.classList.contains("broken") ? "?" : "") + e.textContent));
    const link = (text) => page.locator("#editor .page-link:not(.page-link-mark)").filter({ hasText: new RegExp(`^${text}$`) }).first();
    await page.waitForFunction(() => document.querySelectorAll("#editor .page-link:not(.page-link-mark)").length === 3);
    assert.deepEqual(await shown(), ["一", "工作/计划", "?新页"]);
    // editing: a tap only places the caret
    await link("一").click();
    await page.waitForTimeout(150);
    assert.equal(await page.locator("#page-title").textContent(), "二");
    // reading: a tap opens the page; a missing page is created first
    await page.click("#mode");
    await link("新页").click();
    await page.waitForFunction(() => document.querySelector("#page-title").textContent === "新页");
    assert.ok(await page.evaluate(() => window.__mobileTest.disk[0].notes.some((n) => n.name === "新页")));
    await chooseNote(page, "二");
    await page.waitForFunction(() => !document.querySelector("#editor .page-link.broken"));
    assert.deepEqual(await shown(), ["一", "工作/计划", "新页"]);
    await link("工作/计划").click();
    await page.waitForFunction(() => document.querySelector("#page-title").textContent === "计划");
    assert.match(await page.locator("#book-title").textContent(), /^工作/);
    // typing [[ lists the pages, this notebook's first; a tap fills one in
    await page.click("#mode");
    await page.locator("#editor .ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(" [[");
    const menu = () => page.$$eval(".page-link-menu:not([hidden]) button", (bs) => bs.map((b) => b.textContent));
    await page.waitForFunction(() => document.querySelectorAll(".page-link-menu:not([hidden]) button").length === 3);
    assert.deepEqual(await menu(), ["一默认", "二默认", "新页默认"]);
    await page.keyboard.type("er");
    await page.waitForFunction(() => document.querySelectorAll(".page-link-menu:not([hidden]) button").length === 1);
    await page.locator(".page-link-menu button").first().click();
    await page.waitForFunction(() => window.__mobileTest.disk[1].notes[0].content === "工作计划 [[默认/二]]");
    // the appearance settings turn links off
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator("#look-page-links").isChecked(), true);
    assert.equal(await page.locator('[data-suggest="brackets"]').getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator("#look-page-link-color button").first().getAttribute("aria-checked"), "true");
    await page.locator("#look-page-links").uncheck();
    await page.click("#close-settings");
    await page.waitForFunction(() => !document.querySelector("#editor .page-link"));
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).page_links), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("inline calc on the phone: off at first, then typing = writes the result", async () => {
  const { context, page, errors } = await open();
  try {
    const content = () => page.evaluate(() => window.__mobileTest.disk[0].notes[0].content);
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(" 2+3=");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("第一段 2+3="));
    assert.equal(await content(), "# 标题\n\n第一段 2+3=", "off by default");
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator("#look-calc").isChecked(), false);
    await page.locator("#look-calc").check();
    await page.click("#close-settings");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).calc_key), "equals");
    await page.locator(".ProseMirror p").first().click();
    await page.keyboard.press("End");
    await page.keyboard.type(" 12*3.5=");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.endsWith("12\\*3.5=42"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

// ---------- 0.5.4 简洁布局(方案 A):顶栏一行、正文、一行工具栏;抽屉是目录树;顶栏「更多」;外观里的「界面布局」 ----------
// 0.5.9 起简洁布局是照 Gemini 改版的样子(标题在正文上方、整条底栏、抽屉底部一行),0.5.8 的摆法不再保留
const CLEAN = { ui: "starry", layout: "clean" };
const visible = (page, selector) => page.locator(selector).first().evaluate((e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== "hidden");
async function turnOnSync(page) {
  await page.click("#open-more");
  await page.click("#more-sync-settings");
  await page.locator("#ms-enable").check();
  await page.fill("#ms-server", "https://dav.example.com/");
  await page.fill("#ms-user", "tester");
  await page.click("#ms-save-config");
  await page.click("#close-sync-settings");
}

test("a fresh install uses the clean layout: one header row, the text, one toolbar row", async () => {
  const { context, page, errors } = await open({ look: null });
  try {
    assert.equal(await rootAttr(page, "data-layout"), "clean");
    assert.equal(await rootAttr(page, "data-ui"), "starry");
    for (const gone of [".context-strip", ".bottom-status", ".dock-heading", "#mode", "#mode-seg", "#book-title"]) {
      assert.equal(await visible(page, gone), false, gone + " is gone");
    }
    assert.equal(await page.locator("#meta-book").textContent(), "默认笔记本");
    assert.equal(await page.locator("#meta-status").textContent(), " · 已保存", "the save state moved above the title");
    // 编辑时:一行工具栏,右边固定 ⊕ 插入、同步;收起键盘只在键盘弹出时有
    assert.equal(await page.locator("#mode-icon").getAttribute("aria-pressed"), "false");
    assert.equal(await visible(page, "#mobile-dock"), true);
    assert.equal(await page.locator("#dock-fixed #dock-insert").count(), 1);
    assert.equal(await page.locator("#dock-fixed #refresh").count(), 1, "the sync button ends the toolbar");
    assert.equal(await page.locator(".dock-row #block-actions").count(), 1, "block actions sit in the toolbar row");
    assert.equal(await visible(page, "#hide-keyboard"), false);
    assert.equal(await visible(page, "#read-capsule"), false, "editing shows only the toolbar");
    const dock = await page.locator("#mobile-dock").boundingBox();
    assert.ok(dock.height < 110, "one toolbar row (plus the category tabs): " + dock.height);
    // 0.5.9:标题在正文上方,顶栏里只有小字;顶栏有页面大纲按钮
    assert.equal(await visible(page, "#page-title"), false);
    assert.equal(await page.locator("#doc-hero-title").textContent(), "一");
    assert.equal(await visible(page, "#doc-hero-title"), true);
    assert.equal(await visible(page, "#open-outline"), true);
    // 阅读时:工具栏收起,底部一整条「笔记 ＋ 新页面 …… 同步 编辑」
    await page.click("#mode-icon");
    assert.equal(await page.locator("#mode-icon").getAttribute("aria-pressed"), "true");
    assert.equal(await visible(page, "#mobile-dock"), false);
    assert.equal(await visible(page, "#read-capsule"), true);
    assert.deepEqual(await page.locator("#read-capsule > *:not([hidden])").evaluateAll((n) => n.map((e) => e.id)), ["island-drawer", "new-page", "sync-box", "island-edit"]);
    const capsule = await page.locator("#read-capsule").boundingBox();
    assert.ok(capsule.x >= 12 && capsule.x + capsule.width <= 390 - 12 && capsule.y + capsule.height <= 740 - 12, "across the bottom");
    assert.equal(await page.locator("#read-capsule").evaluate((e) => getComputedStyle(e).boxShadow), "none", "no shadow");
    const pageBox = await page.locator("#page").boundingBox();
    assert.ok(pageBox.y + pageBox.height >= 738, "the text reaches the bottom of the screen");
    await page.click("#read-capsule #new-page");
    await answerDialog(page, "三");
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "三");
    await page.click("#mode-icon");
    assert.equal(await visible(page, "#mobile-dock"), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clean: the hide-keyboard button joins the toolbar while the keyboard is up", async () => {
  const { context, page, errors } = await open({ keyboard: true, look: CLEAN });
  try {
    await page.locator("#editor .ProseMirror p").first().click();
    await page.evaluate(() => { window.visualViewport.height = innerHeight - 300; window.visualViewport.dispatchEvent(new Event("resize")); });
    assert.equal(await visible(page, "#dock-fixed #hide-keyboard"), true);
    const dock = await page.locator("#mobile-dock").boundingBox();
    assert.ok(Math.abs(dock.y + dock.height - (740 - 300)) <= 1, "the toolbar sits on the keyboard");
    await page.click("#hide-keyboard");
    assert.equal(await page.evaluate(() => document.activeElement?.closest?.(".ProseMirror") == null), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clean: the ⊕ insert menu offers the picture first, then the insert buttons of the format bar", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.locator("#editor .ProseMirror p").first().click();
    await page.click("#dock-insert");
    await page.locator("#ctx").waitFor({ state: "visible" });
    assert.deepEqual(await page.locator("#ctx button").allTextContents(), ["图片", "代码块", "复制文本", "表格", "分隔线"]);
    const menu = await page.locator("#ctx").boundingBox();
    const plus = await page.locator("#dock-insert").boundingBox();
    assert.ok(menu.y + menu.height <= plus.y, "the menu opens above the button");
    await page.click('#ctx [data-act="hr"]');
    await page.waitForFunction(() => /^---$|^\*\*\*$/m.test(window.__mobileTest.disk[0].notes[0].content));
    await page.click("#dock-insert");
    const picked = page.waitForEvent("filechooser");
    await page.click('#ctx [data-act="image"]');
    await (await picked).setFiles({ name: "pic.png", mimeType: "image/png", buffer: TINY_PNG });
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("assets/test.png"));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clean: every item of the ⋯ sheet works", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    const more = async (id) => {
      await page.click("#open-more");
      await page.locator("#more-sheet").waitFor({ state: "visible" });
      await page.click(id);
      assert.equal(await page.locator("#more-sheet").isHidden(), true, id + " closes the sheet");
    };
    await page.click("#open-more");
    assert.deepEqual(await page.locator("#more-sheet button:visible").allTextContents(),
      ["查找替换", "插入图片", "新建页面", "⟳重新读取", "调整页面顺序", "笔记本管理", "外观设置", "同步设置未开启", "删除这一页"]);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#more-sheet").isHidden(), true);
    await more("#more-find");
    assert.equal(await page.locator("#find-panel").isVisible(), true);
    await page.click("#find-close");
    const picked = page.waitForEvent("filechooser");
    await more("#more-image");
    await picked;
    await more("#more-new-page");
    await answerDialog(page, "三");
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "三");
    const lists = await page.evaluate(() => window.__mobileTest.calls.list);
    await more("#more-sync");
    await page.waitForFunction((n) => window.__mobileTest.calls.list > n, lists);
    await more("#more-sort");
    assert.equal(await page.locator("#mobile-drawer").isVisible(), true);
    assert.equal(await page.locator("#tree-sort").getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator(".drag-handle").count(), 3);
    await page.click("#tree-sort");
    await page.click("#drawer-backdrop", { position: { x: 370, y: 300 } });
    await more("#more-books");
    assert.equal(await page.locator("#mobile-books").isVisible(), true);
    await page.click("#close-books");
    await more("#more-look");
    assert.equal(await page.locator("#mobile-settings").isVisible(), true);
    await page.click("#close-settings");
    await more("#more-sync-settings");
    assert.equal(await page.locator("#mobile-webdav-settings").isVisible(), true);
    await page.click("#close-sync-settings");
    await more("#more-delete");
    await page.click("#dialog-ok");
    await page.waitForFunction(() => (window.__mobileTest.deleted || []).includes("三"));
    // 同步开着时那一格是立即同步
    await turnOnSync(page);
    await page.click("#open-more");
    assert.equal(await page.locator("#more-sync").textContent(), "✓立即同步");
    assert.equal(await page.locator("#more-sync-state").textContent(), "已同步");
    const syncs = await page.evaluate(() => window.__mobileTest.syncCalls || 0);
    await page.click("#more-sync");
    await page.waitForFunction((n) => (window.__mobileTest.syncCalls || 0) > n, syncs);
    // 返回键先关「更多」
    await page.click("#open-more");
    await page.evaluate(() => window.__mobileTest.back());
    assert.equal(await page.locator("#more-sheet").isHidden(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clean: the drawer is one notebook/page tree; long press, sorting, new page and new notebook still work", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.evaluate(() => window.__mobileTest.disk.push({ name: "工作", notes: [{ name: "周报", content: "# 周报", unreadable: false }] }));
    await page.click("#refresh");
    await page.click("#open-drawer");
    const rows = () => page.$$eval("#notes-list button", (bs) => bs.map((b) => b.className + ":" + b.textContent));
    await page.waitForFunction(() => document.querySelectorAll("#notes-list .tree-book").length === 2);
    assert.deepEqual(await rows(), ["tree-book open:▾默认笔记本2", "tree-page active:一", "tree-page:二", "tree-new:＋ 新建页面", "tree-book:▸工作1"]);
    for (const gone of [".books-section", ".page-section > .section-heading", ".sync-section", ".drawer-actions", ".drawer-footnote", ".search-wrap", "#close-drawer"]) {
      assert.equal(await visible(page, gone), false, gone + " is gone");
    }
    // 🔍 展开搜索框,搜的是当前笔记本的页面
    await page.click("#drawer-search");
    await page.fill("#note-filter", "二");
    assert.deepEqual(await page.locator("#notes-list button[data-page]").evaluateAll((r) => r.map((x) => x.dataset.page)), ["二"]);
    await page.click("#drawer-search");
    assert.equal(await page.locator("#note-filter").inputValue(), "");
    assert.equal(await visible(page, ".search-wrap"), false);
    // 点别的笔记本:换过去并展开它,同一时间只展开一个
    await page.locator("#notes-list .tree-book").filter({ hasText: "工作" }).click();
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "周报");
    assert.equal(await page.locator("#mobile-drawer").isVisible(), true);
    assert.deepEqual(await rows(), ["tree-book:▸默认笔记本2", "tree-book open:▾工作1", "tree-page active:周报", "tree-new:＋ 新建页面"]);
    await page.click("#notes-list .tree-new");
    await answerDialog(page, "月报");
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "月报");
    assert.deepEqual(await page.evaluate(() => window.__mobileTest.disk[1].notes.map((n) => n.name)), ["周报", "月报"]);
    // 长按页面:原来的菜单;长按笔记本:笔记本管理
    await page.locator('#notes-list button[data-page="周报"]').dispatchEvent("contextmenu");
    assert.deepEqual(await page.locator("#ctx button").allTextContents(), ["打开", "调整顺序", "删除页面"]);
    await page.click('#ctx [data-act="sort"]');
    assert.equal(await page.locator("#tree-sort").textContent(), "完成");
    const handle = page.locator('#notes-list button[data-page="周报"] .drag-handle');
    const from = await handle.boundingBox();
    const to = await page.locator('#notes-list button[data-page="月报"]').boundingBox();
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(from.x + from.width / 2, to.y + to.height - 2, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction(() => (window.__mobileTest.orders || []).length === 1);
    assert.deepEqual(await page.evaluate(() => window.__mobileTest.orders[0]), ["月报", "周报"]);
    await page.click("#tree-sort");
    assert.equal(await page.locator(".drag-handle").count(), 0);
    await page.locator("#notes-list .tree-book").filter({ hasText: "默认笔记本" }).dispatchEvent("contextmenu");
    assert.equal(await page.locator("#mobile-books").isVisible(), true);
    assert.equal(await page.locator("#mb-selected").textContent(), "默认笔记本");
    await page.click("#close-books");
    await page.click("#open-drawer");
    await page.click("#tree-add-book");
    await answerDialog(page, "读书");
    await page.waitForFunction(() => document.getElementById("meta-book").textContent === "读书");
    // 底部一行:同步、明暗、设置
    assert.equal(await page.locator("#drawer-sync-text").textContent(), "同步未开启");
    await page.click("#drawer-theme-btn");
    await page.click('#ctx [data-act="dark"]');
    assert.equal(await rootAttr(page, "data-theme"), "dark");
    await page.click("#drawer-open-settings");
    assert.equal(await page.locator("#mobile-settings").isVisible(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clean: the sync button and the drawer use the desktop glyphs in every state; off it reloads with a still grey ⟳", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    const glyph = (id) => page.locator(id).evaluate((g) => g.textContent + (g.classList.contains("spinning") ? " spinning" : "") + (g.classList.contains("idle") ? " idle" : ""));
    assert.equal(await glyph("#sync-glyph"), "⟳ idle");
    assert.equal(await page.locator("#refresh").getAttribute("aria-label"), "重新读取页面");
    const grey = await page.locator("#sync-glyph").evaluate((g) => getComputedStyle(g).color);
    const subtle = await page.evaluate(() => { const p = document.createElement("i"); p.style.color = "var(--subtle)"; document.body.append(p); const c = getComputedStyle(p).color; p.remove(); return c; });
    assert.equal(grey, subtle, "muted grey while sync is off");
    await page.evaluate(() => { window.__mobileTest.webdavLast = new Date(Date.now() - 2 * 60_000).toLocaleString("sv-SE"); });
    await turnOnSync(page);
    await page.waitForFunction(() => document.getElementById("refresh").dataset.sync === "synced");
    assert.equal(await glyph("#sync-glyph"), "✓");
    await page.click("#open-drawer");
    assert.equal(await glyph("#drawer-sync-glyph"), "✓");
    assert.equal(await page.locator("#drawer-sync-text").textContent(), "已同步 · 2 分钟前");
    assert.equal(await visible(page, "#sync-foot #mobile-sync-now"), true, "a small sync-now button while sync is on");
    await page.click("#drawer-backdrop", { position: { x: 370, y: 300 } });
    await page.evaluate(() => { window.__mobileTest.syncDelay = 600; });
    await page.click("#refresh");
    await page.waitForFunction(() => document.getElementById("refresh").dataset.sync === "syncing");
    assert.equal(await glyph("#sync-glyph"), "⟳ spinning");
    assert.equal(await page.locator("#sync-glyph").evaluate((g) => getComputedStyle(g).animationName), "webdav-rotate");
    await page.waitForFunction(() => document.getElementById("refresh").dataset.sync === "synced");
    assert.equal(await page.locator("#sync-glyph").evaluate((g) => g.classList.contains("pop")), true, "the result pops");
    for (const [state, symbol] of [["conflict", "!"], ["error", "!"], ["confirm", "?"], ["offline", "○"]]) {
      await page.evaluate((s) => { window.__mobileTest.webdavState = s; window.__mobileTest.syncDelay = 0; }, state);
      await page.click("#refresh");
      await page.waitForFunction((s) => document.getElementById("refresh").dataset.sync === s, state);
      assert.equal(await glyph("#sync-glyph"), symbol, state);
      assert.equal(await glyph("#more-sync-glyph"), symbol, state + " in the ⋯ sheet");
    }
    // 渐变的同步状态颜色:文字渐变
    await page.click("#open-more");
    await page.click("#more-sync-settings");
    const tool = page.locator("#mobile-webdav-settings .shared-colors");
    await tool.locator('.uc-kind[data-kind="gradient"]').click();
    await tool.locator(".uc-swatch").first().click();
    await page.click("#ms-save-config");
    await page.click("#close-sync-settings");
    assert.match(await page.locator("#sync-glyph").evaluate((g) => g.style.backgroundImage), /^linear-gradient/);
    assert.equal(await page.locator("#sync-glyph").evaluate((g) => g.style.webkitTextFillColor), "transparent");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clean: every 界面布局 setting takes effect, and 经典 brings back the 0.5.2 screen", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    const set = async (selector) => {
      await page.click("#open-more");
      await page.click("#more-look");
      await page.click(selector);
      await page.click("#close-settings");
    };
    await set('#look-header-meta [data-header-meta="book"]');
    assert.equal(await visible(page, "#meta-status"), false);
    assert.equal(await visible(page, "#meta-book"), true);
    await set('#look-header-meta [data-header-meta="off"]');
    assert.equal(await visible(page, "#header-meta"), false);
    await set('#look-sync-place [data-sync-place="top"]');
    assert.equal(await page.locator(".app-header #sync-box + #open-more").count(), 1, "the sync button sits left of ⋯");
    await page.click("#mode-icon");
    assert.deepEqual(await page.locator("#read-capsule > *:not([hidden])").evaluateAll((n) => n.map((e) => e.id)), ["island-drawer", "new-page", "island-edit"]);
    await set('#look-new-page [data-new-page="fab"]');
    assert.deepEqual(await page.locator("#read-capsule > *:not([hidden])").evaluateAll((n) => n.map((e) => e.id)), ["island-drawer", "island-edit"]);
    assert.equal(await rootAttr(page, "data-fab"), "");
    assert.equal(await page.locator("#new-page").evaluate((b) => getComputedStyle(b).position), "fixed");
    await set('#look-sync-place [data-sync-place="bottom"]');
    const fab = await page.locator("#new-page").boundingBox();
    const capsule = await page.locator("#read-capsule").boundingBox();
    assert.ok(fab.y + fab.height <= capsule.y, "the round button steps above the bottom bar");
    await set('#look-new-page [data-new-page="off"]');
    assert.equal(await visible(page, "#new-page"), false);
    await set('#look-drawer-tree [data-drawer-tree="current"]');
    await page.evaluate(() => window.__mobileTest.disk.push({ name: "工作", notes: [{ name: "周报", content: "# 周报", unreadable: false }] }));
    await page.click("#refresh");
    await set('#look-header-meta [data-header-meta="full"]');
    await page.click("#open-drawer");
    assert.deepEqual(await page.locator("#notes-list .tree-book").allTextContents(), ["▾默认笔记本2"], "only the current notebook");
    await page.click("#drawer-backdrop", { position: { x: 370, y: 300 } });
    await page.click("#header-meta");
    assert.deepEqual(await page.locator("#ctx button").allTextContents(), ["✓ 默认笔记本（2）", "工作（1）"]);
    await page.locator("#ctx button", { hasText: "工作" }).click();
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "周报");
    // 工具栏分类四种风格都能开
    await set('#ui-styles [data-ui="paper"]');
    await page.click("#mode-icon");
    await set("#look-cats");
    assert.equal(await visible(page, "#dock-cats"), false);
    await set("#look-cats");
    assert.equal(await visible(page, "#dock-cats"), true, "paper has the category tabs in the clean layout");
    // 经典:0.5.2 的样子回来,简洁布局的几项灰掉
    await set('#look-layout [data-layout-choice="classic"]');
    assert.equal(await rootAttr(page, "data-layout"), "classic");
    for (const back of [".context-strip", ".bottom-status", ".dock-heading", "#mode", "#book-title"]) assert.equal(await visible(page, back), true, back + " is back");
    for (const gone of ["#header-meta", "#mode-icon", "#open-more", "#read-capsule", "#dock-fixed", "#open-outline", "#doc-hero", "#settings-tabs"]) assert.equal(await visible(page, gone), false, gone + " is gone");
    assert.equal(await page.locator(".bottom-status #sync-box").count(), 1);
    assert.equal(await page.locator(".dock-actions #block-actions + #hide-keyboard").count(), 1);
    assert.equal(await visible(page, "#dock-cats"), false, "classic keeps the tabs for starry only");
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator('#look-sync-place [data-sync-place="top"]').isDisabled(), true);
    assert.equal(await page.locator('#look-new-page [data-new-page="fab"]').isDisabled(), false);
    await page.click('#look-layout [data-layout-choice="clean"]');
    assert.equal(await page.locator('#look-sync-place [data-sync-place="top"]').isDisabled(), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("clean: the old new-page switch is carried over (fab=false → 不显示, otherwise 底部胶囊)", async () => {
  for (const [fab, want] of [[false, "off"], [true, "capsule"], [undefined, "capsule"]]) {
    const { context, page, errors } = await open({ look: { ui: "material", fab } });
    try {
      assert.equal(await rootAttr(page, "data-layout"), "classic", "the test helper keeps old looks on the classic layout");
      await page.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem("minipad-mobile-look"));
        delete saved.layout;
        localStorage.setItem("minipad-mobile-look", JSON.stringify(saved));
      });
      await page.reload();
      await page.locator("#editor .ProseMirror h1").waitFor();
      assert.equal(await rootAttr(page, "data-layout"), "clean", "a 0.5.2 look opens in the clean layout");
      await page.click("#mode-icon");
      assert.equal(await page.locator("#read-capsule #new-page").count(), want === "capsule" ? 1 : 0, String(fab));
      assert.equal(await visible(page, "#new-page"), want === "capsule", String(fab));
      await page.click("#open-more");
      await page.click("#more-look");
      assert.deepEqual(await page.locator("#look-new-page [aria-pressed=true]").evaluateAll((b) => b.map((x) => x.dataset.newPage)), [want]);
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }
});

test("clean: long titles and names wrap instead of being cut off", async () => {
  const long = "旅行计划 · 京都五日游行程安排，清水寺、伏见稻荷、岚山和金阁寺，标题再长也要完整显示";
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.evaluate((name) => {
      window.__mobileTest.disk[0].notes.push({ name, content: "# 京都", unreadable: false });
      window.__mobileTest.disk.push({ name: "一个名字特别特别特别长的笔记本，也要换行显示完整", notes: [] });
    }, long);
    await page.click("#refresh");
    await page.click("#open-drawer");
    await page.locator(`#notes-list button[data-page="${long}"]`).click();
    await page.waitForFunction((n) => document.getElementById("page-title").textContent === n, long);
    const fits = (selector) => page.locator(selector).first().evaluate((e) => e.scrollWidth <= e.clientWidth && getComputedStyle(e).textOverflow !== "ellipsis" && e.getBoundingClientRect().height > 30);
    assert.equal(await fits("#doc-hero-title"), true, "the title above the text wraps");
    await page.click("#open-drawer");
    assert.equal(await fits(`#notes-list button[data-page="${long}"] span`), true, "the tree row wraps");
    assert.equal(await fits("#notes-list .tree-book:last-of-type span:not(.book-mark)"), true, "the notebook name wraps");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

// ---------- 0.5.9 手机端改版(照 Gemini 的改版):正文上方的大标题、整条底栏、页面大纲、二级标题色条、
// 照 Gemini 重做的抽屉、外观设置的分组标签;0.5.8 的摆法不再保留 ----------
const OUTLINE_PAGE = "# 标题\n\n第一段\n\n## 第二部分 **加粗** 和 `代码` 还有 [链接](https://example.com)\n\n" + "正文 ".repeat(200)
  + "\n\n### 小节\n\n更多\n\n## 第三部分\n\n" + "继续 ".repeat(300) + "\n\n## 最后\n\n结尾";
const lookSaved = (page) => page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")));
// 在外观设置里点一下(从顶栏「更多」打开),然后关上
async function pickSetting(page, selector) {
  await page.click("#open-more");
  await page.click("#more-look");
  await page.click(selector);
  await page.click("#close-settings");
}
// 完整显示:没有被截断,换行了
const wraps = (page, selector) => page.locator(selector).first().evaluate((e) => e.scrollWidth <= e.clientWidth && getComputedStyle(e).textOverflow !== "ellipsis"
  && getComputedStyle(e).whiteSpace !== "nowrap" && e.getBoundingClientRect().height > 30);
const floatingTitleOn = (page) => page.evaluate(() => document.getElementById("scroll-title").classList.contains("on"));
// 简洁布局的抽屉:点当前笔记本里的页面
async function openPage(page, name) {
  await page.click("#open-drawer");
  await page.locator(`#notes-list button[data-page="${name}"]`).click();
  await page.waitForFunction((n) => document.getElementById("page-title").textContent === n, name);
}

test("0.5.9: the page title sits above the text; scrolled past, it floats below the header and the text does not jump", async () => {
  const long = "旅行计划 · 京都五日游行程安排，清水寺、伏见稻荷、岚山和金阁寺，标题再长也要完整显示";
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.evaluate(([name, content]) => window.__mobileTest.disk[0].notes.push({ name, content, unreadable: false }), [long, OUTLINE_PAGE]);
    await page.click("#refresh");
    await openPage(page, long);
    assert.equal(await page.locator("#doc-hero-title").textContent(), long);
    // 顶栏只剩小字(笔记本 · 状态,状态照旧在顶栏),标题在正文上方,完整换行
    assert.equal(await visible(page, "#page-title"), false);
    assert.equal(await visible(page, "#meta-status"), true, "the save state stays in the header");
    assert.equal(await page.locator("#meta-status").textContent(), " · 已保存");
    assert.equal(await wraps(page, "#doc-hero-title"), true, "the big title wraps");
    assert.equal(await page.locator("#doc-hero-mode").textContent(), "编辑中");
    await page.click("#mode-icon");
    assert.equal(await page.locator("#doc-hero-mode").textContent(), "阅读模式");
    // 滚过大标题:顶栏下面浮出标题栏,正文一点不跳
    assert.equal(await floatingTitleOn(page), false);
    const heading = page.locator("#editor h2", { hasText: "第三部分" });
    await page.evaluate(() => { document.getElementById("page").scrollTop = 400; });
    const before = (await heading.boundingBox()).y;
    await page.waitForFunction(() => document.getElementById("scroll-title").classList.contains("on"));
    assert.equal((await heading.boundingBox()).y, before, "the text stays where it was");
    const bar = await page.locator("#scroll-title-text").boundingBox();
    assert.ok(Math.abs(bar.y - (await page.locator("#page").boundingBox()).y) <= 1, "right below the header");
    assert.equal(await page.locator("#scroll-title-text").textContent(), long);
    assert.equal(await wraps(page, "#scroll-title-text"), true, "the floating title wraps too");
    assert.equal(await page.locator("#scroll-title-text").evaluate((e) => getComputedStyle(e).boxShadow + getComputedStyle(e).backdropFilter), "nonenone");
    // 编辑时打字的那一行不躲在浮着的标题栏下面:光标那一行滚到标题栏底下以后再打字,那一行回到标题栏下面
    await page.click("#mode-icon");
    assert.equal(await page.locator("#doc-hero-mode").textContent(), "编辑中");
    await page.mouse.click(200, bar.y + bar.height + 30);
    const caretTop = () => page.evaluate(() => getSelection().getRangeAt(0).getBoundingClientRect().top);
    await page.evaluate((d) => { document.getElementById("page").scrollTop += d; }, (await caretTop()) - (bar.y + 8));
    assert.ok((await caretTop()) < bar.y + bar.height, "the caret line is under the floating title");
    assert.equal(await floatingTitleOn(page), true);
    await page.keyboard.type("x");
    assert.ok((await caretTop()) >= bar.y + bar.height, "typing brings the line out from under the floating title");
    await page.click("#mode-icon");
    await page.evaluate(() => { document.getElementById("page").scrollTop = 0; });
    await page.waitForFunction(() => !document.getElementById("scroll-title").classList.contains("on"));
    // 「顶栏小字」照样管用
    await pickSetting(page, '#look-header-meta [data-header-meta="book"]');
    assert.equal(await visible(page, "#meta-status"), false);
    assert.equal(await visible(page, "#meta-book"), true);
    await pickSetting(page, '#look-header-meta [data-header-meta="off"]');
    assert.equal(await visible(page, "#header-meta"), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.9: the outline lists this page's headings, marks the current one and scrolls to the one tapped; a source page uses its own text", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.evaluate((c) => { window.__mobileTest.disk[0].notes[0].content = c; }, OUTLINE_PAGE);
    await page.click("#refresh");
    await page.waitForFunction(() => document.querySelectorAll("#editor h2").length === 3);
    await page.click("#mode-icon");
    const items = () => page.$$eval(".outline-item", (bs) => bs.map((b) => b.style.getPropertyValue("--d") + (b.classList.contains("on") ? "*" : " ") + b.textContent));
    await page.click("#open-outline");
    assert.equal(await page.locator("#open-outline").getAttribute("aria-expanded"), "true");
    assert.deepEqual(await items(), ["0 标题", "1 第二部分 加粗 和 代码 还有 链接", "2 小节", "1 第三部分", "1 最后"]);
    // 点一下:收起大纲,那个标题正好在浮着的标题栏下面
    await page.locator(".outline-item", { hasText: "第三部分" }).click();
    assert.equal(await page.locator("#outline-sheet").isHidden(), true);
    await page.waitForFunction(() => document.getElementById("scroll-title").classList.contains("on"));
    const target = await page.locator("#editor h2", { hasText: "第三部分" }).boundingBox();
    const cover = await page.locator("#scroll-title-text").boundingBox();
    assert.ok(target.y >= cover.y + cover.height && target.y <= cover.y + cover.height + 16, `just below the title bar: ${target.y} / ${cover.y + cover.height}`);
    await page.click("#open-outline");
    assert.deepEqual((await items()).filter((t) => t.includes("*")), ["1*第三部分"], "the current section lights up");
    // Esc、返回键关掉它
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#outline-sheet").isHidden(), true);
    await page.click("#open-outline");
    await page.evaluate(() => window.__mobileTest.back());
    assert.equal(await page.locator("#outline-sheet").isHidden(), true);
    assert.equal(await page.evaluate(() => window.__mobileTest.backListeners()), 0);
    // 源码模式的页面(里面有 HTML):标题从它自己的源码里找,不是上一页的;代码块里的 # 不算;点了滚到那一行
    const lines = ["# 源码标题", "", "<div>html</div>", "", "```", "# 不是标题", "```", "", ...Array.from({ length: 80 }, (_, i) => `第 ${i} 行`), "", "## 源码第二节 ##", "", ...Array.from({ length: 40 }, (_, i) => `后面第 ${i} 行`)];
    await page.evaluate((c) => window.__mobileTest.disk[0].notes.push({ name: "源码", content: c, unreadable: false }), lines.join("\n"));
    await page.click("#refresh");
    await openPage(page, "源码");
    assert.equal(await page.locator("#source").isVisible(), true);
    assert.equal(await page.locator("#doc-hero-title").textContent(), "源码");
    const [source, hero] = [await page.locator("#source").boundingBox(), await page.locator("#doc-hero").boundingBox()];
    assert.ok(source.y - (hero.y + hero.height) < 20, "the source starts right below the big title");
    await page.click("#open-outline");
    assert.deepEqual(await items(), ["0 源码标题", "1 源码第二节"]);
    await page.locator(".outline-item", { hasText: "源码第二节" }).click();
    // 那一行滚到源码框最上面(源码框自己滚动,不浮出会挡住它的标题栏)
    assert.equal(await visible(page, "#scroll-title-text"), false);
    const at = await page.evaluate((index) => {
      const s = document.getElementById("source");
      const style = getComputedStyle(s);
      const line = parseFloat(style.lineHeight);
      const top = s.getBoundingClientRect().top + parseFloat(style.paddingTop);
      return { y: top + index * line - s.scrollTop, line, top, page: document.getElementById("page").getBoundingClientRect().top };
    }, lines.indexOf("## 源码第二节 ##"));
    assert.ok(Math.abs(at.y - at.top) < 1, `the heading line is at the top of the source: ${at.y} / ${at.top}`);
    assert.ok(at.top - at.page < 40, "the source box is scrolled up to the top of the text area");
    // 没有标题的页面
    await openPage(page, "二");
    await page.click("#open-outline");
    assert.deepEqual(await page.locator("#outline-list").textContent(), "这一页没有标题");
    await page.click("#close-outline");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.9: the bottom bar follows 新建页面按钮 and 同步按钮位置, its 编辑 button follows the page, and it has no shadow or fixed colours", async () => {
  const { context, page, errors } = await open({ look: { ...CLEAN, ui: "classic" } });
  try {
    const kids = () => page.locator("#read-capsule > *:not([hidden])").evaluateAll((n) => n.map((e) => e.id));
    const editLabel = () => page.locator("#island-edit span").textContent();
    assert.equal(await visible(page, "#read-capsule"), false, "editing shows only the toolbar");
    await page.click("#mode-icon");
    assert.deepEqual(await kids(), ["island-drawer", "new-page", "sync-box", "island-edit"]);
    assert.equal(await editLabel(), "编辑");
    // 跟着界面风格和强调色(经典风格是绿色的浅底),没有阴影
    const css = await page.evaluate(() => {
      const probe = document.createElement("i");
      document.body.append(probe);
      const of = (v) => { probe.style.color = v; return getComputedStyle(probe).color; };
      const edit = getComputedStyle(document.getElementById("island-edit"));
      const bar = getComputedStyle(document.getElementById("read-capsule"));
      const out = { edit: [edit.backgroundColor, edit.color, edit.boxShadow], want: [of("var(--soft-accent)"), of("var(--accent)"), "none"],
        bar: [bar.backgroundColor, bar.boxShadow, bar.backdropFilter], wantBar: [of("var(--surface)"), "none", "none"] };
      probe.remove();
      return out;
    });
    assert.deepEqual(css.edit, css.want);
    assert.deepEqual(css.bar, css.wantBar);
    // 正文的边距照旧(没有写死;不超过 360 宽时左右 15px);滚到底,最后一行在底栏上面
    const padding = () => page.locator("#page").evaluate((e) => getComputedStyle(e).padding);
    assert.equal(await padding(), "8px 20px 30px");
    await page.setViewportSize({ width: 360, height: 740 });
    assert.equal(await padding(), "8px 15px 30px");
    await page.setViewportSize({ width: 390, height: 740 });
    await page.evaluate(() => { window.__mobileTest.disk[0].notes[0].content = "开头\n\n" + "很长的一段。".repeat(400) + "\n\n最后一行"; });
    await page.click("#refresh");
    await page.waitForFunction(() => [...document.querySelectorAll("#editor p")].at(-1)?.textContent === "最后一行");
    await page.evaluate(() => { const p = document.getElementById("page"); p.scrollTop = p.scrollHeight; });
    const last = await page.locator("#editor p", { hasText: "最后一行" }).boundingBox();
    assert.ok(last.y + last.height <= (await page.locator("#read-capsule").boundingBox()).y, "the last line clears the bar");
    // 「笔记」打开抽屉;「编辑」进编辑,底栏收起换成工具栏
    await page.click("#island-drawer");
    assert.equal(await page.locator("#mobile-drawer").isVisible(), true);
    await page.click("#drawer-backdrop", { position: { x: 370, y: 300 } });
    await page.click("#island-edit");
    assert.equal(await page.locator("#mode-icon").getAttribute("aria-pressed"), "false");
    assert.equal(await visible(page, "#read-capsule"), false);
    assert.equal(await visible(page, "#mobile-dock"), true);
    await page.click("#mode-icon");
    // 设置:同步按钮放顶栏、新建页面按钮悬浮或不显示,底栏跟着变
    await pickSetting(page, '#look-sync-place [data-sync-place="top"]');
    assert.deepEqual(await kids(), ["island-drawer", "new-page", "island-edit"]);
    await pickSetting(page, '#look-new-page [data-new-page="fab"]');
    assert.deepEqual(await kids(), ["island-drawer", "island-edit"]);
    const fab = await page.locator("#new-page").boundingBox();
    assert.ok(fab.y + fab.height <= (await page.locator("#read-capsule").boundingBox()).y, "the round button steps above the bar");
    await pickSetting(page, '#look-new-page [data-new-page="off"]');
    assert.equal(await visible(page, "#new-page"), false);
    assert.deepEqual(await kids(), ["island-drawer", "island-edit"]);
    await pickSetting(page, '#look-sync-place [data-sync-place="bottom"]');
    assert.deepEqual(await kids(), ["island-drawer", "sync-box", "island-edit"]);
    // 空笔记本:「编辑」灰掉、点了没反应,「笔记」照样能用
    await page.evaluate(() => window.__mobileTest.disk.push({ name: "空的", notes: [] }));
    await page.click("#refresh");
    await page.click("#open-drawer");
    await page.locator("#notes-list .tree-book").filter({ hasText: "空的" }).click();
    await page.waitForFunction(() => document.getElementById("meta-book").textContent === "空的");
    await page.click("#drawer-backdrop", { position: { x: 370, y: 300 } });
    assert.equal(await page.locator("#island-edit").isDisabled(), true);
    assert.equal(await visible(page, "#read-capsule"), true);
    // 源码模式的页面编辑时没有工具栏,底栏还在,按钮是「阅读」
    await page.evaluate(() => window.__mobileTest.disk[0].notes.push({ name: "源码", content: "<div>html</div>", unreadable: false }));
    await page.click("#refresh");
    await page.click("#open-drawer");
    await page.locator("#notes-list .tree-book").filter({ hasText: "默认笔记本" }).click();
    await page.locator('#notes-list button[data-page="源码"]').click();
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "源码");
    assert.equal(await page.locator("#island-edit").isDisabled(), false);
    await page.click("#island-edit");
    assert.equal(await visible(page, "#mobile-dock"), false);
    assert.equal(await editLabel(), "阅读");
    assert.equal(await page.locator("#island-edit").getAttribute("data-next"), "read");
    await page.click("#island-edit");
    assert.equal(await editLabel(), "编辑");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.9: 二级标题 keep bold, code and links in the line of text, with a colour bar in front", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.evaluate(() => { window.__mobileTest.disk[0].notes[0].content = "## 这是一个很长很长的二级标题，里面有 **加粗** `代码` [一个链接](https://example.com) ，后面还有很多很多文字要换行"; });
    await page.click("#refresh");
    await page.waitForFunction(() => document.querySelector("#editor h2 a"));
    const h2 = page.locator("#editor h2");
    assert.equal(await h2.evaluate((e) => getComputedStyle(e).display), "block");
    // 每一段都还是一行一行的字(变成 flex 时链接会被挤成竖着的一列)
    const pieces = await h2.evaluate((e) => [...e.querySelectorAll("strong, code, a")].map((x) => {
      const line = parseFloat(getComputedStyle(e).lineHeight);
      return [...x.getClientRects()].every((r) => r.height < line * 1.2);
    }));
    assert.deepEqual(pieces, [true, true, true]);
    const bar = () => h2.evaluate((e) => getComputedStyle(e, "::before").content);
    assert.equal(await bar(), '""', "the colour bar is there");
    assert.equal(await h2.evaluate((e) => getComputedStyle(e, "::before").position), "absolute");
    await pickSetting(page, '#look-layout [data-layout-choice="classic"]');
    assert.equal(await bar(), "none", "the classic layout keeps the 0.5.2 headings");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.9: the drawer follows Gemini's design and keeps every function: logo, 排序 and ＋ 笔记本 with words, bold notebooks with a count badge, one foot row that fits", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.evaluate(() => { window.__mobileTest.webdavLast = new Date(Date.now() - 2 * 60_000).toLocaleString("sv-SE"); });
    await turnOnSync(page);
    await page.waitForFunction(() => document.getElementById("refresh").dataset.sync === "synced");
    await page.click("#open-drawer");
    // 顶上:应用标志、「我的笔记」、🔍;目录树顶上的「⇅ 排序」「＋ 笔记本」带字
    assert.equal(await visible(page, ".drawer-logo"), true);
    assert.equal(await page.locator(".drawer-top h2").textContent(), "我的笔记");
    assert.deepEqual(await page.locator(".tree-heading button").allTextContents(), ["排序", "笔记本"]);
    // 笔记本那一行加粗,页数是带底色的小标
    const book = await page.locator("#notes-list .tree-book").first().evaluate((b) => {
      const count = getComputedStyle(b.querySelector(".tree-count"));
      return { bold: Number(getComputedStyle(b).fontWeight) >= 600, badge: count.backgroundColor !== "rgba(0, 0, 0, 0)" && parseFloat(count.borderRadius) >= 9 };
    });
    assert.deepEqual(book, { bold: true, badge: true });
    // 底部一行:同步小条、明暗、设置。390、360、320 宽都放得下;「· 2 分钟前」放不下时整段换到下一行,不截断
    for (const width of [390, 360, 320]) {
      await page.setViewportSize({ width, height: 740 });
      const foot = await page.evaluate(() => {
        const box = (s) => document.querySelector(s).getBoundingClientRect();
        const [sync, theme, settings] = ["#sync-foot", "#drawer-theme-btn", "#drawer-open-settings"].map(box);
        const mid = (r) => r.top + r.height / 2;
        const text = document.getElementById("drawer-sync-text");
        return {
          oneRow: Math.abs(mid(sync) - mid(theme)) < 2 && Math.abs(mid(theme) - mid(settings)) < 2 && sync.right <= theme.left && theme.right <= settings.left,
          overflow: document.querySelector(".drawer-foot").scrollWidth > document.querySelector(".drawer-foot").clientWidth,
          pieces: [...text.children].map((s) => s.getClientRects().length),
          lines: Math.round(text.getBoundingClientRect().height / parseFloat(getComputedStyle(text).lineHeight)),
        };
      });
      assert.deepEqual([foot.oneRow, foot.overflow, foot.pieces], [true, false, [1, 1]], String(width));
      if (width === 390) assert.equal(foot.lines, 1, "the sync state is one line at 390");
    }
    await page.setViewportSize({ width: 390, height: 740 });
    assert.equal(await page.locator("#drawer-sync-text").textContent(), "已同步 · 2 分钟前");
    // 同步开着时小条右边是立即同步;点小条打开同步设置
    const syncs = await page.evaluate(() => window.__mobileTest.syncCalls || 0);
    await page.click("#sync-foot #mobile-sync-now");
    await page.waitForFunction((n) => (window.__mobileTest.syncCalls || 0) > n, syncs);
    await page.click("#drawer-sync-open");
    assert.equal(await page.locator("#mobile-webdav-settings").isVisible(), true);
    await page.click("#close-sync-settings");
    // 明暗:图标是现在选的;点了在按钮上方弹出三个选项
    await page.click("#open-drawer");
    const theme = page.locator("#drawer-theme-btn");
    assert.equal(await theme.getAttribute("aria-label"), "明暗:跟随系统");
    await theme.click();
    assert.deepEqual(await page.locator("#ctx button").allTextContents(), ["✓ 跟随系统", "浅色", "深色"]);
    const [menu, button] = [await page.locator("#ctx").boundingBox(), await theme.boundingBox()];
    assert.ok(menu.y + menu.height <= button.y, "the menu opens above the button");
    assert.equal(Math.round(menu.x + menu.width), Math.round(button.x + button.width), "its right edge lines up with the button, inside the drawer");
    // 点菜单外面就关上(长按页面的菜单也一样)
    await page.mouse.click(150, 500);
    assert.equal(await page.locator("#ctx").isVisible(), false);
    await page.locator("#notes-list .tree-page").first().dispatchEvent("contextmenu", { clientX: 100, clientY: 150 });
    assert.equal(await page.locator("#ctx").isVisible(), true);
    await page.mouse.click(150, 500);
    assert.equal(await page.locator("#ctx").isVisible(), false);
    assert.equal(await page.locator("#mobile-drawer").isVisible(), true);
    await theme.click();
    await page.click('#ctx [data-act="dark"]');
    assert.equal(await rootAttr(page, "data-theme"), "dark");
    assert.equal(await theme.getAttribute("aria-label"), "明暗:深色");
    assert.equal(await theme.locator(".ic-dark").isVisible(), true);
    assert.equal((await lookSaved(page)).theme, "dark");
    await theme.click();
    await page.click('#ctx [data-act="system"]');
    assert.equal((await lookSaved(page)).theme, "system");
    assert.equal(await theme.locator(".ic-system").isVisible(), true);
    await page.click("#drawer-open-settings");
    assert.equal(await page.locator("#mobile-settings").isVisible(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.9: a look saved with the dropped 0.5.8 arrangements (the first 0.5.9 test build) opens in the new look", async () => {
  const { context, page, errors } = await open({ look: { ...CLEAN, title_place: "header", outline_button: "off", read_bar: "capsule", h2_bar: false, drawer_foot: "rows", settings_tabs: false } });
  try {
    await page.evaluate(() => { window.__mobileTest.disk[0].notes[0].content = "## 小节\n\n正文"; });
    await page.click("#refresh");
    await page.waitForFunction(() => document.querySelector("#editor h2"));
    assert.equal(await visible(page, "#doc-hero-title"), true);
    assert.equal(await visible(page, "#page-title"), false);
    assert.equal(await visible(page, "#open-outline"), true);
    assert.equal(await page.locator("#editor h2").evaluate((e) => getComputedStyle(e, "::before").content), '""');
    await page.click("#mode-icon");
    assert.deepEqual(await page.locator("#read-capsule > *:not([hidden])").evaluateAll((n) => n.map((e) => e.id)), ["island-drawer", "new-page", "sync-box", "island-edit"]);
    await page.click("#island-drawer");
    assert.equal(await visible(page, "#drawer-theme-btn"), true);
    await page.click("#drawer-open-settings");
    assert.equal(await visible(page, "#settings-tabs"), true);
    // 下次存外观时不再带着这几项
    await page.click('#look-header-meta [data-header-meta="book"]');
    const saved = await lookSaved(page);
    assert.deepEqual(["title_place", "outline_button", "read_bar", "h2_bar", "drawer_foot", "settings_tabs"].filter((k) => k in saved), []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.9: the settings tabs stay on top with nothing showing above them, follow the scroll and jump to their group", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.click("#open-more");
    await page.click("#more-look");
    const sheet = page.locator("#mobile-settings");
    const selected = () => page.locator('#settings-tabs [aria-selected="true"]').textContent();
    assert.equal(await selected(), "外观");
    // 滚下去:标签贴在面板最上沿,上面没有设置的字露出来
    await sheet.evaluate((e) => { e.scrollTop = 900; });
    await page.waitForFunction(() => document.querySelector('#settings-tabs [aria-selected="true"]').textContent !== "外观");
    const tabs = await page.locator("#settings-tabs").boundingBox();
    const top = await sheet.boundingBox();
    assert.ok(Math.abs(tabs.y - top.y) <= 1, `stuck to the top: ${tabs.y} / ${top.y}`);
    for (const y of [top.y + 1, top.y + 4, top.y + 8]) {
      assert.equal(await page.evaluate(([x, y]) => document.elementFromPoint(x, y)?.closest("#settings-tabs") != null, [top.x + 120, y]), true, "nothing above the tabs at " + y);
    }
    // 点标签:那一组从标签下面开始,标签亮起来(「编辑与链接」是编辑那几项,不是跳到链接)
    for (const [tab, heading] of [["编辑与链接", "编辑"], ["分享", "分享到 Minipad"], ["布局", "界面布局"], ["外观", "界面风格"]]) {
      await page.locator("#settings-tabs button", { hasText: tab }).click();
      await page.waitForFunction(([tab, heading]) => {
        const h = [...document.querySelectorAll("#mobile-settings h3")].find((x) => x.textContent === heading);
        const bar = document.getElementById("settings-tabs").getBoundingClientRect();
        const at = h.getBoundingClientRect().top - bar.bottom;
        return at >= 0 && at <= 12 && document.querySelector('#settings-tabs [aria-selected="true"]').textContent === tab;
      }, [tab, heading]);
    }
    // 自己滚到链接那几项:亮的是「编辑与链接」
    await sheet.evaluate((e) => {
      const h = [...e.querySelectorAll("h3")].find((x) => x.textContent === "链接");
      e.scrollTop += h.getBoundingClientRect().top - e.getBoundingClientRect().top - 80;
    });
    await page.waitForFunction(() => document.querySelector('#settings-tabs [aria-selected="true"]').textContent === "编辑与链接");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("long pages on the phone only lay out what is on screen, and the appearance setting turns it off", async () => {
  const { context, page, errors } = await open();
  try {
    const mode = () => page.evaluate(() => document.querySelector("#editor").dataset.longPage ?? null);
    await page.evaluate(() => {
      window.__mobileTest.disk[0].notes[1].content = Array.from({ length: 300 }, (_, i) => `## 第 ${i} 节\n\n` + "今天整理了项目的进度和下一步计划。".repeat(5)).join("\n\n");
    });
    await page.click("#open-drawer");
    await page.locator("#notes-list button", { hasText: /^二$/ }).click();
    await page.waitForFunction(() => document.querySelector("#editor").dataset.longPage === "lazy");
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator("#look-long-page").isChecked(), true, "on by default");
    await page.locator("#look-long-page").uncheck();
    await page.click("#close-settings");
    assert.equal(await mode(), null);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).long_page_lazy), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

// ---- 分享到 Minipad(0.5.5) ----
const STAMP = String.raw`\d{1,2}:\d\d \d{4}/\d{1,2}/\d{1,2}`;
const note = (page, name, book = "") => page.evaluate(([b, n]) => window.__mobileTest.disk.find((x) => x.name === b)?.notes.find((x) => x.name === n)?.content ?? null, [book, name]);
const shareDone = (page, count) => page.waitForFunction((n) => window.__share.done.length >= n, count);
const shareAgain = (page, shared) => page.evaluate((s) => { window.__share.queue.push(JSON.stringify(s)); window.__minipadShared(); }, shared);

test("share: a link shared while closed and text shared while open both go to 收集箱, then back to the other app", async () => {
  const { context, page, errors } = await open({ share: { text: "https://example.com/a", title: "Example" } });
  try {
    await shareDone(page, 1);
    assert.match(await note(page, "收集箱"), new RegExp(`^${STAMP} \\[Example\\]\\(https://example\\.com/a\\)\n$`));
    assert.deepEqual(await page.evaluate(() => window.__share.done), [{ message: "已记到「收集箱」", back: true }]);
    // 总开关开着:告诉安卓那边分享入口开着
    assert.deepEqual(await page.evaluate(() => window.__share.enabled), [true]);
    // 屏幕上还是原来那一页
    assert.equal(await page.locator("#editor .ProseMirror h1").textContent(), "标题");
    await shareAgain(page, { text: "第二条\n还有一行" });
    await shareDone(page, 2);
    assert.match(await note(page, "收集箱"), new RegExp(`^${STAMP} \\[Example\\]\\(https://example\\.com/a\\)\n\n${STAMP} 第二条\n还有一行\n$`));
    // 两次都是照着读到的内容写的,没有冲突副本
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes.some((n) => /冲突/.test(n.name))), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("quick note: the tile or shortcut opens a box, the line goes to 收集箱 even with sharing off, then back to the other app", async () => {
  // 外观设置里分享的三个开关都关着:快速记录照样能记
  const look = { ui: "classic", share_enabled: false, share_images: false, share_files: false };
  const { context, page, errors } = await open({ look, share: { quick: true } });
  try {
    await answerDialog(page, "买牛奶");
    await shareDone(page, 1);
    assert.match(await note(page, "收集箱"), new RegExp(`^${STAMP} 买牛奶\n$`));
    assert.deepEqual(await page.evaluate(() => window.__share.done), [{ message: "已记到「收集箱」", back: true }]);
    // 打开着的时候又点了一次,这次取消:什么都不记,不弹提示,照设置回到原来的 App
    await shareAgain(page, { quick: true });
    await page.locator("#dialog").waitFor({ state: "visible" });
    await page.click("#dialog-cancel");
    await page.locator("#dialog").waitFor({ state: "hidden" });
    await shareDone(page, 2);
    assert.deepEqual(await page.evaluate(() => window.__share.done[1]), { message: "", back: true });
    assert.match(await note(page, "收集箱"), new RegExp(`^${STAMP} 买牛奶\n$`));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("share: into the open page with unsaved typing, at the start under the heading as a to-do, then shown in Minipad", async () => {
  const look = { ui: "classic", share_page: "一", share_where: "start", share_format: "task", share_after: "open" };
  const { context, page, errors } = await open({ look, share: null });
  try {
    await page.locator("#editor .ProseMirror p").click();
    await page.keyboard.press("End");
    await page.keyboard.type("加一句");
    await shareAgain(page, { text: "记一下" });
    await page.waitForFunction(() => /记一下/.test(document.querySelector("#editor .ProseMirror").textContent));
    assert.match(await note(page, "一"), new RegExp(`^# 标题\n\n- \\[ \\] ${STAMP} 记一下\n\n第一段加一句\n$`));
    // 留在 Minipad:用页面里的提示,不叫安卓那边回去
    assert.deepEqual(await page.evaluate(() => window.__share.done), []);
    assert.equal(await page.locator("#editor .ProseMirror li[data-item-type=task], #editor .ProseMirror li[data-checked]").count(), 1);
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes.some((n) => /冲突/.test(n.name))), false);
    // 接着打字照常保存
    await page.locator("#editor .ProseMirror p").last().click();
    await page.keyboard.press("End");
    await page.keyboard.type("!");
    await page.waitForFunction(() => /第一段加一句!/.test(window.__mobileTest.disk[0].notes[0].content));
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("share: a new page each time as list items, the text as it was; empty shares write nothing", async () => {
  const look = { ui: "classic", share_target: "new", share_format: "list", share_stamp: false, share_source: false };
  const { context, page, errors } = await open({ look, share: { text: "原样 https://x.y", title: "不要的标题" } });
  try {
    await shareDone(page, 1);
    const names = () => page.evaluate(() => window.__mobileTest.disk[0].notes.map((n) => n.name));
    const made = (await names()).filter((n) => /^分享 /.test(n));
    assert.equal(made.length, 1);
    assert.match(made[0], /^分享 \d{4}-\d\d-\d\d \d\d\.\d\d$/);
    assert.equal(await note(page, made[0]), "- 原样 https://x.y\n");
    assert.deepEqual(await page.evaluate(() => window.__share.done[0]), { message: `已记到「${made[0]}」`, back: true });
    await shareAgain(page, { text: "  \n ", title: "" });
    await shareDone(page, 2);
    assert.deepEqual(await page.evaluate(() => window.__share.done[1]), { message: "分享的内容是空的,没有记下来", back: false });
    assert.equal((await names()).filter((n) => /^分享 /.test(n)).length, 1);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("share: the 分享到 Minipad settings are saved, greyed out when unused, and the switch turns the share target off", async () => {
  const { context, page, errors } = await open({ share: null });
  try {
    await page.evaluate(() => window.__mobileTest.disk.push({ name: "工作", notes: [{ name: "待办", content: "", unreadable: false }] }));
    await page.click("#refresh");
    await page.click("#open-drawer");
    await page.click("#open-settings");
    const pressed = (box) => page.locator(`#${box} [aria-pressed=true]`).textContent();
    assert.equal(await page.locator("#look-share").isChecked(), true);
    assert.equal(await pressed("look-share-target"), "追加到一个页面");
    assert.equal(await page.locator("#look-share-book").inputValue(), "");
    assert.deepEqual(await page.locator("#look-share-book option").allTextContents(), ["默认笔记本", "工作"]);
    assert.equal(await page.locator("#look-share-page").inputValue(), "收集箱");
    assert.equal(await pressed("look-share-where"), "末尾");
    assert.equal(await pressed("look-share-format"), "段落");
    assert.equal(await page.locator("#look-share-stamp").isChecked(), true);
    assert.equal(await page.locator("#look-share-source").isChecked(), true);
    assert.equal(await pressed("look-share-after"), "提示一下,回到原来的 App");
    // 换一个笔记本:页面的候选跟着换
    await page.selectOption("#look-share-book", "工作");
    assert.deepEqual(await page.locator("#look-share-pages option").evaluateAll((o) => o.map((x) => x.value)), ["待办"]);
    await page.fill("#look-share-page", "待办");
    await page.locator("#look-share-page").dispatchEvent("change");
    await page.click("#look-share-format [data-share-format=task]");
    await page.click("#look-share-after [data-share-after=open]");
    await page.locator("#look-share-stamp").uncheck();
    // 每次新建一页:页面和加在哪里用不上
    await page.click("#look-share-target [data-share-target=new]");
    assert.equal(await page.locator("#look-share-page").isDisabled(), true);
    assert.equal(await page.locator(".share-page-only.off").count(), 2);
    assert.equal(await page.locator("#look-share-format button").first().isDisabled(), false);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")));
    assert.deepEqual(
      [saved.share_book, saved.share_page, saved.share_format, saved.share_after, saved.share_stamp, saved.share_target],
      ["工作", "待办", "task", "open", false, "new"]);
    // 关掉「接收文字」:安卓那边停用文字的分享入口;图片和文件还收,下面的设置照样能改;送来的文字不写
    await page.locator("#look-share").uncheck();
    assert.equal(await page.evaluate(() => window.__share.enabled.at(-1)), false);
    assert.equal(await page.locator("#look-share-format button").first().isDisabled(), false);
    // 设的是留在 Minipad:提示在页面里
    await shareAgain(page, { text: "关着" });
    await page.waitForFunction(() => /接收文字已关闭/.test(document.querySelector("#toast").textContent));
    // 三个都关:下面都灰掉;关着时送来的分享不写
    await page.locator("#look-share-images").uncheck();
    await page.locator("#look-share-files").uncheck();
    assert.equal(await page.locator(".share-option:not(.off)").count(), 0);
    assert.deepEqual(await page.evaluate(() => [window.__share.options.at(-1).images, window.__share.options.at(-1).files]), [false, false]);
    await shareAgain(page, { text: "关着" });
    await page.waitForFunction(() => /分享到 Minipad 已关闭/.test(document.querySelector("#toast").textContent));
    assert.deepEqual(await page.evaluate(() => window.__share.done), []);
    assert.equal(await page.evaluate(() => JSON.stringify(window.__mobileTest.disk).includes("关着")), false);
    // 重新打开还是这些设置
    await page.reload();
    await page.locator("#editor .ProseMirror h1").waitFor();
    assert.equal(await page.evaluate(() => window.__share.enabled.at(-1)), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

// ---- 分享图片和文件(0.5.6) ----
const photo = { path: "/data/user/0/io.github.alstarknight.minipadnext/cache/share/share-1.tmp", name: "IMG_0001.jpg", mime: "image/jpeg", size: 2048 };
const pdf = { path: "/data/user/0/io.github.alstarknight.minipadnext/cache/share/share-2.tmp", name: "季度报告.pdf", mime: "application/pdf", size: 1258291 };

test("share files: a photo and a pdf shared with text go below the text, one per line; the ones not saved are named", async () => {
  const shared = { text: "看看这个", title: "", files: [photo, pdf], skipped: [{ name: "录像.mp4", reason: "超过 50 MB" }] };
  const { context, page, errors } = await open({ share: shared });
  try {
    await shareDone(page, 1);
    assert.match(await note(page, "收集箱"),
      new RegExp(`^${STAMP} 看看这个\n!\\[\\]\\(assets/img-20261101-130501\\.jpg\\)\n\\[📎 季度报告\\.pdf（1\\.2 MB）\\]\\(assets/季度报告\\.pdf\\)\n$`));
    assert.deepEqual(await page.evaluate(() => window.__share.done),
      [{ message: "已记到「收集箱」;「录像.mp4」没存(超过 50 MB)", back: true }]);
    // 文件交给 Rust 放进默认笔记本的 assets,上限照着设置
    assert.deepEqual(await page.evaluate(() => window.__mobileTest.placed), [{ book: "", files: [photo, pdf], maxMb: 50 }]);
    // 默认设置也告诉了安卓那边
    assert.deepEqual(await page.evaluate(() => window.__share.options[0]),
      { text: true, images: true, files: true, max_mb: 50, max_count: 20, heic: true, compress: false });
    // 同一个文件再分享一次:不盖掉原来的,叫 季度报告-2.pdf
    await shareAgain(page, { files: [pdf] });
    await shareDone(page, 2);
    assert.match(await note(page, "收集箱"), new RegExp(`\n\n${STAMP} \\[📎 季度报告\\.pdf（1\\.2 MB）\\]\\(assets/季度报告-2\\.pdf\\)\n$`));
    // 打开这一页:图片照常显示
    await chooseNote(page, "收集箱");
    await page.waitForFunction(() => document.querySelector("#editor img:not(.ProseMirror-separator)")?.naturalWidth === 1);
    assert.equal(await page.locator("#editor a", { hasText: "季度报告.pdf（1.2 MB）" }).count(), 2);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("share files: above the text as a to-do, only the file name without 📎; text off keeps only the files; failures clean up", async () => {
  const look = { ui: "classic", share_media_place: "above", share_format: "task", share_file_label: "name", share_file_clip: false, share_stamp: false };
  const { context, page, errors } = await open({ look, share: null });
  try {
    await shareAgain(page, { text: "说明", files: [pdf, photo] });
    await shareDone(page, 1);
    assert.equal(await note(page, "收集箱"), "- [ ] [季度报告.pdf](assets/季度报告.pdf)\n  ![](assets/img-20261101-130501.jpg)\n  说明\n");
    // 关掉「接收文字」:一起分享来的文字不记,文件照样存
    await page.click("#open-drawer");
    await page.click("#open-settings");
    await page.locator("#look-share").uncheck();
    await page.click("#look-share-format [data-share-format=paragraph]");
    await page.click("#close-settings");
    await shareAgain(page, { text: "不要这句", files: [{ ...photo, name: "IMG_0002.png", mime: "image/png" }] });
    await shareDone(page, 2);
    const inbox = await note(page, "收集箱");
    assert.ok(inbox.endsWith("\n\n![](assets/img-20261101-130501.png)\n"), inbox);
    assert.equal(inbox.includes("不要这句"), false);
    // Rust 没放成的说原因;一个也没放成时什么也不写
    await shareAgain(page, { files: [{ ...pdf, fail: "是空的" }] });
    await shareDone(page, 3);
    assert.deepEqual(await page.evaluate(() => window.__share.done[2]), { message: "没有记下来:「季度报告.pdf」没存(是空的)", back: false });
    // 页面没写成:刚放进 assets 的文件删掉
    await page.evaluate(() => { window.__mobileTest.failSaves = 1; });
    await shareAgain(page, { files: [pdf] });
    await shareDone(page, 4);
    assert.match((await page.evaluate(() => window.__share.done[3])).message, /^没能记下分享的内容:/);
    assert.deepEqual(await page.evaluate(() => window.__mobileTest.removed), [{ book: "", paths: ["assets/季度报告-2.pdf"] }]);
    assert.equal(await note(page, "收集箱"), inbox);
    // 三个都关着时,复制来的文件叫安卓那边删掉
    await page.click("#open-drawer");
    await page.click("#open-settings");
    await page.locator("#look-share-images").uncheck();
    await page.locator("#look-share-files").uncheck();
    await page.click("#close-settings");
    await shareAgain(page, { files: [pdf] });
    await shareDone(page, 5);
    assert.deepEqual(await page.evaluate(() => window.__share.done[4]), { message: "分享到 Minipad 已关闭,可以在 外观 → 分享到 Minipad 里打开", back: false });
    assert.deepEqual(await page.evaluate(() => window.__share.discarded), [pdf]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("share files: the image and file settings are saved, sent to Android and greyed out when their switch is off", async () => {
  const { context, page, errors } = await open({ share: null });
  try {
    await page.click("#open-drawer");
    await page.click("#open-settings");
    const pressed = (box) => page.locator(`#${box} [aria-pressed=true]`).textContent();
    assert.equal(await page.locator("#look-share-images").isChecked(), true);
    assert.equal(await page.locator("#look-share-files").isChecked(), true);
    assert.equal(await pressed("look-share-quality"), "保留原图");
    assert.equal(await page.locator("#look-share-heic").isChecked(), true);
    assert.equal(await pressed("look-share-max"), "50 MB");
    assert.equal(await pressed("look-share-count"), "20 个");
    assert.equal(await pressed("look-share-file-label"), "文件名和大小");
    assert.equal(await page.locator("#look-share-clip").isChecked(), true);
    assert.equal(await pressed("look-share-media-place"), "下面");
    await page.click("#look-share-quality [data-share-quality=compress]");
    await page.locator("#look-share-heic").uncheck();
    await page.click("#look-share-max [data-share-max='200']");
    await page.click("#look-share-count [data-share-count='5']");
    await page.click("#look-share-file-label [data-share-file-label=name]");
    await page.locator("#look-share-clip").uncheck();
    await page.click("#look-share-media-place [data-share-media-place=above]");
    assert.deepEqual(await page.evaluate(() => window.__share.options.at(-1)),
      { text: true, images: true, files: true, max_mb: 200, max_count: 5, heic: false, compress: true });
    // 关掉「接收图片」:图片的两项灰掉;再关掉「接收文件」:文件链接和大小、个数、位置也灰掉,文字的还能改
    await page.locator("#look-share-images").uncheck();
    assert.equal(await page.locator("#look-share-heic").isDisabled(), true);
    assert.equal(await page.locator("#look-share-quality button").first().isDisabled(), true);
    assert.equal(await page.locator("#look-share-clip").isDisabled(), false);
    assert.equal(await page.locator("#look-share-max button").first().isDisabled(), false);
    await page.locator("#look-share-files").uncheck();
    assert.equal(await page.locator("#look-share-clip").isDisabled(), true);
    assert.equal(await page.locator("#look-share-max button").first().isDisabled(), true);
    assert.equal(await page.locator("#look-share-media-place button").first().isDisabled(), true);
    assert.equal(await page.locator("#look-share-format button").first().isDisabled(), false);
    assert.deepEqual(await page.evaluate(() => [window.__share.options.at(-1).images, window.__share.options.at(-1).files]), [false, false]);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")));
    assert.deepEqual(
      ["share_images", "share_files", "share_image_quality", "share_heic", "share_max_mb", "share_max_count", "share_file_label", "share_file_clip", "share_media_place"].map((k) => saved[k]),
      [false, false, "compress", false, 200, 5, "name", false, "above"]);
    // 重新打开:设置照旧,也照旧告诉安卓那边
    await page.reload();
    await page.locator("#editor .ProseMirror h1").waitFor();
    assert.deepEqual(await page.evaluate(() => window.__share.options.at(-1)),
      { text: true, images: false, files: false, max_mb: 200, max_count: 5, heic: false, compress: true });
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("share files: a phone that turned 分享到 Minipad off in 0.5.5 keeps images and files off too", async () => {
  const { context, page, errors } = await open({ look: { ui: "classic", share_enabled: false }, share: null });
  try {
    assert.deepEqual(await page.evaluate(() => window.__share.options.at(-1)),
      { text: false, images: false, files: false, max_mb: 50, max_count: 20, heic: true, compress: false });
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.deepEqual(await Promise.all(["#look-share", "#look-share-images", "#look-share-files"].map((id) => page.locator(id).isChecked())), [false, false, false]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("share files: tapping a file link opens it with an installed app, the same way as web links", async () => {
  const { context, page, errors } = await open({ share: null });
  try {
    await shareAgain(page, { files: [pdf] });
    await shareDone(page, 1);
    await chooseNote(page, "收集箱");
    const link = page.locator("#editor a", { hasText: "季度报告.pdf" });
    await link.waitFor();
    const opened = () => page.evaluate(() => window.__share.opened);
    // 编辑时点一下只放光标(和网页链接一样)
    await link.click();
    assert.deepEqual(await opened(), []);
    // 阅读时点一下就用手机里的应用打开
    await page.click("#mode");
    await link.click();
    assert.deepEqual(await opened(), ["/data/user/0/io.github.alstarknight.minipadnext/notes/assets/季度报告.pdf"]);
    // 没有能打开它的应用
    await page.evaluate(() => { window.__share.openResult = "none"; });
    await link.click();
    await page.waitForFunction(() => document.querySelector("#toast").textContent === "没有可以打开它的应用");
    // 文件已经不在了
    await page.evaluate(() => { window.__mobileTest.assets = {}; });
    await link.click();
    await page.waitForFunction(() => /找不到这个附件/.test(document.querySelector("#toast").textContent));
    assert.equal((await opened()).length, 2);
    // web links still go to the browser
    assert.deepEqual(await page.evaluate(() => window.__mobileTest.opened || []), []);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

// ---- 谁链接了这页、模板新建页面(0.5.6) ----
// 跳过去以后闪一下的那一层盖在哪一段上(那一段的文字)
const flashed = (page) => page.waitForFunction(() => {
  const mark = document.querySelector("#main .bl-flash")?.getBoundingClientRect();
  if (!mark) return null;
  const block = [...document.querySelectorAll("#editor .ProseMirror :is(p, li)")].find((b) => Math.abs(b.getBoundingClientRect().top - mark.top) < 2);
  return block?.textContent ?? null;
}).then((h) => h.jsonValue());
// 长按:手指按下(上一次长按的状态清掉),再是安卓 WebView 长按时发的 contextmenu
const longPressOn = async (locator) => {
  await locator.dispatchEvent("pointerdown", { button: 0, isPrimary: true });
  await locator.dispatchEvent("contextmenu");
};
test("page history on the phone is off by default; the switch in the look settings brings back the menu entry and is sent with every save and sync", async () => {
  const { context, page, errors } = await open();
  try {
    const type = async (text) => {
      await page.locator("#editor .ProseMirror").click();
      await page.keyboard.press("Control+End");
      const before = await page.evaluate(() => window.__mobileTest.writes.length);
      await page.keyboard.type(text);
      await page.waitForFunction((n) => window.__mobileTest.writes.length > n, before);
      return page.evaluate(() => window.__mobileTest.writes.at(-1).pageHistory);
    };
    assert.equal(await type("甲"), false);
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator("#look-page-history").isChecked(), false);
    await page.locator("#look-page-history").check();
    await page.click("#close-settings");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).page_history), true);
    if (await page.locator("#mobile-drawer").isHidden()) await page.click("#open-drawer");
    await longPressOn(page.locator('#notes-list button[data-page="二"]'));
    assert.deepEqual(await page.locator("#ctx button").allTextContents(), ["打开", "历史版本", "调整顺序", "删除页面"]);
    await page.keyboard.press("Escape");
    if (await page.locator("#mobile-drawer").isVisible()) await page.evaluate(() => window.__mobileTest.back());
    assert.equal(await type("乙"), true);
    // 同步时也带着:下载的版本盖掉这一页之前要不要先留一份
    await page.click("#open-drawer");
    await page.click("#open-sync-settings");
    await page.locator("#ms-enable").check();
    await page.fill("#ms-server", "https://dav.example.com/");
    await page.fill("#ms-user", "tester");
    await page.click("#ms-save-config");
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("minipad-mobile-webdav") || "{}").enabled);
    await page.click("#ms-run");
    await page.waitForFunction(() => window.__mobileTest.lastSync?.pageHistory === true);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("page history on the phone looks like the editor, not like Markdown source, with the changes marked on it", async () => {
  const { context, page, errors } = await open({ look: { page_history: true } });
  try {
    await page.evaluate(() => {
      window.__mobileTest.history = { "\n二": [{ stamp: "20261221-090500-01", saved: 1796990000, preview: "## 旧标题 **重点**", content: "## 旧标题\n\n第二页的**重点**\n\n- [x] 做完的\n\n```js\nconst a = 1;\n```\n\n![图](assets/a.png)\n\n[官网](https://example.com)\n" }] };
    });
    await page.click("#open-drawer");
    await longPressOn(page.locator('#notes-list button[data-page="二"]'));
    await page.click('#ctx [data-act="history"]');
    await page.waitForFunction(() => document.querySelector("#history-list .bl-line")?.textContent === "旧标题 第二页的重点 做完的 const a = 1; 官网");
    await page.click("#history-list .bl-line");
    const view = page.locator("#history-view .ProseMirror");
    assert.deepEqual(await view.locator(".pd-block-del").evaluateAll((els) => els.map((e) => e.tagName)), ["H2", "UL", "DIV", "P", "P"]);
    assert.equal(await view.locator("p").first().innerHTML(), '第二页<del class="pd-del">的</del><strong><del class="pd-del">重点</del></strong>');
    await page.click('#history-modes [data-mode="text"]');
    assert.equal(await view.locator("h2").textContent(), "旧标题");
    assert.equal(await view.locator("strong").textContent(), "重点");
    assert.equal(await view.locator('li[data-item-type="task"][data-checked="true"]').count(), 1);
    assert.equal(await view.locator(".codeblock .hljs-keyword").textContent(), "const");
    assert.match(await view.locator('img[alt="图"]').getAttribute("src"), /note\.localhost\/img\?book=&path=assets%2Fa\.png$/);
    assert.equal(await view.getAttribute("contenteditable"), "false");
    // 点链接不能把整个应用换成那个网页
    const url = page.url();
    await view.locator("a[href]").click();
    assert.equal(page.url(), url);
    // 不比屏幕宽
    assert.equal(await page.evaluate(() => { const v = document.querySelector("#history-view"); return v.scrollWidth <= v.clientWidth; }), true);
    await page.click("#close-history");
    assert.equal(await page.locator("#history-view .ProseMirror").count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("page history on the phone: the page menu lists saved versions, a tap shows what changed since (or the whole text), restoring asks first; back steps out", async () => {
  const { context, page, errors } = await open({ look: { ui: "classic", page_history: true } });
  try {
    const at = (h, m) => Math.floor(new Date(new Date().getFullYear(), 11, 21, h, m).getTime() / 1000);
    await page.evaluate(([a, b]) => {
      window.__mobileTest.history = { "\n二": [
        { stamp: "20261221-150000-02", saved: a, size: 9, preview: "第二页 改过", content: "第二页 改过" },
        { stamp: "20261221-090500-01", saved: b, size: 6, preview: "最早的样子", content: "最早的样子" },
      ] };
    }, [at(15, 0), at(9, 5)]);
    await page.click("#open-drawer");
    await longPressOn(page.locator('#notes-list button[data-page="二"]'));
    await page.click('#ctx [data-act="history"]');
    await page.locator("#mobile-history").waitFor({ state: "visible" });
    assert.match(await page.locator("#history-page").textContent(), /^「二」:/);
    const rows = () => page.$$eval("#history-list .bl-item, #history-list .bl-empty", (els) => els.map((e) => e.textContent));
    await page.waitForFunction(() => document.querySelectorAll("#history-list .pd-sum > *").length === 3);
    assert.deepEqual(await rows(), ["12月21日 15:00后来删了 2 字第二页 改过", "12月21日 09:05后来加了 3 字后来删了 5 字最早的样子"]);
    // 点一个版本:先看它和现在的内容差在哪,也能看全文;返回键、「返回列表」回到列表,不关掉
    await page.locator("#history-list .bl-line", { hasText: "最早" }).click();
    await page.locator("#history-look").waitFor({ state: "visible" });
    assert.equal(await page.locator("#history-when").textContent(), "12月21日 09:05 的版本:");
    assert.equal(await page.locator("#history-sum").textContent(), "后来加了 3 字后来删了 5 字");
    const shown = () => page.locator("#history-view .ProseMirror").innerHTML();
    assert.equal(await shown(), '<p class="pd-block pd-block-del">最早的样子</p><p class="pd-block pd-block-add">第二页</p>');
    await page.click('#history-modes [data-mode="text"]');
    assert.equal(await shown(), "<p>最早的样子</p>");
    assert.equal(await page.locator("#history-sum").isHidden(), true);
    assert.equal(await page.locator("#history-list").isHidden(), true);
    await page.evaluate(() => window.__mobileTest.back());
    assert.equal(await page.locator("#history-look").isHidden(), true);
    assert.equal(await page.locator("#history-list").isVisible(), true);
    await page.locator("#history-list .bl-page", { hasText: "15:00" }).click();
    await page.locator("#history-view .ProseMirror", { hasText: "第二页 改过" }).waitFor();
    await page.click("#history-back");
    assert.equal(await page.locator("#history-list").isVisible(), true);
    // 恢复要先确认,取消:什么都不动
    await page.locator("#history-list .bl-page", { hasText: "09:05" }).click();
    await page.click("#history-restore");
    await page.click("#dialog-cancel");
    assert.equal(await page.evaluate(() => (window.__mobileTest.restored || []).length), 0);
    // 确定:恢复,打开那一页,显示恢复后的内容
    await page.click("#history-restore");
    await page.click("#dialog-ok");
    await page.locator("#mobile-history").waitFor({ state: "hidden" });
    assert.deepEqual(await page.evaluate(() => window.__mobileTest.restored), [{ book: "", name: "二", stamp: "20261221-090500-01" }]);
    assert.equal(await page.locator("#page-title").textContent(), "二");
    await page.locator("#editor .ProseMirror", { hasText: "最早的样子" }).waitFor();
    // 再打开:回到列表,恢复前的内容排在最前面;返回键关掉
    await page.click("#open-drawer");
    await longPressOn(page.locator('#notes-list button[data-page="二"]'));
    await page.click('#ctx [data-act="history"]');
    assert.equal(await page.locator("#history-look").isHidden(), true);
    assert.equal((await rows()).length, 3);
    await page.evaluate(() => window.__mobileTest.back());
    assert.equal(await page.locator("#mobile-history").isHidden(), true);
    // 没有历史的页面
    await page.click("#open-drawer");
    await longPressOn(page.locator('#notes-list button[data-page="一"]'));
    await page.click('#ctx [data-act="history"]');
    assert.deepEqual(await rows(), ["这一页还没有留下历史版本,改过保存以后就有了"]);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#mobile-history").isHidden(), true);
    // 外接键盘:「谁链接了这页」开着时按 Esc 只关它这一层,下面开着的抽屉不跟着关
    await page.evaluate(() => {
      document.getElementById("mobile-backlinks").hidden = false;
      document.getElementById("mobile-drawer").hidden = false;
    });
    await page.keyboard.press("Escape");
    assert.equal(await page.locator("#mobile-backlinks").isHidden(), true);
    assert.equal(await page.locator("#mobile-drawer").isHidden(), false);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

const sheetItems = (page) => page.$$eval("#backlinks-list .bl-item, #backlinks-list .bl-empty", (els) => els.map((e) => e.classList.contains("bl-empty")
  ? e.textContent
  : [...e.querySelectorAll("button")].map((b) => (b.classList.contains("bl-page") ? "# " : "") + b.textContent).join(" | ")));

test("backlinks on the phone: off by default; the page menu lists the pages and lines linking here; a tap goes to that link", async () => {
  const { context, page, errors } = await open();
  try {
    await page.evaluate(() => {
      const disk = window.__mobileTest.disk;
      disk[0].notes.push(
        { name: "周报", content: "本周", unreadable: false },
        { name: "首页", content: "看 [[周报]]\n\n- [ ] 再看 [[周报]] 和 `[[周报]]`\n\n" + "很长的一段。\n\n".repeat(60) + "最后 [[ 周报 ]]", unreadable: false },
      );
      disk.push({ name: "工作", notes: [{ name: "计划", content: "参考 [[默认/周报]]", unreadable: false }, { name: "周报", content: "工作周报", unreadable: false }] });
    });
    await page.click("#refresh");
    const longPress = async (name) => {
      if (await page.locator("#mobile-drawer").isHidden()) await page.click("#open-drawer");
      await longPressOn(page.locator(`#notes-list button[data-page="${name}"]`));
      await page.locator("#ctx").waitFor({ state: "visible" });
    };
    await longPress("周报");
    assert.deepEqual(await page.locator("#ctx button").allTextContents(), ["打开", "调整顺序", "删除页面"], "off by default");
    await page.evaluate(() => window.__mobileTest.back());
    await page.click("#open-settings");
    assert.equal(await page.locator("#look-backlinks").isChecked(), false);
    await page.locator("#look-backlinks").check();
    await page.click("#close-settings");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).backlinks), true);
    // 只在点开时才查
    assert.equal(await page.evaluate(() => window.__mobileTest.calls.linkBodies ?? 0), 0);
    await longPress("周报");
    assert.deepEqual(await page.locator("#ctx button").allTextContents(), ["打开", "谁链接了这页", "调整顺序", "删除页面"]);
    await page.click('#ctx [data-act="backlinks"]');
    await page.locator("#mobile-backlinks").waitFor({ state: "visible" });
    assert.equal(await page.locator("#mobile-drawer").isHidden(), true);
    assert.equal(await page.locator("#backlinks-page").textContent(), "「周报」");
    // 每一行一次,代码里的不算;别的笔记本的页面写上是哪个笔记本
    assert.deepEqual(await sheetItems(page), [
      "# 首页 | 看 [[周报]] | 再看 [[周报]] 和 `[[周报]]` | 最后 [[ 周报 ]]",
      "# 计划 工作 | 参考 [[默认/周报]]",
    ]);
    assert.equal(await page.evaluate(() => window.__mobileTest.calls.linkBodies), 1);
    // 点最后一行:打开首页,滚到那一段,那一段闪一下
    await page.locator("#backlinks-list .bl-line", { hasText: "最后" }).click();
    assert.equal(await flashed(page), "最后 [[ 周报 ]]");
    assert.equal(await page.locator("#mobile-backlinks").isHidden(), true);
    assert.equal(await page.locator("#page-title").textContent(), "首页");
    assert.ok(await page.locator("#page").evaluate((e) => e.scrollTop > 200), "scrolled down to the link");
    // 点页面名:第一行的链接;别的笔记本的页面也能过去
    await longPress("周报");
    await page.click('#ctx [data-act="backlinks"]');
    await page.locator("#backlinks-list .bl-page", { hasText: "计划" }).click();
    assert.equal(await flashed(page), "参考 [[默认/周报]]");
    assert.equal(await page.locator("#page-title").textContent(), "计划");
    // 没有页面链接到这一页;返回键关掉
    await longPress("计划");
    await page.click('#ctx [data-act="backlinks"]');
    await page.locator("#mobile-backlinks").waitFor({ state: "visible" });
    assert.deepEqual(await sheetItems(page), ["没有页面链接到这一页"]);
    await page.evaluate(() => window.__mobileTest.back());
    assert.equal(await page.locator("#mobile-backlinks").isHidden(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("backlinks on the phone: the clean layout has 谁链接了这页 in 更多 for the open page", async () => {
  const { context, page, errors } = await open({ look: null });
  try {
    await page.evaluate(() => window.__mobileTest.disk[0].notes.push({ name: "三", content: "回到 [[一]]", unreadable: false }));
    await page.click("#refresh");
    await page.click("#open-more");
    assert.equal(await page.locator("#more-backlinks").isHidden(), true, "off by default");
    await page.evaluate(() => localStorage.setItem("minipad-mobile-look", JSON.stringify({ ...JSON.parse(localStorage.getItem("minipad-mobile-look") || "{}"), backlinks: true })));
    await page.reload();
    await page.locator("#editor .ProseMirror h1").waitFor();
    await page.evaluate(() => window.__mobileTest.disk[0].notes.push({ name: "三", content: "回到 [[一]]", unreadable: false }));
    await page.click("#open-more");
    await page.click("#more-backlinks");
    await page.locator("#mobile-backlinks").waitFor({ state: "visible" });
    assert.equal(await page.locator("#more-sheet").isHidden(), true);
    assert.deepEqual(await sheetItems(page), ["# 三 | 回到 [[一]]"]);
    await page.click("#close-backlinks");
    assert.equal(await page.locator("#mobile-backlinks").isHidden(), true);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("template new page: long-press 新建页面 lists the 模板 notebook, fills {{日期}} and puts the caret at {{光标}}", async () => {
  const { context, page, errors } = await open();
  try {
    const menu = async () => {
      await longPressOn(page.locator("#new-page"));
      await page.locator("#ctx").waitFor({ state: "visible" });
      return page.locator("#ctx button").allTextContents();
    };
    assert.deepEqual(await menu(), ["没有「模板」笔记本", "空白页面"]);
    assert.equal(await page.locator('#ctx [data-act="no-templates"]').isDisabled(), true);
    // 「空白页面」和点一下一样
    await page.click('#ctx [data-act="blank"]');
    await page.locator("#dialog").waitFor({ state: "visible" });
    await page.click("#dialog-cancel");
    await page.evaluate(() => window.__mobileTest.disk.push({ name: "模板", notes: [
      { name: "日记 {{日期}}", content: "# {{日期}} {{笔记本}}\n\n{{光标}}\n\n- [ ] 记一笔\n", unreadable: false },
      { name: "折叠", content: "<details><summary>标题</summary>{{光标}}内容</details>\n", unreadable: false },
    ] }));
    await page.click("#refresh");
    assert.deepEqual(await menu(), ["日记 {{日期}}", "折叠", "空白页面"]);
    await page.click('#ctx button:has-text("日记")');
    const today = await page.evaluate(() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; });
    await page.waitForFunction((t) => document.getElementById("page-title").textContent === `日记 ${t}`, today);
    // 光标在 {{光标}} 那里:打的字进那一段;存下来的没有占位的字
    await page.keyboard.type("今天");
    await page.waitForFunction((t) => window.__mobileTest.disk[0].notes.find((n) => n.name === `日记 ${t}`)?.content.includes("今天"), today);
    const saved = await note(page, `日记 ${today}`);
    assert.equal(saved, `# ${today} 默认笔记本\n\n今天\n\n- [ ] 记一笔\n`);
    assert.equal(saved.includes("⁣"), false);
    // 编辑器不能原样保留的 HTML:直接写进文件,用源码打开
    await menu();
    await page.click('#ctx button:has-text("折叠")');
    await page.waitForFunction(() => document.getElementById("page-title").textContent === "折叠");
    assert.equal(await note(page, "折叠"), "<details><summary>标题</summary>内容</details>\n");
    // 设置:换模板笔记本的名字;关掉以后长按就是点一下
    await page.click("#open-drawer");
    await page.click("#open-settings");
    assert.equal(await page.locator("#look-templates").isChecked(), true);
    assert.equal(await page.locator("#look-template-book").inputValue(), "模板");
    await page.fill("#look-template-book", "我的模板");
    await page.locator("#look-template-book").dispatchEvent("change");
    await page.click("#close-settings");
    assert.deepEqual(await menu(), ["没有「我的模板」笔记本", "空白页面"]);
    await page.evaluate(() => window.__mobileTest.back());
    await page.click("#open-drawer");
    await page.click("#open-settings");
    await page.locator("#look-templates").uncheck();
    assert.equal(await page.locator("#look-template-book").isDisabled(), true);
    await page.click("#close-settings");
    await longPressOn(page.locator("#new-page"));
    assert.equal(await page.locator("#ctx").isVisible(), false);
    const saved2 = await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")));
    assert.deepEqual([saved2.templates, saved2.template_book], [false, "我的模板"]);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

// ---- 0.5.10:标题折叠、点正文下面的空白处 ----
const HEADINGS = "## 甲\n\n甲的内容\n\n### 甲一\n\n甲一的内容\n\n## 乙\n\n乙的内容";
const blocks = (page) => page.$$eval("#editor .ProseMirror > *", (els) => els.map((e) => (e.getClientRects().length ? "" : "~") + e.textContent));

test("0.5.10: headings fold on the phone to the next heading of the same level; the file is untouched and the fold is remembered", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.evaluate((md) => { window.__mobileTest.disk[0].notes[1].content = md; }, HEADINGS);
    await openPage(page, "二");
    await page.locator(".ProseMirror h2").first().waitFor();
    assert.equal(await page.locator("#editor .hfold-toggle").count(), 3, "every heading with text below gets a triangle");
    const toggle = page.locator("#editor h2 .hfold-toggle").first();
    assert.equal(await toggle.getAttribute("title"), "收起");
    const [t, h] = [await toggle.boundingBox(), await page.locator(".ProseMirror h2").first().boundingBox()];
    assert.ok(t.x + t.width <= h.x + 1 && t.x >= 0, `the triangle sits in the margin left of the heading: ${JSON.stringify([t, h])}`);
    await toggle.click();
    assert.deepEqual(await blocks(page), ["甲", "~甲的内容", "~甲一", "~甲一的内容", "乙", "乙的内容"]);
    assert.equal(await page.locator("#editor h2 .hfold-toggle").first().getAttribute("title"), "展开");
    assert.equal(await page.evaluate(() => window.__mobileTest.disk[0].notes[1].content), HEADINGS, "folding writes nothing");
    await openPage(page, "一");
    await openPage(page, "二");
    await page.locator(".ProseMirror h2").first().waitFor();
    assert.deepEqual(await blocks(page), ["甲", "~甲的内容", "~甲一", "~甲一的内容", "乙", "乙的内容"], "reopened folded");
    // 目录跳到收起的小节:展开
    await page.click("#open-outline");
    await page.locator("#outline-list button", { hasText: "甲一" }).click();
    assert.deepEqual(await blocks(page), ["甲", "甲的内容", "甲一", "甲一的内容", "乙", "乙的内容"]);
    // 设置里关掉:没有三角
    await page.click("#open-drawer");
    await page.click("#drawer-open-settings");
    assert.equal(await page.locator("#look-heading-fold").isChecked(), true, "on by default");
    await page.locator("#look-heading-fold").uncheck();
    await page.click("#close-settings");
    assert.equal(await page.locator("#editor .hfold-toggle").count(), 0);
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).heading_fold), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.10: the phone's fold triangle sits faintly in the page margin with a 32px tap area; its color comes from the settings", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    await page.evaluate((md) => { window.__mobileTest.disk[0].notes[1].content = md; }, HEADINGS);
    await openPage(page, "二");
    const toggle = page.locator("#editor h2 .hfold-toggle").first();
    await toggle.waitFor();
    // 以标题文字左边缘为 0:盒子 -19 到 -1,点的地方 32×32,右边不超过文字
    const geo = await page.evaluate(() => {
      const h = document.querySelector("#editor h2");
      const t = h.querySelector(".hfold-toggle");
      const x0 = h.getBoundingClientRect().left;
      const b = t.getBoundingClientRect();
      const tap = getComputedStyle(t, "::before");
      return { box: [Math.round(b.left - x0), Math.round(b.right - x0), Math.round(b.height)], tap: [tap.width, tap.height],
        tapRight: Math.round(b.right - x0 - parseFloat(tap.right)), pad: getComputedStyle(document.querySelector("#editor .ProseMirror")).paddingLeft };
    });
    assert.deepEqual(geo, { box: [-19, -1, 28], tap: ["32px", "32px"], tapRight: 0, pad: "30px" }, "the page margin stays as it was");
    assert.equal(await toggle.evaluate((e) => getComputedStyle(e).opacity), "0.45");
    assert.equal(await page.locator(".block-level").isVisible(), false, "no level label on the phone");
    await toggle.click();
    await page.waitForFunction(() => getComputedStyle(document.querySelector("#editor h2 .hfold-toggle")).opacity === "0.7");
    // 设置:三角颜色(第一个色块是跟随文字灰),关掉折叠时变灰
    await page.click("#open-drawer");
    await page.click("#drawer-open-settings");
    assert.equal(await page.locator("#look-heading-fold-color button").first().getAttribute("aria-checked"), "true");
    await page.locator(".hfold-option .shared-colors .uc-preset:visible").first().click();
    const color = await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).heading_fold_color);
    assert.match(color, /^#[0-9a-f]{6}$/);
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--hfold-color")), color);
    await page.locator("#look-heading-fold").uncheck();
    assert.equal(await page.locator(".hfold-option").evaluate((e) => e.classList.contains("off") && e.inert), true, "greyed and can't be used");
    await page.locator("#look-heading-fold").check();
    await page.locator("#look-heading-fold-color button").first().click();
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).heading_fold_color), "");
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--hfold-color")), "");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.10: typing / on the phone opens the quick insert menu on screen; images come from the image picker, no attachments; the setting turns it off", async () => {
  const { context, page, errors } = await open({ look: CLEAN });
  try {
    const menu = page.locator(".slash-menu");
    const ids = () => menu.locator("[data-slash]").evaluateAll((els) => els.map((e) => e.dataset.slash));
    await page.locator(".ProseMirror p").last().click();
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.type("/");
    await menu.waitFor();
    const list = await ids();
    assert.ok(list.includes("image") && list.includes("codeblock") && !list.includes("file"), list.join());
    const box = await menu.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 740, `on screen: ${JSON.stringify(box)}`);
    // 打字筛,点一下选
    await page.keyboard.type("zdk");
    await page.waitForFunction(() => document.querySelectorAll(".slash-menu [data-slash]").length === 1);
    await menu.locator('[data-slash="fold"]').click();
    await page.keyboard.type("里面");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.endsWith("> [!fold]+ 折叠块\n>\n> 里面"));
    // 图片:和底栏「＋ 图片」一样选文件
    const picked = page.waitForEvent("filechooser");
    await page.locator(".ProseMirror p", { hasText: "第一段" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type("/tp");
    await page.waitForFunction(() => document.querySelector(".slash-menu .active")?.dataset.slash === "image");
    await page.keyboard.press("Enter");
    await (await picked).setFiles({ name: "pic.png", mimeType: "image/png", buffer: TINY_PNG });
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes("第一段![pic](assets/test.png)"));
    // 设置里关掉
    await page.click("#open-drawer");
    await page.click("#drawer-open-settings");
    assert.equal(await page.locator("#look-slash-menu").isChecked(), true, "on by default");
    await page.locator("#look-slash-menu").uncheck();
    await page.click("#close-settings");
    await page.locator(".ProseMirror p", { hasText: "第一段" }).click();
    await page.keyboard.press("End");
    await page.keyboard.type(" /");
    await page.waitForTimeout(150);
    assert.equal(await menu.isVisible(), false, "off");
    assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("minipad-mobile-look")).slash_menu), false);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.10: tapping below the text while editing adds blank lines down to the tap and puts the caret there; reading does nothing", async () => {
  const { context, page, errors } = await open();
  try {
    const last = await page.locator(".ProseMirror p").last().boundingBox();
    await page.mouse.click(last.x + 40, last.y + last.height + 100);
    const added = (await blocks(page)).length - 2;
    assert.ok(added >= 2 && added <= 4, `about two lines further down: ${await blocks(page)}`);
    const caret = await page.evaluate(() => getSelection().anchorNode?.parentElement?.closest?.("p") ?? getSelection().anchorNode);
    assert.ok(caret, "the caret is in a paragraph");
    const box = await page.locator(".ProseMirror p").last().boundingBox();
    assert.ok(Math.abs(box.y + box.height / 2 - (last.y + last.height + 100)) < 30, "the caret line is where the tap was");
    await page.keyboard.type("末尾");
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.endsWith("末尾"));
    const saved = await page.evaluate(() => window.__mobileTest.disk[0].notes[0].content);
    assert.match(saved, /^# 标题\n\n第一段\n\n(<br \/>\n\n)+末尾$/);
    // 空行写成的 <br /> 不是 HTML:换到别的页面再回来,还是正常的编辑器,不变成源码模式
    await chooseNote(page, "二");
    await chooseNote(page, "一");
    await page.locator(".ProseMirror p").filter({ hasText: "末尾" }).waitFor();
    assert.equal(await page.locator("#source").isHidden(), true, "blank lines are not HTML");
    assert.equal((await blocks(page)).length, added + 2, "the blank lines are still there");
    // 阅读模式里点:什么也不加
    await page.click("#mode");
    const before = await blocks(page);
    const end = await page.locator(".ProseMirror p").last().boundingBox();
    await page.mouse.click(end.x + 40, end.y + end.height + 120);
    assert.deepEqual(await blocks(page), before);
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.11: phone color palettes show the letter-and-bar swatches and the current color, without a preview card", async () => {
  const { context, page, errors } = await open();
  try {
    await page.locator(".ProseMirror p", { hasText: "第一段" }).click();
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Home");
    await page.click('#format-bar button[data-cmd="color"]');
    const pop = page.locator(".fb-pop");
    await pop.waitFor({ state: "visible" });
    assert.equal(await pop.locator(".fb-none.on").count(), 1, "no color yet: 默认颜色 is marked");
    assert.equal(await pop.locator(".uc-current").isHidden(), true);
    const red = pop.locator('.uc-presets .uc-swatch[data-color="#e5484d"]');
    assert.deepEqual(await red.evaluate((el) => [el.querySelector(".uc-letter")?.textContent, !!el.querySelector(".uc-bar")]), ["A", true]);
    await red.hover();
    await page.waitForTimeout(500);
    assert.equal(await page.locator(".uc-card:not([hidden])").count(), 0, "no preview card on the phone");
    await red.click();
    await page.waitForFunction(() => window.__mobileTest.disk[0].notes[0].content.includes('<span style="color: #e5484d">第一段</span>'));
    await page.click('#format-bar button[data-cmd="color"]');
    await pop.waitFor({ state: "visible" });
    assert.equal(await pop.locator(".uc-current").textContent(), "当前颜色A#E5484D纯色");
    assert.equal(await pop.locator(".uc-presets .uc-swatch.on").getAttribute("data-color"), "#e5484d");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});

test("0.5.11: code block title color and code theme buttons work after a page opens, and follow reading mode", async () => {
  const { context, page, errors } = await open();
  try {
    const content = "```python 描述\nprint(1)\n```\n\n结尾";
    await page.evaluate((content) => window.__mobileTest.disk[0].notes.push({ name: "代码", content, unreadable: false }), content);
    await page.click("#refresh");
    await chooseNote(page, "代码");
    await page.locator(".codeblock .cb-title").waitFor();
    const saved = (text) => page.waitForFunction((text) =>
      window.__mobileTest.disk[0].notes.find((n) => n.name === "代码").content.includes(text), text);
    const disabled = (on) => page.waitForFunction((on) =>
      [...document.querySelectorAll(".codeblock .cb-theme, .codeblock .cb-title-color")].every((b) => b.disabled === on), on);
    // 读进这一页时编辑器先只读：读完以后按钮要能点（以前一直是禁用的，标题颜色按钮看不见，配色按钮点了没反应）
    await disabled(false);
    await page.click(".codeblock .cb-title-color");
    await page.click('.cb-title-color-menu .uc-presets .uc-swatch[data-color="#e5484d"]');
    await saved("[minipad-title-color #e5484d]");
    // 阅读模式里不能点，回到编辑又能点
    await page.click("#mode");
    await disabled(true);
    await page.click("#mode");
    await disabled(false);
    await page.click(".codeblock .cb-theme");
    await page.click('.cb-theme-menu [data-theme="dracula"]');
    await saved("[minipad-theme dracula]");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
});
