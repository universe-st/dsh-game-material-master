/**
 * 图片 / 序列帧 / 骨骼三个工作台的任务切换回归（不需要浏览器、不联网）。
 *
 *   node scripts/verify-job-switch.mjs [bundle.js]
 *
 * 用可控 Promise 驱动真实组件渲染，钉住：
 *   ① 切换任务后旧 getXJob 迟到 / 报错不会覆盖或污染新任务；
 *   ② 新建任务后 run() 不会再 load 旧闭包里的 id；
 *   ③ 切换 / 删除期间旧内容立即隐藏、不可操作，删除后迟到的旧 load 不会复活旧任务；
 *   ④ run 成功后的回读只针对操作前选中的任务（保存回写不串任务）；
 *   ⑤ 轮询不会被挂起的旧请求饿死，且 load 仍走 mergeDrafts 保留草稿。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const failures = [];
let checks = 0;
function check(name, ok, detail) {
  checks++;
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  if (!ok) failures.push(name);
}
function section(title) {
  console.log(`\n${title}`);
}

const target = process.argv[2] ?? fileURLToPath(new URL("../lib/client.js", import.meta.url));
const rawSource = readFileSync(target, "utf8");
// tsc 临时目录里的产物可能带着结尾的 `export {};`（仓库构建会剥掉）；这里兼容两种。
const source = rawSource.replace(/\nexport \{\};\s*$/, "\n");
const tsSource = readFileSync(fileURLToPath(new URL("../src/client.ts", import.meta.url)), "utf8");

// ── 可控定时器：setTimeout / setInterval 都不自动跑，由测试显式推进 ─────────
const simTimers = new Map();
const simIntervals = new Map();
let simTimerSeq = 0;
function simSetTimeout(fn, ms = 0) {
  const id = ++simTimerSeq;
  simTimers.set(id, { fn, ms: Number(ms) || 0 });
  return id;
}
function simClearTimeout(id) {
  simTimers.delete(id);
}
function simSetInterval(fn, ms = 0) {
  const id = ++simTimerSeq;
  simIntervals.set(id, { fn, ms: Number(ms) || 0 });
  return id;
}
function simClearInterval(id) {
  simIntervals.delete(id);
}
function clearSimTimers() {
  simTimers.clear();
  simIntervals.clear();
}
function flushSimTimers(maxDelay = Infinity) {
  const due = [...simTimers.entries()]
    .filter(([, timer]) => timer.ms <= maxDelay)
    .sort((a, b) => a[1].ms - b[1].ms);
  for (const [id, timer] of due) {
    simTimers.delete(id);
    try {
      timer.fn();
    } catch {
      /* 定时器里的异常由测试断言覆盖 */
    }
  }
}
function tickIntervals() {
  const callbacks = [...simIntervals.values()];
  for (const entry of callbacks) {
    try {
      entry.fn();
    } catch {
      /* 见上 */
    }
  }
  return callbacks.length;
}
const activeIntervalCount = () => simIntervals.size;

// ── 假 React：有状态、按依赖跑 effect / cleanup、支持重渲染 ────────────────
let activeRuntime = null;
const hookErrors = [];
const sameDeps = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, index) => value === b[index]);

const ReactStub = {
  Fragment: Symbol.for("react.fragment"),
  createElement(type, props, ...children) {
    const merged = { ...(props ?? {}) };
    if (children.length === 1) merged.children = children[0];
    else if (children.length > 1) merged.children = children;
    return { type, props: merged, children };
  },
  useState(initial) {
    const rt = activeRuntime;
    const index = rt.cursor++;
    let slot = rt.slots[index];
    if (slot === undefined) {
      slot = { kind: "state", value: typeof initial === "function" ? initial() : initial };
      rt.slots[index] = slot;
    }
    if (slot.kind !== "state") throw new Error(`Hook 槽位错位（useState@${index}）`);
    const setState = (next) => {
      if (rt.unmounted) return;
      const value = typeof next === "function" ? next(slot.value) : next;
      if (Object.is(value, slot.value)) return;
      slot.value = value;
      rt.dirty = true;
    };
    return [slot.value, setState];
  },
  useRef(initial) {
    const rt = activeRuntime;
    const index = rt.cursor++;
    let slot = rt.slots[index];
    if (slot === undefined) {
      slot = { kind: "ref", ref: { current: initial } };
      rt.slots[index] = slot;
    }
    if (slot.kind !== "ref") throw new Error(`Hook 槽位错位（useRef@${index}）`);
    return slot.ref;
  },
  useMemo(fn, deps) {
    const rt = activeRuntime;
    const index = rt.cursor++;
    let slot = rt.slots[index];
    if (slot === undefined || slot.kind !== "memo" || deps === undefined || !sameDeps(slot.deps, deps)) {
      slot = { kind: "memo", deps, value: fn() };
      rt.slots[index] = slot;
    }
    return slot.value;
  },
  useCallback(fn, deps) {
    const rt = activeRuntime;
    const index = rt.cursor++;
    let slot = rt.slots[index];
    if (slot === undefined || slot.kind !== "callback" || deps === undefined || !sameDeps(slot.deps, deps)) {
      slot = { kind: "callback", deps, value: fn };
      rt.slots[index] = slot;
    }
    return slot.value;
  },
  useEffect(fn, deps) {
    const rt = activeRuntime;
    const index = rt.cursor++;
    let slot = rt.slots[index];
    if (slot === undefined) {
      slot = { kind: "effect" };
      rt.slots[index] = slot;
    }
    if (slot.kind !== "effect") throw new Error(`Hook 槽位错位（useEffect@${index}）`);
    const changed = slot.hasRun !== true || deps === undefined || !sameDeps(slot.deps, deps);
    if (changed) {
      slot.hasRun = true;
      slot.deps = deps;
      rt.pendingEffects.push({ slot, fn });
    }
  },
  useLayoutEffect(fn, deps) {
    ReactStub.useEffect(fn, deps);
  },
  useContext() {
    return undefined;
  }
};

