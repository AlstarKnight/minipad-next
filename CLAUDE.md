# Minipad Next:给 Claude 会话的开发说明

热键呼出的悬浮多标签笔记本,Tauri 2,Windows 和 Android 两个版本。用法和功能见 README.md,每个版本改了什么见 CHANGELOG.md。

## 代码在哪

- 前端:`src/`。电脑版是 `index.html` 和 `src/js/main.js` 起的那些模块;手机版是 `mobile.html` 和 `src/js/mobile.js`,用 esbuild 打包到 `mobile-dist/`(`npm run prepare-mobile`)。编辑器(Milkdown)两边共用。
- Rust:`src-tauri/src/`。`desktop.rs` 只在电脑上编译,`mobile.rs` 只在手机上编译(`#[cfg(mobile)]`);`notes.rs`(笔记文件)、`webdav.rs`、`syncer.rs`(同步)两边共用。

## 开 PR 前

1. 跑 `npm run check`,全部通过再推。它依次跑版本号、CHANGELOG、`cargo fmt --check`、clippy、`cargo test`、电脑版和手机版界面测试,最后列出哪几步没过。
   - 新环境先 `npm ci`,界面测试第一次要 `npx playwright install chromium`;在 Linux 上编译 Rust 要先装 Tauri 的 Linux 依赖(webkit2gtk 等)。
   - 有步骤在这个环境里跑不了时,在 PR 说明里写清楚哪几步没跑、为什么,不要当成通过。
2. 只改到 `mobile.rs` 时,`cargo test` 不会编译它,要 `npm run android:build`(见 docs/research/local-build.md)才编得到。
3. 改到列表、换页、搜索或长页面的速度时,另外跑 `npm run bench -- --check`(要几分钟)。
4. 新功能在 `tests/` 里加测试。手机版界面测试的模拟后端在 `tests/mobile.test.mjs` 的 `invoke` 里,新加的 `mobile_*` 命令那里也要加;性能基准的模拟在 `scripts/bench.mjs`。

## GitHub Actions

- 不要新增 workflow、job 或检查,也不要改得让现有的多跑。2026 年 11 月账号在跑 CI 时被封过一次,所以 CI 现在只打包和发布,检查都在本地跑。
- 每次推到开着的 PR 都会触发一次打包,所以在本地改好、测好再推,一个 PR 尽量只推一次。只推分支、不开 PR 不会触发构建。

## 发新版本

- 版本号改这几处:`package.json`、`package-lock.json`(两处)、`src-tauri/Cargo.toml`、`src-tauri/Cargo.lock`;`CHANGELOG.md` 加一节 `## 版本号`。合并到 main 后自动打标签、发 Release。
- 分支叫 `feat/v0.x.y` 或 `fix/…`,提交信息像 `0.x.y: 做了什么`。

## 写法

- README、CHANGELOG、注释都用中文,口语、具体,写用户看得到的变化,照现有的样子写。
- 合并由 Alstar 来做。
