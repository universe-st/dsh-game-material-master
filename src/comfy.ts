/**
 * 本地 ComfyUI 后端（生成视频）。
 *
 * 与 Ark / MiniMax 的区别：这里没有「远端 API 契约」，只有一份**用户自己的 API 格式工作流**。
 * 于是插件负责三件事：
 *   1. 把提示词 / 首帧图 / 尺寸 / 时长 / 种子**注入**到工作流的对应输入（自动探测，可手工覆盖成 `节点ID.输入名`）；
 *   2. `POST /prompt` 提交，之后轮询 `/history/<promptId>`（还没进 history 时看 `/queue` 区分排队与执行）；
 *   3. 从 history 的 outputs 里挑出视频文件，拼出 `/view` 地址，交给既有的下载 → 抽帧 → 抠像流水线。
 *
 * 注入点是**探测**出来的，不写死节点 id：换一份工作流（Wan / Hunyuan / Flux…）只要输入名符合常见约定就能直接用。
 */

import { randomUUID } from "node:crypto";

export interface ComfyRequest {
  /** 例如 http://127.0.0.1:8188 */
  baseUrl: string;
  /** 单次 HTTP 超时（毫秒）。生成本身是异步的，这里只约束一次请求。 */
  timeoutMs: number;
  /**
   * 附带的 `Cookie` 请求头原文（如 `token=…; session=…`）；空 = 不带这个头。
   *
   * ComfyUI 自己不做鉴权，但把 8188 藏在**需要登录的反代**后面（Cloudflare Access、
   * Basic Auth、自建网关）时，不带 cookie 连 `/system_stats` 都读不到。
   */
  cookies?: string;
}

export class ComfyError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "ComfyError";
    this.status = status;
  }
}

export interface ComfyNode {
  class_type?: string;
  inputs?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

/** ComfyUI 的「API 格式」：节点 id → 节点。 */
export type ComfyWorkflow = Record<string, ComfyNode>;

export interface ComfyBinding {
  node: string;
  input: string;
}

export interface ComfyBindings {
  prompt?: ComfyBinding;
  first?: ComfyBinding;
  last?: ComfyBinding;
  width?: ComfyBinding;
  height?: ComfyBinding;
  seconds?: ComfyBinding;
  seed?: ComfyBinding;
  /** 工作流里自带的 LoadImage 节点 id（有的话首帧图直接替换它的文件名）。 */
  loadImage?: string;
}

export interface ComfyBindingOverrides {
  prompt?: string;
  first?: string;
  last?: string;
  width?: string;
  height?: string;
  seconds?: string;
  seed?: string;
}

const PROMPT_KEYS = ["text", "prompt", "positive", "positive_prompt", "caption"];
const FIRST_KEYS = ["first", "first_frame", "first_image", "start_image", "init_image", "image"];
const LAST_KEYS = ["last", "last_frame", "last_image", "end_image"];
const WIDTH_KEYS = ["width"];
const HEIGHT_KEYS = ["height"];
const SECONDS_KEYS = ["seconds", "duration", "video_length", "length"];
const SEED_KEYS = ["seed", "noise_seed", "rand_seed"];

export function normalizeComfyBaseUrl(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  if (trimmed === "") return "http://127.0.0.1:8188";
  return trimmed.replace(/\/+$/, "");
}

/**
 * 归一化 `Cookie` 请求头原文。
 *
 * 用户多半直接从浏览器的开发者工具里复制：那里可能带 `Cookie: ` 前缀，整段
 * 「Copy request headers」还夹着 Accept 之类的别的头，长 cookie 也可能折成几行。
 * 这里统一收成一行 `a=1; b=2`：只认 Cookie 那一行（加它的续行）、剥掉前缀、
 * 去掉每段末尾多余的分号。空串（或只有空白）= 不带这个头。
 */
export function normalizeComfyCookies(value: string | undefined): string {
  const trimmed = (value ?? "").trim();
  if (trimmed === "") return "";
  const lines = trimmed
    .split(/[\r\n]+/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
  // 整块粘贴时只认 Cookie：它那一行，加上后面不以「名字:」开头的续行。
  const start = lines.findIndex((line) => /^cookie\s*:/i.test(line));
  const picked =
    start < 0 ? lines : [lines[start], ...lines.slice(start + 1).filter((line) => !/^[A-Za-z0-9_-]+\s*:/.test(line))];
  return picked
    // 每段先去掉自己的尾分号，再拼起来——不然 `a=1;` + `b=2` 会拼出 `a=1;; b=2`。
    .map((line) => line.replace(/[;\s]+$/, ""))
    .join("; ")
    .replace(/^cookie\s*:/i, " ")
    .replace(/[;\s]+$/, "")
    .trim();
}

export function formatBinding(binding: ComfyBinding | undefined): string {
  return binding === undefined ? "" : binding.node + "." + binding.input;
}

/** 解析 `节点ID.输入名`。节点 id 里可能带点，所以按**最后一个**点切分。 */
export function parseBinding(text: string | undefined): ComfyBinding | undefined {
  const trimmed = (text ?? "").trim();
  if (trimmed === "") return undefined;
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0 || dot === trimmed.length - 1) return undefined;
  return { node: trimmed.slice(0, dot), input: trimmed.slice(dot + 1) };
}

export type ComfyParseResult =
  | { ok: true; workflow: ComfyWorkflow; nodes: number; converted?: boolean; droppedWidgets?: number }
  | { ok: false; error: string };

/** 界面格式里 seed / 步数这类控件后面跟的那个控制项，它不是节点输入。 */
const UI_CONTROL_WORDS = new Set(["fixed", "increment", "decrement", "randomize"]);

/** 界面格式的连线表：链接 id → 来源节点 + 槽位。旧版是数组，新版是对象，两种都读。 */
function uiLinkTable(record: Record<string, unknown>): Map<number, { originId: string; originSlot: number }> {
  const table = new Map<number, { originId: string; originSlot: number }>();
  if (!Array.isArray(record.links)) return table;
  for (const item of record.links) {
    if (Array.isArray(item)) {
      const id = Number(item[0]);
      if (!Number.isFinite(id)) continue;
      table.set(id, { originId: String(item[1] ?? ""), originSlot: Number(item[2] ?? 0) || 0 });
      continue;
    }
    if (item !== null && typeof item === "object") {
      const entry = item as Record<string, unknown>;
      const id = Number(entry.id);
      if (!Number.isFinite(id)) continue;
      table.set(id, { originId: String(entry.origin_id ?? ""), originSlot: Number(entry.origin_slot ?? 0) || 0 });
    }
  }
  return table;
}

/**
 * ComfyUI **界面格式** → API 格式。
 *
 * 官方示例工作流（FlashML-org/FreeVideo 的 example_workflows/FreeVideo-All-in-One.json）就是界面格式，
 * 而 ComfyUI 的「Save (API Format)」藏得比较深，所以这里直接替用户转一遍：
 * - 有 link 的输入 → 查连线表，写成 [来源节点 id, 来源槽位]；
 * - 带 widget 的输入 → 按顺序从 widgets_values 取（值后面那个 fixed / randomize 是控件，要跳过）。
 */
function convertUiWorkflow(
  record: Record<string, unknown>
): { ok: true; workflow: ComfyWorkflow; nodes: number; droppedWidgets: number } | { ok: false; error: string } {
  const rawNodes = record.nodes;
  if (!Array.isArray(rawNodes)) return { ok: false, error: "没有 nodes 数组" };
  const links = uiLinkTable(record);
  const workflow: ComfyWorkflow = {};
  // 老版 ComfyUI 导出的界面格式里，widget（不是可连线输入的那些框）不出现在 inputs 数组里，
  // 只能靠 widgets_values 的顺序猜名字——猜不到就只报个数，让人改用 Save (API Format)。
  let droppedWidgets = 0;
  for (const item of rawNodes) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue;
    const node = item as Record<string, unknown>;
    const id = node.id;
    if (id === undefined || id === null || String(id) === "") continue;
    const classType = typeof node.type === "string" ? node.type.trim() : "";
    // 便签（Note / MarkdownNote）不是节点；mode 2 / 4 是画布上的「静音」「旁路」。
    if (classType === "" || classType === "Note" || classType === "MarkdownNote") continue;
    const mode = Number(node.mode);
    if (mode === 2 || mode === 4) continue;
    const widgets: unknown[] = Array.isArray(node.widgets_values) ? [...node.widgets_values] : [];
    let widgetIndex = 0;
    const inputs: Record<string, unknown> = {};
    const declared = Array.isArray(node.inputs) ? node.inputs : [];
    for (const slot of declared) {
      if (slot === null || typeof slot !== "object" || Array.isArray(slot)) continue;
      const spec = slot as Record<string, unknown>;
      const name = typeof spec.name === "string" ? spec.name : "";
      if (name === "") continue;
      const link = spec.link;
      if (link !== null && link !== undefined) {
        const end = links.get(Number(link));
        if (end !== undefined) {
          inputs[name] = [end.originId, end.originSlot];
          continue;
        }
      }
      if (spec.widget === undefined) continue;
      if (widgetIndex >= widgets.length) continue;
      inputs[name] = widgets[widgetIndex];
      widgetIndex += 1;
      if (UI_CONTROL_WORDS.has(String(widgets[widgetIndex]))) widgetIndex += 1;
    }
    droppedWidgets += Math.max(0, widgets.length - widgetIndex);
    const entry: ComfyNode = { class_type: classType, inputs };
    if (typeof node.title === "string" && node.title !== "") entry._meta = { title: node.title };
    workflow[String(id)] = entry;
  }
  const uiIds = Object.keys(workflow);
  if (uiIds.length === 0) return { ok: false, error: "里面没有任何可用节点（便签与静音 / 旁路节点不算）" };
  return { ok: true, workflow, nodes: uiIds.length, droppedWidgets };
}

