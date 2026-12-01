import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { safeAgentDirName } from "./agent-dir-name.js";
import { mkdirPrivateSync, slockDir } from "./private-dir.js";
import { redactSecrets } from "./redact.js";

/**
 * 终端日志落盘（G3 历史回看）：run 退出时把终端镜像文本追加写到
 * `.slock/terminal-logs/<agent>.log`，daemon 重启后仍可回看。
 *
 * 只存「渲染后的纯文本」（终端模拟器输出），不存原始 ANSI 字节——回放时
 * 直接当文本展示，不引入任何转义序列处理问题。
 */

// H6：调用时解析（SLOCK_STATE_DIR 可整体搬迁；不冻模块级常量，测试改 env 生效）
const LOG_DIR = (): string => join(slockDir(), "terminal-logs");
/** 单 agent 日志上限：超过 512KB 时截断保留最后 256KB */
const MAX_FILE_BYTES = 512 * 1024;
const KEEP_FILE_BYTES = 256 * 1024;

function safeName(agentName: string): string {
  // 带哈希的安全名（等长中文名不碰撞，见 agent-dir-name.ts）
  return safeAgentDirName(agentName);
}

function logPath(agentName: string): string {
  return join(LOG_DIR(), safeName(agentName) + ".log");
}

export function appendTerminalLog(agentName: string, runId: string, exitCode: number | null, text: string): void {
  try {
    mkdirPrivateSync(LOG_DIR());
    const path = logPath(agentName);
    const header =
      `\n\n═══════════════════════════════════════════════════\n` +
      `run ${runId.slice(0, 8)} · 结束于 ${new Date().toLocaleString("zh-CN")} · exit=${exitCode ?? "?"}\n` +
      `═══════════════════════════════════════════════════\n\n`;
    // P1.15：落盘前脱敏——agent 可能把自己的 scoped token echo 到终端输出
    appendFileSync(path, header + redactSecrets(text), "utf-8");
    // 体积控制：超限则截断保留尾部
    const size = statSync(path).size;
    if (size > MAX_FILE_BYTES) {
      const content = readFileSync(path, "utf-8");
      writeFileSync(path, content.slice(-KEEP_FILE_BYTES), "utf-8");
    }
  } catch {
    /* 日志落盘是 best-effort，不影响退出清理链 */
  }
}

/**
 * P1-8：headless 回合 transcript 落盘——复用同一 `.slock/terminal-logs/<agent>.log`、
 * 同套脱敏与 512KB→256KB 滚动裁剪，使 `terminal:history` 在 daemon 重启后也能回看
 * headless 历史（此前仅冻结 PTY exit 写此文件）。
 */
export function appendHeadlessTurnLog(agentName: string, turnSummary: string, transcript: string): void {
  if (!transcript.trim()) return;
  try {
    mkdirPrivateSync(LOG_DIR());
    const path = logPath(agentName);
    const header =
      `\n\n───────────────────────────────────────────────────\n` +
      `turn · ${new Date().toLocaleString("zh-CN")} · ${turnSummary}\n` +
      `───────────────────────────────────────────────────\n`;
    appendFileSync(path, header + redactSecrets(transcript) + "\n", "utf-8");
    const size = statSync(path).size;
    if (size > MAX_FILE_BYTES) {
      const content = readFileSync(path, "utf-8");
      writeFileSync(path, content.slice(-KEEP_FILE_BYTES), "utf-8");
    }
  } catch {
    /* best-effort 旁路，不影响回合主链路 */
  }
}

/** 读日志尾部（默认最多 200KB 文本），文件不存在返回空串 */
export function readTerminalLogTail(agentName: string, maxChars = 200_000): string {
  try {
    const path = logPath(agentName);
    if (!existsSync(path)) return "";
    const content = readFileSync(path, "utf-8");
    return content.length > maxChars ? content.slice(-maxChars) : content;
  } catch {
    return "";
  }
}
