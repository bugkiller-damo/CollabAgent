import type { WsToDaemonMessage } from "@collabagent/shared";
import { handleAgentDuty, handleAgentStart, handleAgentStop } from "./agent.js";
import { handleAgentDeliver } from "./deliver.js";
import { handlePing } from "./ping.js";
import { handleReminderFire } from "./reminder.js";
import { handleTerminalHistory, handleTerminalResize, handleTerminalUnwatch, handleTerminalWatch } from "./terminal.js";
import type { HandlerContext } from "./types.js";
import { handleWorkspaceRead } from "./workspace.js";

export { parseWsToDaemonMessage } from "./inbound.js";
export type { HandlerContext } from "./types.js";

export async function dispatchDaemonMessage(ctx: HandlerContext, msg: WsToDaemonMessage): Promise<void> {
  switch (msg.type) {
    case "agent:start":
      handleAgentStart(ctx, msg);
      break;
    case "agent:deliver":
      await handleAgentDeliver(ctx, msg);
      break;
    case "agent:stop":
      handleAgentStop(ctx, msg);
      break;
    case "agent:cancel-turn":
      // WP11：停止当前回合——runtime 侧解析 agentId → 常驻会话 → turn.cancel；
      // 无会话/不支持 runtime → no-op（与其他控制帧同纪律，不报错）。
      if (msg.agentId) {
        try {
          await ctx.runtime.cancelTurn(msg.agentId);
        } catch (err) {
          console.warn(`[Daemon] cancel-turn failed: ${(err as Error)?.message}`);
        }
      }
      break;
    case "agent:duty":
      handleAgentDuty(ctx, msg);
      break;
    case "reminder.fire":
      await handleReminderFire(ctx, msg);
      break;
    case "terminal:watch":
      handleTerminalWatch(ctx, msg);
      break;
    case "terminal:history":
      handleTerminalHistory(ctx, msg);
      break;
    case "terminal:unwatch":
      handleTerminalUnwatch(ctx, msg);
      break;
    case "terminal:resize":
      handleTerminalResize(ctx, msg);
      break;
    case "workspace:read":
      handleWorkspaceRead(ctx, msg);
      break;
    case "interrupt:dismiss":
      // 批次 C（P1.4）+ P0-2：web 审批面驳回——若有 Claude 活跃 in-flight 审批先发 deny 解挂，
      // 再删本地持久化 pending 记录（resumeToken 随记录作废，触发 onChange 回推快照）。
      if (msg.agentId && msg.conversationId) {
        try {
          ctx.runtime.dismissInterrupt?.(msg.agentId, msg.conversationId);
          ctx.runtime.__getInterruptStore().delete(msg.agentId, msg.conversationId);
        } catch (err) {
          console.warn(`[Daemon] interrupt dismiss failed: ${(err as Error)?.message}`);
        }
      }
      break;
    case "interrupt:resolve":
      // WP10：审批面结构化决定——runtime 侧校验 pending（不消费）+ 入队
      // resolve 硬边界条目；approver 由 server 注入，进回合 source.sender。
      if (msg.agentId && msg.conversationId && msg.interruptId) {
        try {
          await ctx.runtime.resolveInterrupt(
            msg.agentId,
            msg.conversationId,
            msg.interruptId,
            msg.decision,
            msg.approver,
          );
        } catch (err) {
          console.warn(`[Daemon] interrupt resolve failed: ${(err as Error)?.message}`);
        }
      }
      break;
    case "ping":
      handlePing(ctx);
      break;
    case "connected":
      break;
  }
}