export function parseComfyWorkflow(text: string): ComfyParseResult {
  const trimmed = (text ?? "").trim();
  if (trimmed === "") return { ok: false, error: "工作流是空的" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: "不是合法 JSON：" + reason };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "顶层必须是「节点 id → 节点」的对象" };
  }
  const record = parsed as Record<string, unknown>;
  if (Array.isArray(record.nodes)) {
    // 新版 ComfyUI 模板（例如 MiniMax-H3-Image）使用子图（subgraph）：顶层 nodes 里是一个
    // type 为 UUID 的子图实例，真正的节点藏在 definitions.subgraphs 里。当前转换器只认
    // 平铺的顶层节点，不能把子图展开；与其把控件值丢光 / 生成 UUID 节点让 ComfyUI 400，
    // 不如直接告诉用户在 ComfyUI 里用「导出（API）」拿展开后的版本。
    const definitions = record.definitions;
    const subgraphs =
      definitions !== null && typeof definitions === "object" && !Array.isArray(definitions)
        ? (definitions as Record<string, unknown>).subgraphs
        : undefined;
    if (Array.isArray(subgraphs) && subgraphs.length > 0) {
      return {
        ok: false,
        error: "这份工作流使用了 ComfyUI 子图（subgraph），插件不能直接转换子图界面格式；请在 ComfyUI 里用「导出（API）」导出展开后的 API 格式再粘贴。"
      };
    }
    // 界面格式（nodes + links）。官方示例工作流就是这个格式，直接转一遍比让用户去找
    // 藏得很深的「Save (API Format)」友好得多。
    const converted = convertUiWorkflow(record);
    if (converted.ok === true)
      return {
        ok: true,
        workflow: converted.workflow,
        nodes: converted.nodes,
        converted: true,
        droppedWidgets: converted.droppedWidgets
      };
    return { ok: false, error: "看起来是 ComfyUI 界面导出的工作流，但转换失败：" + converted.error };
  }
  const ids = Object.keys(record);
  if (ids.length === 0) return { ok: false, error: "工作流里没有任何节点" };
  for (const id of ids) {
    const node = record[id];
    if (node === null || typeof node !== "object" || Array.isArray(node)) return { ok: false, error: "节点 " + id + " 不是对象" };
    const classType = (node as ComfyNode).class_type;
    if (typeof classType !== "string" || classType.trim() === "") return { ok: false, error: "节点 " + id + " 缺少 class_type" };
  }
  return { ok: true, workflow: record as ComfyWorkflow, nodes: ids.length };
}

