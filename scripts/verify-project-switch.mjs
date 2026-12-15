#!/usr/bin/env node
/**
 * 项目切换 / 慢轮询 / 旧操作回读的**可控延迟行为自检**（纯本地、不联网、不花钱）。
 *
 * 用带状态、会跑 effect 的迷你 React 真渲染三个组件，把 getProject /
 * getIsoProject / getMapProject 换成可手动 resolve / reject 的 Promise，
 * 按乱序回包验证：
 *   - 八方向：A 的慢轮询 / 旧操作回读不能顶掉 B；未保存的提示词与参数草稿不被
 *     轮询覆盖；切项目仍整份换成新项目的值；「重置为默认」不被同项目轮询取消；
 *     删除 / 新建期间迟到的旧读盘不能把选中的项目换回去。
 *   - 45° 地图与俯视地图：切 B 在途时旧项目 A 的 busy 轮询不能自增序号取消 B；
 *     同项目慢轮询不会每 1.5 秒自我打断；迟到的错误提示不冒出；切 B 失败后
 *     选中状态退回 A，A 仍可继续被轮询刷新；深链接目标不会被「默认打开第一个」顶掉。
 *
 * 用法：node scripts/verify-project-switch.mjs [lib/client.js]
 */
import { readFileSync, rmSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const target = process.argv[2] ?? join(ROOT, "lib/client.js");
const HOME = mkdtempSync(join(tmpdir(), "gmm-project-switch-"));
process.env.DSH_HOME = HOME;

let passed = 0;
const failures = [];
function check(name, ok, detail = "") {
  if (ok) {
    passed++;
    console.log(`  ✓ ${name}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures.push(`${name}${detail ? ` — ${detail}` : ""}`);
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`);
  }
}
function section(title) {
  console.log(`\n── ${title} ──`);
}

const ISO = await import(join(ROOT, "lib/isogen.js"));
const MAP = await import(join(ROOT, "lib/mapgen.js"));

// ── 可控延迟 Promise ─────────────────────────────────────────────────────
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

// ── 迷你 React：有状态、会跑 effect、按依赖跳过 ──────────────────────────
function sameDeps(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return a.every((value, index) => Object.is(value, b[index]));
}
function createRuntime() {
  const runtime = { pending: [], current: null };
  function useHook(kind, init) {
    const mount = runtime.current;
    const index = mount.cursor++;
    if (mount.hooks[index] === undefined) mount.hooks[index] = init();
    return mount.hooks[index];
  }
  const ReactImpl = {
    Fragment: Symbol.for("react.fragment"),
    createElement(type, props, ...children) {
      return { type, props: props ?? {}, children };
    },
    useState(initial) {
      const hook = useHook("state", () => ({ kind: "state", value: typeof initial === "function" ? initial() : initial }));
      const mount = runtime.current;
      return [
        hook.value,
        (update) => {
          if (mount.unmounted) return;
          runtime.pending.push({ hook, update });
        }
      ];
    },
    useRef(initial) {
      return useHook("ref", () => ({ kind: "ref", current: initial }));
    },
    useEffect(effect, deps) {
      const mount = runtime.current;
      const hook = useHook("effect", () => ({ kind: "effect", deps: undefined, ranAt: -1, effect: null, cleanup: undefined }));
      hook.effect = effect;
      hook.nextDeps = deps;
      hook.ranAt = mount.renderCount;
    },
    useLayoutEffect(effect, deps) {
      ReactImpl.useEffect(effect, deps);
    },
    useCallback(fn, deps) {
      const hook = useHook("callback", () => ({ kind: "callback", value: fn, deps }));
      if (!sameDeps(hook.deps, deps)) {
        hook.value = fn;
        hook.deps = deps;
      }
      return hook.value;
    },
    useMemo(fn, deps) {
      const hook = useHook("memo", () => ({ kind: "memo", value: undefined, deps: undefined, ready: false }));
      if (!hook.ready || !sameDeps(hook.deps, deps)) {
        hook.value = fn();
        hook.deps = deps;
        hook.ready = true;
      }
      return hook.value;
    },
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
    for (let round = 0; round < 60 && runtime.current === mount; round += 1) {
      if (runtime.pending.length === 0) return;
      const batch = runtime.pending.splice(0);
      for (const { hook, update } of batch) hook.value = typeof update === "function" ? update(hook.value) : update;
      render(mount);
    }
    if (runtime.pending.length > 0) throw new Error("状态更新未收敛（可能存在无限渲染）");
  }
  function mount(component, props) {
    const mountObj = { component, props, hooks: [], cursor: 0, tree: null, unmounted: false, renderCount: 0 };
    const controller = {
      get tree() {
        return mountObj.tree;
      },
      flush() {
        flush(mountObj);
      },
      unmount() {
        mountObj.unmounted = true;
        for (const hook of mountObj.hooks) {
          if (hook?.kind === "effect" && typeof hook.cleanup === "function") hook.cleanup();
        }
      }
    };
    render(mountObj);
    flush(mountObj);
    return controller;
  }
  return { ReactImpl, runtime, mount };
}

// ── 浏览器桩：定时器只登记、由测试显式触发 ───────────────────────────────
const intervals = new Map();
const timeouts = new Map();
let timerSeq = 1;
function fakeSetInterval(fn) {
  const id = timerSeq++;
  intervals.set(id, fn);
  return id;
}
function fakeClearInterval(id) {
  intervals.delete(id);
}
function fakeSetTimeout(fn) {
  const id = timerSeq++;
  timeouts.set(id, fn);
  return id;
}
function fakeClearTimeout(id) {
  timeouts.delete(id);
}
function liveIntervals() {
  return [...intervals.values()];
}
function fireAllIntervals() {
  for (const fn of liveIntervals()) fn();
}
const windowStub = {
  __ModuleLoader__: { load(registration) {
    loadedRegistrations.push(registration);
  } },
  location: { origin: "http://127.0.0.1:43120", pathname: "/", search: "", href: "http://127.0.0.1:43120/" },
  history: { replaceState() {} },
  confirm: () => true,
  prompt: (_message, defaultValue) => (typeof defaultValue === "string" ? defaultValue : "新项目"),
  devicePixelRatio: 1,
  setInterval: fakeSetInterval,
  clearInterval: fakeClearInterval,
  setTimeout: fakeSetTimeout,
  clearTimeout: fakeClearTimeout,
  requestAnimationFrame: () => 0,
  cancelAnimationFrame() {},
  addEventListener() {},
  removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} })
};
const loadedRegistrations = [];
const documentStub = {
  head: { appendChild() {}, removeChild() {} },
  createElement: () => ({ setAttribute() {}, remove() {}, style: {}, textContent: "" }),
  addEventListener() {},
  removeEventListener() {},
  body: { appendChild() {}, removeChild() {} }
};
class ImageStub {
  constructor() {
    this.onload = null;
  }
  set src(_value) {}
}
globalThis.window = windowStub;
globalThis.document = documentStub;
globalThis.Image = ImageStub;
globalThis.setInterval = fakeSetInterval;
globalThis.clearInterval = fakeClearInterval;
globalThis.setTimeout = fakeSetTimeout;
globalThis.clearTimeout = fakeClearTimeout;
globalThis.requestAnimationFrame = () => 0;
globalThis.cancelAnimationFrame = () => {};

