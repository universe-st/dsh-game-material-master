/**
 * 音效生成（模块八）· 浏览器半区契约自检（不需要浏览器、不联网）。
 *
 *   node scripts/verify-sfx-client.mjs
 *
 * 钉住：
 *   ① 静态契约：模块注册、深链接、设置页字段、远程方法清单、草稿合并；
 *   ② 真渲染：用假 React 把 SfxModule 渲染成元素树，断言新建卡 / 任务卡 /
 *      参考卡 / takes / 生成按钮 / 遮罩真的出现；
 *   ③ 点击「生成」真的调到 runSfxGeneration，而不是只改界面。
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
const source = readFileSync(fileURLToPath(new URL("../src/client.ts", import.meta.url)), "utf8");

// ── 假 React ────────────────────────────────────────────────────────────
const HOOK = { slots: [], cursor: 0 };
const ReactStub = {
  Fragment: Symbol.for("react.fragment"),
  createElement(type, props, ...children) {
    return { type, props: props ?? {}, children };
  },
  useState(initial) {
    const index = HOOK.cursor++;
    const value = HOOK.slots[index];
    return [value === undefined ? (typeof initial === "function" ? initial() : initial) : value, () => {}];
  },
  useRef(initial) {
    HOOK.cursor++;
    return { current: initial };
  },
  useEffect() {},
  useLayoutEffect() {},
  useCallback(fn) {
    return fn;
  },
  useMemo(fn) {
    return fn();
  },
  useContext() {
    return undefined;
  }
};

const LOADED = [];
const windowStub = {
  __ModuleLoader__: {
    load(registration) {
      LOADED.push(registration);
    }
  },
  location: { origin: "http://127.0.0.1:43120", search: "", href: "http://127.0.0.1:43120/" },
  history: { replaceState() {} },
  setTimeout: () => 0,
  clearTimeout() {},
  setInterval: () => 0,
  clearInterval() {},
  confirm: () => true,
  addEventListener() {},
  removeEventListener() {}
};
globalThis.document = {
  head: { appendChild() {}, removeChild() {} },
  createElement: () => ({ setAttribute() {}, remove() {}, style: {}, textContent: "" }),
  addEventListener() {},
  removeEventListener() {}
};

let bundle;
try {
  new Function("window", "require", readFileSync(target, "utf8"))(windowStub, (name) => {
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
if (bundle === undefined) {
  console.error(`失败 ${failures.length} 项：${failures.join("、")}`);
  process.exit(1);
}
const T = bundle.__test;

// ── 元素树工具 ──────────────────────────────────────────────────────────
function* nodes(node) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const child of node) yield* nodes(child);
    return;
  }
  if (typeof node !== "object") return;
  yield node;
  if (Array.isArray(node.children)) for (const child of node.children) yield* nodes(child);
  if (node.props !== undefined && Array.isArray(node.props.children)) for (const child of node.props.children) yield* nodes(child);
}
const byClass = (tree, className) => [...nodes(tree)].filter((node) => String(node.props?.className ?? "").split(/\s+/u).includes(className));
const byTestId = (tree, id) => [...nodes(tree)].find((node) => node.props?.["data-testid"] === id);
const textOf = (node) => {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return [node.props?.children, node.children].filter(Boolean).map(textOf).join("");
};

// ── 静态契约 ────────────────────────────────────────────────────────────
section("1) 模块注册 / 深链接 / 设置页");
check("浏览器模块表有 sfx", /function make_MODULES\(\)[\s\S]*?key: "sfx", title: T\("音效生成"\)/.test(source));
check("OPEN_MODULES 放行 sfx", source.includes('new Set(["sprite", "image", "sequence", "rig", "iso", "map", "music", "sfx"])'));
check("深链接能解析 sfx", (() => {
  const intent = T.parseIntents("?dsh-gmm=1&module=sfx&job=f1234&stage=generate");
  return intent?.module === "sfx" && intent?.jobId === "f1234" && intent?.stage === "generate";
})());
check("设置页有音效分组与 Key 输入", source.includes("音效生成（火山引擎 Seed-Audio）") && source.includes('"data-testid": "cfg-sfx-key"') && source.includes("testSfx"));
check("设置页说明 Key 不是方舟 Key", /不是火山方舟的 ARK_API_KEY/.test(source));
check("新建卡 / 生成按钮 / 参考卡都有 data-testid", ["sfx-create", "sfx-create-submit", "sfx-generate", "sfx-refs", "sfx-takes"].every((id) => source.includes(`"data-testid": "${id}"`)));
check("远程方法都在客户端清单里", ["testSfx", "createSfxJob", "getSfxJob", "runSfxGeneration", "uploadSfxRef", "exportSfx"].every((method) => source.includes(`["${method}", true]`) || source.includes(`["${method}", false]`)));
check("模块导出到 __test", typeof T.SfxModule === "function");
check("轮询草稿用 mergeDrafts 且先快照旧宿主值", /const previous = loadedDraft\.current;[\s\S]{0,400}?setPromptDraft\(\(current\) => mergeDrafts\(current, previous\.prompt, nextPrompt, force\)\)/.test(source));
check("轮询同时刷新左侧任务列表", /setJobs\(\(current\) => \{[\s\S]{0,900}?takes\.length/.test(source));
check("生成前先保存提示词与参数", /await api\.saveSfxJob\(\{ jobId: targetJobId, prompt: sentPrompt, settings: sentSettings \}\);\s*\n\s*const result = await api\.runSfxGeneration\(\{ jobId: targetJobId \}\)/.test(source));

// ── 真渲染：新建卡 ──────────────────────────────────────────────────────
section("2) 真渲染：新建卡");
const config = {
  sfxBlocker: null,
  sfxApiKeySet: true,
  sfxBaseUrl: "https://openspeech.bytedance.com",
  sfxModel: "seed-audio-1.0",
  sfxFormat: "wav",
  sfxSampleRate: 24000,
  sfxFormats: [
    { id: "wav", label: "WAV（无损，游戏引擎常用）" },
    { id: "mp3", label: "MP3（体积小）" },
    { id: "ogg_opus", label: "Ogg Opus（体积更小）" }
  ],
  sfxSampleRates: [16000, 24000, 44100, 48000],
  sfxLimits: { promptChars: 2048, maxSeconds: 120 }
};
function renderSfx(slots, api) {
  HOOK.slots = slots;
  HOOK.cursor = 0;
  return T.SfxModule({ api: api ?? new Proxy({}, { get: () => async () => ({}) }) });
}
const createTree = renderSfx([
  0, null, config, [], null, null, null, false, true,
  { name: "", prompt: "", format: "wav", sampleRate: 24000 }, "auto", false, "", { format: "wav", sampleRate: 24000, speechRate: 0, loudnessRate: 0, pitchRate: 0, watermark: false }, false, false, null, null, false
]);
check("新建卡出现", byTestId(createTree, "sfx-create") !== undefined);
check("新建提交按钮出现", byTestId(createTree, "sfx-create-submit") !== undefined);
check("新建提示词框出现", byTestId(createTree, "sfx-create-prompt") !== undefined);
check("新建卡有审核模式", textOf(createTree).includes("审核模式"));

// ── 真渲染：任务视图 ────────────────────────────────────────────────────
section("3) 真渲染：任务视图");
const job = {
  module: "sfx",
  id: "f1",
  name: "测试音效",
  assetBase: "/dsh-game-material-master/sfx-assets/f1/",
  busy: false,
  status: "ready",
  reviewMode: "auto",
  blocker: null,
  prompt: "金属撞击，短促，约 1 秒",
  settings: { format: "wav", sampleRate: 24000, speechRate: 0, loudnessRate: 0, pitchRate: 0, watermark: false },
  refs: {
    image: { file: "refs/image.png", name: "角色.png", bytes: 72, ext: "png", url: "http://localhost/dsh-game-material-master/sfx-assets/f1/refs/image.png" },
    audios: [{ file: "refs/a.wav", name: "a.wav", bytes: 144, ext: "wav", duration: 3, url: "http://localhost/dsh-game-material-master/sfx-assets/f1/refs/a.wav" }]
  },
  takes: [{
    id: "k1",
    file: "takes/k1.wav",
    bytes: 144078,
    format: "wav",
    duration: 3,
    originalDuration: 3,
    prompt: "金属撞击，短促，约 1 秒",
    settings: { format: "wav", sampleRate: 24000 },
    createdAt: 1,
    url: "http://localhost/dsh-game-material-master/sfx-assets/f1/takes/k1.wav"
  }],
  stages: { generate: { status: "done", approved: false }, export: { status: "idle", approved: false } },
  exports: [],
  log: [{ at: 1, level: "info", message: "hello" }]
};
function jobSlots(overrides = {}) {
  return [
    0,
    null,
    config,
    [{ id: "f1", name: "测试音效", takes: 1, latestDuration: 3, busy: false }],
    "f1",
    job,
    null,
    false,
    false,
    { name: "", prompt: "", format: "wav", sampleRate: 24000 },
    "auto",
    false,
    job.prompt,
    { format: "wav", sampleRate: 24000, speechRate: 0, loudnessRate: 0, pitchRate: 0, watermark: false },
    false,
    false,
    null,
    null,
    false,
    ...(overrides.extra ?? [])
  ];
}
const jobTree = renderSfx(jobSlots());
check("任务卡出现", byTestId(jobTree, "sfx-job") !== undefined);
check("提示词框出现", byTestId(jobTree, "sfx-prompt") !== undefined);
check("生成按钮出现", byTestId(jobTree, "sfx-generate") !== undefined);
check("参考卡出现", byTestId(jobTree, "sfx-refs") !== undefined);
check("takes 卡出现", byTestId(jobTree, "sfx-takes") !== undefined);
check("audio 播放器出现", [...nodes(jobTree)].some((node) => node.type === "audio" && node.props?.controls === true));
check("参考图缩略图出现", [...nodes(jobTree)].some((node) => node.type === "img"));
check("参考音频列表出现", textOf(jobTree).includes("@音频1"));
check("通过按钮出现", [...nodes(jobTree)].some((node) => textOf(node) === "通过本条音效"));

// 生成中必须出现遮罩。
const busyTree = renderSfx(jobSlots().map((value, index) => (index === 5 ? { ...job, busy: true } : value)));
check("生成中显示遮罩", [...nodes(busyTree)].some((node) => node.type === T.LoadingOverlay && node.props?.show === true));

// ── 点击「生成」真的调到远程方法 ────────────────────────────────────────
section("4) 点击生成");
const calls = [];
const api = new Proxy({}, {
  get: (_target, name) => async (...args) => {
    calls.push([String(name), args]);
    if (name === "getConfig") return config;
    if (name === "listSfxJobs") return { jobs: [] };
    if (name === "saveSfxJob") return job;
    if (name === "runSfxGeneration") return { started: true };
    if (name === "getSfxJob") return job;
    if (name === "setSfxApproved") return job;
    if (name === "uploadSfxRef" || name === "removeSfxRef" || name === "exportSfx") return job;
    return {};
  }
});
const clickTree = renderSfx(jobSlots(), api);
const generateButton = byTestId(clickTree, "sfx-generate");
generateButton.props.onClick();
await new Promise((resolve) => setTimeout(resolve, 20));
check("点击生成先 saveSfxJob", calls.some(([name]) => name === "saveSfxJob"));
check("点击生成调用 runSfxGeneration", calls.some(([name]) => name === "runSfxGeneration"));
{
  const saveIndex = calls.findIndex(([name]) => name === "saveSfxJob");
  const runIndex = calls.findIndex(([name]) => name === "runSfxGeneration");
  check(
    "生成保持先保存再提交且只提交一次（计费保护）",
    saveIndex >= 0 && runIndex > saveIndex && calls.filter(([name]) => name === "runSfxGeneration").length === 1
  );
}

// 生成中按钮禁用（Key 缺失 / 提示词为空时）。
const blockedTree = renderSfx(jobSlots().map((value, index) => (index === 2 ? { ...config, sfxBlocker: "还没配置 API Key" } : value)));
check("缺 Key 时生成按钮禁用", byTestId(blockedTree, "sfx-generate")?.props?.disabled === true);

// ── 行为回归：带状态与副作用的最小 React 运行时 ────────────────────────
section("5) 行为回归：草稿同步 / 保存中继续输入 / 切换视图后的旧异步结果");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
function sameDeps(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}
function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}
function createStatefulReact() {
  const runtime = { pending: [], current: null };
  function useState(initial) {
    const mount = runtime.current;
    const index = mount.cursor++;
    let hook = mount.hooks[index];
    if (hook === undefined) {
      hook = { kind: "state", value: typeof initial === "function" ? initial() : initial };
      mount.hooks[index] = hook;
    }
    const setState = (update) => {
      if (mount.unmounted) return;
      runtime.pending.push({ hook, update });
    };
    return [hook.value, setState];
  }
  function useRef(initial) {
    const mount = runtime.current;
    const index = mount.cursor++;
    if (mount.hooks[index] === undefined) mount.hooks[index] = { kind: "ref", current: initial };
    return mount.hooks[index];
  }
  function useEffect(effect, deps) {
    const mount = runtime.current;
    const index = mount.cursor++;
    let hook = mount.hooks[index];
    if (hook === undefined) {
      hook = { kind: "effect", deps: undefined, ranAt: -1, effect: null, cleanup: undefined };
      mount.hooks[index] = hook;
    }
    hook.effect = effect;
    hook.nextDeps = deps;
    hook.ranAt = mount.renderCount;
  }
  function useCallback(fn, deps) {
    const mount = runtime.current;
    const index = mount.cursor++;
    let hook = mount.hooks[index];
    if (hook === undefined || deps === undefined || !sameDeps(hook.deps, deps)) {
      hook = { kind: "callback", value: fn, deps };
      mount.hooks[index] = hook;
    }
    return hook.value;
  }
  function useMemo(fn, deps) {
    const mount = runtime.current;
    const index = mount.cursor++;
    let hook = mount.hooks[index];
    if (hook === undefined || deps === undefined || !sameDeps(hook.deps, deps)) {
      hook = { kind: "memo", value: fn(), deps };
      mount.hooks[index] = hook;
    }
    return hook.value;
  }
  const ReactImpl = {
    Fragment: Symbol.for("react.fragment"),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children };
    },
    useState,
    useRef,
    useEffect,
    useLayoutEffect: useEffect,
    useCallback,
    useMemo,
    useContext() {
      return undefined;
    }
  };
  function render(mount) {
    runtime.current = mount;
    mount.cursor = 0;
    mount.renderCount += 1;
    mount.tree = mount.component(mount.props);
    const effects = [];
    for (const hook of mount.hooks) {
      if (hook?.kind !== "effect" || hook.ranAt !== mount.renderCount) continue;
      const changed = hook.nextDeps === undefined || hook.deps === undefined || !sameDeps(hook.deps, hook.nextDeps);
      hook.deps = hook.nextDeps;
      hook.ranAt = -1;
      if (changed) effects.push(hook);
    }
    for (const hook of effects) {
      if (typeof hook.cleanup === "function") hook.cleanup();
      hook.cleanup = hook.effect();
    }
  }
  function flush(mount) {
    for (let round = 0; round < 50 && runtime.current === mount; round += 1) {
      if (runtime.pending.length === 0) return;
      const batch = runtime.pending.splice(0);
      for (const { hook, update } of batch) {
        hook.value = typeof update === "function" ? update(hook.value) : update;
      }
      render(mount);
    }
    if (runtime.pending.length > 0) throw new Error("状态更新未收敛（可能存在无限渲染）");
  }
  function mount(component, props) {
    const mount = { component, props, hooks: [], cursor: 0, tree: null, unmounted: false, renderCount: 0 };
    const controller = {
      get tree() {
        return mount.tree;
      },
      flush() {
        flush(mount);
      },
      unmount() {
        mount.unmounted = true;
        for (const hook of mount.hooks) {
          if (hook?.kind === "effect" && typeof hook.cleanup === "function") hook.cleanup();
        }
      }
    };
    render(mount);
    flush(mount);
    return controller;
  }
  return { ReactImpl, runtime, mount };
}
function createStatefulWindow() {
  const intervals = new Map();
  let nextId = 1;
  const win = {
    ...windowStub,
    __ModuleLoader__: { load() {} },
    setInterval(fn, ms) {
      const id = nextId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    }
  };
  return { win, intervals };
}
function loadBundleWith(reactImpl, win) {
  const loaded = [];
  const wrapped = { ...win, __ModuleLoader__: { load(registration) { loaded.push(registration); } } };
  new Function("window", "require", readFileSync(target, "utf8"))(wrapped, (name) => {
    if (name === "react") return reactImpl;
    throw new Error(`未预期的 require(${name})`);
  });
  const bundle = loaded[0].factory((name) => {
    if (name === "react") return reactImpl;
    throw new Error(`未预期的 require(${name})`);
  });
  return { bundle, window: wrapped };
}
async function settle(harness, rounds = 4) {
  for (let index = 0; index < rounds; index += 1) {
    await tick();
    harness.flush();
  }
}
function sfxJobOf(id, name, prompt, extra = {}) {
  return {
    ...job,
    id,
    name,
    prompt,
    busy: false,
    status: "idle",
    blocker: null,
    settings: { format: "wav", sampleRate: 24000, speechRate: 0, loudnessRate: 0, pitchRate: 0, watermark: false },
    refs: { image: null, audios: [] },
    takes: [],
    stages: { generate: { status: "idle", approved: false }, export: { status: "idle", approved: false } },
    exports: [],
    log: [],
    ...extra
  };
}
function selectSfxJob(tree, id) {
  const row = [...nodes(tree)].find((node) => node?.props?.id === id && typeof node?.props?.onSelect === "function");
  if (row === undefined) throw new Error(`找不到音效任务行：${id}`);
  row.props.onSelect(id);
}
function typeSfxPrompt(tree, value) {
  const textarea = byTestId(tree, "sfx-prompt");
  if (textarea === undefined) throw new Error("找不到音效提示词框");
  textarea.props.onChange({ target: { value } });
}
function findSelectByOption(tree, optionValue) {
  return [...nodes(tree)].find((node) => node?.type === "select" && [...nodes(node)].some((option) => option?.type === "option" && String(option.props?.value) === optionValue));
}
function clickableByText(tree, text) {
  return [...nodes(tree)].find((node) => typeof node?.props?.onClick === "function" && textOf(node).trim() === text);
}

const statefulReact = createStatefulReact();
const statefulWindow = createStatefulWindow();
const statefulBundle = loadBundleWith(statefulReact.ReactImpl, statefulWindow.win).bundle;
const S2 = statefulBundle.__test;

// 5a. 同一任务刷新：updater 延迟执行时，没编辑过的字段仍要跟随宿主新值。
{
  const first = sfxJobOf("f1", "任务 A", "宿主提示词 A");
  const second = sfxJobOf("f1", "任务 A", "宿主提示词 B", {
    settings: { ...first.settings, format: "mp3", sampleRate: 48000 }
  });
  const responses = [first, second];
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return { jobs: [{ id: "f1", name: "任务 A", takes: 0, busy: false }] };
    },
    async getSfxJob() {
      const next = responses.shift();
      if (next === undefined) throw new Error("getSfxJob 调用次数超出预期");
      return next;
    },
    async saveSfxJob(payload) {
      return { ...first, ...payload };
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  check("首次载入任务后提示词出现", byTestId(harness.tree, "sfx-prompt")?.props.value === first.prompt);
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  check(
    "同任务刷新时未编辑的提示词跟随宿主新值",
    byTestId(harness.tree, "sfx-prompt")?.props.value === second.prompt,
    `实际 ${JSON.stringify(byTestId(harness.tree, "sfx-prompt")?.props.value)}`
  );
  check(
    "同任务刷新时未编辑的参数跟随宿主新值",
    findSelectByOption(harness.tree, "ogg_opus")?.props.value === "mp3"
  );
  harness.unmount();
}

// 5b. 保存请求在途时继续输入：返回不能把新输入冲掉，没编辑的参数仍可同步。
{
  const base = sfxJobOf("f1", "保存任务", "保存前");
  const saveDeferred = createDeferred();
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return { jobs: [{ id: "f1", name: "保存任务", takes: 0, busy: false }] };
    },
    async getSfxJob() {
      return base;
    },
    async saveSfxJob() {
      return saveDeferred.promise;
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  typeSfxPrompt(harness.tree, "提交时内容");
  harness.flush();
  const saveButton = clickableByText(harness.tree, "保存提示词与参数");
  check("任务卡有保存按钮", saveButton !== undefined);
  if (saveButton !== undefined) {
    saveButton.props.onClick();
    harness.flush();
    typeSfxPrompt(harness.tree, "保存期间新输入");
    const formatSelect = findSelectByOption(harness.tree, "ogg_opus");
    formatSelect.props.onChange({ target: { value: "mp3" } });
    harness.flush();
    saveDeferred.resolve({
      ...base,
      prompt: "提交时内容",
      settings: { ...base.settings, format: "wav", sampleRate: 48000 }
    });
    await settle(harness);
    check(
      "保存返回不覆盖保存期间输入的提示词",
      byTestId(harness.tree, "sfx-prompt")?.props.value === "保存期间新输入",
      `实际 ${JSON.stringify(byTestId(harness.tree, "sfx-prompt")?.props.value)}`
    );
    check("保存返回不覆盖保存期间改的参数", findSelectByOption(harness.tree, "ogg_opus")?.props.value === "mp3");
    check("保存返回仍同步未编辑的参数", findSelectByOption(harness.tree, "44100")?.props.value === "48000");
  }
  harness.unmount();
}

// 5c. 正常轮询：生成中定时拉取，完成后把 take 刷到任务卡。
{
  const busy = sfxJobOf("f1", "轮询任务", "轮询提示词", { busy: true, status: "running" });
  const finished = {
    ...busy,
    busy: false,
    status: "ready",
    takes: [{ ...job.takes[0], id: "k1", prompt: "轮询提示词" }]
  };
  let calls = 0;
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return { jobs: [{ id: "f1", name: "轮询任务", takes: 0, busy: true }] };
    },
    async getSfxJob() {
      calls += 1;
      return calls === 1 ? busy : finished;
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  const timers = [...statefulWindow.intervals.values()];
  check("生成中会启动正常轮询", timers.length === 1, `定时器 ${timers.length} 个`);
  if (timers.length === 1) {
    timers[0].fn();
    await settle(harness);
    check(
      "正常轮询把新 take 刷到任务卡",
      [...nodes(harness.tree)].filter((node) => node?.props?.["data-testid"] === "sfx-take").length === 1
    );
  }
  harness.unmount();
  check("任务结束后轮询停止", statefulWindow.intervals.size === 0, `残留定时器 ${statefulWindow.intervals.size} 个`);
}

// 5d. 切到新建后，旧任务的在途轮询回来不能把界面夺回旧任务。
{
  const busy = sfxJobOf("f1", "旧轮询任务", "旧提示词", { busy: true, status: "running" });
  const pollDeferred = createDeferred();
  let calls = 0;
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return { jobs: [{ id: "f1", name: "旧轮询任务", takes: 0, busy: true }] };
    },
    async getSfxJob() {
      calls += 1;
      if (calls === 1) return busy;
      return pollDeferred.promise;
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  const timer = [...statefulWindow.intervals.values()][0];
  check("轮询前有定时器", timer !== undefined);
  if (timer !== undefined) {
    timer.fn();
    const createButton = byTestId(harness.tree, "sfx-create-open");
    createButton.props.onClick();
    harness.flush();
    check("点新建后显示新建卡且不显示任务卡", byTestId(harness.tree, "sfx-create") !== undefined && byTestId(harness.tree, "sfx-job") === undefined);
    pollDeferred.resolve({ ...busy, prompt: "旧轮询带回的提示词" });
    await settle(harness);
    check(
      "旧轮询返回后仍停在新建卡",
      byTestId(harness.tree, "sfx-create") !== undefined && byTestId(harness.tree, "sfx-job") === undefined,
      `任务卡 ${byTestId(harness.tree, "sfx-job") === undefined ? "无" : "出现"}`
    );
  }
  harness.unmount();
}

// 5e. 切到另一个任务后，旧任务的在途保存回来不能覆盖当前任务的界面和草稿。
{
  const jobA = sfxJobOf("f1", "任务 A", "A 提示词");
  const jobB = sfxJobOf("f2", "任务 B", "B 提示词");
  const saveDeferred = createDeferred();
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return {
        jobs: [
          { id: "f1", name: "任务 A", takes: 0, busy: false },
          { id: "f2", name: "任务 B", takes: 0, busy: false }
        ]
      };
    },
    async getSfxJob({ jobId }) {
      return jobId === "f1" ? jobA : jobB;
    },
    async saveSfxJob() {
      return saveDeferred.promise;
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  const saveButton = clickableByText(harness.tree, "保存提示词与参数");
  check("切换前任务卡可保存", saveButton !== undefined);
  if (saveButton !== undefined) {
    saveButton.props.onClick();
    harness.flush();
    selectSfxJob(harness.tree, "f2");
    await settle(harness);
    check("切到任务 B 后草稿是 B 的提示词", byTestId(harness.tree, "sfx-prompt")?.props.value === jobB.prompt);
    saveDeferred.resolve({ ...jobA, prompt: "A 的保存结果" });
    await settle(harness);
    check(
      "旧任务保存返回后当前仍是 B 的提示词",
      byTestId(harness.tree, "sfx-prompt")?.props.value === jobB.prompt,
      `实际 ${JSON.stringify(byTestId(harness.tree, "sfx-prompt")?.props.value)}`
    );
    check("旧任务保存返回后不显示保存成功提示", !textOf(harness.tree).includes("提示词与参数已保存"));
  }
  harness.unmount();
}

// 5f. 选 B 读取在途时，A 还没被清掉的 2500ms 定时器不能再拉 A / 取消 B。
{
  const jobA = sfxJobOf("f1", "任务 A", "A 提示词", { busy: true, status: "running" });
  const jobB = sfxJobOf("f2", "任务 B", "B 提示词");
  const bDeferred = createDeferred();
  let aCalls = 0;
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return {
        jobs: [
          { id: "f1", name: "任务 A", takes: 0, busy: true },
          { id: "f2", name: "任务 B", takes: 0, busy: false }
        ]
      };
    },
    async getSfxJob({ jobId }) {
      if (jobId === "f1") {
        aCalls += 1;
        return jobA;
      }
      return bDeferred.promise;
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  const timer = [...statefulWindow.intervals.values()][0];
  check("旧任务轮询定时器存在", timer !== undefined);
  if (timer !== undefined) {
    selectSfxJob(harness.tree, "f2");
    timer.fn();
    await settle(harness, 1);
    check("B 读取在途时旧定时器不会再拉 A", aCalls === 1, `A 读取 ${aCalls} 次`);
    bDeferred.resolve(jobB);
    await settle(harness);
    check("B 读取返回后任务卡显示 B", byTestId(harness.tree, "sfx-prompt")?.props.value === jobB.prompt);
    check("切到 B 后旧轮询定时器停止", statefulWindow.intervals.size === 0);
  }
  harness.unmount();
}

// 5g. 同任务轮询慢于 2500ms 周期：复用在途请求，响应不会被后一次轮询判成过期。
{
  const busy = sfxJobOf("f3", "慢轮询任务", "慢提示词", { busy: true, status: "running" });
  const finished = {
    ...busy,
    busy: false,
    status: "ready",
    takes: [{ ...job.takes[0], id: "k-slow", prompt: "慢提示词" }]
  };
  const pollDeferred = createDeferred();
  let calls = 0;
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return { jobs: [{ id: "f3", name: "慢轮询任务", takes: 0, busy: true }] };
    },
    async getSfxJob() {
      calls += 1;
      if (calls === 1) return busy;
      if (calls === 2) return pollDeferred.promise;
      return busy;
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  selectSfxJob(harness.tree, "f3");
  await settle(harness);
  const timers = [...statefulWindow.intervals.values()];
  check("慢轮询前有定时器", timers.length === 1);
  if (timers.length === 1) {
    timers[0].fn();
    timers[0].fn();
    await settle(harness, 1);
    check("同任务轮询复用在途请求", calls === 2, `getSfxJob 调用 ${calls} 次`);
    pollDeferred.resolve(finished);
    await settle(harness);
    check(
      "慢轮询响应仍能刷新任务卡",
      [...nodes(harness.tree)].filter((node) => node?.props?.["data-testid"] === "sfx-take").length === 1
    );
  }
  harness.unmount();
}

// 5h. 切到 B 读取失败：恢复到实际显示的 A，之后的保存仍作用于 A 并能更新界面。
{
  const jobA = sfxJobOf("f1", "任务 A", "A 提示词");
  const bDeferred = createDeferred();
  let saveCalls = 0;
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return {
        jobs: [
          { id: "f1", name: "任务 A", takes: 0, busy: false },
          { id: "f2", name: "任务 B", takes: 0, busy: false }
        ]
      };
    },
    async getSfxJob({ jobId }) {
      if (jobId === "f2") return bDeferred.promise;
      return jobA;
    },
    async saveSfxJob() {
      saveCalls += 1;
      return { ...jobA, prompt: "A 保存成功" };
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  selectSfxJob(harness.tree, "f2");
  bDeferred.reject(new Error("读取 B 失败"));
  await settle(harness);
  check("B 读取失败后仍显示 A 的提示词", byTestId(harness.tree, "sfx-prompt")?.props.value === jobA.prompt);
  check("B 读取失败显示错误提示", textOf(harness.tree).includes("读取 B 失败"));
  const saveButton = clickableByText(harness.tree, "保存提示词与参数");
  check("B 读取失败后仍有 A 任务卡的保存按钮", saveButton !== undefined);
  if (saveButton !== undefined) {
    saveButton.props.onClick();
    await settle(harness);
    check(
      "B 失败后视图回到 A，保存结果能落到界面",
      saveCalls === 1 && byTestId(harness.tree, "sfx-prompt")?.props.value === "A 保存成功",
      `保存调用 ${saveCalls} 次，提示词 ${JSON.stringify(byTestId(harness.tree, "sfx-prompt")?.props.value)}`
    );
  }
  harness.unmount();
}

// 5i. 提交生成后的刷新不能复用提交前手动刷新发出的旧读（旧读 busy=false 会不轮询）。
{
  const idle = sfxJobOf("f1", "生成任务", "生成提示词");
  const running = { ...idle, busy: true, status: "running" };
  const manualDeferred = createDeferred();
  let calls = 0;
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return { jobs: [{ id: "f1", name: "生成任务", takes: 0, busy: false }] };
    },
    async getSfxJob() {
      calls += 1;
      if (calls === 1) return idle;
      if (calls === 2) return manualDeferred.promise;
      return running;
    },
    async saveSfxJob() {
      return idle;
    },
    async runSfxGeneration() {
      return { started: true };
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  const refreshButton = clickableByText(harness.tree, "刷新");
  const generateButton = byTestId(harness.tree, "sfx-generate");
  check("提交生成回归前有刷新和生成按钮", refreshButton !== undefined && generateButton !== undefined);
  if (refreshButton !== undefined && generateButton !== undefined) {
    refreshButton.props.onClick();
    generateButton.props.onClick();
    await settle(harness);
    check("提交生成后会重新读取而不复用手动刷新旧读", calls === 3, `getSfxJob 调用 ${calls} 次`);
    check("提交生成后拿到 busy=true 并启动轮询", statefulWindow.intervals.size === 1);
    manualDeferred.resolve(idle);
    await settle(harness);
    check("手动刷新旧读返回后不会把生成状态冲回 busy=false", statefulWindow.intervals.size === 1);
  }
  harness.unmount();
}

// 5j. 深链目标读取期间用户打开新建：读取返回后不能把新建卡关掉。
{
  const jobA = sfxJobOf("f1", "深链任务", "深链提示词");
  const deferred = createDeferred();
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      return { jobs: [] };
    },
    async getSfxJob() {
      return deferred.promise;
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  S2.openStudioIntent({ get: () => undefined }, { module: "sfx", jobId: "f1" });
  harness.flush();
  const newButton = byTestId(harness.tree, "sfx-create-open");
  check("深链读取期间有新建按钮", newButton !== undefined);
  if (newButton !== undefined) {
    newButton.props.onClick();
    harness.flush();
    check("深链读取期间能打开新建卡", byTestId(harness.tree, "sfx-create") !== undefined);
    deferred.resolve(jobA);
    await settle(harness);
    check(
      "深链读取返回后不关闭用户打开的新建卡",
      byTestId(harness.tree, "sfx-create") !== undefined && byTestId(harness.tree, "sfx-job") === undefined
    );
  }
  harness.unmount();
  S2.openStudioIntent({ get: () => undefined }, null);
}

// 5k. 深链无 id 分支列任务表期间用户已选任务：旧列表返回后不能反选第一个任务。
{
  const jobA = sfxJobOf("f1", "任务 A", "A 提示词");
  const jobB = sfxJobOf("f2", "任务 B", "B 提示词");
  const listDeferred = createDeferred();
  let listCalls = 0;
  const getCalls = [];
  const api = {
    async getConfig() {
      return config;
    },
    async listSfxJobs() {
      listCalls += 1;
      if (listCalls === 1) return { jobs: [{ id: "f1", name: "任务 A", takes: 0, busy: false }] };
      return listDeferred.promise;
    },
    async getSfxJob({ jobId }) {
      getCalls.push(jobId);
      return jobId === "f2" ? jobB : jobA;
    }
  };
  const harness = statefulReact.mount(S2.SfxModule, { api });
  await settle(harness);
  S2.openStudioIntent({ get: () => undefined }, { module: "sfx" });
  harness.flush();
  await tick();
  harness.flush();
  selectSfxJob(harness.tree, "f1");
  await settle(harness);
  check("深链无 id 期间用户选中的是 A", byTestId(harness.tree, "sfx-prompt")?.props.value === jobA.prompt);
  const before = getCalls.slice();
  listDeferred.resolve({ jobs: [{ id: "f2", name: "任务 B", takes: 0, busy: false }] });
  await settle(harness);
  check(
    "旧任务表返回后不自动反选第一个任务",
    getCalls.length === before.length && !getCalls.includes("f2"),
    `getSfxJob(${getCalls.join(",")})`
  );
  check("旧任务表返回后仍是 A 的提示词", byTestId(harness.tree, "sfx-prompt")?.props.value === jobA.prompt);
  harness.unmount();
  S2.openStudioIntent({ get: () => undefined }, null);
}

console.log(`\n共 ${checks} 项检查，失败 ${failures.length} 项。`);
if (failures.length > 0) {
  console.error(`失败项：${failures.join("、")}`);
  process.exitCode = 1;
}