/** 收集一个工作流 JSON 树里出现过的 `{{占位符}}` 名字（按出现顺序去重）。 */
export function collectComfyPlaceholders(node: unknown): string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  const walk = (value: unknown): void => {
    if (typeof value === "string") {
      for (const match of value.matchAll(/\{\{(\w+)\}\}/g)) {
        const name = match[1];
        if (!seen.has(name)) {
          seen.add(name);
          names.push(name);
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    if (value !== null && typeof value === "object") {
      for (const item of Object.values(value as Record<string, unknown>)) walk(item);
    }
  };
  walk(node);
  return names;
}

/**
 * 在 **JSON 树**上替换 `{{占位符}}`（演示 / 视频两条 ComfyUI 路径共用）。
 *
 * - 整串恰好是一个占位符 → 取原始类型（数字就是数字：`Empty*` / `KSampler`
 *   收到字符串会报 type 错）；
 * - 嵌在字符串中间 → 取文本形态；
 * - `values[name] === undefined` → 原样保留，由调用方 `collectComfyPlaceholders`
 *   检查并给出「哪个占位符没有值、该去设置里填什么」的报错；
 * - 不是在 JSON 文本上做字符串替换：提示词里的引号 / 换行不会破坏工作流。
 */
export function substituteComfyPlaceholders(
  node: unknown,
  values: Record<string, string | number | undefined>,
  used?: Set<string>
): unknown {
  if (typeof node === "string") {
    const exact = /^\{\{(\w+)\}\}$/.exec(node);
    if (exact !== null && Object.prototype.hasOwnProperty.call(values, exact[1]) && values[exact[1]] !== undefined) {
      used?.add(exact[1]);
      return values[exact[1]];
    }
    return node.replace(/\{\{(\w+)\}\}/g, (whole, key: string) => {
      if (!Object.prototype.hasOwnProperty.call(values, key) || values[key] === undefined) return whole;
      used?.add(key);
      return String(values[key]);
    });
  }
  if (Array.isArray(node)) return node.map((item) => substituteComfyPlaceholders(item, values, used));
  if (node !== null && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      out[key] = substituteComfyPlaceholders(value, values, used);
    }
    return out;
  }
  return node;
}

const IMAGE_PLACEHOLDER_CORE = ["prompt", "negative_prompt", "width", "height", "seed", "steps", "cfg", "sampler", "denoising", "model", "batch"];
const VIDEO_PLACEHOLDER_NAMES = ["prompt", "width", "height", "seconds", "seed", "image", "image1", "first", "first_frame", "last", "last_frame"];

export function isImageComfyPlaceholder(name: string): boolean {
  return IMAGE_PLACEHOLDER_CORE.includes(name) || /^image\d*$/.test(name);
}

export function isVideoComfyPlaceholder(name: string): boolean {
  return VIDEO_PLACEHOLDER_NAMES.includes(name) || /^image\d+$/.test(name);
}

export type ComfyWorkflowValidationResult =
  | { ok: true; nodes: number; converted: boolean; droppedWidgets: number; placeholders: string[]; notes: string[] }
  | { ok: false; error: string };

export interface ComfyImageBindings {
  /** 自动探测到的提示词注入点（仅在没写 {{prompt}} 占位符时使用）。 */
  prompt?: ComfyBinding;
  /** 自动探测到的种子注入点（仅在没写 {{seed}} 占位符时使用，避免固定 seed 命中缓存）。 */
  seed?: ComfyBinding;
  notes: string[];
}

const IMAGE_PROMPT_BAD_TITLE = /(negative|system[ _-]?prompt|task[ _-]?prompt|instruction|prompt[ _-]?expander)/i;
const IMAGE_PROMPT_GOOD_TITLE = /(user[ _-]?prompt|positive)/i;
const IMAGE_PROMPT_INPUT_KEYS = ["prompt", "positive", "positive_prompt", "text", "caption", "value"];
const IMAGE_SEED_KEYS = ["seed", "noise_seed", "rand_seed"];

/**
 * 自定义生图 ComfyUI 工作流的自动注入点探测（不写 `{{prompt}}` / `{{seed}}` 占位符时用）。
 *
 * 为什么需要：官方模板（如 MiniMax-H3-Image 文生图）里提示词是写死在节点里的示例文本，
 * 用户导入原始工作流后，任务提示词根本没地方写进去——结果生成的是「默认提示词」的图，
 * 固定 seed 还会命中 ComfyUI 缓存秒出旧图。
 *
 * 判定优先级：
 *   1. 节点是某个 `positive` 输入的连线来源（标准 KSampler -> CLIPTextEncode 结构）加分；
 *      是 `negative` 输入的来源直接重罚，绝不把任务提示词写进负向提示词；
 *   2. 标题带 `user_prompt` / `positive`（官方 H3 的 `Text (user_prompt)`）强加分；
 *      `system_prompt` / `task_prompt` / `negative` 直接排除；
 *   3. 常见 `CLIPTextEncode.text` / `PrimitiveStringMultiline.value` 等按类名与输入名加分；
 *   4. 多个同等分候选（例如三个同名 PrimitiveStringMultiline 且都没标题）时不瞎猜，
 *      返回 undefined 让用户写 `{{prompt}}` 占位符。
 */
export function detectImageComfyBindings(workflow: ComfyWorkflow): ComfyImageBindings {
  const notes: string[] = [];
  const positiveSources = new Set<string>();
  const negativeSources = new Set<string>();
  for (const id of Object.keys(workflow)) {
    const inputs = workflow[id]?.inputs;
    if (inputs === undefined) continue;
    for (const [key, value] of Object.entries(inputs)) {
      if (!Array.isArray(value) || typeof value[0] !== "string") continue;
      const lower = key.toLowerCase();
      if (lower === "positive" || lower === "positive_prompt") positiveSources.add(value[0]);
      else if (lower === "negative" || lower === "negative_prompt") negativeSources.add(value[0]);
    }
  }
  const scored: Array<{ binding: ComfyBinding; score: number; title: string; order: number }> = [];
  nodeOrder(workflow).forEach((id, order) => {
    const node = workflow[id];
    const inputs = node?.inputs;
    if (node === undefined || inputs === undefined) return;
    const classType = node.class_type ?? "";
    const title = node._meta !== undefined && typeof node._meta.title === "string" ? node._meta.title : "";
    const haystack = `${classType} ${title}`.toLowerCase();
    if (IMAGE_PROMPT_BAD_TITLE.test(haystack)) return;
    for (const key of IMAGE_PROMPT_INPUT_KEYS) {
      const value = inputs[key];
      if (typeof value !== "string") continue; // 连线（数组）不是字面量提示词
      if (key === "value" && !/(primitive|string|text|constant)/i.test(classType)) continue;
      let score = 0;
      if (positiveSources.has(id)) score += 120;
      if (negativeSources.has(id)) score -= 200;
      if (IMAGE_PROMPT_GOOD_TITLE.test(title)) score += 100;
      else if (/prompt|positive/i.test(title)) score += 30;
      if (/clip.?text.?encode|textencode/i.test(classType)) score += 30;
      if (/(primitive|string|text|constant)/i.test(classType)) score += 20;
      if (key === "prompt" || key === "positive" || key === "positive_prompt") score += 25;
      else if (key === "text" || key === "caption") score += 15;
      else if (key === "value") score += 10;
      if (value.trim().length >= 20) score += 5;
      if (score > -200) scored.push({ binding: { node: id, input: key }, score, title: title || classType, order });
      break;
    }
  });
  let prompt: ComfyBinding | undefined;
  if (scored.length > 0) {
    scored.sort((a, b) => b.score - a.score || a.order - b.order);
    const best = scored[0];
    const second = scored[1];
    const clearlyBest = second === undefined || best.score >= second.score + 20;
    const hasSignal =
      positiveSources.has(best.binding.node) ||
      IMAGE_PROMPT_GOOD_TITLE.test(best.title) ||
      /clip.?text.?encode|textencode/i.test(best.title);
    if (best.score >= 30 && clearlyBest && (hasSignal || scored.length === 1)) {
      prompt = best.binding;
      if (scored.length > 1) {
        notes.push(
          `提示词有多个候选（${scored
            .map((item) => `${item.binding.node}.${item.binding.input}${item.title === "" ? "" : " " + item.title}`)
            .join("、")}），当前用 ${formatBinding(prompt)}。`
        );
      }
    } else if (scored.length > 1) {
      notes.push(
        `提示词有多个候选且无法确定该写哪一个（${scored
          .map((item) => `${item.binding.node}.${item.binding.input}${item.title === "" ? "" : " " + item.title}`)
          .join("、")}）；请在提示词节点写 {{prompt}} 占位符。`
      );
    }
  }
  const seedCandidates: Array<{ binding: ComfyBinding; score: number; order: number }> = [];
  nodeOrder(workflow).forEach((id, order) => {
    const node = workflow[id];
    const inputs = node?.inputs;
    if (inputs === undefined) return;
    for (const key of IMAGE_SEED_KEYS) {
      const value = inputs[key];
      if (typeof value !== "number") continue;
      let score = 0;
      if (/ksampler|sampler|randomnoise/i.test(node?.class_type ?? "")) score += 20;
      if (key === "seed") score += 5;
      seedCandidates.push({ binding: { node: id, input: key }, score, order });
      break;
    }
  });
  let seed: ComfyBinding | undefined;
  if (seedCandidates.length > 0) {
    seedCandidates.sort((a, b) => b.score - a.score || a.order - b.order);
    seed = seedCandidates[0].binding;
  }
  return { prompt, seed, notes };
}

/**
 * 设置页用的生图工作流提醒：工作流里既没有 `{{prompt}}` 占位符、也没探测到提示词输入时，
 * 返回一句警告（否则生成会原样用工作流自带的提示词）。正常或无法解析（另有报错）返回 null。
 */
export function imageComfyWorkflowNotice(text: string): string | null {
  if ((text ?? "").trim() === "") return null;
  const parsed = parseComfyWorkflow(text);
  if (parsed.ok === false) return null;
  if (parsed.converted === true && (parsed.droppedWidgets ?? 0) > 0) return null;
  if (collectComfyPlaceholders(parsed.workflow).includes("prompt")) return null;
  if (detectImageComfyBindings(parsed.workflow).prompt !== undefined) return null;
  return "没找到提示词注入点：工作流里既没有 {{prompt}} 占位符，也没探测到提示词输入（如 CLIPTextEncode.text 或标题为 Text (user_prompt) 的节点）。生成时会原样使用工作流里写死的提示词，不会用你在「图片生成」里填的提示词；请把提示词节点的内容改成 {{prompt}}。";
}

/**
 * 保存工作流时（以及校验 / 测试连接前）的纯本地校验：不联网、不花钱。
 *
 * 重点拦住三类「粘进去看着没问题、真跑才 400」的工作流：
 *   1. 不是合法 JSON / 不是 ComfyUI 节点结构；
 *   2. 界面格式（nodes + links）但老版导出丢了控件值 → 自动转换也救不回来；
 *   3. 占位符拼错或不被支持（如生图工作流里写 `{{negative}}`）。
 */
export function validateComfyWorkflowText(text: string, mode: "image" | "video"): ComfyWorkflowValidationResult {
  const parsed = parseComfyWorkflow(text);
  if (parsed.ok === false) return { ok: false, error: parsed.error };
  const droppedWidgets = parsed.droppedWidgets ?? 0;
  if (parsed.converted === true && droppedWidgets > 0) {
    return {
      ok: false,
      error: `这是 ComfyUI 界面格式的工作流，但有 ${droppedWidgets} 个控件值没能对应到输入（这份导出较老）。请在 ComfyUI 里用「导出（API）/ Save (API Format)」重新导出后再粘贴。`
    };
  }
  const placeholders = collectComfyPlaceholders(parsed.workflow);
  const allowed = mode === "image" ? isImageComfyPlaceholder : isVideoComfyPlaceholder;
  const unknown = placeholders.filter((name) => !allowed(name));
  if (unknown.length > 0) {
    const supported =
      mode === "image"
        ? "{{prompt}} {{negative_prompt}} {{width}} {{height}} {{seed}} {{steps}} {{cfg}} {{sampler}} {{denoising}} {{model}} {{batch}} {{image}} {{image1}}…"
        : "{{prompt}} {{width}} {{height}} {{seconds}} {{seed}} {{image}} / {{image1}} / {{first}} {{last}}";
    return {
      ok: false,
      error: `不认识的占位符：${unknown.map((name) => `{{${name}}}`).join("、")}。${mode === "image" ? "自定义生图" : "本地 ComfyUI 视频"}工作流支持：${supported}。`
    };
  }
  const notes: string[] = [];
  if (parsed.converted === true) notes.push(`检测到 ComfyUI 界面格式的工作流，已自动转成 API 格式（${parsed.nodes} 个节点）。`);
  if (mode === "image" && !placeholders.includes("prompt") && detectImageComfyBindings(parsed.workflow).prompt === undefined) {
    notes.push(
      "没找到提示词注入点：工作流里既没有 {{prompt}} 占位符，也没探测到提示词输入（如 CLIPTextEncode.text 或标题为 Text (user_prompt) 的节点）；生成时会原样使用工作流里写死的提示词。"
    );
  }
  return { ok: true, nodes: parsed.nodes, converted: parsed.converted === true, droppedWidgets, placeholders, notes };
}

/** 未替换占位符的统一报错文案（提示语按场景给）。 */
export function unresolvedPlaceholdersMessage(names: string[], mode: "image" | "video"): string {
  const hints: string[] = [];
  if (names.some((name) => /^image\d*$/.test(name))) {
    hints.push(
      mode === "image"
        ? "{{image}} 需要参考图，但本次请求没有参考图（纯文生图）；请先上传参考图，或把工作流里的 {{image}} 改成固定图片名 / 去掉"
        : "{{image}} 需要首帧图，但本次没有上传首帧；请先提供首帧图"
    );
  }
  if (mode === "video") {
    if (names.includes("width") || names.includes("height")) hints.push("请在设置页填写「宽度 / 高度」（0 = 用工作流里的值，无法替换占位符）");
    if (names.includes("seconds")) hints.push("请在设置页填写「时长（秒）」（0 = 用工作流里的值，无法替换占位符）");
    if (names.includes("last") || names.includes("last_frame")) hints.push("本次没有尾帧图，工作流里的尾帧占位符没有值");
  }
  const detail = hints.length > 0 ? `（${hints.join("；")}）` : "";
  return `工作流里还有未替换的占位符：${names.map((name) => `{{${name}}}`).join("、")}。${detail}`;
}

/** 只有界面预览与报错信息用：把工作流里的一批候选输入列出来。 */
function nodeOrder(workflow: ComfyWorkflow): string[] {
  return Object.keys(workflow).sort((a, b) => {
    const na = Number(a);
    const nb = Number(b);
    const fa = Number.isFinite(na);
    const fb = Number.isFinite(nb);
    if (fa && fb) return na - nb;
    if (fa !== fb) return fa ? -1 : 1;
    return a.localeCompare(b);
  });
}

interface Candidate {
  binding: ComfyBinding;
  title: string;
}

function candidates(workflow: ComfyWorkflow, keys: string[], want: "string" | "number"): Candidate[] {
  const found: Candidate[] = [];
  for (const id of nodeOrder(workflow)) {
    const node = workflow[id];
    const inputs = node?.inputs;
    if (inputs === undefined) continue;
    for (const key of keys) {
      const value = inputs[key];
      if (value === undefined) continue;
      if (want === "string" && typeof value !== "string") continue;
      if (want === "number" && typeof value !== "number") continue;
      const meta = node?._meta;
      const title = meta !== undefined && typeof meta.title === "string" ? meta.title : (node?.class_type ?? "");
      found.push({ binding: { node: id, input: key }, title });
    }
  }
  return found;
}

export interface ComfyDetectResult {
  bindings: ComfyBindings;
  notes: string[];
}

/**
 * `/object_info` 单类型查询返回的定义里，我们关心的那部分。
 *
 * ComfyUI 的写法是 `{ input: { required, optional }, output: [...], name }`——注意 **input 包了一层**；
 * 也兼容「直接平铺 required / optional」的第三方实现，两种都读得到才不至于探测不到 IMAGE 输入。
 */
export interface ComfyObjectInputSpec {
  required?: Record<string, unknown[]>;
  optional?: Record<string, unknown[]>;
}

export interface ComfyNodeSpec extends ComfyObjectInputSpec {
  input?: ComfyObjectInputSpec;
  output?: unknown[];
  display_name?: string;
}

export type ComfyObjectInfo = Record<string, ComfyNodeSpec>;

/**
 * 按节点类型查 ComfyUI 的节点定义。
 *
 * 为什么要查：**工作流里没写的输入，在 JSON 里根本看不见**。FreeVideo 的
 * `FreeVideoMedia.first` 就是这种 optional IMAGE 输入——用户在界面里没连首帧图，
 * 导出的工作流里就没有这个键，只靠「扫工作流里已存在的输入」永远找不到它。
 * 拿到节点定义才知道「这个节点接得下 IMAGE，键名叫 first」，于是能自动补上连线。
 *
 * 查不到（ComfyUI 没启动 / 类型不存在）只跳过不抛错：调用方按「没有额外信息」继续。
 */
export async function fetchComfyObjectInfo(request: ComfyRequest, classTypes: string[]): Promise<ComfyObjectInfo> {
  const out: ComfyObjectInfo = {};
  const unique = Array.from(new Set(classTypes.filter((item) => typeof item === "string" && item.trim() !== "")));
  await Promise.all(
    unique.map(async (classType) => {
      try {
        const response = await comfyFetch(request, "/object_info/" + encodeURIComponent(classType));
        if (response.ok !== true) return;
        const data = (await response.json()) as Record<string, ComfyNodeSpec>;
        const spec = data[classType];
        if (spec !== undefined) out[classType] = spec;
      } catch {
        // 单个类型查不到不影响其它类型，也不影响「没有额外信息」这条兜底。
      }
    })
  );
  return out;
}

/** 这个节点定义里哪些输入吃 IMAGE（optional 在前：required 的 IMAGE 输入通常必须自己连）。 */
function imageInputNames(spec: ComfyNodeSpec | undefined): string[] {
  if (spec === undefined) return [];
  const group = spec.input ?? spec;
  const names: string[] = [];
  for (const part of [group.optional ?? {}, group.required ?? {}]) {
    for (const [key, value] of Object.entries(part)) {
      if (Array.isArray(value) && value[0] === "IMAGE") names.push(key);
    }
  }
  return names;
}

/**
 * 在工作流里找一个**接得下 IMAGE 且名字符合候选**的输入，用于自动补首帧 / 尾帧连线。
 * 名字不在候选里的 IMAGE 输入（reference / mask 之类）一律不猜——接错比不接更坏。
 */
function findImageInput(workflow: ComfyWorkflow, info: ComfyObjectInfo, keys: string[]): ComfyBinding | undefined {
  const wanted = keys.map((key) => key.toLowerCase());
  for (const id of nodeOrder(workflow)) {
    const node = workflow[id];
    if (node === undefined) continue;
    for (const name of imageInputNames(info[node.class_type ?? ""])) {
      if (!wanted.includes(name.toLowerCase())) continue;
      if (Array.isArray(node.inputs?.[name])) continue; // 已被别的连线占用
      return { node: id, input: name };
    }
  }
  return undefined;
}

/**
 * 探测注入点。显式覆盖优先；否则按上面的候选名列表，节点按数字 id 升序取第一个。
 * 覆盖写错（节点或输入不存在）时只记一条 note 并回退到自动探测，不抛错——这样设置页的预览也能用。
 */
export function detectComfyBindings(
  workflow: ComfyWorkflow,
  overrides: ComfyBindingOverrides = {},
  info?: ComfyObjectInfo
): ComfyDetectResult {
  const notes: string[] = [];
  // 一个 LoadImage 只装一张图：首帧用第一个；尾帧只在真有第二个时才走「替换文件名」这条路。
  // 只有一个 LoadImage 还把尾帧也指过去，注入尾帧时会静默顶掉首帧的图 —— 这种错在界面上看不出来。
  const loadImageIds = nodeOrder(workflow).filter((id) => workflow[id]?.class_type === "LoadImage");

  /** 用户显式填的 `节点ID.输入名`：只有真能写进去才采用，否则记一条 note 并回退。 */
  const overrideBinding = (label: string, override: string | undefined): ComfyBinding | undefined => {
    if (override === undefined || override.trim() === "") return undefined;
    const binding = parseBinding(override);
    if (binding === undefined) {
      notes.push(label + "覆盖「" + override + "」不是 节点ID.输入名 的写法，已忽略。");
    } else if (workflow[binding.node] === undefined) {
      notes.push(label + "覆盖指向的节点 " + binding.node + " 不存在，已忽略。");
    } else if (workflow[binding.node].inputs?.[binding.input] === undefined) {
      notes.push(label + "覆盖指向的输入 " + override + " 不存在，已忽略。");
    } else {
      return binding;
    }
    return undefined;
  };

  const autoBinding = (label: string, keys: string[], want: "string" | "number"): ComfyBinding | undefined => {
    const list = candidates(workflow, keys, want);
    if (list.length > 1) {
      notes.push(label + "有 " + list.length + " 个候选（" + list.map((item) => item.binding.node + "." + item.binding.input + (item.title === "" ? "" : " " + item.title)).join("、") + "），当前用第一个。");
    }
    return list[0]?.binding;
  };

  const pick = (label: string, override: string | undefined, keys: string[], want: "string" | "number"): ComfyBinding | undefined =>
    overrideBinding(label, override) ?? autoBinding(label, keys, want);

  /**
   * 图像断点分四级找：显式覆盖 → 工作流自带的 LoadImage（替换它的 image 文件名，连线不动）
   * → 工作流里已经写着的 first 类输入 → **节点定义里的 optional IMAGE 输入**（工作流里没写的那种，补连线）。
   * 前两级命中时不再往下扫，免得对着一个用不上的候选报「有多个候选」。
   */
  const locateImage = (label: string, override: string | undefined, keys: string[], loadImageId?: string): { binding: ComfyBinding | undefined; source: string } => {
    const explicit = overrideBinding(label, override);
    if (explicit !== undefined) return { binding: explicit, source: "override" };
    if (loadImageId !== undefined) return { binding: { node: loadImageId, input: "image" }, source: "loadImage" };
    const existing = autoBinding(label, keys, "string");
    if (existing !== undefined) return { binding: existing, source: "input" };
    if (info !== undefined) {
      const declared = findImageInput(workflow, info, keys);
      if (declared !== undefined) return { binding: declared, source: "declared" };
    }
    return { binding: undefined, source: "none" };
  };

  const first = locateImage("首帧", overrides.first, FIRST_KEYS, loadImageIds[0]);
  // 尾帧拿第二个 LoadImage（没有就交给「已存在的 last 类输入 / 节点定义里的 optional IMAGE」）。
  const last = locateImage("尾帧", overrides.last, LAST_KEYS, loadImageIds[1]);

  const bindings: ComfyBindings = {
    prompt: pick("提示词", overrides.prompt, PROMPT_KEYS, "string"),
    width: pick("宽度", overrides.width, WIDTH_KEYS, "number"),
    height: pick("高度", overrides.height, HEIGHT_KEYS, "number"),
    seconds: pick("时长", overrides.seconds, SECONDS_KEYS, "number"),
    seed: pick("种子", overrides.seed, SEED_KEYS, "number"),
    first: first.binding,
    last: last.binding
  };
  if (loadImageIds.length > 0) bindings.loadImage = loadImageIds[0];
  if (first.source === "loadImage") {
    notes.push("工作流里已有 LoadImage 节点（id=" + (first.binding?.node ?? "") + "），首帧图会直接替换它的 image 文件名。");
  } else if (first.source === "declared") {
    notes.push("工作流里没有连首帧图，但按节点定义 " + formatBinding(first.binding) + " 接得下 IMAGE——提交时会插入一个 LoadImage 节点连过去。");
  } else if (first.source === "none") {
    notes.push("没有找到首帧图的注入点（既没有 LoadImage 节点，也没有 first 之类的 IMAGE 输入）——图生视频会在提交时报错。");
  }
  if (last.source === "declared") {
    notes.push("尾帧图会接到 " + formatBinding(last.binding) + "（工作流里原本没连这个 IMAGE 输入）。");
  }
  return { bindings, notes };
}

export interface ComfyInjectionInput {
  prompt?: string;
  width?: number;
  height?: number;
  seconds?: number;
  seed?: number;
  /** 已上传到 ComfyUI 的首帧文件名（uploadComfyImage 的返回值）。 */
  firstImageName?: string;
  lastImageName?: string;
  /**
   * 首帧文件名是通过工作流里的 `{{image}}` / `{{first}}` 占位符写进去的：
   * 这时不再重复替换 LoadImage，但 **`first_frame_reference` 开关仍要打开**，
   * 否则 FreeVideo 这类节点收到首帧也不会用（表现和没接首帧一样）。
   */
  firstImageInPlaceholder?: boolean;
}

export interface ComfyInjectionResult {
  workflow: ComfyWorkflow;
  bindings: ComfyBindings;
  notes: string[];
}

function cloneWorkflow(workflow: ComfyWorkflow): ComfyWorkflow {
  return JSON.parse(JSON.stringify(workflow)) as ComfyWorkflow;
}

function nextNodeId(workflow: ComfyWorkflow): string {
  let max = 0;
  for (const id of Object.keys(workflow)) {
    const value = Number(id);
    if (Number.isFinite(value) && value > max) max = Math.floor(value);
  }
  let candidate = String(max + 1);
  while (Object.prototype.hasOwnProperty.call(workflow, candidate)) candidate = String(Number(candidate) + 1);
  return candidate;
}

function injectImage(workflow: ComfyWorkflow, bindings: ComfyBindings, name: string, which: "first" | "last", notes: string[]): void {
  const target = which === "first" ? bindings.first : bindings.last;
  const label = which === "first" ? "首帧" : "尾帧";
  if (target === undefined) {
    if (which === "first") {
      throw new ComfyError(
        "工作流里没有可以接收首帧图的位置：请在工作流里放一个 LoadImage 节点（把它的 IMAGE 输出连给视频节点），" +
          "或在设置页把「首帧图注入点」填成 节点ID.输入名（例如 2.first）。" +
          "如果这个节点确实有 IMAGE 输入却仍报这一条，多半是 ComfyUI 没在配置的地址上跑，读不到它的节点定义。"
      );
    }
    notes.push("工作流里没有尾帧输入，尾帧图已忽略。");
    return;
  }
  const node = workflow[target.node];
  if (node === undefined) throw new ComfyError("首帧目标 " + formatBinding(target) + " 指向的节点不存在。");
  if (node.class_type === "LoadImage" && target.input === "image") {
    node.inputs = { ...(node.inputs ?? {}), image: name };
    notes.push("已把" + label + "图替换为 " + name + "（工作流自带的 LoadImage 节点 " + target.node + "）。");
    return;
  }
  const newId = nextNodeId(workflow);
  workflow[newId] = { class_type: "LoadImage", inputs: { image: name }, _meta: { title: "游戏素材大师 · " + label + "图" } };
  node.inputs = { ...(node.inputs ?? {}) };
  node.inputs[target.input] = [newId, 0];
  notes.push("已插入 LoadImage 节点 " + newId + "，把 " + name + " 接到 " + formatBinding(target) + "。");
}

export function applyComfyInputs(workflow: ComfyWorkflow, bindings: ComfyBindings, input: ComfyInjectionInput): ComfyInjectionResult {
  const next = cloneWorkflow(workflow);
  const notes: string[] = [];

  const writeLiteral = (binding: ComfyBinding | undefined, value: unknown, label: string): boolean => {
    if (binding === undefined) return false;
    const node = next[binding.node];
    if (node === undefined) return false;
    const inputs = node.inputs ?? {};
    if (Array.isArray(inputs[binding.input])) {
      notes.push(label + "目标 " + formatBinding(binding) + " 现在是连线，已跳过注入（要在 ComfyUI 里先断开这条连线）。");
      return false;
    }
    node.inputs = { ...inputs, [binding.input]: value };
    return true;
  };

  if (typeof input.prompt === "string" && input.prompt !== "") {
    if (bindings.prompt === undefined) {
      throw new ComfyError("工作流里找不到可以写入提示词的文本输入：请放一个提示词节点，或在设置页把「提示词目标」填成 节点ID.输入名。");
    }
    writeLiteral(bindings.prompt, input.prompt, "提示词");
  }
  if (typeof input.width === "number" && input.width > 0) writeLiteral(bindings.width, Math.round(input.width), "宽度");
  if (typeof input.height === "number" && input.height > 0) writeLiteral(bindings.height, Math.round(input.height), "高度");
  if (typeof input.seconds === "number" && input.seconds > 0) writeLiteral(bindings.seconds, Math.round(input.seconds * 100) / 100, "时长");
  if (typeof input.seed === "number" && Number.isFinite(input.seed)) writeLiteral(bindings.seed, Math.max(0, Math.floor(input.seed)), "种子");

  if (typeof input.firstImageName === "string" && input.firstImageName !== "" && input.firstImageInPlaceholder !== true) {
    injectImage(next, bindings, input.firstImageName, "first", notes);
  }
  if (typeof input.firstImageName === "string" && input.firstImageName !== "") {
    // FreeVideo 这类节点有「首帧参考」开关，注入首帧后必须打开它，否则图不参与。
    for (const id of Object.keys(next)) {
      const node = next[id];
      if (node !== undefined && node.inputs !== undefined && node.inputs.first_frame_reference === false) {
        node.inputs = { ...node.inputs, first_frame_reference: true };
        notes.push("已把 " + id + ".first_frame_reference 置为 true，让注入的首帧真正参与生成。");
      }
    }
  }
  if (typeof input.lastImageName === "string" && input.lastImageName !== "") {
    injectImage(next, bindings, input.lastImageName, "last", notes);
  }
  return { workflow: next, bindings, notes };
}

/**
 * 内置默认工作流：FreeVideo（本机装了这个扩展就能直接跑）。
 *
 * 结构对照 FreeVideo 节点在 `/object_info` 里的定义：
 * - `FreeVideoGenerate.text` 是提示词（required STRING），尺寸 / 时长 / 种子都在这一个节点上；
 * - `FreeVideoGenerate.first_frame_reference` 是「首帧参考」开关，注入首帧后必须为 true；
 * - `FreeVideoGenerate.media` 连 `FreeVideoMedia` 的输出；
 * - 首帧图接 `FreeVideoGenerate.first`——官方示例 FreeVideo-All-in-One 就是这么接的。
 *
 * 所以模板自带一个空的 LoadImage（节点 3）并连到 `FreeVideoGenerate.first`：插件把上传后的文件名写进它的
 * `image`，连线不动——比「提交时现插一个节点」稳，也省得用户自己接一遍。
 */
export const DEFAULT_COMFY_WORKFLOW_TEXT = JSON.stringify(
  {
    "1": {
      inputs: {
        text: "在这里写提示词（插件会用项目里的提示词自动替换这一项）",
        width: 512,
        height: 512,
        seconds: 4,
        seed: 0,
        two_pass: true,
        base_steps: 8,
        refine_steps: 3,
        force_regenerate: false,
        preview: false,
        refine_from: "",
        continue_from: "",
        frames: 0,
        first_frame_reference: true,
        first: ["3", 0],
        media: ["2", 0]
      },
      class_type: "FreeVideoGenerate",
      _meta: { title: "FreeVideo" }
    },
    "2": {
      inputs: { assets: "[]" },
      class_type: "FreeVideoMedia",
      _meta: { title: "FreeVideo 素材" }
    },
    "3": {
      inputs: { image: "" },
      class_type: "LoadImage",
      _meta: { title: "游戏素材大师 · 首帧图" }
    }
  },
  null,
  2
);

function newClientId(): string {
  try {
    return "gmm-" + randomUUID();
  } catch {
    return "gmm-" + Date.now() + "-" + Math.random().toString(16).slice(2);
  }
}

async function comfyFetch(request: ComfyRequest, path: string, init?: RequestInit): Promise<Response> {
  const base = normalizeComfyBaseUrl(request.baseUrl);
  const timeoutMs = Math.max(5000, Math.round(request.timeoutMs));
  const timeout = AbortSignal.timeout(timeoutMs);
  // 鉴权反代后面：所有请求（状态、上传、提交、查询）都带上同一份 Cookie。
  const cookies = normalizeComfyCookies(request.cookies);
  const headers = new Headers(init?.headers ?? undefined);
  if (cookies !== "") headers.set("Cookie", cookies);
  try {
    return await fetch(base + path, { ...(init ?? {}), headers, signal: timeout });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (timeout.aborted === true) throw new ComfyError("本地 ComfyUI 请求超时（" + Math.round(timeoutMs / 1000) + " 秒）：" + path);
    throw new ComfyError("无法连接本地 ComfyUI（" + base + "）：" + reason + "。请确认 ComfyUI 正在运行。");
  }
}

async function comfyJson(request: ComfyRequest, path: string, init?: RequestInit): Promise<any> {
  const response = await comfyFetch(request, path, init);
  const text = await response.text().catch(() => "");
  if (response.ok !== true) {
    throw new ComfyError("ComfyUI " + path + " 返回 HTTP " + response.status + "：" + (text.slice(0, 400) === "" ? response.statusText : text.slice(0, 400)), response.status);
  }
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    throw new ComfyError("ComfyUI " + path + " 返回的不是 JSON：" + trimmed.slice(0, 200));
  }
}

