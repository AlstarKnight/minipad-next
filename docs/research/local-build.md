# 本地打包（不经过 GitHub Actions）

2026-12-04 · DevAux · 在云端线程的 Linux 容器（Ubuntu 24.04，4 核，15 GB 内存）里实测，代码是 main 85b0783（0.5.5）。

目的：线程改完代码后先在自己的容器里打出安装包，交给 Alstar 测，没问题再开 PR，GitHub Actions 只在开 PR 时跑一次。

## 结论

| 平台 | 能不能本地打 | 说明 |
| --- | --- | --- |
| Windows 安装包（setup.exe） | **能**（已验证） | 用 mingw 从 Linux 交叉编译（`x86_64-pc-windows-gnu`），打出 3.1 MB 的安装包；CI 那个是 3.0 MB |
| Windows 免安装版 | **能**，但是两个文件 | `minipad-next.exe` 旁边要放 `WebView2Loader.dll`（CI 的免安装版是一个 exe） |
| 和 CI 完全一样的 MSVC 版 | 当前环境不能 | 要用 cargo-xwin 从 `aka.ms`、`download.visualstudio.microsoft.com` 下载微软的运行库和 SDK，被网络策略挡住（未验证） |
| Android 测试 APK | 内置环境不能；新环境未验证 | Android SDK/NDK 只能从 `dl.google.com` 下载，内置环境挡住了。已新建个人环境「minipad-next」放行这个域名，项目选用它以后新线程可以试 |

## 和 CI 打出来的有什么不同

- **工具链**：CI 在 Windows 上用 MSVC，本地用 mingw。代码完全一样，C 运行库不同（mingw 用系统自带的 msvcrt.dll），WebView2 的加载库是单独的 `WebView2Loader.dll`，不是编进 exe 里。安装包会把它一起装好；exe 依赖的其他 DLL 都是 Windows 自带的（用 `x86_64-w64-mingw32-objdump -p` 查过）。
- **只用来试**：正式发布仍然由合并到 main 后 CI 的 MSVC 构建来做。本地包测出的问题如果只在本地包出现，要再用 CI 的 PR 包确认一次。
- **签名**：Windows 包两边都没有代码签名（CI 也没有），没有区别。
- **Rust 版本**：和 CI 一样固定用 1.99.0。

## Windows：步骤（已验证）

新容器第一次要装工具（约 1.5 分钟，装一次就行）：

```bash
rustup toolchain install 1.99.0 --profile minimal -t x86_64-pc-windows-gnu
apt-get update
apt-get install -y --no-install-recommends mingw-w64 nsis libayatana-appindicator3-dev
```

`libayatana-appindicator3-dev` 是 Tauri 命令行在 Linux 上启动时要检查的，打 Windows 包也要，缺了会报 `Can't detect any appindicator library`。

打包（在仓库根目录）：

```bash
npm ci
# mingw 链接 cdylib 时导出符号超过 65535 个，会报 "export ordinal too large"。
# 电脑端只需要 rlib，所以打包时临时改掉，打完马上还原，不要提交这个改动
sed -i 's/^crate-type = \["staticlib", "cdylib", "rlib"\]$/crate-type = ["rlib"]/' src-tauri/Cargo.toml
RUSTUP_TOOLCHAIN=1.99.0 npx tauri build --target x86_64-pc-windows-gnu --bundles nsis
git checkout -- src-tauri/Cargo.toml
```

产物：

- 安装包：`src-tauri/target/x86_64-pc-windows-gnu/release/bundle/nsis/Minipad Next_<版本>_x64-setup.exe`
- 免安装版：同一目录上两级的 `release/minipad-next.exe` 和 `release/WebView2Loader.dll`，两个放在同一个文件夹里

打包时会从 GitHub 下载 Tauri 的 NSIS 插件（`nsis_tauri_utils.dll`），校验哈希，当前环境可以下载。会提示「交叉编译是实验性的」和「跳过签名」，都不影响。

耗时（4 核）：

| 步骤 | 时间 |
| --- | --- |
| 装工具（每个新容器一次） | 约 1.5 分钟 |
| `npm ci` | 几秒 |
| 第一次编译（含所有依赖） | 约 5 分钟 |
| 改了代码后再打 | 约 1.5–2.5 分钟（主要是 LTO 链接） |
| 生成安装包 | 几秒 |

给 Alstar 的文件放在 `/mnt/project-files/minipad-next/本地构建测试/`，文件名带「本地」，免安装版放一个文件夹里（两个文件）。

## Android：步骤（未验证）

内置环境挡住 `dl.google.com`，这一节没有实际跑过，按 `.github/workflows/android.yml` 整理，等项目换到「minipad-next」环境后再验证、改正：

1. 装 JDK 17（容器里自带的是 21，CI 用 17）、Android 命令行工具，再用 `sdkmanager --install 'platforms;android-36' 'build-tools;36.0.0' 'ndk;28.2.13676358'`，设置 `ANDROID_HOME`、`NDK_HOME`。
2. `rustup target add aarch64-linux-android --toolchain 1.99.0`。
3. 照 `android.yml` 的顺序：`npm ci` → `npm run prepare-mobile` → `npm run tauri -- android init --ci` → 复制图标 → 换上 `src-tauri/android-share/` 里的 MainActivity 和清单片段 → `npm run android:build` → `zipalign` + `apksigner` 签名。
4. Gradle 本身和它的依赖来自 `services.gradle.org`、`maven.google.com`、`repo.maven.apache.org`，当前环境都能访问。

**签名是最大的限制**：本地没有 Alstar 的发布密钥，只能用临时密钥签名。手机上装的 Minipad 是用发布密钥签的，签名不同时系统不让覆盖安装，只能先卸载，卸载会删掉手机里没同步的笔记。要能直接覆盖安装，就得把签名密钥放进环境（作为密钥变量），这件事要 Alstar 决定，线程不能自己动密钥。

## 另一个办法：在 Alstar 的 Windows 电脑上打（未验证）

通过 Remote Control 在 Alstar 自己的电脑上运行 `npm run build`，打出来的就是和 CI 一样的 MSVC 包，也能打单文件的免安装版。代价是电脑上要先装一次 Rust、Node.js 和 Visual Studio 生成工具（C++ 桌面开发，几个 GB）；打 APK 还要再装 Android SDK/NDK 和 JDK 17。

## 对本项目的影响

- 建议流程：线程改完 → 本地跑全部测试（见项目记忆）→ 本地打 Windows 包（换环境后再加 APK）→ 放进 `本地构建测试/` 给 Alstar → Alstar 测好 → 开 PR，CI 打一次正式包 → 合并、发布。
- 每个线程的容器是临时的，新线程要重新装工具和首次编译，大约多花 6–7 分钟。
- 本地包和 CI 包工具链不同，Windows 上极少数情况可能表现不一样（比如和 C 运行库有关的问题）；发布前以 CI 的 PR 包为准。
