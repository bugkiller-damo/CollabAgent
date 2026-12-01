import { isBridgeRuntime, normalizeRuntimeId } from "@collabagent/shared";

/**
 * WP11 + P0-2：「停止当前回合」按钮的可见性判定（纯函数——组件与测试共用）。
 *
 * 全部满足才显示：
 * - agent 档案 + 属主本人（server 侧同属主校验——非属主点了也会被静默丢）；
 * - live 状态为 working（有活动回合才有得停）；
 * - runtime 支持回合级取消：
 *   - Claude 常驻会话（P0-2 `control_request/interrupt`，原生支持，无需 entrypoint probe）；
 *   - 或 bridge runtime 且当前 entrypoint 声明 `capabilities.cancel === true`。
 * 缺一即藏——不可取消的形态不给出会产生「点了没用」错觉的按钮。
 */
export function canCancelTurn(input: {
  isAgent: boolean;
  ownedByMe: boolean;
  runtime?: string;
  status?: string | null;
  capabilities?: Record<string, unknown> | null;
}): boolean {
  if (input.isAgent !== true || input.ownedByMe !== true || input.status !== "working") {
    return false;
  }
  if (normalizeRuntimeId(input.runtime) === "claude") {
    return true;
  }
  return isBridgeRuntime(input.runtime) && input.capabilities?.cancel === true;
}

/** WP11：控制帧组包——集中在此，组件与测试共用同一形状 */
export function buildCancelTurnFrame(agentId: string): { type: "agent:cancel-turn"; agentId: string } {
  return { type: "agent:cancel-turn", agentId };
}