export interface ComfyStatus {
  ok: true;
  version: string;
  device?: string;
  queueRunning: number;
  queuePending: number;
}

/** 连通性自检：读 /system_stats 与 /queue。 */
export async function testComfy(request: ComfyRequest): Promise<ComfyStatus> {
  const stats = await comfyJson(request, "/system_stats");
  const version = typeof stats?.system?.comfyui_version === "string" ? stats.system.comfyui_version : "未知";
  const device = Array.isArray(stats?.devices) && typeof stats.devices[0]?.name === "string" ? stats.devices[0].name : undefined;
  const queue = await comfyJson(request, "/queue").catch(() => undefined);
  const running = Array.isArray(queue?.queue_running) ? queue.queue_running.length : 0;
  const pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : 0;
  return { ok: true, version, device, queueRunning: running, queuePending: pending };
}

export async function submitComfyVideo(request: ComfyRequest & { workflow: ComfyWorkflow }): Promise<string> {
  const payload = await comfyJson(request, "/prompt", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: request.workflow, client_id: newClientId() })
  });
  const nodeErrors = payload?.node_errors;
  if (nodeErrors !== undefined && nodeErrors !== null && typeof nodeErrors === "object" && Object.keys(nodeErrors).length > 0) {
    throw new ComfyError("ComfyUI 拒绝了这个工作流：" + JSON.stringify(nodeErrors).slice(0, 500));
  }
  if (payload?.error !== undefined && payload.error !== null) {
    throw new ComfyError("ComfyUI 提交失败：" + JSON.stringify(payload.error).slice(0, 400));
  }
  const promptId = payload?.prompt_id;
  if (typeof promptId !== "string" || promptId === "") {
    throw new ComfyError("ComfyUI 没有返回 prompt_id：" + JSON.stringify(payload).slice(0, 300));
  }
  return promptId;
}

