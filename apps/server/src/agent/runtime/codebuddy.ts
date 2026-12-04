import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { statSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, StopReason, TextContent, ThinkingContent, ToolCall, ToolResultMessage, Usage, UserMessage } from "@earendil-works/pi-ai";
import type { CanvasContext, QuestionAnswer, QuestionRequest } from "@toonflow/tools-scaffold/runtime";
import type { AgentEvent, AgentMention } from "@/agent/runtime/types";
import { createQuestionContext, registerExternalAsker } from "@/agent/bridge/question";
import type { ThinkingLevel } from "@/lib/modelReasoning";
import { AcpTransport, type AcpFrame } from "@/agent/runtime/codebuddy-acp";

/**
 * CodeBuddy 引擎：把 Toonflow 的 agent 循环外包给本机 codebuddy.exe（multica 同款跑法）。
 *
 * 与 pi-coding-agent 的 ModelRuntime 不同，这里 spawn 一个完整 agent 进程：
 *  - 每个工作目录写 CODEBUDDY.md（人设/规矩/工具说明），codebuddy 靠 cwd 自动发现；
 *  - Toonflow 自己的 55 个 MCP 工具通过 toonflow-mcp-bridge.js 挂进去；
 *  - stdin/stdout 走 stream-json，事件转成 Toonflow 的 AgentEvent；
 *  - --port 0 必须带：本机 WorkBuddy 会话的 CLI 常驻 127.0.0.1:51000，不带会 EADDRINUSE。
 *
 * 运行中的「中途插队」：收到 steer 消息时杀掉当前子进程，带 --resume 把消息作为下一轮输入重开；
 * followUp 则等当前轮结束后再以 --resume 续跑。会话文件由本文件补写（codebuddy 自己不会写 Toonflow 的 jsonl）。
 */

const MARKER_BEGIN = "<!-- BEGIN TOONFLOW-CODEBUDDY (auto-managed; do not edit) -->";
const MARKER_END = "<!-- END TOONFLOW-CODEBUDDY -->";
const DEFAULT_CLI = "C:\\Users\\oadan\\bin\\codebuddy.exe";
const DEFAULT_NODE = "C:/Program Files/nodejs/node.exe";
const DEFAULT_BRIDGE = "C:/D/opt/Toonflow/adapter/toonflow-mcp-bridge.js";
const DEFAULT_DATA_DIR = "C:\\D\\opt\\Toonflow\\data";
const SESSION_MAP = ".agent/codebuddy-sessions.json";
/** 常驻 serve 的默认端口/cwd（可用环境变量覆盖）。与 agents-to-feishu 的 1875x 段错开。 */
const DEFAULT_ACP_PORT = 18570;
const DEFAULT_ACP_CWD = "C:\\D\\opt";

/**
 * 传输通路开关：默认走 ACP 常驻（冷启动一次性 2 秒，之后每轮无进程开销）；
 * 设 TOONFLOW_CODEBUDDY_TRANSPORT=spawn 可原样退回「每轮 spawn 一个 CLI」的老逻辑。
 */
function useAcpTransport(): boolean {
  return (process.env.TOONFLOW_CODEBUDDY_TRANSPORT || "acp").trim().toLowerCase() !== "spawn";
}

/** 进程级单例：整个 server 共用一份常驻 serve（判活复用、崩溃自动重建都在 AcpTransport 里）。 */
let acpTransport: AcpTransport | null = null;
function getAcpTransport(cli: string): AcpTransport {
  if (!acpTransport) {
    acpTransport = new AcpTransport({
      cli,
      port: Number(process.env.TOONFLOW_CODEBUDDY_ACP_PORT || DEFAULT_ACP_PORT),
      cwd: process.env.TOONFLOW_CODEBUDDY_ACP_CWD || DEFAULT_ACP_CWD,
      env: cleanEnv(),
      permissionMode: process.env.TOONFLOW_CODEBUDDY_PERMISSION || "bypassPermissions",
      log: (message) => console.log(`[codebuddy-acp] ${message}`),
    });
    // server 正常退出/被 nssm 停掉时把 serve 一起带走，别留孤儿进程占着 18570。
    process.once("exit", () => { try { acpTransport?.dispose(); } catch { /* 退出阶段尽力就好 */ } });
  }
  return acpTransport;
}

let lastRunId = "";
/** 给积分看板用：最近一次 codebuddy run 的标记，官方账按这个串切出本轮扣分。 */
export function getLastCodebuddyRunId() {
  return lastRunId;
}

/** 每轮 run 的元数据。真实扣分由 codebuddyCredits.ts 从 CLI 会话记录里现算，不猜、不乘倍率。 */
export type CodeBuddyRunRecord = {
  runId: string;
  sessionId: string;
  modelId: string;
  at: number;
  startedAt: number;
};
// 🔴 轮次记录落盘：以前只存内存，服务一重启 turns 清空 → 界面「本轮」变 —，
//    免费模型（hy3）该显示的 0 分也跟着没了。落盘后重启照样能对上官方账。
const codebuddyRuns: CodeBuddyRunRecord[] = loadCodebuddyRuns();
export function getCodebuddyRuns() {
  return codebuddyRuns.slice();
}
function runsFile() { return join(dataDir(), "codebuddyRuns.json"); }
function loadCodebuddyRuns(): CodeBuddyRunRecord[] {
  try {
    const value: unknown = JSON.parse(readFileSync(runsFile(), "utf8"));
    return Array.isArray(value) ? (value as CodeBuddyRunRecord[]).slice(0, 50) : [];
  } catch { return []; }
}
function saveCodebuddyRuns() {
  try {
    mkdirSync(dataDir(), { recursive: true });
    writeFileSync(runsFile(), JSON.stringify(codebuddyRuns.slice(0, 50)), "utf8");
  } catch { /* 落盘失败不影响对话 */ }
}