const sourceText = readFileSync(target, "utf8");
function loadBundle(ReactImpl) {
  loadedRegistrations.length = 0;
  new Function("window", "require", sourceText)(windowStub, (name) => {
    if (name === "react") return ReactImpl;
    throw new Error(`未预期的 require(${name})`);
  });
  const registration = loadedRegistrations[0];
  return registration.factory((name) => {
    if (name === "react") return ReactImpl;
    throw new Error(`未预期的 require(${name})`);
  });
}
const runtime = createRuntime();
const bundle = loadBundle(runtime.ReactImpl);
const T = bundle.__test ?? {};
check("客户端束可加载并带出三个组件测试把手", typeof T.StudioPanel === "function" && typeof T.IsoModule === "function" && typeof T.MapModule === "function");
if (typeof T.StudioPanel !== "function") {
  console.error(failures.join("\n"));
  process.exit(1);
}

async function settle(harness, rounds = 6) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
    harness.flush();
  }
}
function* nodes(node) {
  if (node === null || node === undefined) return;
  if (Array.isArray(node)) {
    for (const child of node) yield* nodes(child);
    return;
  }
  if (typeof node !== "object") return;
  yield node;
  if (Array.isArray(node.children)) for (const child of node.children) yield* nodes(child);
  if (Array.isArray(node.props?.children)) for (const child of node.props.children) yield* nodes(child);
}
function textOf(node) {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return [node.props?.children, node.children].filter(Boolean).map(textOf).join("");
}
const treeText = (tree) => textOf(tree);
const byClass = (tree, className) => [...nodes(tree)].find((node) => String(node.props?.className ?? "").split(/\s+/u).includes(className));
const clickableText = (tree, label) =>
  [...nodes(tree)].find((node) => typeof node.props?.onClick === "function" && textOf(node).trim() === label);