export type ComfyPhase = "pending" | "running" | "succeeded" | "failed";

export interface ComfyFileRef {
  filename: string;
  subfolder: string;
  type: string;
  url: string;
}

export interface ComfyQuery {
  status: ComfyPhase;
  remoteStatus: string;
  file?: ComfyFileRef;
  videoUrl?: string;
  error?: string;
  raw?: unknown;
}

export function comfyViewUrl(baseUrl: string, file: { filename: string; subfolder?: string; type?: string }): string {
  const params = new URLSearchParams();
  params.set("filename", file.filename);
  if (file.subfolder !== undefined && file.subfolder !== "") params.set("subfolder", file.subfolder);
  params.set("type", file.type === undefined || file.type === "" ? "output" : file.type);
  return normalizeComfyBaseUrl(baseUrl) + "/view?" + params.toString();
}

function scoreOutput(item: Record<string, unknown>, filename: string): number {
  const metadata = item.metadata;
  const kind = metadata !== null && typeof metadata === "object" ? (metadata as Record<string, unknown>).kind : undefined;
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  const isImage = ext === "png" || ext === "jpg" || ext === "jpeg" || ext === "webp" || ext === "bmp";
  const isAudio = ext === "flac" || ext === "wav" || ext === "mp3" || ext === "ogg";
  let score = 0;
  if (kind === "video") score += 5;
  else if (typeof kind === "string" && kind !== "") score -= 3;
  if (ext === "mp4" || ext === "webm" || ext === "mkv" || ext === "mov") score += 4;
  else if (ext === "gif") score += 2;
  else if (isImage) score -= 5;
  else if (isAudio) score -= 4;
  else score += 1;
  return score;
}