function createRuntime(Component, props) {
  const rt = {
    slots: [],
    cursor: 0,
    dirty: false,
    pendingEffects: [],
    unmounted: false,
    tree: null,
    props
  };
  rt.render = () => {
    if (rt.unmounted) return rt.tree;
    rt.cursor = 0;
    rt.pendingEffects = [];
    activeRuntime = rt;
    const tree = Component(props);
    rt.tree = tree;
    const effects = rt.pendingEffects;
    rt.pendingEffects = [];
    for (const { slot, fn } of effects) {
      if (typeof slot.cleanup === "function") {
        try {
          slot.cleanup();
        } catch (error) {
          hookErrors.push(String(error));
        }
        slot.cleanup = undefined;
      }
      try {
        const cleanup = fn();
        if (typeof cleanup === "function") slot.cleanup = cleanup;
      } catch (error) {
        hookErrors.push(String(error));
      }
    }
    return tree;
  };
  rt.flush = async (maxPasses = 30) => {
    for (let pass = 0; pass < maxPasses; pass++) {
      rt.dirty = false;
      rt.render();
      await drainMicrotasks();
      if (!rt.dirty) break;
    }
    return rt.tree;
  };
  rt.unmount = () => {
    if (rt.unmounted) return;
    rt.unmounted = true;
    for (const slot of rt.slots) {
      if (slot !== null && slot !== undefined && slot.kind === "effect" && typeof slot.cleanup === "function") {
        try {
          slot.cleanup();
        } catch {
          /* 清理兜底 */
        }
        slot.cleanup = undefined;
      }
    }
  };
  return rt;
}

async function drainMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
  await new Promise((resolve) => setImmediate(resolve));
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

async function settle(rt) {
  await rt.flush();
  // 让 usePendingTasks 的 700ms 释放定时器落地（序列帧 kick 的 1.2s+ 定时器不受影响）。
  for (let i = 0; i < 2; i++) {
    flushSimTimers(700);
    await rt.flush();
  }
  return rt.tree;
}

// ── 加载浏览器束 ────────────────────────────────────────────────────────────
const LOADED = [];
const windowStub = {
  __ModuleLoader__: {
    load(registration) {
      LOADED.push(registration);
    }
  },
  location: { origin: "http://127.0.0.1:43120", search: "", href: "http://127.0.0.1:43120/" },
  history: {
    replaceState(_state, _title, url) {
      const next = new URL(url, windowStub.location.href);
      windowStub.location.href = next.toString();
      windowStub.location.search = next.search;
    }
  },
  confirm: () => true,
  prompt: () => "测试任务名",
  setTimeout: simSetTimeout,
  clearTimeout: simClearTimeout,
  setInterval: simSetInterval,
  clearInterval: simClearInterval,
  addEventListener() {},
  removeEventListener() {}
};
globalThis.window = windowStub;
globalThis.setTimeout = simSetTimeout;
globalThis.clearTimeout = simClearTimeout;
globalThis.setInterval = simSetInterval;
globalThis.clearInterval = simClearInterval;
globalThis.document = {
  head: { appendChild() {}, removeChild() {} },
  createElement: () => ({ setAttribute() {}, remove() {}, style: {}, textContent: "" }),
  addEventListener() {},
  removeEventListener() {}
};