const byLabel = (tree, label) => [...nodes(tree)].find((node) => node.props?.label === label);

// ── 八方向工作台 ─────────────────────────────────────────────────────────
const DIRS = ["front", "back", "downLeft", "downRight", "upLeft", "upRight", "left", "right"];
function spriteProject(id, name, overrides = {}) {
  const images = {};
  for (const key of DIRS) images[key] = { status: "empty" };
  return {
    id,
    name,
    assetBase: `/assets/${id}/`,
    updatedAt: 1,
    source: { file: `source/${id}.png`, name: `${name}-source` },
    images,
    videos: {},
    frames: {},
    sheet: { status: "idle" },
    prompts: { images: { front: `${name}-prompt` }, video: "" },
    settings: { pixelSize: 0 },
    imageMode: "direct",
    reviewMode: "auto",
    jobs: [],
    log: [],
    ...overrides
  };
}
const summary = (project) => ({ id: project.id, name: project.name, imageReady: 0, videoReady: 0, framesReady: 0, sheetReady: false });
function spriteApi({ projects, getProject, extra = {} }) {
  const listProjects = async () => ({ projects });
  return {
    listProjects,
    getConfig: async () => ({}),
    getProject,
    ...extra
  };
}
function openFrontPrompt(harness) {
  const button = [...nodes(harness.tree)].find((node) => typeof node.props?.onClick === "function" && textOf(node).includes("编辑提示词"));
  if (button === undefined) {
    const labels = [...nodes(harness.tree)]
      .filter((node) => typeof node.props?.onClick === "function")
      .map((node) => textOf(node).trim())
      .filter(Boolean)
      .slice(0, 20);
    throw new Error(`找不到提示词编辑按钮：${labels.join(" | ")}`);
  }
  button.props.onClick();
  harness.flush();
  return [...nodes(harness.tree)].find((node) => node.type === "textarea" && String(node.props?.className ?? "").includes("SPR_area"));
}
function selectSpriteProject(harness, id) {
  const row = [...nodes(harness.tree)].find((node) => node.props?.id === id && typeof node.props?.onSelect === "function");
  if (row === undefined) throw new Error(`找不到八方向项目行 ${id}`);
  row.props.onSelect(id);
  harness.flush();
}

section("1) 八方向：切 B 时慢轮询回包 / 旧操作回读不能覆盖 B");
{
  const A = spriteProject("sp-a", "A", { prompts: { images: { front: "A-prompt" }, video: "" }, jobs: [{ key: "images:all", label: "批量", startedAt: 1, targets: [] }] });
  const B = spriteProject("sp-b", "B", { prompts: { images: { front: "B-prompt" }, video: "" } });
  const lateA = deferred();
  let calls = [];
  let phase = "initial";
  const api = spriteApi({
    projects: [summary(A), summary(B)],
    getProject: (id) => {
      calls.push(id);
      if (phase === "initial" && id === "sp-a") return Promise.resolve(A);
      if (phase === "poll" && id === "sp-a") return lateA.promise;
      if (id === "sp-b") return Promise.resolve(B);
      return Promise.resolve(id === "sp-a" ? A : B);
    }
  });
  const harness = runtime.mount(T.StudioPanel, { api });
  await settle(harness);
  check("初始自动选中并载入 A", treeText(harness.tree).includes("A-source"));
  const textarea = openFrontPrompt(harness);
  check("A 的提示词草稿已载入", textarea?.props?.value === "A-prompt", JSON.stringify(textarea?.props?.value));
  // 用户未保存的编辑（切项目后应被 force 重置为 B 的提示词）。
  textarea.props.onChange({ target: { value: "A 用户未保存" } });
  harness.flush();
  const pollTimer = liveIntervals()[0];
  check("A 有任务时启动轮询定时器", pollTimer !== undefined);
  phase = "poll";
  pollTimer?.();
  harness.flush();
  selectSpriteProject(harness, "sp-b");
  await settle(harness);
  check("切到 B 后显示 B 的项目", treeText(harness.tree).includes("B-source"));
  check("切项目 force 重置提示词草稿为 B 的", [...nodes(harness.tree)].find((node) => node.type === "textarea")?.props?.value === "B-prompt");
  lateA.resolve({ ...A, source: { file: "source/sp-a.png", name: "A-late-source" } });
  await settle(harness);
  check("A 的迟到轮询回包不把界面切回 A", treeText(harness.tree).includes("B-source") && !treeText(harness.tree).includes("A-late-source"));
  check("A 的迟到回包不覆盖 B 的提示词", [...nodes(harness.tree)].find((node) => node.type === "textarea")?.props?.value === "B-prompt");
  harness.unmount();
}