function pickVideoFile(outputs: unknown, baseUrl: string): ComfyFileRef | undefined {
  if (outputs === null || typeof outputs !== "object") return undefined;
  let best: { score: number; file: ComfyFileRef } | undefined;
  for (const nodeId of Object.keys(outputs as Record<string, unknown>)) {
    const nodeOut = (outputs as Record<string, unknown>)[nodeId];
    if (nodeOut === null || typeof nodeOut !== "object") continue;
    for (const key of Object.keys(nodeOut as Record<string, unknown>)) {
      const list = (nodeOut as Record<string, unknown>)[key];
      if (!Array.isArray(list)) continue;
      for (const raw of list) {
        if (raw === null || typeof raw !== "object") continue;
        const item = raw as Record<string, unknown>;
        const filename = typeof item.filename === "string" ? item.filename : "";
        if (filename === "") continue;
        const score = scoreOutput(item, filename);
        if (score <= 0) continue;
        if (best === undefined || score > best.score) {
          const subfolder = typeof item.subfolder === "string" ? item.subfolder : "";
          const type = typeof item.type === "string" ? item.type : "output";
          best = { score, file: { filename, subfolder, type, url: comfyViewUrl(baseUrl, { filename, subfolder, type }) } };
        }
      }
    }
  }
  return best?.file;
}

