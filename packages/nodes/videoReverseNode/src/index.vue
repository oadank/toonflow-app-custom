<template>
  <nodeSkeleton v-bind="nodeProps" :topVisible="node.selected" topWidth="max-content" :bottomWidth="640">
    <template #topActions>
      <el-button :icon="IconWand" text :loading="busy" :disabled="!canRun" @click.stop="run">
        {{ busy ? `反推中 ${progress}%` : '开始反推' }}
      </el-button>
      <el-button v-if="report" :icon="IconFileText" text @click.stop="reportVisible = true">看报告</el-button>
    </template>

    <div class="revBox">
      <div class="revHint" v-if="!sourceUrl">左侧接一个视频节点（原片或切好的片段）</div>
      <template v-else>
        <div class="revLine">{{ sourceLabel }}</div>
        <el-progress v-if="busy" :percentage="progress" :stroke-width="4" :show-text="false" />
        <div v-if="busy" class="revStatus">{{ statusText }}</div>
        <div v-if="result" class="revResult">{{ result.shots_count }} 镜 · {{ result.elapsed }}s · 已生成复刻提示词</div>
        <div v-if="err" class="revErr">{{ err }}</div>
      </template>
    </div>

    <template #bottom>
      <el-card shadow="never" :bodyStyle="{ padding: '12px 14px' }" class="nodrag nopan nowheel">
        <div class="row">
          <span class="lbl">只反推</span>
          <el-input-number v-model="settings.start" :min="0" :step="0.5" :precision="2" controlsPosition="right" size="small" />
          <span class="dash">-</span>
          <el-input-number v-model="settings.end" :min="0" :step="0.5" :precision="2" controlsPosition="right" size="small" />
          <span class="unit">秒（都填 0 = 整段）</span>
        </div>
        <div class="row">
          <span class="lbl">语言</span>
          <el-select v-model="settings.lang" size="small" style="width: 90px">
            <el-option value="zh" label="中文" />
            <el-option value="en" label="English" />
          </el-select>
          <span class="lbl">每镜取帧</span>
          <el-input-number v-model="settings.fps_per_shot" :min="2" :max="24" :step="1" size="small" controlsPosition="right" />
          <span class="lbl">灵敏度</span>
          <el-input-number v-model="settings.sensitivity" :min="0.1" :max="0.95" :step="0.05" :precision="2" size="small" controlsPosition="right" />
        </div>
        <div class="row">
          <span class="lbl">最短镜头</span>
          <el-input-number v-model="settings.min_shot" :min="0.1" :max="3" :step="0.02" :precision="2" size="small" controlsPosition="right" />
          <span class="unit">秒</span>
          <span class="lbl">服务</span>
          <el-input v-model="settings.apiBase" size="small" style="flex: 1" placeholder="http://127.0.0.1:8090" />
        </div>
        <div class="tip">输出「复刻提示词」文本，接文本节点再按 H3 规则改写。长片先切小段，反推更准。</div>
      </el-card>
    </template>
  </nodeSkeleton>

  <el-dialog v-model="reportVisible" title="反推报告" width="720px" append-to-body>
    <pre class="reportPre">{{ report }}</pre>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, inject, reactive, ref, watch } from "vue";
import { IconWand, IconFileText } from "@tabler/icons-vue";
import { ElButton, ElCard, ElDialog, ElInput, ElInputNumber, ElMessage, ElOption, ElProgress, ElSelect } from "element-plus";
import { nodeSkeleton, nodeTools, useNode, useNodeInputs, z, type NodeHandle } from "@toonflow/nodes-scaffold/runtime";

defineOptions({
  inheritAttrs: false,
  icon: IconWand,
  handles: [
    { id: "in", type: "target", dataType: "VIDEO", label: "原片" },
    { id: "prompts", type: "source", dataType: "STRING", label: "复刻提示词" },
  ] satisfies NodeHandle[],
});

const { id, node, nodeProps, outputs, files } = useNode({
  label: "视频反推",
  outputs: { prompts: { dataType: "STRING", value: "" } },
});
const inputs = useNodeInputs();
const getDirectory = inject<(() => string) | undefined>("workspaceDirectory", undefined);

const data = node.data as any;
const saved = (data.videoReverse || {}) as any;

const settings = reactive({
  start: Number(saved.start ?? 0),
  end: Number(saved.end ?? 0),
  lang: String(saved.lang ?? "zh"),
  fps_per_shot: Number(saved.fps_per_shot ?? 8),
  sensitivity: Number(saved.sensitivity ?? 0.5),
  min_shot: Number(saved.min_shot ?? 0.24),
  apiBase: String(saved.apiBase ?? "http://127.0.0.1:8090"),
});

const report = ref<string>(String(saved.report ?? ""));
const result = ref<any>(saved.result ?? undefined);
const busy = ref(false);
const progress = ref(0);
const statusText = ref("");
const err = ref("");
const reportVisible = ref(false);

