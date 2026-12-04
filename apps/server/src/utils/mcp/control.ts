import { timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import { canvasOperations } from "@toonflow/tool-canvas/runtime";
import conf from "@/utils/conf";
import { isMobileLinkRequest } from "@/utils/mobileLink";
import { getRuntimePlatform } from "@/lib/platform";

export const controlStateSchema = z.object({
  directory: z.string().max(4096).nullable(),
  canvasId: z.string().max(256).nullable(),
  canvasIds: z.array(z.string().min(1).max(256)).max(10000).optional(),
  panel: z.string().max(32),
  projectList: z.array(z.object({ directory: z.string().max(4096), name: z.string().max(256), lastOpenedAt: z.number() })).max(1000),
  tools: z.array(z.object({
    nodeId: z.string().max(256), name: z.templateLiteral(["node:", z.string()]), nodeLabel: z.string().max(200).optional(),
    description: z.string().max(4000), parameters: z.record(z.string(), z.json()),
  })).max(10000),
}).passthrough();

type ControlState = z.infer<typeof controlStateSchema>;
type ControlResult = { result?: unknown; error?: string };
type Connection = {
  id: string; state: ControlState; revision: number; response: Response; signal: AbortSignal;
  pending: Map<string, { parallel: boolean; finish(result: ControlResult): void; startedAt: number }>;
  /** [2026-11-10] 最近一次收到前端 state/result 上报的时间。用来判断页面是否还活着。 */
  lastSeenAt: number;
  /** [2026-11-10] 建立时间。用于判定"从没上报过 state 的僵尸连接"。 */
  createdAt: number;
};
// ACT: 控制连接只属于当前单进程，重连重新注册，不持久化运行中的命令。
const connections = new Map<string, Connection>();

export function getMcpSettings() {
  const value = conf.get("settings", {}).mcp as { enabled?: unknown; token?: unknown; port?: unknown } | undefined;
  return {
    enabled: value?.enabled === true,
    token: typeof value?.token === "string" ? value.token : "",
    port: typeof value?.port === "number" && Number.isInteger(value.port) && value.port >= 1 && value.port <= 65535 ? value.port : 10588,
  };
}

function allowedHost(req: Request) {
  return req.res?.locals.multiTenantWeb === true || isMobileLinkRequest(req) || !getRuntimePlatform().requiresLocalHost || ["localhost", "127.0.0.1", "[::1]"].includes(req.hostname);
}

export function getAppOrigin(req: Request) {
  const source = req.get("origin") ?? req.get("referer");
  if (!source || !allowedHost(req)) throw Object.assign(new Error("只允许 Toonflow 页面访问控制连接"), { status: 403 });
  let url: URL;
  try { url = new URL(source); }
  catch { throw Object.assign(new Error("页面来源无效"), { status: 403 }); }
  if (!["http:", "https:"].includes(url.protocol) || url.host !== req.get("host")) throw Object.assign(new Error("页面来源与服务地址不一致"), { status: 403 });
  return url.origin;
}

export function authorizeMcp(req: Request) {
  const { enabled, token } = getMcpSettings();
  if (!enabled || token.length < 32 || !allowedHost(req)) return false;
  const actual = Buffer.from(req.get("authorization") ?? "");
  const expected = Buffer.from(`Bearer ${token}`);
  if (req.get("origin")) {
    try { getAppOrigin(req); } catch { return false; }
  }
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export function assertAppRequest(req: Request) {
  getAppOrigin(req);
  if (req.get("x-toonflow-workspace") !== "1") throw Object.assign(new Error("只允许 Toonflow 页面访问控制连接"), { status: 403 });
}

export function assertControlRequest(req: Request) {
  assertAppRequest(req);
  if (!authorizeMcp(req)) throw Object.assign(new Error("MCP 未开启或访问凭证无效"), { status: 403 });
}

export function listConnections() {
  // ACT[2026-11-20]: 带出 lastSeenAt —— 判断"哪条连接还活着"的唯一硬证据，
  // 关闭重复连接时靠它决定保留哪条，不能只看节点数（页面刚重连时节点数都是 0）。
  return [...connections.values()].map(({ id, state, lastSeenAt, createdAt }) => ({ id, state, lastSeenAt, createdAt }));
}

export function getConnection(id?: string, directory?: string) {
  if (id) {
    const connection = connections.get(id);
    if (!connection) throw new Error("Toonflow 页面已断开，请重新调用 getAppState");
    return connection;
  }
  const matches = [...connections.values()].filter(item => !directory || item.state.directory === directory);
  if (matches.length > 1) throw new Error("存在多个 Toonflow 页面，请用 target.connectionId 指定操作目标");
  return matches[0];
}

export function connectControl(id: string, response: Response) {
  // [2026-11-10 本机定制] 同 id 重连时先清掉旧连接，而不是抛 409。
  // 为什么：页面刷新会用同一个 connectionId 重新注册（前端 id 存在 sessionStorage），
  // 旧连接在服务端还没收到 close 事件（浏览器复用 TCP / 事件延迟），于是永久占着 Map，
  // 表现为 getAppState 列出多条同项目连接、旧连接 pending 卡死后续所有控制命令。
  if (connections.has(id)) {
    const stale = connections.get(id)!;
    connections.delete(id);
    try {
      for (const call of stale.pending.values()) call.finish({ error: "连接已被新页面接管，操作已取消" });
      stale.signal.dispatchEvent?.(new Event("abort"));
    } catch { /* 旧连接收尾失败不影响新连接 */ }
  }
  const lifetime = new AbortController();
  const now = Date.now();
  const connection: Connection = { id, response, signal: lifetime.signal, revision: 0, pending: new Map(), state: { directory: null, canvasId: null, panel: "home", projectList: [], tools: [] }, createdAt: now, lastSeenAt: now };
  response.set({ "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
  response.flushHeaders();
  connections.set(id, connection);
  response.write(`data: ${JSON.stringify({ type: "ready" })}\n\n`);
  const heartbeat = setInterval(() => response.write(": keepalive\n\n"), 20000);
  const socket = response.socket;
  const close = () => {
    clearInterval(heartbeat);
    response.off("close", close);
    socket?.off("close", close);
    if (connections.get(id) === connection) connections.delete(id);
    for (const call of connection.pending.values()) call.finish({ error: "Toonflow 页面已断开，操作已取消" });
    lifetime.abort(new Error("Toonflow 页面已断开，操作已取消"));
  };
  response.once("close", close);
  socket?.once("close", close);
}

/**
 * [2026-11-10 本机定制 v2] 清理僵尸连接。
 *
 * 旧版只判 res.destroyed/writableEnded —— 实测无效：页面关闭/退出画布后，
 * SSE 响应在服务端仍是"可写"状态（nginx 与浏览器复用长连接，close 事件不来），
 * 于是这些连接永远删不掉，攒到 6 条后新命令随机落到死连接上，报「控制命令已取消或超时」。
 *
 * 现在按"这个连接还能不能干活"判，四条任一命中即摘：
 *   ① 响应对象已毁 / 已结束（原有）
 *   ② 从建立到现在超过 90 秒，但前端一次 state 都没上报过（正常页面 1 秒内必报）
 *   ③ 超过 120 秒没有任何 state/result 上报（正常页面每有变化就报，静止也会随心跳保活）
 *   ④ pending 已挂着超过 150 秒（前端 callControl 硬超时是 120s，超了必是死局）
 */
export function pruneStaleConnections() {
  const now = Date.now();
  for (const [id, connection] of connections) {
    const res = connection.response;
    const idleMs = now - connection.lastSeenAt;
    const ageMs = now - connection.createdAt;
    const pendingMs = connection.pending.size ? Math.max(...[...connection.pending.values()].map(call => now - call.startedAt)) : 0;
    const dead =
      res.destroyed || res.writableEnded
      || (ageMs > 90_000 && connection.lastSeenAt === connection.createdAt)
      || idleMs > 120_000
      || pendingMs > 150_000;
    if (!dead) continue;
    connections.delete(id);
    try {
      for (const call of connection.pending.values()) call.finish({ error: "页面连接已失效，操作已取消" });
      connection.signal.dispatchEvent?.(new Event("abort"));
      res.end();
    } catch { /* 忽略收尾异常 */ }
  }
}

const pruneTimer = setInterval(pruneStaleConnections, 20_000);
pruneTimer.unref?.();

/**
 * [2026-11-20 本机定制] 主动关闭一条控制连接。
 *
 * 为什么：页面刷新、换标签、切项目都会在服务端注册新 connectionId，
 * 旧连接只要 SSE 不断就一直留在 Map 里；两条同项目连接会让 getConnection
 * 直接抛「存在多个 Toonflow 页面」，而工具里没有关闭连接的出口，只能重启服务。
 * 这里给出口工具一个最小实现：摘 Map → 结束 pending → 断 SSE → abort。
 */
export function closeConnection(id: string) {
  const connection = connections.get(id);
  if (!connection) return false;
  connections.delete(id);
  try {
    for (const call of connection.pending.values()) call.finish({ error: "连接已被控制命令关闭，操作已取消" });
    connection.signal.dispatchEvent?.(new Event("abort"));
  } catch { /* 旧连接收尾失败不影响关闭结果 */ }
  try { connection.response.end(); } catch { /* 响应已结束则忽略 */ }
  return true;
}

export function updateControlState(id: string, revision: number, state: ControlState) {
  const connection = getConnection(id)!;
  connection.lastSeenAt = Date.now();   // [2026-11-10] 前端还活着的心跳证据
  if (revision <= connection.revision) return;
  connection.revision = revision;
  connection.state = state;
}

export function finishControlCall(connectionId: string, callId: string, result: ControlResult) {
  const connection = getConnection(connectionId)!;
  const call = connection.pending.get(callId);
  if (!call) throw Object.assign(new Error("控制命令已取消或不存在"), { status: 404 });
  call.finish(result);
}

export function callControl(connectionId: string, name: string, args: Record<string, unknown>, signal: AbortSignal, directory?: string, canvasId?: string) {
  signal.throwIfAborted();
  const connection = getConnection(connectionId)!;
  const canvasOperation = canvasOperations.some(operation => operation.name === name);
  const parallel = canvasOperation && !["addCanvas", "switchCanvas", "renameCanvas"].includes(name);
  // ACT: 画布实例负责各自排队；切换、重命名及应用操作仍独占页面，避免改变并行调用的工作环境。
  if (connection.pending.size && (!parallel || [...connection.pending.values()].some(call => !call.parallel))) throw new Error("此页面正在执行另一条控制命令，请等待完成");
  if (directory && connection.state.directory !== directory) throw new Error("工作区已切换，请重新调用 getAppState");
  if (canvasOperation) canvasId = name !== "switchCanvas" && typeof args.canvasId === "string" ? args.canvasId : canvasId ?? connection.state.canvasId ?? undefined;
  const callId = crypto.randomUUID();
  return new Promise<unknown>((resolve, reject) => {
    const finish = ({ result, error }: ControlResult) => {
      if (!connection.pending.delete(callId)) return;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      if (error !== undefined) reject(new Error(error));
      else resolve(result);
    };
    const abort = () => {
      try { if (!connection.response.destroyed) connection.response.write(`data: ${JSON.stringify({ type: "cancel", callId })}\n\n`); }
      catch (error) { finish({ error: error instanceof Error ? error.message : "发送取消命令失败" }); return; }
      finish({ error: "控制命令已取消或超时" });
    };
    // ACT: A2A/MCP 的转写与 Agent 共用浏览器 ASR 超时，避免长音频在两分钟时被截断。
    const timer = name === "transcribeAudio" ? undefined : setTimeout(abort, name === "developPlugin" ? 360000 : 120000);
    connection.pending.set(callId, { parallel, finish, startedAt: Date.now() });
    signal.addEventListener("abort", abort, { once: true });
    try { connection.response.write(`data: ${JSON.stringify({ type: "call", callId, name, args, directory, canvasId })}\n\n`); }
    catch (error) { finish({ error: error instanceof Error ? error.message : "发送控制命令失败" }); }
  });
}

for (const key of ["settings.mcp.enabled", "settings.mcp.token"] as const) conf.onDidChange(key, () => {
  for (const connection of connections.values()) {
    for (const call of connection.pending.values()) call.finish({ error: "MCP 设置已修改，控制命令已取消" });
    connection.response.end();
  }
  connections.clear();
});