/** 运行中收到的新消息（steer=插队立即处理 / followUp=本轮结束后处理）。 */
export type CodebuddyQueuedInput = { id: string; prompt: string; mode: "steer" | "followUp" };
type ActiveCodebuddyRun = {
  runId: string;
  sessionFile: string;
  steer: CodebuddyQueuedInput[];
  followUp: CodebuddyQueuedInput[];
  interrupt: () => void;
};
const activeCodebuddyRuns = new Map<string, ActiveCodebuddyRun>();
export function getActiveCodebuddyRun(sessionFile: string) {
  return activeCodebuddyRuns.get(sessionFile);
}
export function enqueueCodebuddyInput(sessionFile: string, input: CodebuddyQueuedInput) {
  const run = activeCodebuddyRuns.get(sessionFile);
  if (!run) return undefined;
  if (input.mode === "steer") { run.steer.push(input); run.interrupt(); }
  else run.followUp.push(input);
  return run;
}

export type CodeBuddyAgentOptions = {
  prompt: string;
  attachments?: { path?: string; name?: string; mimeType?: string; content?: string }[];
  mentions?: AgentMention[];
  cwd: string;
  providerId: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  sessionFile?: string;
  runId?: string;
  canvas?: CanvasContext;
  signal?: AbortSignal;
  onCancel?: () => void;
};

type SessionMap = Record<string, string>;

function dataDir() {
  return process.env.TOONFLOW_DATA_DIR || DEFAULT_DATA_DIR;
}

// 从 Toonflow 的 settings.json 按 modelId 取该模型的真实上下文窗口。
// 之前硬编码 192000 会把所有模型的窗口都按 192000 算，百分比是错的；
// settings.json 里每个 customProvider 模型都配了 contextWindow（如 dsv4.1f=192000、个别=1000000）。
let contextWindowCache: { mtime: number; map: Map<string, number> } | null = null;
function modelContextWindow(modelId: string): number {
  const p = join(dataDir(), "settings.json");
  try {
    const mtime = statSync(p).mtimeMs;
    if (!contextWindowCache || contextWindowCache.mtime !== mtime) {
      const data = JSON.parse(readFileSync(p, "utf8")) as {
        settings?: { customProviders?: Array<{ id: string; models?: Array<{ id: string; contextWindow?: number }> }> };
      };
      const map = new Map<string, number>();
      for (const cp of data.settings?.customProviders ?? []) {
        for (const m of cp.models ?? []) {
          if (typeof m.contextWindow === "number") map.set(m.id, m.contextWindow);
        }
      }
      contextWindowCache = { mtime, map };
    }
    return contextWindowCache.map.get(modelId) ?? 192000;
  } catch {
    return 192000;
  }
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // WorkBuddy 桌面会话会把 CODEBUDDY_*/WORKBUDDY_* 注入子进程，
  // 不清掉会让新 CLI 试图复用同一个 gateway/会话（51000 冲突、串会话）。
  for (const key of Object.keys(env)) {
    if (/^WORKBUDDY_/.test(key) || /^CODEBUDDY_(SESSION_ID|CONVERSATION|MCP_CONFIG|HOST|GATEWAY|A2A_|APPROVAL|PROMPT|COMMAND)/.test(key)) delete env[key];
  }
  // 🔴 nssm 服务 toonflow 跑在 LocalSystem，USERPROFILE 被指到 Toonflow\data\profile。
  // codebuddy CLI 的登录态在老大用户目录，不显式指回去会报「未登录」，agent 直接废。
  const home = process.env.TOONFLOW_CODEBUDDY_HOME || "C:\\Users\\oadan";
  env.USERPROFILE = home;
  env.HOMEDRIVE = home.slice(0, 2);
  env.HOMEPATH = home.slice(2);
  env.APPDATA = `${home}\\AppData\\Roaming`;
  env.LOCALAPPDATA = `${home}\\AppData\\Local`;
  env.CODEBUDDY_CONFIG_DIR = process.env.TOONFLOW_CODEBUDDY_CONFIG_DIR || `${home}\\.codebuddy`;
  return env;
}

async function readSessionMap(cwd: string): Promise<SessionMap> {
  try {
    return JSON.parse(await readFile(join(cwd, SESSION_MAP), "utf8")) as SessionMap;
  } catch {
    return {};
  }
}

async function writeCodebuddyMd(cwd: string) {
  const path = join(cwd, "CODEBUDDY.md");
  let existing = "";
  try {
    if ((await stat(path)).isFile()) existing = await readFile(path, "utf8");
  } catch { /* 首次运行没有这个文件 */ }
  if (existing && !existing.includes(MARKER_BEGIN)) {
    await writeFile(`${path}.bak-${Date.now()}`, existing, "utf8");
  }
  let rules = "";
  try {
    rules = await readFile(join(dataDir(), "AGENTS.md"), "utf8");
  } catch { /* 全局规范可选 */ }
  const body = [
    MARKER_BEGIN,
    "# Toonflow Agent（CodeBuddy 引擎驱动）",
    "",
    "你是 Toonflow 工作台里的 agent。画布、文档、文件、媒体生成、技能、提示词配方、记忆都由 MCP 提供：",
    "- `toonflow`：55 个工具，操作当前画布/项目一律用它，不要自己猜文件路径。",
    "- `openmem`：老大的偏好、规矩、本机环境、过往项目，动手前先查，不许凭印象猜。",
    "",
    `工作目录：${cwd}`,
    // 🔴 这一行必须永远固定，绝不能写入 canvas.id 之类的动态值。
    //    本文件会被 codebuddy 收进 system prompt（在内置指令+工具定义之后、对话历史之前），
    //    一旦它每轮都变，40 万 token 的对话历史前缀缓存全部作废，一轮首跳从 0.4 分变 11 分
    //    （2026-11-07 实测：缓存命中每次精准停在 25600 = 本文件之前的长度）。
    //    画布 id 改放在本轮 user message 末尾（见 buildPrompt），不影响任何前缀。
    "当前画布：见本轮消息末尾的 [当前画布 xxx]；没有就用 toonflow 的 getAppState 查 connectionId。",
    "",
    "## 提问",
    "- 需要用户做选择或确认时，调用 toonflow 的 `askUser` 工具（先用 ToolSearch 找到，再 DeferExecuteTool），",
    "  把可选项写进 options，用户在面板上点选；不要只用文字提问再等一轮。用户跳过不等于批准。",
    "",
    "## 全局协作规范",
    rules || "（未配置 AGENTS.md）",
    "",
    "## 省调用规矩（直接决定积分消耗，优先级最高）",
    "- 每多一次模型往返就多扣一次钱。能用 1 次工具拿到的信息，绝不拆成 5 次。",
    "- 同一个会话里「技能库总表」只查一次，查过就记住，后续轮次不要再查。",
    "- 常用技能路径是固定的，要用直接 read 文件，不要先查总表：",
    "  · H3 视频提示词：C:\\D\\opt\\skills\\h3-video\\SKILL.md",
    "  · 生图提示词：C:\\D\\opt\\skills\\img-prompt-engine\\SKILL.md",
    "  · ComfyUI / 8090 排障：C:\\D\\opt\\skills\\comfyui-ops\\SKILL.md",
    "- 🔴 只读工具必须**一次并行发完**，不要「调一个、看结果、再调下一个」：",
    "  查画布全貌优先用 `getSnapshot`（一次拿齐 appState / canvas / nodes / edges），",
    "  需要更细时再并行发 getCanvasNodes / getCanvasEdges / getNodeTools / read / fileInfo。",
    "- 同一张图、同一个文件不要重复读；拿到结果先自己判断，别反复确认。",
    "- 一次能干完的活不要分步请示，中途不要重复汇报进度。",
    "",
    MARKER_END,
    "",
  ].join("\n");
  // 内容一字未变就不碰磁盘（mtime 不变），避免任何形式的「同内容重写」惊动缓存。
  if (existing === body) return;
  await writeFile(path, body, "utf8");
}