const incoming = computed(() => inputs.getTargetValues(id, "in"));
const sourceUrl = computed<string>(() => {
  const v = incoming.value[0] as any;
  const u = v?.value?.url;
  return typeof u === "string" ? u : "";
});
const sourceLabel = computed(() => String(sourceUrl.value).split(/[\\/]/).pop() || "");
const previewModel = computed(() => (sourceUrl.value ? ({ url: sourceUrl.value } as any) : undefined));
files.useFileUrl(previewModel as any, () => {});

/** 8090 要本机绝对路径：工作目录 + 画布相对路径；本来就是 http/绝对路径就原样用 */
const absoluteSource = computed(() => {
  const u = sourceUrl.value;
  if (!u) return "";
  if (/^https?:\/\//i.test(u) || /^[A-Za-z]:[\\/]/.test(u)) return u;
  const dir = getDirectory?.() || "";
  if (!dir) return u;
  return `${String(dir).replace(/[\\/]+$/, "")}/${u}`;
});
const canRun = computed(() => !!absoluteSource.value && !busy.value);

watch([settings, report, result], () => {
  data.videoReverse = { ...settings, report: report.value, result: result.value };
}, { deep: true });

const sleep = (ms: number) => new Promise((res) => setTimeout(res, ms));

async function poll(taskId: string) {
  const base = settings.apiBase.replace(/\/+$/, "");
  for (let i = 0; i < 600; i++) {
    await sleep(3000);
    const j = await (await fetch(`${base}/task/${encodeURIComponent(taskId)}`)).json();
    progress.value = Math.min(95, progress.value + 3);
    statusText.value = `已跑 ${(i + 1) * 3}s…`;
    if (j.state === "done") return j;
    if (j.state === "failed") throw new Error(String(j.error || "反推失败"));
  }
  throw new Error("反推超时");
}

async function fetchText(name: string) {
  const base = settings.apiBase.replace(/\/+$/, "");
  const r = await fetch(`${base}/output/${encodeURIComponent(name)}`);
  if (!r.ok) throw new Error(`取 ${name} 失败`);
  return await r.text();
}

async function run() {
  if (!canRun.value) return;
  busy.value = true;
  err.value = "";
  progress.value = 2;
  statusText.value = "提交…";
  try {
    const base = settings.apiBase.replace(/\/+$/, "");
    const body: any = {
      video: absoluteSource.value,
      lang: settings.lang,
      fps_per_shot: settings.fps_per_shot,
      sensitivity: settings.sensitivity,
      min_shot: settings.min_shot,
      user: "toonflow",
    };
    if (settings.end > settings.start) body.range = [settings.start, settings.end];
    const sub = await (await fetch(`${base}/video/reverse`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })).json();
    if (!sub.ok || !sub.task_id) throw new Error(String(sub.error || "提交失败"));
    statusText.value = "后端反推中…";
    const done = await poll(String(sub.task_id));
    result.value = done.result;
    const f = (done.result?.files || {}) as Record<string, string>;
    progress.value = 100;
    if (f.prompts) outputs.value.prompts.value = await fetchText(f.prompts);
    if (f.report) report.value = await fetchText(f.report);
    ElMessage.success(`反推完成：${done.result?.shots_count ?? 0} 镜`);
  } catch (e: any) {
    err.value = String(e?.message || e);
    ElMessage.error(err.value);
  } finally {
    busy.value = false;
    statusText.value = "";
    progress.value = 0;
  }
}

// 交给 Agent：画布 MCP 可直接调 node:reverse，不用到界面点按钮
nodeTools.register({
  name: "reverse",
  description: "把接在本节点上的视频逐镜反推成复刻提示词（切镜头 + 光流运镜 + 画面描述），结果写进本节点「复刻提示词」输出",
  parameters: z.strictObject({}),
  async execute() {
    if (!canRun.value) throw new Error(err.value || "没有接视频或正在跑");
    await run();
    if (err.value) throw new Error(err.value);
    return { prompts: outputs.value.prompts.value };
  },
});
</script>

<style scoped>
.revBox { padding: 10px 12px; min-height: 70px; font-size: 12px; color: #cfd6e4; }
.revHint { color: #8b93a7; }
.revLine { margin-bottom: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.revStatus { margin-top: 6px; color: #8b93a7; }
.revResult { margin-top: 6px; color: #22c55e; }
.revErr { margin-top: 6px; color: #ef4444; word-break: break-all; }
.row { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; flex-wrap: wrap; }
.lbl, .unit, .dash { color: #8b93a7; font-size: 12px; }
.tip { color: #8b93a7; font-size: 12px; margin-top: 4px; }
.reportPre { max-height: 60vh; overflow: auto; white-space: pre-wrap; font-size: 12px; line-height: 1.6; }
</style>
