import { describe, expect, it } from "vitest";
import { parseClaudeSlashCommand } from "../src/claude-slash-commands.js";

describe("claude-slash-commands（P1-9）", () => {
  it("解析 DM 直接命令与频道 @agent 前缀命令（大小写不敏感）", () => {
    expect(parseClaudeSlashCommand("/compact", "coder")).toEqual({
      command: "compact",
      args: "",
      rawLine: "/compact",
    });
    expect(parseClaudeSlashCommand("@coder /compact 只保留接口约定", "coder")).toEqual({
      command: "compact",
      args: "只保留接口约定",
      rawLine: "/compact 只保留接口约定",
    });
    expect(parseClaudeSlashCommand("@CODER: /CLEAR", "coder")).toEqual({
      command: "clear",
      args: "",
      rawLine: "/clear",
    });
  });

  it("拒绝未在白名单的命令、文件路径、多行文本与普通对话", () => {
    expect(parseClaudeSlashCommand("/cost", "coder")).toBeNull();
    expect(parseClaudeSlashCommand("/etc/hosts", "coder")).toBeNull();
    expect(parseClaudeSlashCommand("/compact\n第二行", "coder")).toBeNull();
    expect(parseClaudeSlashCommand("帮我 /compact 一下", "coder")).toBeNull();
    expect(parseClaudeSlashCommand("/compact", "coder", [])).toBeNull();
  });

  it("支持自定义白名单命令", () => {
    expect(parseClaudeSlashCommand("@coder /review PR#12", "coder", ["compact", "clear", "review"])).toEqual({
      command: "review",
      args: "PR#12",
      rawLine: "/review PR#12",
    });
  });
});
