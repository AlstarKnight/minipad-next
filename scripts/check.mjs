// 一键跑完全部检查(0.5.12):npm run check
// GitHub Actions 只打包和发布,不跑这些(见 README「四、自动构建和发布」),所以开 PR 前在本地跑一遍。
// 每一步都跑,最后列出哪几步没过;有一步没过就以失败退出。
// 性能基准(npm run bench)要几分钟,不在这里,改到列表、换页、搜索、长页面时再单独跑。
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const cargo = ["--manifest-path", "src-tauri/Cargo.toml"];
const steps = [
  ["版本号", "node", ["scripts/check-version.mjs"]],
  ["CHANGELOG 里有这个版本", "node", ["scripts/release-notes.mjs", version], { quiet: true }],
  ["Rust 格式", "cargo", ["fmt", "--check", ...cargo]],
  ["Rust 代码检查(clippy)", "cargo", ["clippy", "--all-targets", ...cargo, "--", "-D", "warnings"]],
  ["Rust 单元测试", "cargo", ["test", ...cargo]],
  ["电脑版界面测试", "npm", ["run", "test:ui"]],
  ["手机版界面测试", "npm", ["run", "test:mobile"]],
];

const failed = [];
for (const [name, command, args, { quiet = false } = {}] of steps) {
  console.log(`\n=== ${name}: ${command} ${args.join(" ")}`);
  const started = Date.now();
  const result = spawnSync(command, args, {
    stdio: quiet ? ["ignore", "ignore", "inherit"] : "inherit",
    // Windows 上 npm 是 npm.cmd,要经过命令行才找得到
    shell: process.platform === "win32",
  });
  const seconds = ((Date.now() - started) / 1000).toFixed(0);
  if (result.status === 0) {
    console.log(`--- ${name}:通过(${seconds} 秒)`);
  } else {
    console.log(`--- ${name}:没通过(${result.error?.message ?? "退出码 " + result.status})`);
    failed.push(name);
  }
}

console.log(failed.length ? `\n没通过:${failed.join("、")}` : "\n全部通过");
process.exit(failed.length ? 1 : 0);
