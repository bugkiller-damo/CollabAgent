/**
 * P0-1 测试隔离：claude-user-mcp 的发现路径会读 `CLAUDE_CONFIG_DIR/.claude.json`
 * 与 `slockDir()/claude-mcp-servers.json`（学习缓存）。不设临时目录时，跑在本机
 * 的测试会读/写真实 ~/.claude.json 与 repo 的 .slock/——既有 argv 断言
 * （command-presets 等）会被真实用户配置污染。
 *
 * 测试可覆盖：在 test 内直接改 process.env 后调 loadDaemonEnv() / 发现函数即可。
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "slock-daemon-test-"));

if (!process.env.CLAUDE_CONFIG_DIR) {
  process.env.CLAUDE_CONFIG_DIR = join(root, "claude-config");
}
if (!process.env.SLOCK_STATE_DIR) {
  process.env.SLOCK_STATE_DIR = join(root, "slock-state");
}