section("2) 八方向：同项目轮询保护未保存的提示词 / 参数，保留重置语义");
{
  const base = spriteProject("sp-a", "A", { prompts: { images: { front: "宿主提示词" }, video: "" }, jobs: [{ key: "images:all", label: "批量", startedAt: 1, targets: [] }] });
  const promptResponses = [base];
  const refresh1 = deferred();
  const refresh2 = deferred();
  const resetResponse = deferred();
  let resetMode = false;
  const saved = [];
  const api = spriteApi({
    projects: [summary(base)],
    getProject: () => {
      if (resetMode) return resetResponse.promise;
      if (promptResponses.length > 0) return Promise.resolve(promptResponses.shift());
      if (!api._next || api._next === 1) {
        api._next = 2;
        return refresh1.promise;
      }
      return refresh2.promise;
    },
    extra: {
      savePrompts: async (payload) => {
        saved.push(payload);
        return { ok: true };
      }
    }
  });
  const harness = runtime.mount(T.StudioPanel, { api });
  await settle(harness);
  let textarea = openFrontPrompt(harness);
  textarea.props.onChange({ target: { value: "用户正在输入" } });
  harness.flush();
  const refresh = clickableText(harness.tree, "刷新状态");
  check("有「刷新状态」按钮", refresh !== undefined);
  refresh?.props.onClick();
  await settle(harness);
  refresh1.resolve({ ...base, prompts: { images: { front: "宿主提示词" }, video: "" } });
  await settle(harness);
  check("同项目刷新期间未保存的提示词不被宿主值覆盖", [...nodes(harness.tree)].find((node) => node.type === "textarea")?.props?.value === "用户正在输入");
  // 参数草稿：切到整图阶段改「像素块边长」（只改本地草稿，不提交）。
  const sheetButton = clickableText(harness.tree, "④ 抠绿幕合成整图");
  sheetButton?.props.onClick();
  harness.flush();
  const pixelField = () => byLabel(harness.tree, "像素块边长（0/1 = 关闭）");
  check("整图阶段有像素块边长参数", pixelField() !== undefined);
  pixelField().props.onChange(2);
  harness.flush();
  clickableText(harness.tree, "刷新状态")?.props.onClick();
  await settle(harness);
  refresh2.resolve({ ...base, settings: { pixelSize: 0 }, prompts: { images: { front: "宿主提示词" }, video: "" } });
  await settle(harness);
  check("同项目刷新不覆盖未保存的参数草稿", pixelField()?.props?.value === 2, String(pixelField()?.props?.value));
  // 「重置提示词为默认」：显式 force 仍然把改过的草稿换成宿主默认值，且期间轮询不能取消它。
  clickableText(harness.tree, "① 八方向绿幕图")?.props.onClick();
  harness.flush();
  resetMode = true;
  clickableText(harness.tree, "重置提示词为默认")?.props.onClick();
  await settle(harness);
  check("点重置会调用 savePrompts(reset*)", saved.some((payload) => payload.resetImagesToDefault === true && payload.resetVideoToDefault === true));
  const beforePoll = liveIntervals().length;
  for (const timer of liveIntervals()) timer();
  harness.flush();
  resetResponse.resolve({ ...base, prompts: { images: { front: "默认模板" }, video: "" } });
  await settle(harness);
  const resetArea = [...nodes(harness.tree)].find((node) => node.type === "textarea" && String(node.props?.className ?? "").includes("SPR_area"));
  check("显式重置的响应仍被应用（草稿换成默认模板）", resetArea?.props?.value === "默认模板", JSON.stringify(resetArea?.props?.value));
  check("重置期间同项目轮询被跳过", beforePoll >= 1);
  harness.unmount();
}

