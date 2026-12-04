# 本地打包（不经过 GitHub Actions）

2026-12-04 · DevAux · 在云端线程的 Linux 容器（Ubuntu 24.04，4 核，15 GB 内存）里实测。Windows 用的是 main 85b0783（0.5.5）；Android 是在「minipad-next」环境里用 main cd05ad1（0.5.5）实测的。

目的：线程改完代码后先在自己的容器里打出安装包，交给 Alstar 测，没问题再开 PR，GitHub Actions 只在开 PR 时跑一次。

## 结论

| 平台 | 能不能本地打 | 说明 |
| --- | --- | --- |
| Windows 安装包（setup.exe） | **能**（已验证） | 用 mingw 从 Linux 交叉编译（`x86_64-pc-windows-gnu`），打出 3.1 MB 的安装包；CI 那个是 3.0 MB |
| Windows 免安装版 | **能**，但是两个文件 | `minipad-next.exe` 旁边要放 `WebView2Loader.dll`（CI 的免安装版是一个 exe） |
| 和 CI 完全一样的 MSVC 版 | 当前环境不能 | 要用 cargo-xwin 从 `aka.ms`、`download.visualstudio.microsoft.com` 下载微软的运行库和 SDK，被网络策略挡住（未验证） |
| Android 测试 APK（arm64） | **能**（已验证，只限「minipad-next」环境） | 打出 8.8 MB 的 APK（CI 的约 8.8 MB），用环境里的发布密钥签名，证书和正式版一致，**能直接覆盖安装**，见下面「签名」。内置环境挡住 `dl.google.com`（SDK/NDK）打不了 |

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

## Android：步骤（已验证，只能在「minipad-next」环境）

2026-12-04 在「minipad-next」环境（放行 `dl.google.com`）里从 main cd05ad1 打出 `Minipad-Next-0.5.5-本地-android-arm64.apk`，8,841,900 字节；`apksigner verify` 通过，包名 `io.github.alstarknight.minipadnext`、版本 0.5.5（5005）、只含 `arm64-v8a`；CI 里的两项检查（启动图标不是 Tauri 占位图、清单里有分享入口 `android.intent.action.SEND`）也照做过，都通过。容器里没有 `/dev/kvm`，跑不了模拟器，所以没在设备上启动过。步骤和 `.github/workflows/android.yml` 一致，签名用环境里的发布密钥（见下面「签名」）。

新容器第一次要装工具（约 1 分钟，装一次就行）：

```bash
apt-get update
apt-get install -y --no-install-recommends openjdk-17-jdk-headless   # CI 用 17，容器自带 21
rustup toolchain install 1.99.0 --profile minimal -t aarch64-linux-android

mkdir -p /opt/android-sdk/cmdline-tools
curl -sSfo /tmp/clt.zip https://dl.google.com/android/repository/commandlinetools-linux-17093898_latest.zip
unzip -q /tmp/clt.zip -d /opt/android-sdk/cmdline-tools
mv /opt/android-sdk/cmdline-tools/cmdline-tools /opt/android-sdk/cmdline-tools/latest

export JAVA_HOME=/usr/lib/jvm/java-17-openjdk-amd64 ANDROID_HOME=/opt/android-sdk
export NDK_HOME=$ANDROID_HOME/ndk/28.2.13676358
export PATH=$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH
yes | sdkmanager --licenses > /dev/null
sdkmanager --install platform-tools 'platforms;android-36' 'build-tools;36.0.0' 'ndk;28.2.13676358'
```

打包（在仓库根目录，上面的 `export` 要在同一个终端里）：

```bash
export RUSTUP_TOOLCHAIN=1.99.0
npm ci
npm run prepare-mobile
npm run tauri -- android init --ci

# 换上 Minipad 自己的启动图标（android init 生成的是 Tauri 占位图）
cp -r src-tauri/icons/android/. src-tauri/gen/android/app/src/main/res/

# 分享到 Minipad：换 MainActivity，清单里加分享入口
main=src-tauri/gen/android/app/src/main
cp src-tauri/android-share/MainActivity.kt "$(find "$main/java" -name MainActivity.kt -print -quit)"
node -e '
  const fs = require("fs");
  const [file, alias] = process.argv.slice(1);
  const xml = fs.readFileSync(file, "utf8");
  fs.writeFileSync(file, xml.replace(/[ \t]*<\/application>/, fs.readFileSync(alias, "utf8") + "    </application>"));
' "$main/AndroidManifest.xml" src-tauri/android-share/share-target.xml

# Maven Central 会对这个环境回 429（限流），失败就再跑；已下载的依赖有缓存，每次能多下一批
for i in $(seq 1 12); do npm run android:build && break; done

# 用发布密钥签名。密钥来自环境的四个密钥变量（和 CI 的仓库密钥同名）：
#   ANDROID_KEYSTORE_BASE64、ANDROID_KEYSTORE_PASSWORD、ANDROID_KEY_ALIAS、ANDROID_KEY_PASSWORD
# 密钥库只解码进管道（<(...)），不落盘；密码用 env: 传，不出现在命令行和日志里。不要 echo 这些变量。
bt=$ANDROID_HOME/build-tools/36.0.0
unsigned="$(find src-tauri/gen/android/app/build/outputs/apk -iname '*release*unsigned*.apk' -print -quit)"
"$bt/zipalign" -f -P 16 4 "$unsigned" /tmp/minipad-aligned.apk
"$bt/apksigner" sign --ks <(printf '%s' "$ANDROID_KEYSTORE_BASE64" | base64 -d) --ks-key-alias "$ANDROID_KEY_ALIAS" \
  --ks-pass env:ANDROID_KEYSTORE_PASSWORD --key-pass env:ANDROID_KEY_PASSWORD \
  --out /tmp/minipad-next-arm64-local.apk /tmp/minipad-aligned.apk
# 证书 SHA-256 必须是 79201f89186fd6669213818bec17e0f001aa4d41b674581c66e7624b9ad20c87（和正式版一样）
"$bt/apksigner" verify --print-certs /tmp/minipad-next-arm64-local.apk | grep 'certificate SHA-256'
```