function extractHistoryError(entry: any): string {
  const messages = entry?.status?.messages;
  if (Array.isArray(messages)) {
    for (const message of messages) {
      if (Array.isArray(message) && message[0] === "execution_error" && message[1] !== null && typeof message[1] === "object") {
        const info = message[1] as Record<string, unknown>;
        const parts = [info.node_type, info.exception_type, info.exception_message].filter((value) => typeof value === "string" && value !== "");
        if (parts.length > 0) return "ComfyUI 执行失败：" + (parts as string[]).join(" / ");
      }
    }
  }
  return "ComfyUI 执行失败（history 里没有更详细的信息）";
}

export async function queryComfyVideo(request: ComfyRequest & { promptId: string }): Promise<ComfyQuery> {
  const history = await comfyJson(request, "/history/" + encodeURIComponent(request.promptId));
  const entry = history === null || typeof history !== "object" ? undefined : (history as Record<string, unknown>)[request.promptId];
  if (entry !== undefined && entry !== null && typeof entry === "object") {
    const record = entry as any;
    const statusStr = typeof record?.status?.status_str === "string" ? record.status.status_str : "";
    if (statusStr === "error") return { status: "failed", remoteStatus: "error", error: extractHistoryError(record), raw: record };
    if (record?.status?.completed === true || statusStr === "success") {
      const file = pickVideoFile(record?.outputs, request.baseUrl);
      if (file === undefined) {
        return { status: "failed", remoteStatus: "empty", error: "ComfyUI 执行完成，但输出里没有视频文件（检查工作流的终点节点是不是视频节点）。", raw: record };
      }
      return { status: "succeeded", remoteStatus: "success", file, videoUrl: file.url, raw: record };
    }
    return { status: "running", remoteStatus: statusStr === "" ? "running" : statusStr, raw: record };
  }
  const queue = await comfyJson(request, "/queue").catch(() => undefined);
  const running = Array.isArray(queue?.queue_running) ? queue.queue_running : [];
  const pending = Array.isArray(queue?.queue_pending) ? queue.queue_pending : [];
  const inRunning = running.some((item: unknown) => Array.isArray(item) && item[1] === request.promptId);
  if (inRunning) return { status: "running", remoteStatus: "running" };
  const index = pending.findIndex((item: unknown) => Array.isArray(item) && item[1] === request.promptId);
  if (index >= 0) return { status: "pending", remoteStatus: "排队中（前面还有 " + index + " 个任务）" };
  return { status: "pending", remoteStatus: "等待 ComfyUI 接收" };
}

function extForMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower === "image/jpeg" || lower === "image/jpg") return "jpg";
  if (lower === "image/webp") return "webp";
  if (lower === "image/bmp") return "bmp";
  return "png";
}

/** 把 data URI（或裸 base64）解码成字节。 */
export function decodeDataUri(value: string): { bytes: Buffer; mime: string; ext: string } {
  const trimmed = (value ?? "").trim();
  if (trimmed === "") throw new ComfyError("参考图数据是空的");
  const match = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(trimmed);
  if (match !== null) {
    const mime = match[1] !== undefined && match[1] !== "" ? match[1] : "image/png";
    const payload = match[2] === undefined ? decodeURIComponent(match[3]) : Buffer.from(match[3], "base64");
    const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, "utf8");
    if (bytes.length === 0) throw new ComfyError("参考图数据是空的");
    return { bytes, mime, ext: extForMime(mime) };
  }
  if (/^https?:/i.test(trimmed)) {
    throw new ComfyError("本地 ComfyUI 只接收本机图片字节，不接受 http(s) 图片地址。");
  }
  const bytes = Buffer.from(trimmed, "base64");
  if (bytes.length === 0) throw new ComfyError("参考图数据是空的");
  return { bytes, mime: "image/png", ext: "png" };
}

/** 上传一张参考图到 ComfyUI 的 input 目录，返回 LoadImage 能用的文件名。 */
export async function uploadComfyImage(request: ComfyRequest, dataUri: string, prefix = "gmm"): Promise<string> {
  const decoded = decodeDataUri(dataUri);
  const name = prefix + "_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 8) + "." + decoded.ext;
  const form = new FormData();
  form.append("image", new Blob([new Uint8Array(decoded.bytes)], { type: decoded.mime }), name);
  form.append("overwrite", "true");
  form.append("type", "input");
  const response = await comfyFetch(request, "/upload/image", { method: "POST", body: form });
  const text = await response.text().catch(() => "");
  if (response.ok !== true) {
    throw new ComfyError("上传参考图到 ComfyUI 失败（HTTP " + response.status + "）：" + text.slice(0, 300), response.status);
  }
  let payload: any;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new ComfyError("上传参考图返回的不是 JSON：" + text.slice(0, 200));
  }
  const fileName = typeof payload?.name === "string" ? payload.name : "";
  if (fileName === "") throw new ComfyError("上传参考图失败：" + text.slice(0, 200));
  const subfolder = typeof payload?.subfolder === "string" ? payload.subfolder : "";
  return subfolder === "" ? fileName : subfolder + "/" + fileName;
}

/** 探测 + 注入一步到位，给调用方（pipeline / seqgen）用的组合入口。 */
export interface ComfyPrepareInput extends ComfyInjectionInput {
  workflow: ComfyWorkflow;
  overrides?: ComfyBindingOverrides;
  /** `/object_info` 的查询结果（可选）：有它才能发现「工作流里没写的 optional IMAGE 输入」。 */
  info?: ComfyObjectInfo;
}

export interface ComfyPrepareResult {
  workflow: ComfyWorkflow;
  bindings: ComfyBindings;
  notes: string[];
}

export function prepareComfyWorkflow(input: ComfyPrepareInput): ComfyPrepareResult {
  const detected = detectComfyBindings(input.workflow, input.overrides ?? {}, input.info);
  const applied = applyComfyInputs(input.workflow, detected.bindings, input);
  return { workflow: applied.workflow, bindings: applied.bindings, notes: [...detected.notes, ...applied.notes] };
}