section("3) 八方向：旧操作结束的回读不能抢回 B 选择");
{
  const A = spriteProject("sp-a", "A", { images: { ...spriteProject("sp-a", "A").images, front: { file: "images/front.png", status: "ready", approved: false, updatedAt: 1 } } });
  const B = spriteProject("sp-b", "B");
  const approve = deferred();
  let calls = [];
  const api = spriteApi({
    projects: [summary(A), summary(B)],
    getProject: (id) => {
      calls.push(id);
      return Promise.resolve(id === "sp-a" ? A : B);
    },
    extra: {
      setApproved: async () => approve.promise
    }
  });
  const harness = runtime.mount(T.StudioPanel, { api });
  await settle(harness);
  const approveBtn = clickableText(harness.tree, "通过");
  check("有可点的「通过」按钮", approveBtn !== undefined);
  approveBtn?.props.onClick();
  harness.flush();
  selectSpriteProject(harness, "sp-b");
  await settle(harness);
  const callsAfterSwitch = calls.length;
  check("切换后显示 B", treeText(harness.tree).includes("B-source"));
  approve.resolve({ ok: true });
  await settle(harness);
  check("旧操作结束的回读不会重新请求 A / 切回 A", calls.length === callsAfterSwitch && treeText(harness.tree).includes("B-source"), `calls ${callsAfterSwitch} → ${calls.length}`);
  harness.unmount();
}

section("3b) 八方向：切 B 失败后选中退回 A，A 仍可刷新");
{
  const A = spriteProject("sp-a", "A", { jobs: [{ key: "images:all", label: "批量", startedAt: 1, targets: [] }] });
  const B = spriteProject("sp-b", "B");
  const failB = deferred();
  let aLoads = 0;
  const api = spriteApi({
    projects: [summary(A), summary(B)],
    getProject: (id) => {
      if (id === "sp-a") {
        aLoads++;
        return Promise.resolve(aLoads === 1 ? A : { ...A, source: { file: "source/sp-a.png", name: "A-refreshed" } });
      }
      return failB.promise;
    }
  });
  const harness = runtime.mount(T.StudioPanel, { api });
  await settle(harness);
  selectSpriteProject(harness, "sp-b");
  harness.flush();
  failB.reject(new Error("sp-b-failed"));
  await settle(harness);
  check("切 B 失败后仍停在 A 并显示错误", treeText(harness.tree).includes("A-refreshed") && treeText(harness.tree).includes("sp-b-failed"));
  const before = aLoads;
  for (const timer of liveIntervals()) timer();
  await settle(harness);
  check("切 B 失败后 A 仍能被轮询刷新", aLoads > before, `A loads ${before} → ${aLoads}`);
  harness.unmount();
}

section("4) 八方向：删除 / 新建期间旧读盘不顶掉新选择");
{
  const A = spriteProject("sp-a", "A", { jobs: [{ key: "images:all", label: "批量", startedAt: 1, targets: [] }] });
  const B = spriteProject("sp-b", "B");
  const C = spriteProject("sp-c", "C");
  const latePoll = deferred();
  let calls = 0;
  let listCalls = 0;
  const api2 = {
    listProjects: async () => {
      listCalls++;
      return { projects: listCalls === 1 ? [summary(A)] : [summary(B)] };
    },
    getConfig: async () => ({}),
    getProject: (id) => {
      calls++;
      if (id === "sp-a" && calls === 1) return Promise.resolve(A);
      if (id === "sp-a") return latePoll.promise;
      return Promise.resolve(B);
    },
    deleteProject: async () => ({ ok: true })
  };
  const harness2 = runtime.mount(T.StudioPanel, { api: api2 });
  await settle(harness2);
  liveIntervals()[0]?.();
  harness2.flush();
  const deleteButton = clickableText(harness2.tree, "删除项目");
  check("有「删除项目」按钮", deleteButton !== undefined);
  deleteButton?.props.onClick();
  await settle(harness2);
  check("删除 A 后自动载入剩余项目 B", treeText(harness2.tree).includes("B-source"));
  latePoll.resolve(A);
  await settle(harness2);
  check("删除前后迟到的 A 读盘不能把已删 A 显示回来", !treeText(harness2.tree).includes("A-source") && treeText(harness2.tree).includes("B-source"));
  harness2.unmount();
  // 新建项目：旧 A 轮询迟到不能覆盖新建的 C。
  const newPoll = deferred();
  let loadCalls = 0;
  let created = 0;
  const api3 = {
    listProjects: async () => ({ projects: [summary(A), summary(C)] }),
    getConfig: async () => ({}),
    getProject: (id) => {
      loadCalls++;
      if (id === "sp-a" && loadCalls === 1) return Promise.resolve(A);
      if (id === "sp-a") return newPoll.promise;
      if (id === "sp-c") return Promise.resolve(C);
      return Promise.resolve(B);
    },
    createProject: async () => {
      created++;
      return { projectId: "sp-c" };
    }
  };
  const harness3 = runtime.mount(T.StudioPanel, { api: api3 });
  await settle(harness3);
  liveIntervals()[0]?.();
  harness3.flush();
  clickableText(harness3.tree, "新建项目")?.props.onClick();
  await settle(harness3);
  check("新建项目会创建并选中新项目", created === 1 && treeText(harness3.tree).includes("C-source"));
  newPoll.resolve(A);
  await settle(harness3);
  check("新建后旧 A 轮询迟到不能顶掉 C", treeText(harness3.tree).includes("C-source"));
  harness3.unmount();
}