let bundle;
try {
  new Function("window", "require", source)(windowStub, (name) => {
    if (name === "react") return ReactStub;
    throw new Error(`未预期的 require(${name})`);
  });
  bundle = LOADED[0].factory((name) => {
    if (name === "react") return ReactStub;
    throw new Error(`未预期的 require(${name})`);
  });
  check(`${target}：可加载`, true, `导出 ${Object.keys(bundle).join("、")}`);
} catch (error) {
  check(`${target}：可加载`, false, String(error?.message ?? error));
}
if (bundle === undefined || typeof bundle.__test !== "function" && typeof bundle.__test !== "object") {
  console.error(`失败 ${failures.length} 项：${failures.join("、")}`);
  process.exit(1);
}
const T = bundle.__test;

// ── 元素树工具 ──────────────────────────────────────────────────────────────
function findNodes(node, predicate, out = []) {
  if (node === null || node === undefined) return out;
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, predicate, out);
    return out;
  }
  if (typeof node !== "object") return out;
  if (node.type !== undefined && predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) findNodes(child, predicate, out);
  } else if (node.children !== undefined) {
    findNodes(node.children, predicate, out);
  }
  return out;
}
function textOf(node) {
  if (node === null || node === undefined || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object") return textOf(node.children);
  return "";
}
const textareasOf = (rt) => findNodes(rt.tree, (node) => node.type === "textarea");
const promptValue = (rt) => textareasOf(rt)[0]?.props?.value;
const suffixValue = (rt) => textareasOf(rt)[1]?.props?.value;
const findAction = (rt, text) =>
  findNodes(rt.tree, (node) => typeof node.props?.onClick === "function" && textOf(node).includes(text))[0];
/** 当前主内容区展示的是哪个任务（JobLogPanel / ReviewModeBar 上的 job.id）。 */
function shownJobIds(rt) {
  const ids = new Set();
  for (const node of findNodes(rt.tree, (entry) => entry !== null && typeof entry === "object")) {
    if (node.props?.job !== null && typeof node.props?.job === "object" && typeof node.props.job.id === "string") {
      ids.add(node.props.job.id);
    }
    if (
      typeof node.props?.module === "string" &&
      ["image", "sequence", "rig"].includes(node.props.module) &&
      typeof node.props?.id === "string"
    ) {
      ids.add(node.props.id);
    }
  }
  return [...ids];
}
async function typePrompt(rt, value) {
  const input = textareasOf(rt)[0];
  if (input === undefined || typeof input.props?.onChange !== "function") throw new Error("找不到提示词输入框");
  input.props.onChange({ target: { value } });
  await settle(rt);
}

// ── 可控 Promise API ────────────────────────────────────────────────────────
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject, done: false };
}

const CONFIG = {
  imageModel: "test-image-model",
  arkModel: "test-ark-model",
  imageProviderSize: "1024x1024",
  keyColor: "#00FF00",
  minimaxModel: "test-video-model",
  minimaxCapabilities: {
    protocol: "v2",
    resolutions: ["768P", "2K", "1080P", "480P"],
    durationMin: 1,
    durationMax: 30
  }
};

const metaOf = (job) => ({
  id: job.id,
  name: job.name,
  ready: 0,
  keyed: 0,
  videoReady: false,
  frameReady: false,
  sheetReady: false,
  partCount: 0
});

function makeApi(driver, state) {
  const record = { getCalls: [], createCalls: [], deleteCalls: [], saveCalls: [], listCalls: 0 };
  const base = {
    getConfig: () => Promise.resolve(CONFIG),
    [driver.methods.list]: () => {
      record.listCalls++;
      return Promise.resolve({ jobs: state.jobs.map((entry) => ({ ...entry })) });
    },
    [driver.methods.get]: (payload) => {
      const entry = { id: driver.idOf(payload), d: deferred() };
      record.getCalls.push(entry);
      return entry.d.promise;
    },
    [driver.methods.create]: (payload) => {
      const entry = { payload, d: deferred() };
      record.createCalls.push(entry);
      return entry.d.promise;
    },
    [driver.methods.del]: (payload) => {
      const entry = { payload, id: driver.idOf(payload), d: deferred() };
      record.deleteCalls.push(entry);
      return entry.d.promise;
    },
    [driver.methods.save]: (payload) => {
      const entry = { payload, id: driver.idOf(payload), d: deferred() };
      record.saveCalls.push(entry);
      return entry.d.promise;
    }
  };
  const api = new Proxy(base, {
    get(object, prop) {
      if (typeof prop === "symbol" || prop === "then") return object[prop];
      if (prop in object) return object[prop];
      return () => Promise.resolve({});
    }
  });
  return { api, record };
}

async function mountDriver(driver, jobs) {
  clearSimTimers();
  const state = { jobs: jobs.map(metaOf) };
  const { api, record } = makeApi(driver, state);
  const rt = createRuntime(driver.Module, { api });
  await settle(rt);
  return { rt, record, state };
}

