import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import http from "node:http";
import net from "node:net";

/**
 * CodeBuddy ACP over HTTP 传输层（照抄 agents-to-feishu/src/providers/workbuddy.ts 的成熟实现）。
 *
 * codebuddy 2.16x 起 `--acp` 的 stdio 通道已废，ACP 走 streamable-http：
 *   spawn `codebuddy --serve --port <p> --host 127.0.0.1`
 *   POST /api/v1/acp/connect                    → connectionId
 *   POST /api/v1/acp（header acp-connection-id）→ JSON-RPC，响应是 SSE 长连
 * 常驻一份 serve，判活复用；进程死了在途请求立刻以 error 唤醒，下一轮 ensure() 自动重建。
 *
 * 这里只管进程与 JSON-RPC，不认识 Toonflow 的 AgentEvent —— 事件映射留在 codebuddy.ts。
 */

export type AcpFrame = Record<string, unknown>;
export type AcpUpdateHandler = (update: AcpFrame) => void;
export type AcpResult = Record<string, unknown>;

export type AcpTransportOptions = {
  cli: string;
  port: number;
  host?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  permissionMode?: string;
  log?: (message: string) => void;
};

type Pending = { resolve: (value: AcpResult) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout };

export class AcpTransport {
  private child: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private connId = "";
  private idc = 0;
  private readonly pend = new Map<number, Pending>();
  /** sessionId → 本轮收流回调。session/update 按 params.sessionId 路由；没有 sessionId 时回落到唯一在跑的那路。 */
  private readonly collectors = new Map<string, AcpUpdateHandler>();
  private readonly opts: AcpTransportOptions;
  private disposed = false;

  constructor(options: AcpTransportOptions) {
    this.opts = options;
  }

  private get host() {
    return this.opts.host || "127.0.0.1";
  }

  private log(message: string) {
    this.opts.log?.(message);
  }