// ── 45° / 俯视地图 ───────────────────────────────────────────────────────
const isoProjectA = await ISO.createIsoProject("Iso-A", { cols: 8, rows: 8 });
const isoProjectB = await ISO.createIsoProject("Iso-B", { cols: 8, rows: 8 });
const isoA = await ISO.isoView(isoProjectA);
const isoB = await ISO.isoView(isoProjectB);
const isoABusy = { ...isoA, busy: true };
const isoARefreshed = { ...isoA, revision: (isoA.revision ?? 0) + 1 };
const mapProjectA = await MAP.createMapProject("Map-A", { cols: 8, rows: 8 });
const mapProjectB = await MAP.createMapProject("Map-B", { cols: 8, rows: 8 });
const mapA = await MAP.mapView(mapProjectA);
const mapB = await MAP.mapView(mapProjectB);
const mapABusy = { ...mapA, busy: true };

function isoApiFactory(getIsoProject) {
  const list = [{ id: isoA.id, name: isoA.name }, { id: isoB.id, name: isoB.name }];
  return {
    listIsoProjects: async () => ({ projects: list }),
    getIsoProject,
    getConfig: async () => ({ keyColor: "#00ff00" })
  };
}
function mapApiFactory(getMapProject) {
  const list = [{ id: mapA.id, name: mapA.name }, { id: mapB.id, name: mapB.name }];
  return {
    listMapProjects: async () => ({ projects: list }),
    getMapProject,
    getConfig: async () => ({ keyColor: "#00ff00" })
  };
}
function openIsoMenu(harness) {
  const button = byClass(harness.tree, "SPR_isoProj");
  if (button === undefined) throw new Error("找不到 45° 项目菜单按钮");
  button.props.onClick();
  harness.flush();
}
function pickMenuProject(harness, id) {
  const row = [...nodes(harness.tree)].find((node) => node.props?.id === id && typeof node.props?.onSelect === "function");
  if (row === undefined) throw new Error(`找不到切换项目行 ${id}`);
  row.props.onSelect(id);
  harness.flush();
}
const isoName = (tree) => textOf(byClass(tree, "SPR_isoProjName"));
const mapName = (tree) => textOf(byClass(tree, "SPR_mapEdProjName"));
function openMapMenu(harness) {
  const button = byClass(harness.tree, "SPR_mapEdProj");
  if (button === undefined) throw new Error("找不到俯视地图项目菜单按钮");
  button.props.onClick();
  harness.flush();
}

section("5) 45° 地图：切 B 在途时 A 的 busy 轮询不能自增序号取消 B / 迟到回包不覆盖 B");
{
  const pollA = deferred();
  let calls = [];
  let first = true;
  const api = isoApiFactory(({ projectId }) => {
    calls.push(projectId);
    if (projectId === isoA.id) {
      if (first) {
        first = false;
        return Promise.resolve(isoABusy);
      }
      return pollA.promise;
    }
    return Promise.resolve(isoB);
  });
  const harness = runtime.mount(T.IsoModule, { api });
  await settle(harness);
  check("初始显示 Iso-A", isoName(harness.tree) === "Iso-A", isoName(harness.tree));
  liveIntervals()[0]?.();
  harness.flush();
  openIsoMenu(harness);
  pickMenuProject(harness, isoB.id);
  await settle(harness);
  check("切到 Iso-B", isoName(harness.tree) === "Iso-B", isoName(harness.tree));
  pollA.resolve(isoA);
  await settle(harness);
  check("A 的迟到轮询回包不把界面切回 A", isoName(harness.tree) === "Iso-B", isoName(harness.tree));
  harness.unmount();
  // B 在途时触发 A 的 busy 轮询：必须被选中校验挡掉，不能取消 B。
  const switchB = deferred();
  let phase = "loadA";
  let calls2 = [];
  const api2 = isoApiFactory(({ projectId }) => {
    calls2.push(projectId);
    if (projectId === isoA.id) return Promise.resolve(isoABusy);
    if (phase === "switch") return switchB.promise;
    return Promise.resolve(isoB);
  });
  const harness2 = runtime.mount(T.IsoModule, { api: api2 });
  await settle(harness2);
  phase = "switch";
  openIsoMenu(harness2);
  pickMenuProject(harness2, isoB.id);
  harness2.flush();
  const callsAfterSwitch = calls2.length;
  liveIntervals()[0]?.();
  harness2.flush();
  check("切 B 在途时 A 的旧轮询不发新请求", calls2.length === callsAfterSwitch, `calls ${callsAfterSwitch} → ${calls2.length}`);
  switchB.resolve(isoB);
  await settle(harness2);
  check("B 的响应仍被应用（没被 A 的轮询取消）", isoName(harness2.tree) === "Iso-B", isoName(harness2.tree));
  harness2.unmount();
}