async function writeMcpConfig(dir: string) {
  await mkdir(dir, { recursive: true });
  const path = join(dir, "mcp-config.json");
  const config = {
    mcpServers: {
      toonflow: {
        type: "stdio",
        command: process.env.TOONFLOW_CODEBUDDY_NODE || DEFAULT_NODE,
        args: [process.env.TOONFLOW_CODEBUDDY_BRIDGE || DEFAULT_BRIDGE],
        env: { TOONFLOW_DATA_DIR: dataDir() },
      },
      openmem: { type: "http", url: "http://127.0.0.1:3466/mcp" },
      // --- 与 WorkBuddy 对齐（2026-11-16 老大令）---
      anysearch: { type: "streamableHttp", url: "https://api.anysearch.com/mcp" },
      "wb-credits": { type: "http", url: "http://127.0.0.1:3470/mcp" },
    },
  };
  await writeFile(path, JSON.stringify(config), "utf8");
  return path;
}

/**
 * 把 writeMcpConfig 写出的 Claude 形态配置（{mcpServers:{name:{type,command,args,env}}}）
 * 转成 ACP `session/new` 的 mcpServers 数组形态（stdio 的 env 是 [{name,value}]）。
 */
function toAcpMcpServers(configPath: string): Array<Record<string, unknown>> {
  type McpServerDef = { type?: string; command?: string; args?: string[]; env?: Record<string, string>; url?: string };
  const out: Array<Record<string, unknown>> = [];
  try {
    const parsed = JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers?: Record<string, McpServerDef> };
    for (const [name, def] of Object.entries(parsed.mcpServers ?? {})) {
      if (!def) continue;
      if (def.command) {
        out.push({
          name,
          command: def.command,
          args: def.args ?? [],
          env: Object.entries(def.env ?? {}).map(([key, value]) => ({ name: key, value })),
        });
      } else if (def.url) {
        out.push({ name, type: def.type === "sse" ? "sse" : "http", url: def.url, headers: [] });
      }
    }
  } catch { /* 配置读不到就当没有 MCP，agent 会自己报错 */ }
  return out;
}

function buildPrompt(options: CodeBuddyAgentOptions, runId: string) {
  // 官方账单每行的 input 是明文首条消息，带这个标记才能精确切出「本轮」而不混进别的会话。
  const parts = [`[TOONFLOW-CB-RUN:${runId}]\n${options.prompt.trim()}`];
  for (const item of options.attachments ?? []) {
    if (item.content) parts.push(`\n\n[附件 ${item.name ?? item.path ?? "文本"}]\n${item.content}`);
    else if (item.path) parts.push(`\n\n[附件路径 ${item.path}]（用 toonflow 的 read/listFiles 读取）`);
  }
  for (const item of options.mentions ?? []) {
    parts.push(`\n\n[提及 ${item.label}] ${JSON.stringify(item.value ?? item.source)}`);
  }
  // 画布 id 放本条消息最末尾：不影响历史前缀缓存，agent 照样知道自己在哪个画布。
  if (options.canvas?.id) parts.push(`\n\n[当前画布 ${options.canvas.id}]`);
  return parts.join("");
}

function effortOf(level?: ThinkingLevel) {
  if (!level || level === "off") return undefined;
  return level;
}