  /** 起/复用常驻 serve：进程活着 + connectionId 有效就直接复用。 */
  async ensure(): Promise<void> {
    if (this.disposed) throw new Error("CodeBuddy ACP 传输层已销毁");
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && this.connId) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.start();
    try {
      await this.startPromise;
    } finally {
      // 🔴 close 回调必须有 else 分支清 startPromise（workbuddy.ts 踩过的永久悬挂坑），
      //    这里用 finally 兜底：起失败/进程已死时清空，否则下一轮会 await 一个死 promise 永挂。
      if (!this.child || this.child.exitCode !== null || this.child.signalCode !== null || !this.connId) this.startPromise = null;
    }
  }

  private async start(): Promise<void> {
    this.killPort();
    const args = [
      "--serve",
      "--port", String(this.opts.port),
      "--host", this.host,
      "--permission-mode", this.opts.permissionMode || "bypassPermissions",
      // 只绑 127.0.0.1 供本进程直连，没有浏览器会话可带 token；不开 none 会被 auth 挡死。
      "--auth", "none",
    ];
    const env: NodeJS.ProcessEnv = { ...this.opts.env, CODEBUDDY_GATEWAY_AUTH: "none" };
    const proc = spawn(this.opts.cli, args, { cwd: this.opts.cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    this.child = proc;
    let stderr = "";
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", () => { /* 启动横幅，丢弃 */ });
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-4000);
      this.log(`serve stderr: ${chunk.trim().slice(0, 300)}`);
    });
    proc.on("error", (error) => {
      this.log(`serve 启动失败: ${error.message}`);
      this.resetChild(proc);
    });
    proc.on("exit", (code) => {
      this.log(`serve 退出 code=${code} ${stderr ? `stderr尾=${stderr.slice(-300)}` : ""}`);
      if (this.child === proc) {
        this.failAll(`CodeBuddy serve 已退出 code=${code}`);
        this.child = null;
        this.connId = "";
        this.startPromise = null;
      }
    });

    const ready = await this.waitPort(40, 500);
    if (!ready) {
      this.resetChild(proc);
      throw new Error(`CodeBuddy serve 端口 ${this.opts.port} 起不来`);
    }
    this.connId = await this.connect();
    const init = await this.rpc("initialize", { protocolVersion: 1, clientCapabilities: {} }, 30_000);
    if (!init.result) {
      this.resetChild(proc);
      throw new Error("CodeBuddy ACP initialize 失败");
    }
    this.log(`serve 就绪 port=${this.opts.port} connectionId=${this.connId}`);
  }

  private waitPort(attempts: number, intervalMs: number): Promise<boolean> {
    const probe = () => new Promise<boolean>((resolve) => {
      const socket = new net.Socket();
      socket.setTimeout(800);
      socket.on("connect", () => { socket.destroy(); resolve(true); });
      socket.on("error", () => resolve(false));
      socket.on("timeout", () => { socket.destroy(); resolve(false); });
      socket.connect(this.opts.port, this.host);
    });
    return (async () => {
      for (let i = 0; i < attempts; i++) {
        if (this.disposed) return false;
        if (await probe()) return true;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
      return false;
    })();
  }

  private connect(): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = http.request({
        host: this.host, port: this.opts.port, path: "/api/v1/acp/connect", method: "POST",
        headers: { "Content-Type": "application/json", "x-codebuddy-request": "1" },
      }, (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => { body += chunk; });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(body) as { connectionId?: string };
            if (parsed.connectionId) resolve(parsed.connectionId);
            else reject(new Error(`ACP connect 无 connectionId: ${body.slice(0, 160)}`));
          } catch (error) {
            reject(new Error(`ACP connect 解析失败: ${String(error)}`));
          }
        });
      });
      req.on("error", reject);
      req.end();
    });
  }

  private acpPost(): http.ClientRequest {
    return http.request({
      host: this.host, port: this.opts.port, path: "/api/v1/acp", method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "x-codebuddy-request": "1",
        "acp-connection-id": this.connId,
      },
    });
  }

  /** 发一个 JSON-RPC 请求。响应是 SSE 长连：本请求的 result 帧 resolve，期间通知帧分发出去。 */
  rpc(method: string, params: Record<string, unknown>, timeoutMs?: number): Promise<AcpResult> {
    return new Promise((resolve, reject) => {
      if (this.disposed) return reject(new Error("CodeBuddy ACP 传输层已销毁"));
      if (!this.connId) return reject(new Error("CodeBuddy ACP 未连接"));
      const id = ++this.idc;
      const pending: Pending = { resolve, reject };
      this.pend.set(id, pending);
      if (timeoutMs && timeoutMs > 0) {
        pending.timer = setTimeout(() => {
          if (!this.pend.has(id)) return;
          this.pend.delete(id);
          reject(new Error(`${method} 超时 ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        pending.timer.unref?.();
      }
      const req = this.acpPost();
      req.on("response", (res) => {
        let buffer = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => {
          buffer += chunk;
          let index: number;
          while ((index = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, index).trim();
            buffer = buffer.slice(index + 1);
            if (!line.startsWith("data:")) continue;
            const payload = line.slice(5).trim();
            if (!payload) continue;
            let message: AcpFrame;
            try { message = JSON.parse(payload) as AcpFrame; } catch { continue; }
            if (typeof message.id === "number" && this.pend.has(message.id)) {
              const entry = this.pend.get(message.id)!;
              this.pend.delete(message.id);
              if (entry.timer) clearTimeout(entry.timer);
              entry.resolve(message);
            } else if (message.method) {
              this.onNotify(message);
            }
          }
        });
        res.on("error", (error) => {
          this.log(`ACP 响应流断开: ${String(error).slice(0, 160)}`);
          this.resetChild();
        });
      });
      req.on("error", (error) => {
        if (this.pend.has(id)) {
          this.pend.delete(id);
          if (pending.timer) clearTimeout(pending.timer);
          reject(new Error(`ACP 请求 ${method} 失败: ${String(error).slice(0, 160)}`));
        }
        this.resetChild();
      });
      req.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      req.end();
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.connId) return;
    const req = this.acpPost();
    req.on("response", (res) => { res.on("data", () => { /* drain */ }); res.on("end", () => { /* ignore */ }); });
    req.on("error", () => { /* 尽力送达 */ });
    try {
      req.write(JSON.stringify({ jsonrpc: "2.0", method, params }));
      req.end();
    } catch { /* 连接已断 */ }
  }

  private respond(id: unknown, result: AcpResult): void {
    if (!this.connId) return;
    const req = this.acpPost();
    req.on("response", (res) => { res.on("data", () => { /* drain */ }); res.on("end", () => { /* ignore */ }); });
    req.on("error", () => { /* 尽力送达 */ });
    try {
      req.write(JSON.stringify({ jsonrpc: "2.0", id, result }));
      req.end();
    } catch { /* 连接已断 */ }
  }

  private onNotify(message: AcpFrame): void {
    if (message.method === "session/update") {
      const params = (message.params ?? {}) as { sessionId?: string; update?: AcpFrame };
      const update = params.update ?? {};
      const handler = (params.sessionId && this.collectors.get(params.sessionId)) || this.soleCollector();
      handler?.(update);
      return;
    }
    if (message.method === "session/request_permission") {
      const options = ((message.params as { options?: Array<{ optionId?: string }> })?.options) ?? [];
      const allow = options.find((option) => /allow/i.test(String(option?.optionId || "")))?.optionId
        || options[0]?.optionId || "allow_once";
      // 应答结构必须是 { outcome: { outcome:'selected', optionId } }，字段名错了会被当拒绝。
      this.respond(message.id, { outcome: { outcome: "selected", optionId: allow } });
      return;
    }
    // `_codebuddy.ai/*` 是 CLI 内部通知（modResidentInvalidate 等），每轮都有，不刷日志。
    if (process.env.TOONFLOW_CODEBUDDY_ACP_DEBUG) this.log(`未处理的通知: ${String(message.method)}`);
  }

  private soleCollector(): AcpUpdateHandler | undefined {
    if (this.collectors.size !== 1) return undefined;
    return [...this.collectors.values()][0];
  }

  async newSession(cwd: string, mcpServers: unknown[]): Promise<string> {
    const response = await this.rpc("session/new", { cwd, mcpServers }, 120_000);
    const sessionId = String((response.result as { sessionId?: string })?.sessionId || "");
    if (!sessionId) throw new Error(`CodeBuddy ACP session/new 失败: ${JSON.stringify(response.error ?? {}).slice(0, 200)}`);
    return sessionId;
  }

  /** 恢复既有 ACP 会话；失败返回 false 由调用方决定新建。 */
  async loadSession(sessionId: string, cwd: string, mcpServers: unknown[]): Promise<boolean> {
    try {
      const response = await this.rpc("session/load", { sessionId, cwd, mcpServers }, 120_000);
      return !response.error;
    } catch (error) {
      this.log(`session/load 失败 ${sessionId.slice(0, 8)}: ${String(error).slice(0, 160)}`);
      return false;
    }
  }

  async setConfig(sessionId: string, configId: string, value: string): Promise<void> {
    try {
      const response = await this.rpc("session/set_config_option", { sessionId, configId, value }, 30_000);
      if (response.error) this.log(`set_config_option ${configId}=${value} 失败: ${JSON.stringify(response.error).slice(0, 160)}`);
    } catch (error) {
      // 配置项缺失不致命（旧版 CLI 可能没有 thought_level），继续跑。
      this.log(`set_config_option ${configId}=${value} 异常: ${String(error).slice(0, 160)}`);
    }
  }

  /**
   * 发一轮 prompt。响应只在回合结束才回，所以调用方必须在这里挂 onUpdate 后立刻消费事件，
   * 不能等 rpc 返回再读流 —— 那会把整条 SSE 堵死。
   */
  prompt(sessionId: string, text: string, onUpdate: AcpUpdateHandler): Promise<{ stopReason: string; error?: string }> {
    this.collectors.set(sessionId, onUpdate);
    return this.rpc("session/prompt", { sessionId, prompt: [{ type: "text", text }] })
      .then((response) => {
        const error = response.error as { message?: string } | undefined;
        if (error) return { stopReason: "error", error: error.message || JSON.stringify(error).slice(0, 300) };
        const result = (response.result ?? {}) as { stopReason?: string };
        return { stopReason: String(result.stopReason || "end_turn") };
      })
      .finally(() => {
        if (this.collectors.get(sessionId) === onUpdate) this.collectors.delete(sessionId);
      });
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  /** 主动丢弃当代 serve（用户停止后 CLI 不响应取消、或判定挂死时用），下一轮 ensure() 自动重建。 */
  restart(reason: string): void {
    this.log(`主动重建 serve: ${reason}`);
    this.resetChild();
  }

  /** 强杀整棵树（codebuddy 吞 SIGTERM，必须 taskkill /T /F）。 */
  private hardKill(proc: ChildProcess | null): void {
    if (!proc?.pid) return;
    try { execFileSync("taskkill.exe", ["/T", "/F", "/PID", String(proc.pid)], { stdio: "ignore" }); } catch { /* 已死 */ }
  }

  private killPort(): void {
    try {
      const out = execFileSync("netstat.exe", ["-ano"], { stdio: ["ignore", "pipe", "ignore"] }).toString();
      for (const line of out.split("\n")) {
        if (!line.includes(`:${this.opts.port} `) || !/LISTENING/.test(line)) continue;
        const pid = line.trim().split(/\s+/).pop();
        if (pid && /^\d+$/.test(pid) && Number(pid) !== process.pid) {
          try { execFileSync("taskkill.exe", ["/T", "/F", "/PID", pid], { stdio: "ignore" }); } catch { /* 已死 */ }
        }
      }
    } catch { /* 没占用无所谓 */ }
  }

  private resetChild(proc?: ChildProcess): void {
    const target = proc ?? this.child;
    if (proc && this.child !== proc) return;
    this.failAll("CodeBuddy serve 已断");
    if (target) this.hardKill(target);
    this.child = null;
    this.connId = "";
    this.startPromise = null;
  }

  private failAll(message: string): void {
    for (const [id, entry] of [...this.pend]) {
      this.pend.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(message));
    }
  }

  dispose(): void {
    this.disposed = true;
    this.collectors.clear();
    this.failAll("CodeBuddy ACP 传输层已销毁");
    this.hardKill(this.child);
    this.child = null;
    this.connId = "";
    this.startPromise = null;
  }
}