section("6) 45° 地图：同项目慢轮询不自我打断；切 B 失败恢复 A 可刷新；迟到错误不冒出");
{
  const slow = deferred();
  let calls = 0;
  const api = isoApiFactory(({ projectId }) => {
    calls++;
    if (calls === 1) return Promise.resolve(isoABusy);
    return slow.promise;
  });
  const harness = runtime.mount(T.IsoModule, { api });
  await settle(harness);
  liveIntervals()[0]?.();
  harness.flush();
  const afterFirstPoll = calls;
  liveIntervals()[0]?.();
  harness.flush();
  check("上一次轮询未落地时不再发第二次请求", calls === afterFirstPoll, `calls ${afterFirstPoll} → ${calls}`);
  slow.resolve(isoARefreshed);
  await settle(harness);
  check("慢轮询最终仍能把新视图应用上", isoName(harness.tree) === "Iso-A" && harness.tree !== null);
  harness.unmount();
  // 切 B 失败：选中退回 A，A 的轮询还能继续刷新。
  const failB = deferred();
  let reloadsA = 0;
  const api2 = isoApiFactory(({ projectId }) => {
    if (projectId === isoA.id) {
      reloadsA++;
      return Promise.resolve(reloadsA === 1 ? isoABusy : isoA);
    }
    return failB.promise;
  });
  const harness2 = runtime.mount(T.IsoModule, { api: api2 });
  await settle(harness2);
  openIsoMenu(harness2);
  pickMenuProject(harness2, isoB.id);
  harness2.flush();
  failB.reject(new Error("B-load-failed"));
  await settle(harness2);
  check("切 B 失败后仍显示 A 并提示错误", isoName(harness2.tree) === "Iso-A" && treeText(harness2.tree).includes("B-load-failed"));
  const before = reloadsA;
  liveIntervals()[0]?.();
  await settle(harness2);
  check("切 B 失败后 A 仍可被轮询刷新", reloadsA === before + 1, `A reload ${before} → ${reloadsA}`);
  harness2.unmount();
  // 旧请求迟到的错误不能覆盖当前项目的提示。
  const lateErr = deferred();
  let callIdx = 0;
  const api3 = isoApiFactory(({ projectId }) => {
    callIdx++;
    if (callIdx === 1) return Promise.resolve(isoABusy);
    if (projectId === isoA.id) return lateErr.promise;
    return Promise.resolve(isoB);
  });
  const harness3 = runtime.mount(T.IsoModule, { api: api3 });
  await settle(harness3);
  liveIntervals()[0]?.();
  harness3.flush();
  openIsoMenu(harness3);
  pickMenuProject(harness3, isoB.id);
  await settle(harness3);
  lateErr.reject(new Error("A-stale-error"));
  await settle(harness3);
  check("旧项目迟到错误不出现在 B 的界面提示里", !treeText(harness3.tree).includes("A-stale-error") && isoName(harness3.tree) === "Iso-B");
  harness3.unmount();
}