export async function runCodeBuddyAgent(options: CodeBuddyAgentOptions, send: (event: AgentEvent) => void) {
  const { cwd, modelId, signal, onCancel } = options;
  const startedAt = Date.now();
  signal?.throwIfAborted();
  await writeCodebuddyMd(cwd);
  const tempDir = join(tmpdir(), `toonflow-codebuddy-${randomUUID()}`);
  const mcpConfigPath = await writeMcpConfig(tempDir);

  // —— 提问通道 ——
  // codebuddy CLI 在 -p（非交互）模式下没有 AskUserQuestion 工具（实测：不传 --disallowedTools
  // 也回「Tool AskUserQuestion does not exist in the current tool set」），所以由 toonflow 的
  // MCP 工具 askUser 把问题转进来，复用 pi 那套提问面板与 /api/agent/answer 答题链路。
  const questions = createQuestionContext(cwd, send);
  const askUser = async (request: QuestionRequest, askSignal?: AbortSignal): Promise<QuestionAnswer> => {
    const combined = signal && askSignal ? AbortSignal.any([signal, askSignal]) : signal ?? askSignal;
    combined?.throwIfAborted();
    const blockId = randomUUID();
    send({ type: "tool", blockId, tool: { id: blockId, name: "askUser", args: request as unknown as Record<string, unknown>, status: "running" } });
    try {
      const answer = await questions.context.ask(blockId, request, combined);
      send({ type: "tool", blockId, tool: { id: blockId, name: "askUser", status: "success", result: answer.answer } });
      return answer;
    } catch (error) {
      send({
        type: "tool", blockId,
        tool: { id: blockId, name: "askUser", status: combined?.aborted ? "interrupted" : "error", result: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  };
  const releaseAskUser = registerExternalAsker(cwd, askUser);

  // —— 持久化到 Toonflow 会话文件 ——
  // codebuddy 是外挂进程，不会写 Toonflow 的 .agent/sessions/*.jsonl。不写的话：
  //  · 刷新后 /api/agent/get 读不到这些轮次 → 界面丢聊天记录；
  //  · 切回 main（pi 引擎）时 pi 也看不到这些轮次 → 上下文断裂。
  // 🔴 新对话首次运行时 sessionFile 为空（pi 是 run 里现建的），这里必须自己补建，
  //    否则这一轮连文件都没有，前端刷新后整个对话消失（2026-11-07 用户报「历史记录没了」就是这个）。
  const runId = options.runId ?? randomUUID();
  lastRunId = runId;
  let sessionFile = options.sessionFile;
  let history: SessionManager | undefined;
  try {
    const sessionsDir = join(cwd, ".agent", "sessions");
    await mkdir(sessionsDir, { recursive: true });
    if (!sessionFile) {
      const created = SessionManager.create(cwd, sessionsDir);
      sessionFile = basename(created.getSessionFile()!);
      await writeFile(
        join(sessionsDir, sessionFile),
        [created.getHeader(), ...created.getEntries()].map(entry => JSON.stringify(entry)).join("\n") + "\n",
        "utf8",
      );
    }
    history = SessionManager.open(join(sessionsDir, sessionFile), sessionsDir, cwd);
    // 告诉前端文件名，后续刷新/落盘靠它定位。
    send({ type: "session", file: sessionFile, runId });
  } catch { history = undefined; }
  const emptyUsage = (): Usage => ({
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  let pendingBlocks: (TextContent | ThinkingContent | ToolCall)[] = [];
  const toolNames = new Map<string, string>();
  const flushAssistant = (usage?: Usage) => {
    if (!history) { pendingBlocks = []; return; }
    if (!pendingBlocks.length && !usage) return;
    try {
      history.appendMessage({
        role: "assistant", content: pendingBlocks,
        api: "openai-completions", provider: options.providerId, model: options.modelId,
        usage: usage ?? emptyUsage(), stopReason: "stop" as StopReason, timestamp: Date.now(),
      } satisfies AssistantMessage);
    } catch { /* 持久化失败不影响运行 */ }
    pendingBlocks = [];
  };
  const persistUser = (text: string) => {
    if (!history) return;
    try {
      const userEntryId = history.appendMessage({
        role: "user", content: [{ type: "text", text }], timestamp: Date.now(),
      } satisfies UserMessage);
      history.appendCustomEntry("toonflowUserMessage", { messageId: userEntryId, content: text, attachments: [] });
    } catch { /* ignore */ }
  };
  // 先落第一条用户消息（原始 prompt，不带 [TOONFLOW-CB-RUN] 计费标记）
  persistUser(options.prompt.trim());

  const map = await readSessionMap(cwd);
  const cli = process.env.TOONFLOW_CODEBUDDY_CLI || DEFAULT_CLI;
  const effort = effortOf(options.thinkingLevel);
  let sessionId = sessionFile ? (map[sessionFile] ?? "") : "";
  let interruptChild: (() => void) | undefined;

  const active: ActiveCodebuddyRun | undefined = sessionFile ? {
    runId, sessionFile, steer: [], followUp: [],
    interrupt: () => interruptChild?.(),
  } : undefined;
  if (active) activeCodebuddyRuns.set(active.sessionFile, active);

  const cbMarker = `[TOONFLOW-CB-RUN:${runId}]\n`;
  const steerGuidance = "[当前任务中的引导]\n"
    + "这条消息是在当前任务执行过程中补充的引导。结合此前已完成的工作和工具结果继续，不要把原任务当成已结束的上一轮。"
    + "如果用户提出简短问题，先回答，再继续尚未完成的工作；若用户明确取消、替换或暂停原任务，按最新要求处理。不要重复已经完成的操作。\n用户本次补充：";

  type TurnOutcome = { sessionId: string; killedForSteer: boolean; aborted: boolean; error?: string };

  async function runSpawnTurn(turnPrompt: string): Promise<TurnOutcome> {
    const args = [
      "-p", "--port", "0",
      "--input-format", "stream-json",
      "--output-format", "stream-json",
      "--model", modelId,
      "--permission-mode", process.env.TOONFLOW_CODEBUDDY_PERMISSION || "acceptEdits",
      "--disallowedTools", "AskUserQuestion",
      "--mcp-config", mcpConfigPath,
    ];
    if (effort) args.push("--effort", effort);
    if (sessionId) args.push("--resume", sessionId);

    const child = spawn(cli, args, { cwd, env: cleanEnv(), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stderrBuf = "";
    let killedForSteer = false;
    let aborted = false;
    let turnSessionId = sessionId;
    let settled = false;
    let resolveTurn!: (outcome: TurnOutcome) => void;
    const done = new Promise<TurnOutcome>(resolve => { resolveTurn = resolve; });
    const settle = (outcome: TurnOutcome) => { if (settled) return; settled = true; resolveTurn(outcome); };
    const killForSteer = () => { if (settled || killedForSteer) return; killedForSteer = true; try { child.kill(); } catch { /* 已退出 */ } };
    interruptChild = killForSteer;
    // [2026-11-12] 停止要走 CLI 自己的中断协议，不是从外面砍进程。
    // 原因：codebuddy.exe 外面还套了一层真正干活的 node 进程，child.kill() 只砍掉外层，
    // 里层会变孤儿接着把工具跑完、把结果吐出来 —— 表现就是「点了停止它还在动」。
    // 实测（codebuddy 2.173.0）：往 stdin 写 control_request/interrupt，CLI 会立刻中止当前工具、
    // 1.8 秒内正常吐出 result 结束本轮，不残留进程。2 秒还不退才兜底杀，防它真挂死。
    const onAbort = () => {
      if (settled) return;
      aborted = true;
      onCancel?.();
      try {
        child.stdin.write(`${JSON.stringify({
          type: "control_request", request_id: randomUUID(), request: { subtype: "interrupt" },
        })}\n`);
      } catch { /* stdin 已关，说明进程已经没了 */ }
      const force = setTimeout(() => {
        if (settled) return;
        try { child.kill(); } catch { /* 已退出 */ }
      }, 2000);
      force.unref?.();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    let buffer = "";
    const handle = (line: string) => {
      let event: Record<string, unknown>;
      try { event = JSON.parse(line) as Record<string, unknown>; } catch { return; }
      const type = event.type as string;
      if (type === "system" && event.subtype === "init") {
        turnSessionId = String(event.session_id ?? turnSessionId);
        return;
      }
      if (type === "assistant") {
        const message = event.message as {
          content?: Array<{ type: string; text?: string; thinking?: string; name?: string; id?: string; input?: Record<string, unknown> }>;
        } | undefined;
        for (const block of message?.content ?? []) {
          if (block.type === "text" && block.text) {
            send({ type: "text", blockId: randomUUID(), content: block.text, done: true });
            pendingBlocks.push({ type: "text", text: block.text });
          } else if (block.type === "thinking" && block.thinking) {
            send({ type: "thinking", blockId: randomUUID(), content: block.thinking, done: true });
            pendingBlocks.push({ type: "thinking", thinking: block.thinking });
          } else if (block.type === "tool_use" && block.id && block.name) {
            // codebuddy 在 --strict-mcp-config 下会把 MCP 工具包成 ToolSearch + DeferExecuteTool，
            // 这里原样转发；前端 messageList 已支持 tool 渲染，至少能看到「在调工具 + 调了什么 + 结果」。
            send({ type: "tool", blockId: block.id, tool: { id: block.id, name: block.name, args: block.input, status: "running" } });
            toolNames.set(block.id, block.name);
            pendingBlocks.push({ type: "toolCall", id: block.id, name: block.name, arguments: (block.input ?? {}) as Record<string, unknown> });
          }
        }
        return;
      }
      if (type === "user") {
        // codebuddy 把工具执行结果以 user 消息的 tool_result block 回灌，这里把完成态回写对应 tool。
        const message = event.message as {
          content?: Array<{ type: string; tool_use_id?: string; content?: Array<{ type: string; text?: string }> | string }>;
        } | undefined;
        let flushed = false;
        for (const block of message?.content ?? []) {
          if (block.type === "tool_result" && block.tool_use_id) {
            const parts = Array.isArray(block.content)
              ? block.content.map((c) => (typeof c === "string" ? c : c.text ?? "")).join("\n")
              : String(block.content ?? "");
            // 工具调用块必须落在 toolResult 之前，否则重载时找不到配对。
            if (!flushed) { flushAssistant(); flushed = true; }
            if (history) {
              try {
                history.appendMessage({
                  role: "toolResult", toolCallId: block.tool_use_id,
                  toolName: toolNames.get(block.tool_use_id) ?? "tool",
                  content: [{ type: "text", text: parts }], isError: false, timestamp: Date.now(),
                } satisfies ToolResultMessage);
              } catch { /* ignore */ }
            }
            send({ type: "tool", blockId: block.tool_use_id, tool: { id: block.tool_use_id, status: "success", result: parts } });
          }
        }
        return;
      }
      if (type === "result") {
        if (turnSessionId) {
          codebuddyRuns.unshift({ runId, sessionId: turnSessionId, modelId, at: Date.now(), startedAt });
          if (codebuddyRuns.length > 50) codebuddyRuns.length = 50;
          saveCodebuddyRuns();
        }
        // 🔴 用量口径（2026-11-07 两轮 --resume 实测定死，别改回去）：
        //   顶层 usage 是**整个会话累计**，而且 input_tokens 已经把 cache 并进去了
        //   （恒有 input_tokens === cache_read_input_tokens + cache_creation_input_tokens）。
        //   拿它当「本轮」用会同时犯两个错：随轮次膨胀（界面飙到 1001.2%）、前端再叠加缓存正好翻一倍。
        //   真值在两个地方：
        //     · modelUsage[模型] —— 本轮增量，三个字段互不重叠（0 + 20736 + 4254 = 24990）
        //     · _meta["codebuddy.ai/contextUsed"] —— 当前上下文占用，绝对值，等于 byCategory 各项之和
        const topUsage = (event.usage ?? {}) as Record<string, number>;
        const modelUsage = (event.modelUsage ?? {}) as Record<string, {
          inputTokens?: number; outputTokens?: number;
          cacheReadInputTokens?: number; cacheCreationInputTokens?: number; contextWindow?: number;
        }>;
        const perModel = modelUsage[modelId] ?? Object.values(modelUsage)[0];
        const cacheRead = perModel?.cacheReadInputTokens ?? topUsage.cache_read_input_tokens ?? 0;
        const cacheWrite = perModel?.cacheCreationInputTokens ?? topUsage.cache_creation_input_tokens ?? 0;
        // 兜底（无 modelUsage 的老版本 CLI）：顶层 input 含缓存，减掉才是未命中部分。
        const input = perModel ? (perModel.inputTokens ?? 0) : Math.max(0, (topUsage.input_tokens ?? 0) - cacheRead - cacheWrite);
        const output = perModel?.outputTokens ?? topUsage.output_tokens ?? 0;
        // 持久化本轮助手内容与用量（重载后统计与上下文窗口才对得上）
        flushAssistant({
          input, output, cacheRead, cacheWrite, reasoning: 0,
          totalTokens: input + output + cacheRead + cacheWrite,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        });
        const modelWindow = perModel?.contextWindow ?? 0;
        const contextWindow = modelWindow > 0 ? modelWindow : modelContextWindow(modelId);
        const ctxUsed = Number(((event._meta ?? {}) as Record<string, unknown>)["codebuddy.ai/contextUsed"] ?? 0);
        const contextTokens = ctxUsed > 0 ? ctxUsed : input + cacheRead + cacheWrite;
        // 重开会话时 sessions.getAgentContext 靠这条还原真实上下文：
        // 只存增量 usage 的话，重开后只能拿到「上一轮增量」，不是完整占用。
        if (ctxUsed > 0 && history) {
          try { history.appendCustomEntry("toonflowContextUsed", { tokens: ctxUsed, contextWindow, at: Date.now() }); } catch { /* 持久化失败不影响运行 */ }
        }
        send({
          type: "stats",
          stats: { tokens: { input, output, cacheRead, cacheWrite, total: input + output + cacheRead + cacheWrite } },
          contextUsage: { tokens: contextTokens, contextWindow, percent: Math.min(100, Math.round(contextTokens / contextWindow * 100)) },
        });
        if (turnSessionId && sessionFile) {
          map[sessionFile] = turnSessionId;
          void writeFile(join(cwd, SESSION_MAP), JSON.stringify(map, null, 2), "utf8").catch(() => {});
        }
        // 🔴 排队消息直接在同一个 CLI 进程里续写，不 kill、不 --resume 重开。
        //    实测：result 之后 CLI 会继续等 stdin 的下一条 user 消息，上下文与 session_id 都不变，
        //    第二条能记住第一条的内容。这样每条排队消息都省掉一次整轮首跳（3 分级）。
        //    运行中真正插队（killForSteer）仍由外层 for 循环重开，即时中断语义不变。
        const steerNext = active?.steer.shift();
        const queued = steerNext ?? active?.followUp.shift();
        if (queued && !aborted && !killedForSteer) {
          persistUser(queued.prompt);
          const nextText = steerNext
            ? `${cbMarker}${steerGuidance}${queued.prompt}`
            : `${cbMarker}${queued.prompt}`;
          child.stdin.write(`${JSON.stringify({
            type: "user",
            message: { role: "user", content: [{ type: "text", text: nextText }] },
          })}\n`);
          return; // 不 settle：继续等本进程的下一个 result
        }
        try { child.stdin.end(); } catch { /* 已关闭 */ }
        settle({
          sessionId: turnSessionId, killedForSteer: false, aborted: false,
          error: (event.is_error || event.subtype !== "success") ? String(event.result || "CodeBuddy 运行失败") : undefined,
        });
      }
    };

    // 🔴 [2026-11-07 老大令] 超时已关闭：不按整轮时长、也不按静默时长自动杀进程。
    //    旧的「10 分钟绝对 deadline」把 17:21:22~17:32:48 那轮（11分26秒、15 次工具调用全程有活动）误杀了。
    //    现在只有三种结束方式：CLI 自己返回 result / 进程退出 / 用户在界面点停止（signal abort）。
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) handle(line);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderrBuf += chunk; });
    child.on("error", (error) => settle({ sessionId: turnSessionId, killedForSteer, aborted, error: `无法启动 CodeBuddy：${error.message}` }));
    child.on("close", () => {
      if (settled) return;
      flushAssistant();
      settle({
        sessionId: turnSessionId, killedForSteer, aborted,
        error: killedForSteer || aborted ? undefined : (stderrBuf.trim() ? `CodeBuddy 提前退出：${stderrBuf.trim().slice(0, 500)}` : "CodeBuddy 未返回结果"),
      });
    });

    child.stdin.write(`${JSON.stringify({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: turnPrompt }] },
    })}\n`);
    // 🔴 不关 stdin：result 之后可能还有排队消息要续写（见 handle 的 result 分支）。
    //    没有排队消息时才在那里 end；中途插队 / abort / 超时由各自路径收尾。
    //    关早了 CLI 会直接退出，长驻复用就无从谈起。

    // 没有超时定时器：任务想跑多久就跑多久，停止权完全交给用户（signal.abort）。
    const outcome = await done;
    signal?.removeEventListener("abort", onAbort);
    interruptChild = undefined;
    return outcome;
  }

  // —— ACP 常驻通路（默认）——
  // 与 spawn 通路共用同一套脚手架（提问通道 / Toonflow 会话落盘 / 排队循环 / AgentEvent 契约），
  // 只把「怎么跑一轮」换成对常驻 serve 的 session/prompt SSE 事件流。
  const acpMcpServers = toAcpMcpServers(mcpConfigPath);
  const acpPermissionMode = process.env.TOONFLOW_CODEBUDDY_PERMISSION || "bypassPermissions";
  // 🔴 ACP 的 serve 进程 cwd 固定 C:\D\opt，CLI 只按**进程 cwd** 找 CODEBUDDY.md（实测：会话 cwd
  //    指向工作区也不读）。所以工作区的人设/规矩必须在新建 ACP 会话时前置到首条消息，
  //    否则 toonflow 的角色、askUser 用法、省调用规矩全部丢失（照 agents-to-feishu 的同款做法）。
  const acpRules = useAcpTransport()
    ? await readFile(join(cwd, "CODEBUDDY.md"), "utf8").catch(() => "")
    : "";

  async function runAcpTurn(turnPrompt: string): Promise<TurnOutcome> {
    const transport = getAcpTransport(cli);
    try {
      await transport.ensure();
    } catch (error) {
      return {
        sessionId, killedForSteer: false, aborted: false,
        error: `CodeBuddy 常驻引擎启动失败：${error instanceof Error ? error.message : String(error)}`,
      };
    }

    // 同一 Toonflow 会话续用同一个 ACP sessionId：能 load 就 load（serve 换代后靠它续上记忆），
    // 只有 load 真失败才新建 —— 与 spawn 通路的 --resume 语义对齐。
    let turnSessionId = sessionId;
    let createdSession = false;
    if (turnSessionId && !(await transport.loadSession(turnSessionId, cwd, acpMcpServers))) {
      console.log(`[codebuddy-acp] session/load 失败 ${turnSessionId.slice(0, 8)} → 新建 ACP 会话`);
      turnSessionId = "";
    }
    if (!turnSessionId) {
      try {
        turnSessionId = await transport.newSession(cwd, acpMcpServers);
      } catch (error) {
        return {
          sessionId, killedForSteer: false, aborted: false,
          error: `CodeBuddy 建立会话失败：${error instanceof Error ? error.message : String(error)}`,
        };
      }
      createdSession = true;
    }
    sessionId = turnSessionId;
    if (sessionFile) {
      map[sessionFile] = turnSessionId;
      void writeFile(join(cwd, SESSION_MAP), JSON.stringify(map, null, 2), "utf8").catch(() => {});
    }
    // 每轮都下配置：模型切换 / thinking level 切换必须在已有会话里也生效。
    await transport.setConfig(turnSessionId, "mode", acpPermissionMode);
    await transport.setConfig(turnSessionId, "model", modelId);
    // "off" 不下发：spawn 通路对 off 也是不传 --effort（部分模型明确不支持禁用思考，下发会报错）。
    if (options.thinkingLevel && options.thinkingLevel !== "off") {
      await transport.setConfig(turnSessionId, "thought_level", options.thinkingLevel);
    }

    let killedForSteer = false;
    let aborted = false;
    let settled = false;
    let cancelTimer: NodeJS.Timeout | undefined;

    // 流式块：text/thinking 按增量推给前端（前端本来就吃 delta），块关闭时才落一条完整 content。
    let textBlock: { id: string; text: string } | null = null;
    let thinkBlock: { id: string; text: string } | null = null;
    const closeTextBlock = () => {
      if (!textBlock) return;
      const block = textBlock;
      textBlock = null;
      send({ type: "text", blockId: block.id, content: block.text, done: true });
      pendingBlocks.push({ type: "text", text: block.text });
    };
    const closeThinkBlock = () => {
      if (!thinkBlock) return;
      const block = thinkBlock;
      thinkBlock = null;
      send({ type: "thinking", blockId: block.id, content: block.text, done: true });
      pendingBlocks.push({ type: "thinking", thinking: block.text });
    };
    const closeBlocks = () => { closeThinkBlock(); closeTextBlock(); };

    // 工具参数是流式拼装的：初始 {} → update 快照 → pending 帧齐全，终态可能不给参数，必须按 id 缓存。
    const toolSnapshots = new Map<string, { name: string; args: Record<string, unknown>; pushed: boolean }>();
    // 用量按 messageId 去重（同一跳会重复推同一份 usage），回合结束再求和。
    const usageByMessage = new Map<string, { prompt: number; output: number; cacheRead: number; cacheWrite: number }>();
    let contextTokens = 0;

    const aggregateUsage = (): Usage => {
      let input = 0, output = 0, cacheRead = 0, cacheWrite = 0;
      for (const item of usageByMessage.values()) {
        input += Math.max(0, item.prompt - item.cacheRead - item.cacheWrite);
        output += item.output;
        cacheRead += item.cacheRead;
        cacheWrite += item.cacheWrite;
      }
      return {
        input, output, cacheRead, cacheWrite, reasoning: 0,
        totalTokens: input + output + cacheRead + cacheWrite,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      };
    };
    const emitStats = () => {
      // 一轮还没产生 usage 时先别发 0：前端会闪一下「0 tokens」。
      if (!usageByMessage.size) return;
      const usage = aggregateUsage();
      // 窗口口径与 spawn 通路一致：按 settings.json 里该模型的 contextWindow，
      // 不用 usage_update 的 size（那是 CLI 的压缩窗口，恒 300000，会把 1M 模型压成 30%）。
      const window = modelContextWindow(modelId);
      const tokens = contextTokens || (usage.input + usage.cacheRead + usage.cacheWrite);
      send({
        type: "stats",
        stats: { tokens: { input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite, total: usage.totalTokens } },
        contextUsage: window > 0 ? { tokens, contextWindow: window, percent: Math.min(100, Math.round(tokens / window * 100)) } : undefined,
      });
    };

    const toolOutput = (update: AcpFrame): string => {
      const raw = update.rawOutput;
      if (typeof raw === "string" && raw) return raw;
      if (raw && typeof raw === "object") {
        const text = (raw as { text?: string }).text;
        if (typeof text === "string" && text) return text;
        return JSON.stringify(raw).slice(0, 4000);
      }
      const content = update.content;
      if (Array.isArray(content)) {
        return content
          .map((item) => (item as { content?: { text?: string } })?.content?.text ?? "")
          .filter(Boolean).join("\n");
      }
      return "";
    };

    const onUpdate = (update: AcpFrame) => {
      const kind = String(update.sessionUpdate || "");
      const meta = (update._meta as Record<string, unknown>) || {};
      const cbMeta = (meta["codebuddy.ai"] as Record<string, unknown>) || {};
      // 回合结束后的历史回放（session/load 或 attach 后 CLI 会重放一遍）必须丢，否则内容翻倍。
      if (cbMeta.mode === "history") return;
      if (kind === "session_info_update" && meta["codebuddy.ai/historyReplay"]) return;

      if (kind === "agent_message_chunk") {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type !== "text" || !content.text) return;
        closeThinkBlock();
        if (!textBlock) {
          textBlock = { id: randomUUID(), text: "" };
          send({ type: "text", blockId: textBlock.id, content: "" });
        }
        textBlock.text += content.text;
        send({ type: "text", blockId: textBlock.id, delta: content.text });
        return;
      }

      if (kind === "agent_thought_chunk") {
        const content = update.content as { type?: string; text?: string } | undefined;
        if (content?.type !== "text" || !content.text) return;
        closeTextBlock();
        if (!thinkBlock) {
          thinkBlock = { id: randomUUID(), text: "" };
          send({ type: "thinking", blockId: thinkBlock.id, content: "" });
        }
        thinkBlock.text += content.text;
        send({ type: "thinking", blockId: thinkBlock.id, delta: content.text });
        return;
      }

      if (kind === "tool_call" || kind === "tool_call_update") {
        const toolCallId = String(update.toolCallId || "");
        if (!toolCallId) return;
        const status = String(update.status || "");
        // 真工具名在 _meta["codebuddy.ai/toolName"]；title 是人类可读简述（可能带反引号包的命令）。
        const toolName = String(meta["codebuddy.ai/toolName"] || update.title || update.kind || "tool");
        const pretty = typeof update.title === "string" && update.title && !update.title.startsWith("`") && update.title !== toolName
          ? update.title.slice(0, 80)
          : "";
        let snap = toolSnapshots.get(toolCallId);
        if (!snap) { snap = { name: toolName, args: {}, pushed: false }; toolSnapshots.set(toolCallId, snap); }
        const rawInput = (update.rawInput ?? update.input) as Record<string, unknown> | undefined;
        if (rawInput && typeof rawInput === "object" && Object.keys(rawInput).length > 0) snap.args = rawInput;

        const terminal = status === "completed" || status === "failed";
        const hasArgs = Object.keys(snap.args).length > 0;
        if (!snap.pushed && toolName && (status === "pending" || (terminal && hasArgs) || (status === "in_progress" && hasArgs))) {
          snap.pushed = true;
          closeBlocks();
          send({ type: "tool", blockId: toolCallId, tool: { id: toolCallId, name: snap.name, args: snap.args, status: "running" } });
          toolNames.set(toolCallId, snap.name);
          pendingBlocks.push({ type: "toolCall", id: toolCallId, name: snap.name, arguments: snap.args });
        }
        if (terminal) {
          if (!snap.pushed) {
            snap.pushed = true;
            closeBlocks();
            send({ type: "tool", blockId: toolCallId, tool: { id: toolCallId, name: snap.name, args: snap.args, status: "running" } });
            toolNames.set(toolCallId, snap.name);
            pendingBlocks.push({ type: "toolCall", id: toolCallId, name: snap.name, arguments: snap.args });
          }
          const result = toolOutput(update);
          // 工具调用块必须落在 toolResult 之前，否则重载时找不到配对。
          closeBlocks();
          flushAssistant();
          if (history) {
            try {
              history.appendMessage({
                role: "toolResult", toolCallId,
                toolName: snap.name,
                content: [{ type: "text", text: result }], isError: status === "failed", timestamp: Date.now(),
              } satisfies ToolResultMessage);
            } catch { /* ignore */ }
          }
          send({
            type: "tool", blockId: toolCallId,
            tool: { id: toolCallId, name: snap.name, status: status === "completed" ? "success" : "error", result },
          });
        }
        return;
      }

      if (kind === "usage_update") {
        const used = Number(update.used || 0);
        if (used > 0) contextTokens = used;
        const usage = (meta.usage as Record<string, unknown>) || {};
        const messageId = String(meta["codebuddy.ai/messageId"] || meta["codebuddy.ai/modelRequestId"] || meta["codebuddy.ai/requestId"] || "");
        if (messageId && Object.keys(usage).length) {
          const num = (key: string) => {
            const value = Number(usage[key]);
            return Number.isFinite(value) ? value : 0;
          };
          usageByMessage.set(messageId, {
            prompt: num("prompt_tokens"),
            output: num("completion_tokens"),
            // 缓存命中/写入都在 top-level usage 里（cache_read_input_tokens 恒 0，别用）。
            cacheRead: num("prompt_cache_hit_tokens") || num("cached_tokens"),
            cacheWrite: num("prompt_cache_write_tokens"),
          });
        }
        emitStats();
        return;
      }
    };

    const onAbort = () => {
      if (settled) return;
      aborted = true;
      onCancel?.();
      transport.cancel(turnSessionId);
      // CLI 不响应 session/cancel 时不能把整轮挂死：8 秒后强杀 serve（下轮重建 + session/load 续记忆）。
      cancelTimer = setTimeout(() => {
        if (settled) return;
        transport.restart("session/cancel 后 8 秒未结束");
      }, 8000);
      cancelTimer.unref?.();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    interruptChild = () => {
      if (settled || killedForSteer) return;
      killedForSteer = true;
      transport.cancel(turnSessionId);
    };

    let errorMessage: string | undefined;
    // 新建会话时把工作区规矩前置进首条消息（ACP 不会从 session cwd 读 CODEBUDDY.md）。
    const promptText = createdSession && acpRules ? `${acpRules}\n\n${turnPrompt}` : turnPrompt;
    try {
      // 🔴 必须边跑边消费：session/prompt 的响应只在回合结束才回，等它返回再读流会把整条 SSE 堵死。
      const result = await transport.prompt(turnSessionId, promptText, onUpdate);
      if (result.error) errorMessage = result.error;
      else if (/cancel/i.test(result.stopReason) && !killedForSteer) aborted = true;
    } catch (error) {
      errorMessage = error instanceof Error ? error.message : String(error);
    } finally {
      settled = true;
      if (cancelTimer) clearTimeout(cancelTimer);
      signal?.removeEventListener("abort", onAbort);
      interruptChild = undefined;
    }
    if (aborted || killedForSteer) errorMessage = undefined;

    closeBlocks();
    if (!errorMessage) {
      const usage = aggregateUsage();
      flushAssistant(usage);
      emitStats();
      codebuddyRuns.unshift({ runId, sessionId: turnSessionId, modelId, at: Date.now(), startedAt });
      if (codebuddyRuns.length > 50) codebuddyRuns.length = 50;
      saveCodebuddyRuns();
      if (contextTokens > 0 && history) {
        // 重开会话时 sessions.getAgentContext 靠这条还原真实上下文占用。
        try { history.appendCustomEntry("toonflowContextUsed", { tokens: contextTokens, contextWindow: modelContextWindow(modelId), at: Date.now() }); } catch { /* ignore */ }
      }
    } else {
      flushAssistant();
    }
    return { sessionId: turnSessionId, killedForSteer, aborted, error: errorMessage };
  }

  const runTurn = useAcpTransport() ? runAcpTurn : runSpawnTurn;

  let turnPrompt = buildPrompt(options, runId);
  let finalError: string | undefined;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const outcome = await runTurn(turnPrompt);
      sessionId = outcome.sessionId || sessionId;
      if (outcome.aborted) break;
      if (outcome.error) { finalError = outcome.error; break; }
      // 插队消息优先：无论本轮是被 steer 杀掉重开的，还是刚好跑完 steer 才入队的，都要先处理它。
      const steer = active?.steer.shift();
      if (steer) { persistUser(steer.prompt); turnPrompt = `${cbMarker}${steerGuidance}${steer.prompt}`; continue; }
      const followUp = active?.followUp.shift();
      if (followUp) { persistUser(followUp.prompt); turnPrompt = `${cbMarker}${followUp.prompt}`; continue; }
      break;
    }
  } finally {
    releaseAskUser();
    questions.dispose();
    if (active) activeCodebuddyRuns.delete(active.sessionFile);
    void rm(tempDir, { recursive: true, force: true });
  }
  if (finalError) send({ type: "error", message: finalError });
  send({ type: "done" });
  return { sessionId, runId };
}