产物：`/tmp/minipad-next-arm64-local.apk`，给 Alstar 时复制到 `/mnt/project-files/minipad-next/本地构建测试/`，改名为 `Minipad-Next-<版本>-本地-android-arm64.apk`。

环境里没有这四个变量时（比如换了别的环境），只能照 `android.yml` 里的办法用 `keytool -genkeypair` 生成临时密钥签名，这样的包不能覆盖正式版，交给 Alstar 时要写明。

耗时（4 核）：

| 步骤 | 时间 |
| --- | --- |
| 装工具（每个新容器一次） | 约 1 分钟（JDK 18 秒，Rust 16 秒，SDK/NDK 30 秒） |
| 第一次编译 Rust（aarch64） | 约 2 分钟 |
| 第一次 Gradle（下载依赖） | 不限流时估计 1–2 分钟；这次因为 Maven Central 429 重跑了 9 次，共约 13 分钟 |
| 之后再打（依赖已缓存） | 约 2 分钟（Rust 重新链接约 35 秒，Gradle 约 1.5 分钟） |
| 签名 | 1 秒 |

这次从开线程到拿到 APK 一共约 17 分钟，大部分花在 429 重试上。

**Maven Central 限流**：Gradle 从 `repo.maven.apache.org` 下载依赖时，这个环境的出口 IP 经常收到 `429 Too Many Requests`（Cloudflare 回的，不是代理），每次只有几个文件失败，换个文件又能下。调大 Gradle 自带的下载重试次数也没用（失败得一样快），所以只能整条命令重跑。`services.gradle.org`、`maven.google.com` 没遇到问题。另一个办法是让 Gradle 改走 Google 的 Maven Central 镜像（`maven-central.storage-download.googleapis.com/maven2/`，试过能下载同一个文件），要在 `~/.gradle/init.d/` 放一个初始化脚本，这次没做（未验证）。

**签名**：

- 2026-12-04 Alstar 把发布密钥放进了「minipad-next」环境（上面四个变量）。用它签的本地 APK 和正式版证书一致（实测：本地包和 GitHub Release v0.5.5 的 APK，证书 SHA-256 都是 `79201f89…ad20c87`，`CN=Minipad Next, O=AlstarKnight`），所以**可以直接覆盖安装手机上的 Minipad**，不用卸载。
- 覆盖安装还要求版本号不低于手机上已装的：本地包的 versionCode 来自 `package.json` 的版本（0.5.5 → 5005）。手机上如果装过更新版本的测试包，旧版本的本地包会被系统当成降级拒绝。
- 密钥只从环境变量读：不打印、不写进文件、不提交，日志里也不能出现。Drive 里的 keys 绝对不能碰。
- 没有这四个变量时用临时密钥签名，签名不同，**系统不让覆盖安装**，只能先卸载，**卸载会删掉手机里没同步的笔记**。

## 另一个办法：在 Alstar 的 Windows 电脑上打（未验证）

通过 Remote Control 在 Alstar 自己的电脑上运行 `npm run build`，打出来的就是和 CI 一样的 MSVC 包，也能打单文件的免安装版。代价是电脑上要先装一次 Rust、Node.js 和 Visual Studio 生成工具（C++ 桌面开发，几个 GB）；打 APK 还要再装 Android SDK/NDK 和 JDK 17。

## 对本项目的影响

- 建议流程：线程改完 → 本地跑全部测试（见项目记忆）→ 本地打 Windows 包，改到手机端时再打 APK → 放进 `本地构建测试/` 给 Alstar → Alstar 测好 → 开 PR，CI 打一次正式包 → 合并、发布。
- 每个线程的容器是临时的，新线程要重新装工具和首次编译：Windows 大约多花 6–7 分钟；Android 至少多花 4–5 分钟，遇到 Maven Central 限流会更久。
- 「minipad-next」环境里有发布密钥，本地 APK 可以直接覆盖手机上的正式版，改手机端时不用再等 CI 的 PR 测试包。
- 本地包和 CI 包工具链不同，Windows 上极少数情况可能表现不一样（比如和 C 运行库有关的问题）；发布前以 CI 的 PR 包为准。