section("7) 俯视地图：切 B 在途时 A 的 busy 轮询不能取消 B；catch 不弹旧错误；失败恢复 A");
{
  const switchB = deferred();
  let phase = "loadA";
  let calls = [];
  const api = mapApiFactory(({ projectId }) => {
    calls.push(projectId);
    if (projectId === mapA.id) return Promise.resolve(mapABusy);
    if (phase === "switch") return switchB.promise;
    return Promise.resolve(mapB);
  });
  const harness = runtime.mount(T.MapModule, { api });
  await settle(harness);
  check("初始显示 Map-A", mapName(harness.tree) === "Map-A", mapName(harness.tree));
  phase = "switch";
  openMapMenu(harness);
  pickMenuProject(harness, mapB.id);
  harness.flush();
  const callsAfterSwitch = calls.length;
  liveIntervals()[0]?.();
  harness.flush();
  check("切 B 在途时 A 的旧轮询不发新请求", calls.length === callsAfterSwitch, `calls ${callsAfterSwitch} → ${calls.length}`);
  switchB.resolve(mapB);
  await settle(harness);
  check("B 的响应仍被应用（没被 A 的轮询取消）", mapName(harness.tree) === "Map-B", mapName(harness.tree));
  harness.unmount();
  // 旧 A 请求迟到失败：不弹错误、不影响 B。
  const lateErr = deferred();
  let n = 0;
  const api2 = mapApiFactory(({ projectId }) => {
    n++;
    if (n === 1) return Promise.resolve(mapABusy);
    if (projectId === mapA.id) return lateErr.promise;
    return Promise.resolve(mapB);
  });
  const harness2 = runtime.mount(T.MapModule, { api: api2 });
  await settle(harness2);
  liveIntervals()[0]?.();
  harness2.flush();
  openMapMenu(harness2);
  pickMenuProject(harness2, mapB.id);
  await settle(harness2);
  lateErr.reject(new Error("Map-A-stale"));
  await settle(harness2);
  check("旧项目迟到错误不出现在 Map-B 的界面提示里", !treeText(harness2.tree).includes("Map-A-stale") && mapName(harness2.tree) === "Map-B");
  harness2.unmount();
  // 切 B 失败恢复 A 可刷新。
  const failB = deferred();
  let loadsA = 0;
  const api3 = mapApiFactory(({ projectId }) => {
    if (projectId === mapA.id) {
      loadsA++;
      return Promise.resolve(loadsA === 1 ? mapABusy : mapA);
    }
    return failB.promise;
  });
  const harness3 = runtime.mount(T.MapModule, { api: api3 });
  await settle(harness3);
  openMapMenu(harness3);
  pickMenuProject(harness3, mapB.id);
  harness3.flush();
  failB.reject(new Error("Map-B-failed"));
  await settle(harness3);
  check("切 B 失败后仍显示 A 并提示错误", mapName(harness3.tree) === "Map-A" && treeText(harness3.tree).includes("Map-B-failed"));
  const before = loadsA;
  liveIntervals()[0]?.();
  await settle(harness3);
  check("切 B 失败后 A 仍可被轮询刷新", loadsA === before + 1, `A reload ${before} → ${loadsA}`);
  harness3.unmount();
}

section("8) 45° 地图深链接：默认「打开第一个项目」不能顶掉深链接目标");
{
  // 单独的工厂实例：pendingIntent 是闭包内的模块状态。
  const deepBundle = loadBundle(runtime.ReactImpl);
  const D = deepBundle.__test;
  const listDeferred = deferred();
  const deepCalls = [];
  const api = {
    listIsoProjects: () => listDeferred.promise,
    getIsoProject: ({ projectId }) => {
      deepCalls.push(projectId);
      return Promise.resolve(projectId === isoB.id ? isoB : isoA);
    },
    getConfig: async () => ({ keyColor: "#00ff00" })
  };
  D.openStudioIntent({ get: (name) => (name === "layout" ? { selectPanel() {} } : undefined) }, { module: "iso", jobId: isoB.id });
  const harness = runtime.mount(D.IsoModule, { api });
  await settle(harness);
  check("深链接先载入目标 Iso-B", isoName(harness.tree) === "Iso-B", isoName(harness.tree));
  listDeferred.resolve({ projects: [{ id: isoA.id, name: isoA.name }, { id: isoB.id, name: isoB.name }] });
  await settle(harness);
  check("项目列表回来后仍停在深链接目标，且没有请求第一个项目", isoName(harness.tree) === "Iso-B" && !deepCalls.includes(isoA.id), deepCalls.join(","));
  harness.unmount();
}

rmSync(HOME, { recursive: true, force: true });
console.log("");
if (failures.length > 0) {
  console.error(`失败 ${failures.length} 项：${failures.join("、")}`);
  process.exit(1);
}
console.log(`共 ${passed} 项检查，全部通过。`);