const takeLatestPending = (record, id) => {
  const list = record.getCalls.filter((entry) => entry.id === id && !entry.done);
  if (list.length === 0) throw new Error(`没有待返回的 ${id} 请求`);
  return list[list.length - 1];
};
async function resolveGet(rt, record, id, job) {
  const entry = takeLatestPending(record, id);
  entry.done = true;
  entry.d.resolve(job);
  await settle(rt);
  return entry;
}

// ── 三个模块的夹具与驱动 ────────────────────────────────────────────────────
function imageJob(id, extra = {}) {
  return {
    id,
    name: `图片 ${id}`,
    prompt: `prompt-${id}`,
    suffix: `suffix-${id}`,
    settings: { count: 1, sizeMode: "global" },
    keying: { enabled: false, color: "#00FF00" },
    items: [{ status: "ready", file: `${id}.png`, updatedAt: 1, source: "generated" }],
    refs: [],
    assetBase: `/assets/${id}/`,
    updatedAt: 1,
    reviewMode: "auto",
    ...extra
  };
}
function sequenceJob(id, extra = {}) {
  return {
    id,
    name: `序列 ${id}`,
    prompt: `prompt-${id}`,
    suffix: `suffix-${id}`,
    settings: { duration: 5, resolution: "768P", frameCount: 8, longEdge: 768, cellWidth: 256, cellHeight: 256, pixelSize: 0 },
    keying: { enabled: false, color: "#00FF00" },
    mode: "frames",
    refs: {
      firstFrame: { file: `first-${id}.png`, name: `first-${id}.png` },
      lastFrame: null,
      referenceImages: [],
      referenceVideos: []
    },
    video: { status: "empty" },
    frames: { status: "empty", files: [], keyed: [], updatedAt: 1 },
    sheet: { status: "empty" },
    assetBase: `/assets/${id}/`,
    updatedAt: 1,
    reviewMode: "auto",
    ...extra
  };
}
function rigJob(id, extra = {}) {
  return {
    id,
    name: `骨骼 ${id}`,
    prompts: { sheet: `prompt-${id}`, suffix: `suffix-${id}` },
    settings: { gridColumns: 4, gridRows: 4 },
    sourceUrl: null,
    canvas: { width: 0, height: 0 },
    sheet: { status: "empty" },
    parts: [],
    stages: [
      { stage: "parts", status: "empty" },
      { stage: "layout", status: "empty" },
      { stage: "rig", status: "empty" },
      { stage: "atlas", status: "empty" }
    ],
    layout: { status: "empty", items: {} },
    rig: { skeleton: null, preview: null, warnings: [] },
    review: { unmatched: [] },
    assetBase: `/assets/${id}/`,
    updatedAt: 1,
    reviewMode: "auto",
    ...extra
  };
}

const drivers = [
  {
    key: "image",
    label: "图片",
    Module: T.ImageModule,
    methods: { list: "listImageJobs", get: "getImageJob", create: "createImageJob", del: "deleteImageJob", save: "saveImageJob" },
    fixture: imageJob,
    idOf: (payload) => (typeof payload === "string" ? payload : payload?.jobId),
    promptOf: (job) => job.prompt,
    suffixOf: (job) => job.suffix,
    withPrompt: (job, prompt, suffix) => ({ ...job, prompt, suffix }),
    running: (job) => ({ ...job, items: [{ status: "running", source: "generated" }] }),
    switchTo(rt, id) {
      const sidebar = findNodes(rt.tree, (node) => typeof node.props?.onSelect === "function")[0];
      if (sidebar === undefined) throw new Error("找不到任务侧栏的 onSelect");
      sidebar.props.onSelect(id);
    },
    savePromptField: "prompt",
    async startSave(rt) {
      const input = textareasOf(rt)[0];
      if (input === undefined || typeof input.props?.onBlur !== "function") throw new Error("找不到提示词 onBlur");
      input.props.onBlur();
    }
  },
  {
    key: "sequence",
    label: "序列帧",
    Module: T.SequenceModule,
    methods: { list: "listSequenceJobs", get: "getSequenceJob", create: "createSequenceJob", del: "deleteSequenceJob", save: "saveSequenceJob" },
    fixture: sequenceJob,
    idOf: (payload) => (typeof payload === "string" ? payload : payload?.jobId),
    promptOf: (job) => job.prompt,
    suffixOf: (job) => job.suffix,
    withPrompt: (job, prompt, suffix) => ({ ...job, prompt, suffix }),
    running: (job) => ({ ...job, video: { status: "running" } }),
    switchTo(rt, id) {
      const sidebar = findNodes(rt.tree, (node) => typeof node.props?.onSelect === "function")[0];
      if (sidebar === undefined) throw new Error("找不到任务侧栏的 onSelect");
      sidebar.props.onSelect(id);
    },
    savePromptField: "prompt",
    async startSave(rt) {
      const input = textareasOf(rt)[0];
      if (input === undefined || typeof input.props?.onBlur !== "function") throw new Error("找不到提示词 onBlur");
      input.props.onBlur();
    }
  },
  {
    key: "rig",
    label: "骨骼",
    Module: T.RigModule,
    methods: { list: "listRigJobs", get: "getRigJob", create: "createRigJob", del: "deleteRigJob", save: "saveRigJob" },
    fixture: rigJob,
    idOf: (payload) => (typeof payload === "string" ? payload : payload?.jobId),
    promptOf: (job) => job.prompts?.sheet,
    suffixOf: (job) => job.prompts?.suffix,
    withPrompt: (job, prompt, suffix) => ({ ...job, prompts: { ...(job.prompts ?? {}), sheet: prompt, suffix } }),
    running: (job) => ({ ...job, stages: job.stages.map((entry) => (entry.stage === "parts" ? { ...entry, status: "running" } : entry)) }),
    switchTo(rt, id) {
      const select = findNodes(rt.tree, (node) => node.type === "select" && typeof node.props?.onChange === "function")[0];
      if (select === undefined) throw new Error("找不到任务下拉框的 onChange");
      select.props.onChange({ target: { value: id } });
    },
    savePromptField: "sheetPrompt",
    async startSave(rt) {
      const button = findAction(rt, "保存参数与提示词");
      if (button === undefined) throw new Error("找不到保存按钮");
      button.props.onClick();
    }
  }
];

// ── 静态契约 ────────────────────────────────────────────────────────────────
section("1) 静态契约");
for (const driver of drivers) {
  check(`${driver.label}：导出组件`, typeof driver.Module === "function");
}
check("三个工作台都保留 mergeDrafts", (tsSource.match(/setPromptDraft\(\(current\) => mergeDrafts\(/g) ?? []).length >= 3);
check(
  "三个工作台都用 epoch + 应用序号丢弃旧任务响应",
  (tsSource.match(/if \(epoch !== state\.epoch \|\| id !== jobIdRef\.current\) return;/g) ?? []).length >= 4 &&
    (tsSource.match(/if \(seq < state\.applied\) return;/g) ?? []).length >= 3
);
check(
  "三个工作台的轮询都有 pending + finally 防重叠",
  (tsSource.match(/let pending = false;/g) ?? []).length >= 3 &&
    (tsSource.match(/finally \{\s*\n\s*pending = false;/g) ?? []).length >= 3
);
check(
  "三个工作台同 id 再次选择都允许重试",
  (tsSource.match(/void load\(next\);/g) ?? []).length >= 3
);
check("图片不再把 setJobId 裸传给侧栏", /onSelect: selectJob/.test(tsSource));
check("序列帧不再把 setJobId 裸传给侧栏", (tsSource.match(/onSelect: selectJob/g) ?? []).length >= 2);
check("骨骼下拉框切换走 selectJob", /onChange: \(event\) => selectJob\(event\.target\.value\)/.test(tsSource));

// ── 行为回归 ────────────────────────────────────────────────────────────────
async function scenario(title, fn) {
  try {
    await fn();
  } catch (error) {
    check(`${title}：执行异常`, false, String(error?.stack ?? error).split("\n").slice(0, 3).join(" | "));
  }
}

for (const driver of drivers) {
  section(`${driver.label}工作台`);
  const f = driver.fixture;

  await scenario(`${driver.label}·切换`, async () => {
    const A = driver.running(f("A"));
    const B = f("B");
    const { rt, record } = await mountDriver(driver, [A, B]);
    await resolveGet(rt, record, "A", A);
    check(`${driver.label}：初始展示 A`, shownJobIds(rt).join(",") === "A" && promptValue(rt) === driver.promptOf(A), shownJobIds(rt).join(","));
    check(`${driver.label}：A 有删除按钮`, findAction(rt, "删除任务") !== undefined);
    check(`${driver.label}：运行中注册了轮询`, activeIntervalCount() >= 1, String(activeIntervalCount()));

    tickIntervals();
    const pendingA = takeLatestPending(record, "A");
    await settle(rt);
    await typePrompt(rt, "草稿-A-未保存");
    check(`${driver.label}：A 草稿已改动`, promptValue(rt) === "草稿-A-未保存");

    driver.switchTo(rt, "B");
    await settle(rt);
    const pendingB = takeLatestPending(record, "B");
    check(`${driver.label}：切换后立即隐藏旧内容`, shownJobIds(rt).length === 0, shownJobIds(rt).join(","));
    check(`${driver.label}：切换期间旧删除按钮不可用`, findAction(rt, "删除任务") === undefined);
    check(`${driver.label}：切换期间旧提示词框不再出现`, promptValue(rt) === undefined, String(promptValue(rt)));
    check(`${driver.label}：切换到 B 时发出 B 的 load`, pendingB.id === "B");

    pendingB.done = true;
    pendingB.d.resolve(B);
    await settle(rt);
    check(
      `${driver.label}：B 加载后只展示 B，强制换成 B 的草稿`,
      shownJobIds(rt).join(",") === "B" && promptValue(rt) === driver.promptOf(B) && suffixValue(rt) === driver.suffixOf(B),
      `${shownJobIds(rt).join(",")} / ${promptValue(rt)} / ${suffixValue(rt)}`
    );

    pendingA.done = true;
    pendingA.d.resolve(driver.withPrompt(A, "host-A-late", "suffix-A-late"));
    await settle(rt);
    check(
      `${driver.label}：A 的迟到 load 不覆盖 B`,
      shownJobIds(rt).join(",") === "B" && promptValue(rt) === driver.promptOf(B) && suffixValue(rt) === driver.suffixOf(B),
      `${shownJobIds(rt).join(",")} / ${promptValue(rt)}`
    );
    rt.unmount();
  });

  await scenario(`${driver.label}·旧请求错误`, async () => {
    const A = driver.running(f("A"));
    const B = f("B");
    const { rt, record } = await mountDriver(driver, [A, B]);
    await resolveGet(rt, record, "A", A);
    tickIntervals();
    const pendingPollA = takeLatestPending(record, "A");
    await settle(rt);

    await typePrompt(rt, "待保存-A");
    await driver.startSave(rt);
    await settle(rt);
    const saveA = record.saveCalls[record.saveCalls.length - 1];
    check(`${driver.label}：A 的保存请求带 A 的 id 与内容`, saveA !== undefined && saveA.id === "A" && saveA.payload?.[driver.savePromptField] === "待保存-A", JSON.stringify(saveA?.payload));

    driver.switchTo(rt, "B");
    await settle(rt);
    await resolveGet(rt, record, "B", B);
    check(`${driver.label}：B 已展示`, shownJobIds(rt).join(",") === "B" && promptValue(rt) === driver.promptOf(B));

    pendingPollA.done = true;
    pendingPollA.d.reject(new Error("旧读取失败-R"));
    await settle(rt);
    check(`${driver.label}：A 的旧 load 错误不污染 B`, shownJobIds(rt).join(",") === "B" && !textOf(rt.tree).includes("旧读取失败-R"));

    saveA.done = true;
    saveA.d.reject(new Error("旧保存失败-R"));
    await settle(rt);
    check(
      `${driver.label}：A 的旧保存错误不污染 B`,
      shownJobIds(rt).join(",") === "B" && promptValue(rt) === driver.promptOf(B) && !textOf(rt.tree).includes("旧保存失败-R"),
      textOf(rt.tree).slice(0, 120)
    );
    rt.unmount();
  });

  await scenario(`${driver.label}·删除`, async () => {
    const A = driver.running(f("A"));
    const B = f("B");
    const { rt, record, state } = await mountDriver(driver, [A, B]);
    await resolveGet(rt, record, "A", A);
    tickIntervals();
    const pendingPollA = takeLatestPending(record, "A");
    await settle(rt);

    const deleteButton = findAction(rt, "删除任务");
    if (deleteButton === undefined) throw new Error("找不到删除按钮");
    deleteButton.props.onClick();
    await settle(rt);
    const deleteCall = record.deleteCalls[record.deleteCalls.length - 1];
    check(`${driver.label}：删除请求指向 A`, deleteCall !== undefined && deleteCall.id === "A", JSON.stringify(deleteCall?.payload));
    check(`${driver.label}：删除期间旧内容立即隐藏`, shownJobIds(rt).length === 0 && promptValue(rt) === undefined && findAction(rt, "删除任务") === undefined);

    const getCallsBeforeDeleteResolves = record.getCalls.length;
    state.jobs = state.jobs.filter((entry) => entry.id !== "A");
    deleteCall.done = true;
    deleteCall.d.resolve({ ok: true });
    await settle(rt);
    const newGets = record.getCalls.slice(getCallsBeforeDeleteResolves);
    check(`${driver.label}：删除后只读取剩余任务 B`, newGets.some((entry) => entry.id === "B") && !newGets.some((entry) => entry.id === "A"), newGets.map((entry) => entry.id).join(","));
    check(`${driver.label}：删除后 B 未读完前不显示旧内容`, shownJobIds(rt).length === 0 && findAction(rt, "删除任务") === undefined);

    await resolveGet(rt, record, "B", B);
    check(`${driver.label}：删除后自动选中 B`, shownJobIds(rt).join(",") === "B" && promptValue(rt) === driver.promptOf(B));
    pendingPollA.done = true;
    pendingPollA.d.resolve(A);
    await settle(rt);
    check(`${driver.label}：A 的迟到轮询不会复活已删任务`, shownJobIds(rt).join(",") === "B" && promptValue(rt) === driver.promptOf(B));
    rt.unmount();
  });

  await scenario(`${driver.label}·新建`, async () => {
    const A = driver.running(f("A"));
    const C = f("C");
    const { rt, record, state } = await mountDriver(driver, [A]);
    await resolveGet(rt, record, "A", A);
    tickIntervals();
    const pendingPollA = takeLatestPending(record, "A");
    await settle(rt);

    const createButton = findAction(rt, "新建任务");
    if (createButton === undefined) throw new Error("找不到新建任务按钮");
    createButton.props.onClick();
    await settle(rt);
    const createCall = record.createCalls[record.createCalls.length - 1];
    check(`${driver.label}：发出新建请求`, createCall !== undefined);
    const getCallsBeforeCreateResolves = record.getCalls.length;
    state.jobs.push(metaOf(C));
    createCall.done = true;
    createCall.d.resolve({ jobId: "C" });
    await settle(rt);
    const newGets = record.getCalls.slice(getCallsBeforeCreateResolves);
    check(`${driver.label}：新建后只 load 新任务 C，不 load 旧闭包 id A`, newGets.some((entry) => entry.id === "C") && !newGets.some((entry) => entry.id === "A"), newGets.map((entry) => entry.id).join(","));
    check(`${driver.label}：新建后新任务读完前旧内容已隐藏`, shownJobIds(rt).length === 0 && findAction(rt, "删除任务") === undefined);

    await resolveGet(rt, record, "C", C);
    check(`${driver.label}：新建后展示 C`, shownJobIds(rt).join(",") === "C" && promptValue(rt) === driver.promptOf(C));
    pendingPollA.done = true;
    pendingPollA.d.resolve(A);
    await settle(rt);
    check(`${driver.label}：A 的迟到轮询不会覆盖新建的 C`, shownJobIds(rt).join(",") === "C" && promptValue(rt) === driver.promptOf(C));
    rt.unmount();
  });

  await scenario(`${driver.label}·轮询与草稿合并`, async () => {
    const A = driver.running(f("A"));
    const { rt, record } = await mountDriver(driver, [A]);
    await resolveGet(rt, record, "A", A);
    check(`${driver.label}：运行中注册了轮询`, activeIntervalCount() >= 1, String(activeIntervalCount()));

    tickIntervals();
    const first = takeLatestPending(record, "A");
    await settle(rt);
    await typePrompt(rt, "我的草稿");
    // 同一次轮询还没返回时再过一个周期：不应叠出第二个请求（pending + finally 防重叠）。
    tickIntervals();
    await settle(rt);
    const pendingWhileSlow = record.getCalls.filter((entry) => entry.id === "A" && !entry.done);
    check(`${driver.label}：前一次轮询未返回时不叠发请求`, pendingWhileSlow.length === 1, `${pendingWhileSlow.length} 个在飞`);

    // 响应慢于轮询周期：等它自己回来时仍必须被应用，不能因为期间又 ++ 了序号而永远丢掉。
    first.done = true;
    first.d.resolve(driver.withPrompt(driver.running(A), "host-new", "host-new-suffix"));
    await settle(rt);
    check(
      `${driver.label}：慢响应仍能更新且保留用户草稿、未改字段跟随宿主`,
      shownJobIds(rt).join(",") === "A" && promptValue(rt) === "我的草稿" && suffixValue(rt) === "host-new-suffix",
      `${shownJobIds(rt).join(",")} / ${promptValue(rt)} / ${suffixValue(rt)}`
    );

    // 轮询继续存活：下一周期还能发起新请求。
    const countBefore = record.getCalls.length;
    tickIntervals();
    await settle(rt);
    check(
      `${driver.label}：慢响应完成后轮询继续发起新请求`,
      record.getCalls.slice(countBefore).some((entry) => entry.id === "A"),
      record.getCalls.slice(countBefore).map((entry) => entry.id).join(",")
    );
    rt.unmount();
  });

  await scenario(`${driver.label}·同任务重试与乱序`, async () => {
    const A = f("A");
    const { rt, record } = await mountDriver(driver, [A]);
    await resolveGet(rt, record, "A", A);

    // 点当前行 / 重选当前任务：即使已有数据也重新发一次 load（允许重试）。
    driver.switchTo(rt, "A");
    await settle(rt);
    const older = takeLatestPending(record, "A");
    driver.switchTo(rt, "A");
    await settle(rt);
    const newerPending = record.getCalls.filter((entry) => entry.id === "A" && !entry.done);
    check(`${driver.label}：再次选择当前任务会重试 load`, newerPending.length >= 2, `${newerPending.length} 个在飞`);
    const newer = newerPending[newerPending.length - 1];
    newer.done = true;
    newer.d.resolve(driver.withPrompt(A, "host-new", "suffix-new"));
    await settle(rt);
    check(`${driver.label}：较新响应先到先应用`, suffixValue(rt) === "suffix-new", String(suffixValue(rt)));
    older.done = true;
    older.d.resolve(driver.withPrompt(A, "host-old", "suffix-old"));
    await settle(rt);
    check(`${driver.label}：同任务更早的响应迟到不覆盖较新结果`, suffixValue(rt) === "suffix-new", String(suffixValue(rt)));

    // 同一任务加载失败后，再点当前侧栏行 / 重选当前任务允许重试。
    driver.switchTo(rt, "A");
    await settle(rt);
    const failing = takeLatestPending(record, "A");
    failing.done = true;
    failing.d.reject(new Error("首次读取失败-T"));
    await settle(rt);
    check(`${driver.label}：当前任务读取失败会提示错误`, textOf(rt.tree).includes("首次读取失败-T"));
    driver.switchTo(rt, "A");
    await settle(rt);
    const retry = record.getCalls.filter((entry) => entry.id === "A" && !entry.done);
    check(`${driver.label}：失败后点击当前行会再次 load`, retry.length >= 1, `${retry.length} 个在飞`);
    const retried = retry[retry.length - 1];
    retried.done = true;
    retried.d.resolve(A);
    await settle(rt);
    check(
      `${driver.label}：重试成功恢复展示 A`,
      shownJobIds(rt).join(",") === "A" && promptValue(rt) === driver.promptOf(A),
      `${shownJobIds(rt).join(",")} / ${promptValue(rt)}`
    );
    rt.unmount();
  });

  await scenario(`${driver.label}·保存回写`, async () => {
    const A = f("A");
    const B = f("B");
    const { rt, record } = await mountDriver(driver, [A, B]);
    await resolveGet(rt, record, "A", A);
    await typePrompt(rt, "保存-A");
    await driver.startSave(rt);
    await settle(rt);
    const saveA = record.saveCalls[record.saveCalls.length - 1];
    check(`${driver.label}：保存 A 带 A 的 id 与内容`, saveA !== undefined && saveA.id === "A" && saveA.payload?.[driver.savePromptField] === "保存-A", JSON.stringify(saveA?.payload));

    driver.switchTo(rt, "B");
    await settle(rt);
    await resolveGet(rt, record, "B", B);
    check(`${driver.label}：保存回写前 B 已显示`, shownJobIds(rt).join(",") === "B" && promptValue(rt) === driver.promptOf(B));
    const getsBeforeSaveAResolve = record.getCalls.length;
    saveA.done = true;
    saveA.d.resolve({ ok: true });
    await settle(rt);
    const staleWritebackGets = record.getCalls.slice(getsBeforeSaveAResolve);
    check(
      `${driver.label}：A 的保存回写不重新 load A 也不覆盖 B`,
      !staleWritebackGets.some((entry) => entry.id === "A") && shownJobIds(rt).join(",") === "B" && promptValue(rt) === driver.promptOf(B),
      `${staleWritebackGets.map((entry) => entry.id).join(",")} / ${shownJobIds(rt).join(",")}`
    );

    await typePrompt(rt, "保存-B");
    await driver.startSave(rt);
    await settle(rt);
    const saveB = record.saveCalls[record.saveCalls.length - 1];
    check(`${driver.label}：保存 B 带 B 的 id 与内容`, saveB !== undefined && saveB.id === "B" && saveB.payload?.[driver.savePromptField] === "保存-B", JSON.stringify(saveB?.payload));
    const getsBeforeSaveBResolve = record.getCalls.length;
    saveB.done = true;
    saveB.d.resolve({ ok: true });
    await settle(rt);
    const bGets = record.getCalls.slice(getsBeforeSaveBResolve).filter((entry) => entry.id === "B");
    check(`${driver.label}：保存 B 后回读 B`, bGets.length >= 1, record.getCalls.slice(getsBeforeSaveBResolve).map((entry) => entry.id).join(","));
    await resolveGet(rt, record, "B", driver.withPrompt(B, "保存-B", driver.suffixOf(B)));
    check(`${driver.label}：保存回读后仍展示 B 的保存值`, shownJobIds(rt).join(",") === "B" && promptValue(rt) === "保存-B", `${shownJobIds(rt).join(",")} / ${promptValue(rt)}`);
    rt.unmount();
  });
}

check("假 React effect 无执行异常", hookErrors.length === 0, hookErrors.slice(0, 2).join(" | "));
clearSimTimers();
console.log("");
if (failures.length > 0) {
  console.error(`失败 ${failures.length} 项：${failures.join("、")}`);
  process.exit(1);
}
console.log(`共 ${checks} 项检查，全部通过。`);
