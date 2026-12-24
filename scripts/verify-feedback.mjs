/**
 * 「调用接口时的视觉反馈」真机自检：不需要浏览器、不联网。
 *
 *   node scripts/verify-feedback.mjs                # 默认加载 lib/client.js 真跑渲染
 *   node scripts/verify-feedback.mjs <bundle.js>    # 指定别的产物
 *
 * 为什么单独写一份：`verify-client.mjs` 只做**文本层面**的契约检查（调用点有没有
 * 传 key/label），证明不了「传了之后界面真的会长出遮罩」。这份脚本把产物真正加载
 * 起来，用假的 `window.__ModuleLoader__` 抓住插件体、用假的 React 抓住 Hook 槽位，
 * 再用桩数据渲染出元素树，逐个断言遮罩真的出现了：
 *
 *   - 点「重新生成」时那个方向的缩略图外面必须有 loading 遮罩，文案带方向名；
 *   - 批量生成时还没轮到的方向也要盖住（否则旧图看着像「没反应」）；
 *   - 宿主侧状态是 running（而不是本地 pending）时同样要有遮罩；
 *   - **没有任务在跑时一个遮罩都不能有**（否则界面永远糊着一层黑）。
 *
 * 这类 bug 实测很难靠肉眼发现：不盖遮罩时界面看起来完全正常，只是「点了没反应」，
 * 用户会以为按钮失效而反复点击——而每次点击都是一次真实计费的生图 / 生视频。
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const failures = [];
let checks = 0;
/** Hook 槽位越界的证据，随渲染结果一起返回，而不是打日志。 */
let hookOverflow = false;
function check(name, ok, detail) {
  checks++;
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  if (!ok) failures.push(name);
}
function section(title) {
  console.log(`\n${title}`);
}

const target = process.argv[2] ?? fileURLToPath(new URL("../lib/client.js", import.meta.url));
// 模块个数与 key 从**宿主清单**派生：写死 5 的话，加模块时这里必然漏（这些断言
// 原本就是硬编码的 `=== 5`，模块六接进来时当场变红）。
const linksForModules = await import("../lib/links.js");
const MODULE_COUNT = linksForModules.STUDIO_MODULES.length;
const MODULE_KEYS = [...linksForModules.STUDIO_MODULES];

// ── 假 React：createElement 产出纯对象，Hook 按槽位取值 ──────────────────
const HOOK = { slots: [], cursor: 0, overflow: false };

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

// ── 加载产物 ─────────────────────────────────────────────────────────────
const source = readFileSync(target, "utf8");
const LOADED = [];
const windowStub = {
  __ModuleLoader__: {
    load(registration) {
      LOADED.push(registration);
    }
  },
  // 深链接用到的最小 location/history 面（默认没有深链接参数）。
  location: { origin: "http://127.0.0.1:43120", search: "", href: "http://127.0.0.1:43120/" },
  history: {
    // 真浏览器的 replaceState 会同步地址栏；桩里手动把 Location 的两处一起改，
    // 否则「参数被清掉」这条断言永远测不到东西。
    replaceState(_state, _title, url) {
      const next = new URL(url, windowStub.location.href);
      windowStub.location.href = next.toString();
      windowStub.location.search = next.search;
    }
  },
  setTimeout: (fn) => {
    fn();
    return 0;
  }
};

/** 捕获 document 上的点击监听器（深链接拦截器就装在这里）。 */
const CLICK_LISTENERS = [];
globalThis.document = {
  head: { appendChild() {}, removeChild() {} },
  // 插件用 <style> 注入自己的 CSS；这里只要求它不炸，样式内容由 verify-client 检查。
  createElement: () => ({
    setAttribute() {},
    remove() {},
    style: {},
    textContent: ""
  }),
  addEventListener(type, listener) {
    if (type === "click") CLICK_LISTENERS.push(listener);
  },
  removeEventListener(type, listener) {
    const index = CLICK_LISTENERS.indexOf(listener);
    if (index >= 0) CLICK_LISTENERS.splice(index, 1);
  }
};

function report() {
  console.log("");
  if (failures.length > 0) {
    console.error(`失败 ${failures.length} 项：${failures.join("、")}`);
    process.exit(1);
  }
  console.log(`共 ${checks} 项检查，全部通过。`);
  process.exit(0);
}

try {
  // 经典脚本：顶层就是一次 __ModuleLoader__.load(...) 调用。
  new Function("window", "require", source)(windowStub, (name) => {
    if (name === "react") return ReactStub;
    throw new Error(`未预期的 require(${name})`);
  });
} catch (error) {
  check(`${target}：可加载`, false, String(error?.message ?? error));
  report();
}
check(`${target}：可加载`, true);
check("注册了唯一插件体", LOADED.length === 1, `${LOADED.length} 个 load()`);
if (LOADED.length !== 1) report();

let bundle;
try {
  bundle = LOADED[0].factory((name) => {
    if (name === "react") return ReactStub;
    throw new Error(`未预期的 require(${name})`);
  });
} catch (error) {
  check("factory 可执行", false, String(error?.message ?? error));
  report();
}
check("factory 可执行", true, `导出 ${Object.keys(bundle).join("、")}`);

// ── 抓住三个挂载点里的组件 ───────────────────────────────────────────────
const REGISTERED = {};
const SELECTED_PANELS = [];
const fakeCtx = {
  effect(fn) {
    return fn();
  },
  get(name) {
    if (name === "layout") {
      return {
        selectPanel(panelId) {
          SELECTED_PANELS.push(panelId);
        }
      };
    }
    return undefined;
  },
  slots: {
    inject(name, fn) {
      return fn();
    },
    register(options, component) {
      REGISTERED[options.name] = component;
      return () => {};
    }
  },
  remote: {
    $mount() {
      return Promise.resolve();
    }
  }
};

try {
  bundle.apply(fakeCtx);
} catch (error) {
  check("apply 可执行", false, String(error?.message ?? error));
  report();
}
check("apply 可执行", true, Object.keys(REGISTERED).join("、"));

const panel = REGISTERED.main;
check("挂上了 main 工作台组件", typeof panel === "function", typeof panel);

// ── 元素树工具 ───────────────────────────────────────────────────────────
/**
 * 深度遍历元素树。函数组件（MediaBox / LoadingOverlay / BusyBadge / BusyBtn…）
 * 在树里只是「type 是函数」的节点，必须**真的把它们渲染出来**才能看到里面的
 * `SPR_ovl` —— 这正是本测试要验证的东西，不能只看 props。
 *
 * 注意：`h(tag, props, ...children)` 的子节点在元素对象的 `children` 上，
 * 不在 `props.children` 上；只遍历 props 会一个 `SPR_node` 都找不到。
 */
function collect(node, predicate, out = [], seen = new Set()) {
  if (node === null || node === undefined || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, out, seen);
    return out;
  }
  if (seen.has(node)) return out;
  seen.add(node);
  if (predicate(node)) out.push(node);
  // `children` 正常情况下是数组；万一它是别的东西（例如被 memo 包了一层），
  // 就跳过而不是抛异常——测试要报告缺遮罩，不该被遍历本身打断。
  if (Array.isArray(node.children)) {
    for (const child of node.children) collect(child, predicate, out, seen);
  }
  for (const value of Object.values(node.props ?? {})) {
    if (value !== null && typeof value === "object") collect(value, predicate, out, seen);
  }
  if (typeof node.type === "function") {
    // 函数组件要按 React 语义渲染：children 通过 props 传进去，不在 props 里。
    // 只传 node.props 的话，`h(Btn, {...}, "通过")` 里的文字会整段丢掉——
    // 于是「按钮没有文案」这种界面问题在测试里反而看不出来。
    const children = Array.isArray(node.children) ? node.children.filter((child) => child !== null && child !== undefined) : [];
    const props = { ...(node.props ?? {}) };
    if (children.length === 1) props.children = children[0];
    else if (children.length > 1) props.children = children;
    collect(node.type(props), predicate, out, seen);
  }
  return out;
}
const byClass = (tree, className) =>
  collect(tree, (node) => node.props?.className === className);
const overlays = (tree) => byClass(tree, "SPR_ovl");
/** 按标签收元素（`<a download>` / `<input type=file>` 这些没有专属类名）。 */
const byTag = (tree, tag) => collect(tree, (node) => node.type === tag);
/** 所有「保存」链接：`<a download>` 才算（`<a>` 也可能是外链）。 */
const saveLinks = (tree) =>
  byTag(tree, "a").filter((node) => typeof node.props?.download === "string");
const saveNames = (tree) => saveLinks(tree).map((node) => String(node.props.download));
const saveHrefs = (tree) => saveLinks(tree).map((node) => String(node.props.href ?? ""));
/** 「选择本地视频」的槽位按钮：label 标签里包着一个隐藏的 file input。 */
const localPickers = (tree) =>
  byTag(tree, "label").filter(
    (node) => typeof node.props?.["data-testid"] === "string" && /local-video/.test(node.props["data-testid"])
  );
const fileInputsOf = (picker) => byTag(picker, "input").filter((node) => node.props?.type === "file");
const textOf = (node) => {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return textOf(node.children ?? []);
};
const overlayText = (tree) => overlays(tree).map(textOf).join(" | ");
/** 空态格子上的文案（「尚未抽帧」这类）：没产物时有没有被正确盖住，全看这里。 */
const emptyTexts = (tree) => byClass(tree, "SPR_thumbEmpty").map(textOf);

/** 验收控件：审核模式下拉（auto/manual）与「通过」按钮。 */
const modeOptions = (tree) => collect(tree, (node) => node.type === "option").map((node) => node.props?.value);
const approveLabels = (tree) =>
  collect(tree, (node) => node.props?.className === "SPR_btn")
    .map(textOf)
    .filter((text) => text === "通过" || text === "已通过");
const hasReviewModeSelect = (tree) => {
  const options = modeOptions(tree);
  return options.includes("auto") && options.includes("manual");
};

// ── 桩数据 ───────────────────────────────────────────────────────────────
const COMPASSES = ["front", "back", "downLeft", "downRight", "upLeft", "upRight", "left", "right"];

function makeProject(overrides = {}) {
  const images = {};
  const videos = {};
  const frames = {};
  for (const compass of COMPASSES) {
    images[compass] = { file: `images/${compass}.png`, status: "ready", updatedAt: 1 };
    videos[compass] = { file: `videos/${compass}.mp4`, status: "ready", updatedAt: 1, remoteStatus: "Success" };
    frames[compass] = { strip: `frames/${compass}.png`, status: "ready", updatedAt: 1, duration: 4, frames: ["a.png"] };
  }
  return {
    id: "p1",
    name: "角色",
    assetBase: "/dsh-game-material-master/assets/p1/",
    updatedAt: 1,
    source: { file: "source/hero.png", name: "hero.png" },
    images,
    videos,
    frames,
    sheet: {
      file: "out/sheet.png",
      status: "ready",
      approved: false,
      generatedAt: 1,
      width: 1024,
      height: 1024,
      rowOrder: null
    },
    prompts: { images: {}, video: "" },
    settings: {},
    log: [],
    jobs: [],
    ...overrides
  };
}

/** 伪 pending 表：activeKeys 里的 key 视为「正在调用接口」。 */
function makeTasks(activeKeys = []) {
  const labels = {};
  for (const key of activeKeys) labels[key] = `正在处理 ${key}…`;
  return {
    map: { ...labels },
    run: () => Promise.resolve(),
    has: (key) => labels[key] !== undefined,
    label: (key) => labels[key],
    any: (prefix) => Object.keys(labels).some((key) => key.startsWith(prefix)),
    keys: (prefix) => Object.keys(labels).filter((key) => key.startsWith(prefix)),
    active: Object.keys(labels).length > 0,
    firstLabel: Object.values(labels)[0]
  };
}

const noop = () => {};
const api = new Proxy(
  {},
  {
    get: () => () => Promise.resolve({})
  }
);

/**
 * 每个组件的「Hook 调用总数」（useState + useRef），顺序与数量都不能变。
 *
 * 为什么用确切数字而不是「不越界」：桩槽位是按顺序喂值的，顺序一挪，
 * 某个 useState 就会读到别人的值——界面上表现为莫名其妙的初始值，
 * 本地却什么都看不出来。数字变了就说明 Hook 顺序改了，必须同步这里的槽位。
 */
const EXPECTED_HOOKS = {
  StudioPanel: 23,
  ImageModule: 23,
  SequenceModule: 19
};

/**
 * 渲染 StudioPanel 的某个阶段。
 *
 * StudioPanel 的 Hook 顺序（**槽位下标**，顺序不能错；useRef 不读槽位，
 * 但同样占一个下标）：
 *   0 useLocaleTick / 1 projects / 2 projectId / 3 project / 4 stage / 5 module /
 *   6 notice / 7 loading / 8 promptDraft / 9 promptOpen / 10 videoPromptDraft /
 *   11 settingsDraft / 12 sourceBusy / 13 dropOver /
 *   14 fileInputRef(useRef) / 15 usePendingTasks 的 map / 16·17 usePendingTasks 内部两个 ref /
 *   18 useStudioIntent（深链接意图；null = 没有待处理的链接）/
 *   19 useHiddenModules（被隐藏的功能模块 key 数组；[] = 五个全可见）/
 *   20 loadedPrompts(useRef，上次从宿主读到的提示词；不读槽位)/
 *   21 loadGuard(useRef，当前选中项目 + 加载序号；不读槽位)
 *
 * ⚠️ 槽位是**稀疏**的：下标 18 之前的几个 `undefined` 会让桩回落到 Hook 的初始值，
 * 所以新加的 Hook 必须显式写它的下标——顺手 append 到数组末尾会落到 ref 槽上，
 * 测试会「看起来没生效」。
 *
 * `hidden` 就是第 19 槽：传 `["rig"]` 之类就能测「隐藏后页签里不再出现」。
 */
function renderStage(project, stage, tasks, hidden = []) {
  HOOK.slots = [];
  HOOK.slots[0] = 0;
  HOOK.slots[1] = ["p1"];
  HOOK.slots[2] = "p1";
  HOOK.slots[3] = project;
  HOOK.slots[4] = stage;
  HOOK.slots[5] = "sprite";
  HOOK.slots[6] = null;
  HOOK.slots[7] = false;
  HOOK.slots[8] = {};
  HOOK.slots[9] = {};
  HOOK.slots[10] = "";
  HOOK.slots[11] = {};
  HOOK.slots[12] = false;
  HOOK.slots[13] = false;
  HOOK.slots[14] = undefined;
  HOOK.slots[15] = tasks.map;
  HOOK.slots[16] = null;
  HOOK.slots[19] = hidden;
  HOOK.cursor = 0;
  hookOverflow = false;
  const tree = panel({ api });
  return { tree, overflow: false, hooks: HOOK.cursor };
}

if (typeof panel !== "function") report();

// ── 阶段①：用户点名的场景 ────────────────────────────────────────────────
section("阶段① 八方向绿幕图");
{
  const idle = renderStage(makeProject(), "images", makeTasks());
  check(
    "Hook 槽位与 StudioPanel 对齐",
    idle.hooks === EXPECTED_HOOKS.StudioPanel,
    `调用 ${idle.hooks} 个 Hook，期望 ${EXPECTED_HOOKS.StudioPanel}`
  );
  check("空闲时一个遮罩都没有", overlays(idle.tree).length === 0, `${overlays(idle.tree).length} 个`);
  // 固定流程的审核模式必须能在八方向图界面上看到 / 改。
  check("八方向图有审核模式下拉", hasReviewModeSelect(idle.tree), modeOptions(idle.tree).join("、"));

  const busy = renderStage(makeProject(), "images", makeTasks(["image:upLeft"]));
  check("单方向生成时出现 loading 遮罩", overlays(busy.tree).length >= 1, `${overlays(busy.tree).length} 个`);
  check("遮罩文案带方向", overlayText(busy.tree).includes("image:upLeft"), overlayText(busy.tree));
  check("网格里仍然是 8 个方向", byClass(busy.tree, "SPR_node").length === 8, `${byClass(busy.tree, "SPR_node").length} 个`);
  check(
    "正在生成的方向被标成忙碌",
    byClass(busy.tree, "SPR_node").some((node) => node.props["data-busy"] === "true")
  );
  check("按钮变成转圈（data-busy）", byClass(busy.tree, "SPR_btn").some((node) => node.props["data-busy"] === "true"));

  // 「一键生成全部（跳过已通过的）」＝ 每个方向都会重新出图 → 全部都要盖住
  const batch = renderStage(makeProject(), "images", makeTasks(["image:*all"]));
  check("批量生成时有遮罩", overlays(batch.tree).length >= 2, `${overlays(batch.tree).length} 个`);
  check("批量时出现忙碌徽章", byClass(batch.tree, "SPR_busyBadge").length >= 1);
  check(
    "批量期间重复提交被禁用",
    byClass(batch.tree, "SPR_btn").some((node) => node.props.disabled === true)
  );

  // 「全部重新生成」宿主只重做未通过的方向，所以提交阶段先给工具栏反馈，
  // 具体哪些方向要重做等宿主状态回来再逐个点亮——这里断言转圈与徽章。
  const regenerate = renderStage(makeProject(), "images", makeTasks(["image:*regenerate"]));
  check(
    "全部重新生成时按钮转圈",
    byClass(regenerate.tree, "SPR_btn").some((node) => node.props["data-busy"] === "true")
  );
  check("全部重新生成时出现忙碌徽章", byClass(regenerate.tree, "SPR_busyBadge").length >= 1);

  // 宿主侧那批生成还在跑（本地 pending 早就撤了）：被它覆盖的方向要盖着，
  // 没被覆盖的方向一个遮罩都不能多——覆盖面是按方向公布的，见 job.targets。
  const hostBatch = makeProject();
  hostBatch.images.upLeft = { status: "empty" };
  hostBatch.jobs = [{ key: "images:all", label: "批量生成八方向图", startedAt: 1, targets: ["upLeft", "upRight"] }];
  const hostTree = renderStage(hostBatch, "images", makeTasks()).tree;
  check("宿主批量生图：还没轮到的方向也被盖住", overlays(hostTree).length === 1, `${overlays(hostTree).length} 个`);
  check("宿主批量生图：还没出图的方向显示正在生成", emptyTexts(hostTree).includes("正在生成…"), emptyTexts(hostTree).join("、"));
  check("宿主批量生图期间出现忙碌徽章", byClass(hostTree, "SPR_busyBadge").length >= 1);
  check(
    "宿主批量生图期间重复提交被禁用",
    byClass(hostTree, "SPR_btn").some((node) => node.props.disabled === true)
  );
}

// ── 阶段①的另一条路：转圈截帧（默认）────────────────────────────────────
section("阶段① 转圈截帧（默认生成方式）");
{
  /** 转圈模式的项目桩：一段转圈视频 + 32 张候选帧 + 八个方向图（都是切出来的）。 */
  function makeTurnProject(overrides = {}) {
    const images = {};
    const picks = {};
    const order = ["front", "downLeft", "left", "upLeft", "back", "upRight", "right", "downRight"];
    COMPASSES.forEach((key, index) => {
      images[key] = { file: `images/${key}.png`, status: "ready", updatedAt: 1, model: "转圈截帧" };
      picks[key] = Math.round((index * 32) / 8);
    });
    return makeProject({
      imageMode: "turn",
      images,
      turn: {
        direction: "cw",
        video: { status: "ready", file: "videos/turn.mp4", updatedAt: 1, firstFrame: "source/hero.png", approved: false },
        frames: {
          status: "ready",
          frames: Array.from({ length: 32 }, (_, i) => `turn/frames/f${String(i).padStart(2, "0")}.png`),
          times: Array.from({ length: 32 }, (_, i) => (i * 2) / 32),
          raw: "turn/raw.bin",
          rawWidth: 120,
          rawHeight: 120,
          rawFrameCount: 32,
          duration: 2,
          picks,
          strip: "turn/strip.png",
          approved: false,
          updatedAt: 2
        }
      },
      ...overrides
    });
  }

  /** 把整棵树（含函数组件内部）的文字拼起来：textOf 只走 element.children，够不到组件内部。 */
  const renderedText = (tree) => collect(tree, () => true).map((node) => textOf(node)).join(" | ");

  const idle = renderStage(makeTurnProject(), "images", makeTasks());
  check("空闲时一个遮罩都没有", overlays(idle.tree).length === 0, `${overlays(idle.tree).length} 个`);
  const turnPanels = collect(idle.tree, (node) => typeof node.type === "function" && node.type.name === "TurnImageStage");
  check("有转圈截帧面板", turnPanels.length >= 1, `${turnPanels.length} 个`);
  const modeButtons = byClass(idle.tree, "SPR_mode");
  check("两种生成方式都能选", modeButtons.length === 2, `${modeButtons.length} 个`);
  const defaultTag = byClass(idle.tree, "SPR_modeTag");
  check(
    "默认那种被标成「默认」且处于选中态",
    defaultTag.length === 1 &&
      textOf(defaultTag[0]) === "默认" &&
      modeButtons.some((node) => node.props["data-active"] === "true"),
    `${defaultTag.length} 个标记 / ${modeButtons.map((node) => node.props["data-active"]).join(",")}`
  );
  const dots = collect(idle.tree, (node) => typeof node.props?.["data-testid"] === "string" && node.props["data-testid"].startsWith("turn-dot-"));
  check("时间轴上有八个圆圈", dots.length === 8, `${dots.length} 个`);
  check(
    "圆圈是按钮（可聚焦 / 可键盘微调）",
    dots.every((node) => node.type === "button" && typeof node.props.onPointerDown === "function" && typeof node.props.onKeyDown === "function")
  );
  check("圆圈上有缩略条带", byClass(idle.tree, "SPR_axisStrip").length === 1);
  check("转圈视频能播", collect(idle.tree, (node) => node.type === "video").length === 1);
  check("八个方向图都在网格里", byClass(idle.tree, "SPR_node").length === 8, `${byClass(idle.tree, "SPR_node").length} 个`);
  check("转圈模式也有审核模式下拉", hasReviewModeSelect(idle.tree));
  check("有「通过」按钮", approveLabels(idle.tree).length >= 1);

  // 宿主那批「抽候选帧 + 切八张图」还在跑：已经切过的方向在重切时要盖着遮罩，
  // 还没切出来的方向要给可读的等待文案——否则界面会退回「还没有这一方向的图」，
  // 看着像点击没生效（实测过的表现）。
  const cutting = makeTurnProject();
  cutting.jobs = [{ key: "turn:frames", label: "抽取转圈候选帧", startedAt: 1, targets: ["front", "back"] }];
  const cuttingTree = renderStage(cutting, "images", makeTasks()).tree;
  check("切帧期间正在重切的方向被盖住", overlays(cuttingTree).length === 2, `${overlays(cuttingTree).length} 个`);
  check("切帧遮罩文案可读", overlayText(cuttingTree).includes("候选帧"), overlayText(cuttingTree));
  check("切帧期间出现忙碌徽章", byClass(cuttingTree, "SPR_busyBadge").length >= 1);
  check(
    "切帧期间重复抽帧被禁用",
    byClass(cuttingTree, "SPR_btn").some((node) => node.props.disabled === true)
  );

  const cuttingEmpty = makeTurnProject();
  cuttingEmpty.images.front = { status: "empty" };
  cuttingEmpty.jobs = [{ key: "turn:frames", label: "抽取转圈候选帧", startedAt: 1, targets: ["front"] }];
  const cuttingEmptyTree = renderStage(cuttingEmpty, "images", makeTasks()).tree;
  check(
    "还没切出来的方向显示等待文案",
    emptyTexts(cuttingEmptyTree).includes("正在切出这一帧…"),
    emptyTexts(cuttingEmptyTree).join("、")
  );

  // 本地刚点下「生成转圈视频」：视频区要立刻有转圈 / 遮罩反馈。
  const submitting = renderStage(makeTurnProject(), "images", makeTasks(["turn:*video"]));
  check("提交转圈视频时出现遮罩", overlays(submitting.tree).length >= 1, `${overlays(submitting.tree).length} 个`);
  check("提交转圈视频时按钮转圈", byClass(submitting.tree, "SPR_btn").some((node) => node.props["data-busy"] === "true"));

  // 还没有视频（新项目）：整条链路要给出「先做什么」，而不是空白。
  const empty = makeTurnProject();
  COMPASSES.forEach((key) => (empty.images[key] = { status: "empty" }));
  empty.turn = {
    direction: "cw",
    video: { status: "empty", approved: false },
    frames: { status: "empty", frames: [], times: [], picks: Object.fromEntries(COMPASSES.map((k) => [k, 0])), approved: false }
  };
  const emptyTree = renderStage(empty, "images", makeTasks()).tree;
  const emptyRendered = renderedText(emptyTree);
  check("没有视频时给出下一步提示", emptyRendered.includes("生成转圈视频"), emptyRendered.slice(0, 120));
  check("没有候选帧时给出说明", emptyRendered.includes("还没有候选帧"), "");
  check("空闲时仍然一个遮罩都没有", overlays(emptyTree).length === 0, `${overlays(emptyTree).length} 个`);

  // ── 本地自选视频 + 中间图片保存 ────────────────────────────────────────
  // 「选择本地视频」是**和远程生成并列**的一条路：按钮必须真的在（点了能选文件），
  // 而且不能因为它是 label 就被当成「通过」按钮统计进验收控件。
  {
    const pickers = localPickers(idle.tree);
    check("转圈阶段有「选择本地视频」入口", pickers.length === 1, `${pickers.length} 个`);
    check(
      "入口带 data-testid（深链接 / 自动化能定位）",
      pickers[0]?.props["data-testid"] === "turn-local-video",
      String(pickers[0]?.props["data-testid"])
    );
    const inputs = pickers.flatMap((node) => fileInputsOf(node));
    check("入口里真的有一个文件选择框", inputs.length === 1, `${inputs.length} 个`);
    check("选择框只收视频（accept=video/*）", inputs[0]?.props.accept === "video/*", String(inputs[0]?.props.accept));
    check("选择框被藏起来（点 label 才弹框）", inputs[0]?.props.style?.display === "none", JSON.stringify(inputs[0]?.props.style));
    check(
      "本地视频入口没有被算进「通过」按钮（验收统计不能被污染）",
      approveLabels(idle.tree).length >= 1 && !approveLabels(idle.tree).some((text) => text.includes("本地视频"))
    );

    // 八张方向图 + 条带 + 转圈视频都要能单独「保存」。
    const names = saveNames(idle.tree);
    check(
      "八个方向的绿幕图各有一个保存链接",
      ["front", "back", "left", "right", "downLeft", "downRight", "upLeft", "upRight"].every((key) =>
        names.some((name) => name.endsWith(`-${key}.png`))
      ),
      names.join("、")
    );
    check("整圈候选帧条带可单独保存", names.some((name) => name === "角色-turn-strip.png"), names.join("、"));
    check("转圈视频本身可保存", names.some((name) => name.endsWith("-turn.mp4")), names.join("、"));
    check(
      "保存链接指向真实产物路径（不是空 href）",
      saveHrefs(idle.tree).every((href) => href.includes("/assets/p1/")),
      saveHrefs(idle.tree).slice(0, 3).join("、")
    );

    // 「保存全部图片（zip）」放在各阶段共用的底部工具栏：候选帧一抽就是 32~64 张，
    // 一张一个链接既点不完也看不清，必须有一个整包出口。
    const exportBtn = collect(idle.tree, (node) => node.props?.className === "SPR_btn" && textOf(node) === "保存全部图片（zip）");
    check("有「保存全部图片（zip）」出口", exportBtn.length === 1, `${exportBtn.length} 个`);

    // 还没有任何产物时不该给出空的保存链接（点下去只会下载一个 404 页面）。
    const nothing = makeTurnProject();
    COMPASSES.forEach((key) => (nothing.images[key] = { status: "empty" }));
    nothing.turn = {
      direction: "cw",
      video: { status: "empty", approved: false },
      frames: { status: "empty", frames: [], times: [], picks: Object.fromEntries(COMPASSES.map((k) => [k, 0])), approved: false }
    };
    const nothingTree = renderStage(nothing, "images", makeTasks()).tree;
    check("没有产物时不渲染保存链接", saveLinks(nothingTree).length === 0, `${saveLinks(nothingTree).length} 个`);
    check("没有产物时仍然有「选择本地视频」入口", localPickers(nothingTree).length === 1, `${localPickers(nothingTree).length} 个`);

    // 本地导入的转圈视频：这一段没有「首帧」（不是图生视频），界面不能照旧
    // 印「首帧用的是源图」——那会把用户指向一张跟它无关的图。
    const localTurn = makeTurnProject();
    localTurn.turn.video = {
      status: "ready",
      file: "videos/turn.mp4",
      approved: false,
      origin: "local",
      originalName: "我转的.mp4",
      updatedAt: 1
    };
    const localTurnTree = renderStage(localTurn, "images", makeTasks()).tree;
    const rows = byClass(localTurnTree, "SPR_refRow").map(textOf);
    check("本地导入的转圈视频标出来路与原文件名", rows.includes("本地视频：我转的.mp4（不花远程调用）"), rows.join("、"));
    check("本地导入的转圈视频不再印「首帧用的是…」", !rows.some((text) => text.startsWith("首帧用的是")), rows.join("、"));
  }
}

// ── 阶段②：视频 ─────────────────────────────────────────────────────────
section("阶段② 行走动作视频");
{
  const idle = renderStage(makeProject(), "videos", makeTasks());
  check("空闲时一个遮罩都没有", overlays(idle.tree).length === 0, `${overlays(idle.tree).length} 个`);
  const busy = renderStage(makeProject(), "videos", makeTasks(["video:front"]));
  check("生成视频时遮罩盖住预览", overlays(busy.tree).length >= 1, `${overlays(busy.tree).length} 个`);
  check("遮罩文案带方向", overlayText(busy.tree).includes("video:front"), overlayText(busy.tree));
  const all = renderStage(makeProject(), "videos", makeTasks(["video:*all"]));
  check("批量提交时未轮到的方向也被盖住", overlays(all.tree).length >= 7, `${overlays(all.tree).length} 个`);

  // 宿主侧那批提交还在跑：覆盖面里的方向盖着，覆盖面外的一个都不多盖。
  const hostSubmit = makeProject();
  hostSubmit.videos.upLeft = { status: "empty" };
  hostSubmit.videos.upRight = { status: "running", remoteStatus: "提交中" };
  hostSubmit.jobs = [{ key: "videos:submit", label: "提交视频任务", startedAt: 1, targets: ["upLeft", "upRight"] }];
  const hostTree = renderStage(hostSubmit, "videos", makeTasks()).tree;
  check("宿主批量提交：还没轮到的方向也被盖住", overlays(hostTree).length === 2, `${overlays(hostTree).length} 个`);
  check("宿主批量提交期间重复提交被禁用", byClass(hostTree, "SPR_btn").some((node) => node.props.disabled === true));

  // 每个方向都要能自己选一段本地视频（和「生成视频」并列），并且成片能单独保存。
  {
    const pickers = localPickers(idle.tree);
    check("八个方向各有一个「选择本地视频」入口", pickers.length === 8, `${pickers.length} 个`);
    check(
      "每个入口都点名了槽位（不会把 A 的视频塞进 B）",
      COMPASSES.every((key) => pickers.some((node) => node.props["data-testid"] === `local-video-${key}`)),
      pickers.map((node) => node.props["data-testid"]).join("、")
    );
    check(
      "每个入口里都是一个只收视频的文件框",
      pickers.every((node) => {
        const inputs = fileInputsOf(node);
        return inputs.length === 1 && inputs[0].props.accept === "video/*";
      })
    );
    const names = saveNames(idle.tree);
    check(
      "八段行走视频各有一个保存链接",
      COMPASSES.every((key) => names.some((name) => name.endsWith(`-${key}.mp4`))),
      names.join("、")
    );
    check(
      "保存链接指向这一方向的成片（不是别人那一段）",
      saveLinks(idle.tree).some((node) => String(node.props.href).includes("/videos/front.mp4") && String(node.props.download).endsWith("-front.mp4")),
      saveLinks(idle.tree).map((node) => node.props.href).slice(0, 2).join("、")
    );

    // 本地导入进来的那一段：界面要说清来路，而不是印「远端状态」。
    const local = makeProject();
    local.videos.front = { status: "ready", file: "videos/front.mp4", approved: false, origin: "local", originalName: "我的行走.mp4", updatedAt: 1 };
    const localTree = renderStage(local, "videos", makeTasks()).tree;
    // 每格的那一行「来路」都是 SPR_refRow，逐个看比全文匹配可靠
    // （全文里父子节点的文字会层层重复）。
    const refRows = byClass(localTree, "SPR_refRow").map(textOf);
    check("本地导入的视频标出来路与原文件名", refRows.includes("本地视频：我的行走.mp4（不花远程调用）"), refRows.join("、"));
    check(
      "本地导入的那一格不再显示「远端状态」（其余七格照旧）",
      refRows.filter((text) => text.startsWith("远端状态：")).length === 7,
      refRows.join("、")
    );
  }
}

// ── 阶段③：抽帧 ─────────────────────────────────────────────────────────
/** 八个方向都还没抽过帧的那一份桩数据（下面两段抽帧用例都要用）。 */
function emptyFrames() {
  const project = makeProject();
  for (const key of COMPASSES) project.frames[key] = { status: "empty", frames: [], keyed: [], approved: false };
  return project;
}
/** 桩：宿主运行表里那次抽帧任务，`targets` 是它负责的方向。 */
function frameJob(targets) {
  return [{ key: "frames:extract", label: "抽取序列帧", startedAt: 1, targets }];
}

section("阶段③ 提取序列帧");
{
  const idle = renderStage(makeProject(), "frames", makeTasks());
  check("空闲时一个遮罩都没有", overlays(idle.tree).length === 0, `${overlays(idle.tree).length} 个`);
  const busy = renderStage(makeProject(), "frames", makeTasks(["frames:front"]));
  check("抽帧时遮罩盖住序列条", overlays(busy.tree).length >= 1, `${overlays(busy.tree).length} 个`);
  const all = renderStage(makeProject(), "frames", makeTasks(["frames:*all"]));
  check("批量抽帧时出现忙碌徽章", byClass(all.tree, "SPR_busyBadge").length >= 1);

  // 点下去到「宿主任务表回来」之间那一下：本地 pending 的批量 key 必须自己盖住，
  // 否则会出现一次「点了没反应」的空档。
  const localBatch = renderStage(emptyFrames(), "frames", makeTasks(["frames:*all"]));
  check(
    "本地批量 key 也要盖住还没轮到的方向",
    emptyTexts(localBatch.tree).every((text) => text === "正在抽帧…"),
    emptyTexts(localBatch.tree).join("、")
  );

  // 抽出来的帧也要能存下来：预览带（这一段的全部帧）每格一个保存链接，
  // 一张一张地拿则走底部的「保存全部图片（zip）」。
  {
    const names = saveNames(idle.tree);
    check(
      "八个方向的预览带各有一个保存链接",
      COMPASSES.every((key) => names.some((name) => name.endsWith(`-${key}-strip.png`))),
      names.join("、")
    );
    check(
      "预览带链接指向这一方向的条图",
      saveLinks(idle.tree).some((node) => String(node.props.href).includes("/frames/front.png")),
      saveLinks(idle.tree).map((node) => node.props.href).slice(0, 2).join("、")
    );
    const exportBtn = collect(idle.tree, (node) => node.props?.className === "SPR_btn" && textOf(node) === "保存全部图片（zip）");
    check("抽帧阶段同样有整包保存出口", exportBtn.length === 1, `${exportBtn.length} 个`);
  }
}

// ── 批量抽帧：还没轮到的方向不能退回空态（实测踩过的坑）──────────────────
//
// 「提取全部序列帧」是 kick 型调用：远程调用立刻返回 `{started:true}`，真正的活在
// 宿主后台一个方向一个方向地做（并发只有 2）。本地 pending 表只多留 700ms，
// 于是点下去八个方向先一起转圈，紧接着还没轮到的那几个变回「尚未抽帧」，
// 过一阵才陆续出结果——看着像点击没生效，用户会以为按钮坏了。
// 宿主的运行表（`project.jobs[].targets`）在整个任务期间都在，界面必须看它。
section("批量抽帧：宿主任务的覆盖面");
{
  const batch = emptyFrames();
  batch.frames.front = { status: "running", frames: [], keyed: [], approved: false };
  // 本地 pending 已经撤了（远程调用早返回了），只剩宿主这张表。
  batch.jobs = frameJob([...COMPASSES]);
  const hostBusy = renderStage(batch, "frames", makeTasks());
  check(
    "宿主还在抽帧时八个方向都不显示「尚未抽帧」",
    emptyTexts(hostBusy.tree).every((text) => text === "正在抽帧…"),
    emptyTexts(hostBusy.tree).join("、")
  );
  check("宿主还在抽帧时出现忙碌徽章", byClass(hostBusy.tree, "SPR_busyBadge").length >= 1);
  check(
    "宿主还在抽帧时重复提交被禁用",
    byClass(hostBusy.tree, "SPR_btn").some((node) => node.props.disabled === true)
  );

  // 抽帧完成、预览带还没写出来的那一小段：仍然算「在跑」，不能闪回空态。
  const writing = makeProject();
  writing.frames.front = { status: "ready", frames: ["frames/front/f00.png"], keyed: [], approved: false, duration: 2 };
  writing.jobs = frameJob(["front"]);
  const gap = renderStage(writing, "frames", makeTasks());
  check(
    "抽完帧但预览带还没出来时不显示「尚未抽帧」",
    emptyTexts(gap.tree).every((text) => text !== "尚未抽帧"),
    emptyTexts(gap.tree).join("、")
  );

  // 只抽一个方向时不能连累其余方向：覆盖面是按方向公布的。
  const single = emptyFrames();
  single.frames.front = { status: "running", frames: [], keyed: [], approved: false };
  single.jobs = frameJob(["front"]);
  const scoped = renderStage(single, "frames", makeTasks());
  check(
    "只抽一个方向时其余方向照常显示「尚未抽帧」",
    emptyTexts(scoped.tree).filter((text) => text === "尚未抽帧").length === 7,
    emptyTexts(scoped.tree).join("、")
  );

  // 抽帧失败的方向必须让人看见错误，不能被遮罩糊住。
  const failed = emptyFrames();
  failed.frames.back = { status: "error", error: "抽帧失败：ffmpeg 挂了", frames: [], keyed: [], approved: false };
  failed.jobs = frameJob([...COMPASSES]);
  const errored = renderStage(failed, "frames", makeTasks());
  check(
    "抽帧失败的方向不被盖住（错误要看得见）",
    emptyTexts(errored.tree).includes("尚未抽帧") &&
      byClass(errored.tree, "SPR_error").length === 1,
    `${emptyTexts(errored.tree).join("、")} / ${byClass(errored.tree, "SPR_error").length} 个错误`
  );

  const idle = renderStage(emptyFrames(), "frames", makeTasks());
  check(
    "没有任务在跑时该显示「尚未抽帧」",
    emptyTexts(idle.tree).every((text) => text === "尚未抽帧"),
    emptyTexts(idle.tree).join("、")
  );
}

// ── 阶段④：合成整图 ─────────────────────────────────────────────────────
section("序列帧预览：双击看大图");
{
  const zoomables = (tree) =>
    collect(tree, (node) => node.props?.["data-zoomable"] === "true" && typeof node.props.onDoubleClick === "function");
  const frames = renderStage(makeProject(), "frames", makeTasks());
  check("空闲时一个遮罩都没有（大图窗口默认关闭）", overlays(frames.tree).length === 0, `${overlays(frames.tree).length} 个`);
  check("八个方向的预览带都能双击放大", zoomables(frames.tree).length === 8, `${zoomables(frames.tree).length} 个`);
  check(
    "缩略图带「双击看大图」提示",
    zoomables(frames.tree).every((node) => node.props.title === "双击看大图")
  );

  // 大图窗口本身：把 __test 里的 ZoomableImage 直接渲染成"已打开"（Hook 槽位喂 true）。
  const { ZoomableImage } = bundle.__test ?? {};
  check("测试把手导出 ZoomableImage", typeof ZoomableImage === "function");
  if (typeof ZoomableImage === "function") {
    HOOK.slots = [true];
    HOOK.cursor = 0;
    const opened = collect(ZoomableImage({ src: "/a/b.png", alt: "第 1 帧", className: "SPR_frame", caption: "第 1 / 8 帧" }), () => true);
    const mask = collect(opened, (node) => node.props?.className === "SPR_zoomMask");
    const close = collect(opened, (node) => node.props?.className === "SPR_zoomClose");
    const big = collect(opened, (node) => node.props?.className === "SPR_zoomImg");
    check("大图窗口渲染出遮罩", mask.length === 1, `${mask.length} 个`);
    check("右上角有关闭按钮", close.length === 1 && textOf(close[0]) === "×", close.map(textOf).join("、"));
    check("大图用的是原图地址", big.length === 1 && big[0].props.src === "/a/b.png");
    check("大图窗口有点击背景关闭", typeof mask[0].props.onClick === "function");
    check("大图窗口有图注", /第 1 \/ 8 帧/.test(textOf(collect(opened, (node) => node.props?.className === "SPR_zoomCaption")[0] ?? {})));
    check("关闭按钮的点击不会冒泡到遮罩", typeof close[0].props.onClick === "function");
  }
}

section("阶段④ 抠绿幕合成整图");
{
  const idle = renderStage(makeProject(), "sheet", makeTasks());
  check("空闲时一个遮罩都没有", overlays(idle.tree).length === 0, `${overlays(idle.tree).length} 个`);
  const busy = renderStage(makeProject(), "sheet", makeTasks(["sheet:compose"]));
  check("合成时整图被遮罩盖住", overlays(busy.tree).length >= 1, `${overlays(busy.tree).length} 个`);
  check("遮罩文案说明在合成", overlayText(busy.tree).includes("sheet:compose"), overlayText(busy.tree));
  check(
    "合成期间不显示旧整图",
    byClass(busy.tree, "SPR_sheet").every((node) => node.props.style?.visibility === "hidden")
  );
  const rekey = renderStage(makeProject(), "sheet", makeTasks(["sheet:rekey"]));
  check("重跑抠像时也盖遮罩", overlays(rekey.tree).length >= 1, `${overlays(rekey.tree).length} 个`);
}

// ── 宿主侧状态 running（不是本地 pending）也要有遮罩 ─────────────────────
section("宿主任务状态 running 的反馈");
{
  const project = makeProject();
  project.images.upLeft = { ...project.images.upLeft, status: "running" };
  const busy = renderStage(project, "images", makeTasks());
  check("宿主标 running 的方向出现遮罩", overlays(busy.tree).length >= 1, `${overlays(busy.tree).length} 个`);

  const project2 = makeProject();
  project2.sheet = { ...project2.sheet, status: "running" };
  const running = renderStage(project2, "sheet", makeTasks());
  check("整图 running 时出现遮罩", overlays(running.tree).length >= 1, `${overlays(running.tree).length} 个`);

  const project3 = makeProject();
  project3.frames.front = { ...project3.frames.front, status: "running" };
  const frames = renderStage(project3, "frames", makeTasks());
  check("抽帧 running 时出现遮罩", overlays(frames.tree).length >= 1, `${overlays(frames.tree).length} 个`);
}

// ── 模块②、③ 的组件 ─────────────────────────────────────────────────────
const { ImageModule, SequenceModule } = bundle.__test ?? {};
check("产物带出三个模块组件（__test 把手）", typeof ImageModule === "function" && typeof SequenceModule === "function");

/** 模块②的桩任务。 */
function makeImageJob(overrides = {}) {
  return {
    id: "i1",
    name: "图片任务",
    assetBase: "/dsh-game-material-master/image-assets/i1/",
    updatedAt: 2,
    supportsRunImageIndex: true,
    prompt: "一只猫",
    suffix: "",
    refs: [],
    settings: { count: 2, size: "2K", sizeMode: "global" },
    keying: { enabled: false },
    log: [],
    items: [
      { status: "ready", source: "generated", file: "out/1.png", updatedAt: 2 },
      { status: "ready", source: "generated", file: "out/2.png", updatedAt: 2, keyedFile: "keyed/2.png", backgroundFraction: 0.4 }
    ],
    ...overrides
  };
}

/** 模块③的桩任务。 */
function makeSequenceJob(overrides = {}) {
  return {
    id: "s1",
    name: "序列帧任务",
    assetBase: "/dsh-game-material-master/sequence-assets/s1/",
    updatedAt: 3,
    mode: "frames",
    prompt: "走路",
    suffix: "",
    settings: { duration: 5, resolution: "768P", frameCount: 4 },
    keying: {},
    refs: { firstFrame: { file: "refs/first.png", name: "first.png" }, referenceImages: [], referenceVideos: [] },
    video: { status: "ready", file: "videos/out.mp4", updatedAt: 3, remoteStatus: "Success" },
    frames: { status: "ready", files: ["frames/1.png", "frames/2.png", "frames/3.png"], keyed: ["keyed/1.png", "keyed/2.png", "keyed/3.png"], duration: 5, updatedAt: 3 },
    sheet: { status: "ready", file: "out/strip.png", updatedAt: 3 },
    log: [],
    ...overrides
  };
}

/**
 * 渲染模块②/③。
 *
 * ImageModule 的 useState / useRef 顺序（数字是 Hook 下标，顺序不能错）：
 *   0 useLocaleTick（语言切换计数器）/ 1 jobs / 2 jobId / 3 job / 4 notice /
 *   5 uploading / 6 promptDraft / 7 suffixDraft /
 *   8 settingsDraft / 9 keyingDraft / 10 useGlobalConfig（useState）/
 *   11 usePendingTasks.map（useState）/ 12·13 usePendingTasks 内部两个 ref /
 *   14 useStudioIntent（useState，深链接意图）/
 *   15 loadedDrafts(useRef，上次从宿主读到的草稿；不读槽位)/
 *   16 imageSaveQueue(useRef，仅 Image)/ 17 jobIdRef(useRef)/
 *   18 loadState(useRef，加载 epoch/seq/applied)/
 *   19 selectedIndex(useState，结果选中高亮)/
 *   20 zoomIndex(useState，放大预览)/
 *   21 saveState(useState，保存状态提示)
 * SequenceModule 是同样顺序，没有 16 的 imageSaveQueue，所以共 18 个 Hook。
 * 这里只给 useState 槽位喂值；ref 槽位不读值，但同样占下标。
 */
function renderModule(component, job, tasks, state = {}, customApi = api) {
  const base = [
    0,
    [job],
    job.id,
    job,
    null,
    false,
    state.promptDraft ?? job.prompt ?? "",
    state.suffixDraft ?? job.suffix ?? "",
    { ...(job.settings ?? {}) },
    { ...(job.keying ?? {}) }
  ];
  HOOK.slots = [
    ...base,
    undefined,
    tasks.map,
    null,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    state.selectedIndex ?? null,
    state.zoomIndex ?? null,
    state.saveState ?? "idle"
  ];
  HOOK.cursor = 0;
  const tree = component({ api: customApi });
  return { tree, overflow: false, hooks: HOOK.cursor };
}

if (typeof ImageModule === "function") {
  section("模块② 图片生成");
  {
    const idle = renderModule(ImageModule, makeImageJob(), makeTasks());
    check(
      "Hook 槽位与 ImageModule 对齐",
      idle.hooks === EXPECTED_HOOKS.ImageModule,
      `调用 ${idle.hooks} 个 Hook，期望 ${EXPECTED_HOOKS.ImageModule}`
    );
    check("空闲时一个遮罩都没有", overlays(idle.tree).length === 0, `${overlays(idle.tree).length} 个`);
    check(
      "图片模块有抠像底色选择器（角色穿绿衣服时可换蓝 / 品红）",
      byTag(idle.tree, "input").some((node) => node.props.type === "color"),
      ""
    );
    check("图片模块有全局输出尺寸输入框", byTag(idle.tree, "input").some((node) => node.props["data-testid"] === "image-global-size"));
    check("图片模块有「尺寸来源」选择器（默认跟随全局）", byTag(idle.tree, "select").some((node) => node.props["data-testid"] === "image-size-mode" && node.props.value === "global"));
    check("跟随全局时不显示任务尺寸输入框", !byTag(idle.tree, "input").some((node) => node.props["data-testid"] === "image-task-size"));
    const customSize = renderModule(ImageModule, makeImageJob({ settings: { count: 2, size: "1024x1536", sizeMode: "custom" } }), makeTasks());
    check("自定义尺寸时显示任务尺寸输入框", byTag(customSize.tree, "input").some((node) => node.props["data-testid"] === "image-task-size" && node.props.value === "1024x1536"));

    const gen = renderModule(ImageModule, makeImageJob(), makeTasks(["img:job"]));
    check("整批生成时两张图都被盖住", overlays(gen.tree).length >= 2, `${overlays(gen.tree).length} 个`);
    check("遮罩文案是生成", overlayText(gen.tree).includes("img:job"), overlayText(gen.tree));
    check("按钮转圈", byClass(gen.tree, "SPR_btn").some((node) => node.props["data-busy"] === "true"));

    const one = renderModule(ImageModule, makeImageJob(), makeTasks(["img:item:0"]));
    check("单张重新生成时只有那张被盖住", overlays(one.tree).length === 1, `${overlays(one.tree).length} 个`);

    const key = renderModule(ImageModule, makeImageJob(), makeTasks(["img:key"]));
    check("重新抠像时结果被盖住", overlays(key.tree).length >= 1, `${overlays(key.tree).length} 个`);

    const upload = renderModule(ImageModule, makeImageJob(), makeTasks(["img:upload"]));
    check("上传时出现忙碌徽章", byClass(upload.tree, "SPR_busyBadge").length >= 1);
    check(
      "上传时上传区的按钮转圈",
      byClass(upload.tree, "SPR_btn").some((node) => node.props["data-busy"] === "true")
    );

    // 宿主侧 running：还没轮到的那些也要盖住
    const runningJob = makeImageJob();
    runningJob.items = [
      { status: "running", source: "generated", file: "out/1.png", updatedAt: 2 },
      { status: "empty", source: "generated" }
    ];
    const running = renderModule(ImageModule, runningJob, makeTasks());
    check("宿主 running 时出现遮罩", overlays(running.tree).length >= 1, `${overlays(running.tree).length} 个`);

    // 验收：每张就绪的图都有自己的「通过」，且审核模式下拉在（固定流程的必问项）。
    const acceptance = renderModule(ImageModule, makeImageJob(), makeTasks());
    check("图片结果每张都有「通过」按钮", approveLabels(acceptance.tree).length === 2, approveLabels(acceptance.tree).join("、"));
    check("图片任务有审核模式下拉", hasReviewModeSelect(acceptance.tree), modeOptions(acceptance.tree).join("、"));
    const approvedJob = makeImageJob();
    approvedJob.items = [
      { status: "ready", source: "generated", file: "out/1.png", updatedAt: 2, approved: true },
      { status: "empty", source: "generated" }
    ];
    const approvedTree = renderModule(ImageModule, approvedJob, makeTasks()).tree;
    check("已通过的显示「已通过」", approveLabels(approvedTree).includes("已通过"), approveLabels(approvedTree).join("、"));
    check("未就绪的那张「通过」被禁用", collect(approvedTree, (node) => node.props?.className === "SPR_btn" && textOf(node) === "通过").every((node) => node.props.disabled === true));

    // ── UI 打磨回归：自适应画廊 / 选中高亮 / 快捷操作 / 原位失败 / 提示词区 ──
    const withClass = (tree, name) =>
      collect(tree, (node) => typeof node.props?.className === "string" && node.props.className.split(/\s+/).includes(name));
    const byTestId = (tree, id) => collect(tree, (node) => node.props?.["data-testid"] === id);
    const buttonByTestId = (tree, id) => byTag(tree, "button").find((node) => node.props["data-testid"] === id);
    check("结果区是自适应画廊容器", byClass(idle.tree, "SPR_grid SPR_imgGallery").length === 1);
    check("结果卡片带 SPR_imgCard 标记", withClass(idle.tree, "SPR_imgCard").length === 2, `${withClass(idle.tree, "SPR_imgCard").length} 个`);
    check(
      "结果图使用原比例缩略图（不是固定 1:1）",
      byClass(idle.tree, "SPR_imgThumb").length === 2 && byClass(idle.tree, "SPR_thumb").length === 0
    );
    check(
      "每张结果都有放大与下载快捷操作",
      withClass(idle.tree, "SPR_imgQuick").length === 2 &&
        byTestId(idle.tree, "image-quick-zoom-0").length === 1 &&
        byTestId(idle.tree, "image-quick-download-1").length === 1
    );
    const quickDownload = byTag(idle.tree, "a").find((node) => node.props["data-testid"] === "image-quick-download-1");
    check(
      "快捷下载指向原图并带 download 名称",
      quickDownload !== undefined &&
        String(quickDownload.props.href).endsWith("/out/2.png") &&
        quickDownload.props.download === "image-2.png",
      quickDownload === undefined ? "缺快捷下载" : `${quickDownload.props.href} / ${quickDownload.props.download}`
    );
    const selected = renderModule(ImageModule, makeImageJob(), makeTasks(), { selectedIndex: 0 });
    check(
      "选中的结果卡片高亮并显示已选标签",
      withClass(selected.tree, "SPR_imgCard").filter((node) => node.props["data-selected"] === "true").length === 1 &&
        byClass(selected.tree, "SPR_chip").some((node) => textOf(node) === "已选中")
    );
    const zoomed = renderModule(ImageModule, makeImageJob(), makeTasks(), { zoomIndex: 0 });
    check(
      "放大预览弹层出现且可下载原图",
      byClass(zoomed.tree, "SPR_imgZoomImg").length === 1 &&
        byTestId(zoomed.tree, "image-zoom-download").length >= 1 &&
        byTestId(zoomed.tree, "image-zoom-close").length === 1
    );
    const failedJob = makeImageJob();
    failedJob.items = [
      { status: "error", source: "generated", error: "上游超时" },
      { status: "ready", source: "generated", file: "out/2.png", updatedAt: 2 }
    ];
    const failedRender = renderModule(ImageModule, failedJob, makeTasks());
    const failBox = byClass(failedRender.tree, "SPR_imgFail");
    check(
      "失败图在原图位显示错误与重试按钮",
      failBox.length === 1 && textOf(failBox[0]).includes("上游超时") && textOf(failBox[0]).includes("重试"),
      textOf(failBox[0] ?? {})
    );
    check(
      "失败卡片标记 data-failed 且不显示遮罩",
      withClass(failedRender.tree, "SPR_imgCard").some((node) => node.props["data-failed"] === "true") &&
        overlays(failedRender.tree).length === 0
    );
    const retryCalls = [];
    const retryApi = {
      runImageJob: async (payload) => {
        retryCalls.push(payload);
        return { ok: true };
      },
      getImageJob: async () => failedJob,
      listImageJobs: async () => ({ jobs: [failedJob] })
    };
    const retryTree = renderModule(ImageModule, failedJob, makeTasks(), {}, retryApi).tree;
    check("失败卡片渲染时不自动重试（避免重复计费）", retryCalls.length === 0);
    const retryBtn = byTag(retryTree, "button").find((node) => node.props["data-testid"] === "image-retry-0");
    check("失败卡片有可点击的原位重试按钮", retryBtn !== undefined);
    check(
      "失败卡片只有一个重试入口（不再重复渲染「重新生成」）",
      (() => {
        const ids = byTag(failedRender.tree, "button").map((node) => node.props["data-testid"]);
        return ids.filter((id) => id === "image-retry-0" || id === "image-regenerate-0").length === 1 &&
          ids.includes("image-retry-0") &&
          !ids.includes("image-regenerate-0");
      })()
    );
    retryBtn?.props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    check(
      "点击失败卡片的重试只按 index 提交该张（不传 count）",
      retryCalls.length === 1 && retryCalls[0].jobId === "i1" && retryCalls[0].index === 0 && retryCalls[0].count === undefined,
      JSON.stringify(retryCalls)
    );
    const legacyJob = makeImageJob({ supportsRunImageIndex: false });
    legacyJob.items = [{ status: "error", source: "generated", error: "上游超时" }];
    const legacyCalls = [];
    const legacyApi = {
      runImageJob: async (payload) => {
        legacyCalls.push(payload);
        return { ok: true };
      },
      getImageJob: async () => legacyJob,
      listImageJobs: async () => ({ jobs: [legacyJob] })
    };
    const legacyTree = renderModule(ImageModule, legacyJob, makeTasks(), {}, legacyApi).tree;
    const legacyWarning = byTag(legacyTree, "p").find((node) => node.props["data-testid"] === "image-index-unsupported");
    check(
      "旧宿主缺少能力标记时显示重启提示",
      legacyWarning !== undefined && textOf(legacyWarning).includes("重启 DSH Desktop"),
      textOf(legacyWarning ?? {})
    );
    const legacyBtn = byTag(legacyTree, "button").find((node) => node.props["data-testid"] === "image-retry-0");
    check("旧宿主下重试按钮仍可见以便提示", legacyBtn !== undefined);
    legacyBtn?.props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    check("旧宿主点重试绝不发送 runImageJob", legacyBtn !== undefined && legacyCalls.length === 0, JSON.stringify(legacyCalls));
    const regenCalls = [];
    const readyJob = makeImageJob();
    const regenApi = {
      runImageJob: async (payload) => {
        regenCalls.push(payload);
        return { ok: true };
      },
      getImageJob: async () => readyJob,
      listImageJobs: async () => ({ jobs: [readyJob] })
    };
    const regenTree = renderModule(ImageModule, readyJob, makeTasks(), {}, regenApi).tree;
    const regenBtn = byTag(regenTree, "button").find((node) => node.props["data-testid"] === "image-regenerate-1");
    check("就绪卡片有「重新生成」按钮", regenBtn !== undefined);
    regenBtn?.props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    check(
      "重新生成只按 index 提交该张（不传 count）",
      regenCalls.length === 1 && regenCalls[0].jobId === "i1" && regenCalls[0].index === 1 && regenCalls[0].count === undefined,
      JSON.stringify(regenCalls)
    );
    const busyRegen = renderModule(ImageModule, makeImageJob(), makeTasks(["img:job"]));
    const busyRegenBtn = byTag(busyRegen.tree, "button").find((node) => node.props["data-testid"] === "image-regenerate-0");
    check("busy 时重新生成按钮禁用", busyRegenBtn !== undefined && busyRegenBtn.props.disabled === true);
    const busyRetryJob = makeImageJob();
    busyRetryJob.items = [{ status: "error", source: "generated", error: "上游超时" }];
    const busyRetry = renderModule(ImageModule, busyRetryJob, makeTasks(["img:upload"]));
    const busyRetryBtn = byTag(busyRetry.tree, "button").find((node) => node.props["data-testid"] === "image-retry-0");
    check("其他任务在跑时原位重试按钮也禁用", busyRetryBtn !== undefined && busyRetryBtn.props.disabled === true);
    const dirty = renderModule(ImageModule, makeImageJob(), makeTasks(), { promptDraft: "改过的提示词" });
    const dirtyState = byTestId(dirty.tree, "image-save-state")[0];
    check(
      "提示词区显示字数与未保存状态",
      textOf(byTestId(dirty.tree, "image-prompt-count")[0] ?? {}).includes("字") &&
        textOf(dirtyState ?? {}) === "有未保存改动",
      textOf(dirtyState ?? {})
    );
    const saving = renderModule(ImageModule, makeImageJob(), makeTasks(), { saveState: "saving" });
    check("保存中状态可见", textOf(byTestId(saving.tree, "image-save-state")[0] ?? {}) === "正在保存…");
    check("提示词区不再自动追加风格要求（没有增强按钮）", buttonByTestId(idle.tree, "image-enhance-prompt") === undefined);
    const advanced = byTestId(idle.tree, "image-advanced")[0];
    check(
      "高级参数折叠在 details 里且保留尺寸控件",
      advanced?.type === "details" &&
        byTag(advanced, "textarea").some((node) => node.props.placeholder === "统一附加提示词（可留空）") &&
        byTag(advanced, "select").some((node) => node.props["data-testid"] === "image-size-mode")
    );
    const generateBtn = buttonByTestId(idle.tree, "image-generate");
    check(
      "主生成按钮常显且文案保持「生成 N 张」",
      generateBtn !== undefined &&
        textOf(generateBtn) === "生成 2 张" &&
        generateBtn.props["data-primary"] === "true" &&
        generateBtn.props.disabled === false
    );
    check("计费提示与主生成按钮同区常显", textOf(idle.tree).includes("按当前生图后端的账号价格计费，实际以平台账单为准"));
  }
}

if (typeof SequenceModule === "function") {
  section("模块③ 序列帧生成");
  {
    const idle = renderModule(SequenceModule, makeSequenceJob(), makeTasks());
    check(
      "Hook 槽位与 SequenceModule 对齐",
      idle.hooks === EXPECTED_HOOKS.SequenceModule,
      `调用 ${idle.hooks} 个 Hook，期望 ${EXPECTED_HOOKS.SequenceModule}`
    );
    check("空闲时一个遮罩都没有", overlays(idle.tree).length === 0, `${overlays(idle.tree).length} 个`);
    check(
      "序列帧模块有抠像底色选择器",
      byTag(idle.tree, "input").some((node) => node.props.type === "color"),
      ""
    );

    const video = renderModule(SequenceModule, makeSequenceJob(), makeTasks(["seq:video"]));
    check("生成视频时遮罩盖住 video", overlays(video.tree).length >= 1, `${overlays(video.tree).length} 个`);
    check("遮罩文案是视频", overlayText(video.tree).includes("seq:video"), overlayText(video.tree));

    const frames = renderModule(SequenceModule, makeSequenceJob(), makeTasks(["seq:frames"]));
    check("抽帧时遮罩盖住预览", overlays(frames.tree).length >= 1, `${overlays(frames.tree).length} 个`);

    const key = renderModule(SequenceModule, makeSequenceJob(), makeTasks(["seq:key"]));
    check("重新抠像时遮罩盖住序列帧", overlays(key.tree).length >= 1, `${overlays(key.tree).length} 个`);

    const compose = renderModule(SequenceModule, makeSequenceJob(), makeTasks(["seq:compose"]));
    check("合成条图时遮罩盖住条图", overlays(compose.tree).length >= 1, `${overlays(compose.tree).length} 个`);

    const runningJob = makeSequenceJob();
    runningJob.video = { status: "running", remoteStatus: "Processing" };
    const running = renderModule(SequenceModule, runningJob, makeTasks());
    check("宿主视频 running 时出现遮罩", overlays(running.tree).length >= 1, `${overlays(running.tree).length} 个`);

    // 验收：视频 / 序列帧 / 条图三步各自可「通过」，审核模式下拉在。
    const acceptance = renderModule(SequenceModule, makeSequenceJob(), makeTasks());
    check("序列帧三步都有「通过」按钮", approveLabels(acceptance.tree).length === 3, approveLabels(acceptance.tree).join("、"));
    const seqZoom = collect(
      acceptance.tree,
      (node) => node.props?.["data-zoomable"] === "true" && typeof node.props.onDoubleClick === "function"
    );
    check("序列帧的逐帧缩略图可双击放大", seqZoom.length === 3, `${seqZoom.length} 个`);
    check("序列帧任务有审核模式下拉", hasReviewModeSelect(acceptance.tree), modeOptions(acceptance.tree).join("、"));
    const halfApproved = makeSequenceJob();
    halfApproved.frames = { ...halfApproved.frames, approved: true };
    check(
      "已通过的步骤显示「已通过」",
      collect(renderModule(SequenceModule, halfApproved, makeTasks()).tree, (node) => node.props?.className === "SPR_btn").map(textOf).includes("已通过")
    );
  }
}

// ── 深链接：会话里点一下链接就切到插件页面 ──────────────────────────────
//
// 这一段测的是**真实链路**：装好的捕获阶段监听器 → 解析 href → 切面板 → 广播意图。
// 模型在回复里贴的那条链接能不能用，全靠它。
section("深链接");
{
  const test = bundle.__test ?? {};
  check("测试把手导出深链接工具", typeof test.parseIntents === "function" && typeof test.subscribeIntent === "function", Object.keys(test).join("、"));
  check("拦截器已装在 document 上", CLICK_LISTENERS.length >= 1, `${CLICK_LISTENERS.length} 个监听器`);

  const click = CLICK_LISTENERS[0];
  const link = `http://127.0.0.1:43120/?dsh-gmm=1&module=sprite&project=p1&stage=videos`;

  const received = [];
  const unsubscribe = test.subscribeIntent((intent) => received.push(intent));

  const makeEvent = (href, overrides = {}) => {
    const anchor = { getAttribute: (name) => (name === "href" ? href : null) };
    return {
      button: 0,
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      target: { closest: (selector) => (selector === "a[href]" ? anchor : null) },
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.stopped = true;
      },
      ...overrides
    };
  };

  const panelsBefore = SELECTED_PANELS.length;
  const event = makeEvent(link);
  click(event);
  check("点击深链接被拦下（不跳转、不新开标签）", event.defaultPrevented === true && event.stopped === true, JSON.stringify({ prevented: event.defaultPrevented, stopped: event.stopped }));
  check("切到了工作台面板", SELECTED_PANELS.length === panelsBefore + 1 && SELECTED_PANELS.at(-1) === bundle.GAME_STUDIO_PANEL_ID, SELECTED_PANELS.at(-1));
  check("意图被广播出去", received.length === 1, JSON.stringify(received));
  check(
    "意图内容与链接一致",
    JSON.stringify(received[0]) === JSON.stringify({ module: "sprite", projectId: "p1", stage: "videos" }),
    JSON.stringify(received[0])
  );

  // 别的链接一律放行——拦错链接比不拦更糟。
  const plain = makeEvent("https://example.com/");
  click(plain);
  check("没有 dsh-gmm 参数的链接放行", plain.defaultPrevented === false, String(plain.defaultPrevented));
  const foreign = makeEvent("https://example.com/?utm=1");
  click(foreign);
  check("站外普通链接放行", foreign.defaultPrevented === false, String(foreign.defaultPrevented));
  // 我们的匹配只看参数、不看 origin：宿主拼链接时未必知道浏览器真实 origin
  // （可能被反代改写），所以换成别的 host 也必须照样切面板。
  const receivedBefore = received.length;
  click(makeEvent("http://192.168.1.9:43120/?dsh-gmm=1&module=image&job=i7"));
  check(
    "origin 不同但带我们的参数，仍按路径切面板",
    received.length === receivedBefore + 1 && received.at(-1).jobId === "i7",
    JSON.stringify(received.at(-1))
  );

  // 用户按 Ctrl / 中键想新开标签页时，不能抢走这次点击。
  const ctrl = makeEvent(link, { ctrlKey: true });
  click(ctrl);
  check("Ctrl+点击交给浏览器新开标签", ctrl.defaultPrevented === false, String(ctrl.defaultPrevented));
  const middle = makeEvent(link, { button: 1 });
  click(middle);
  check("中键点击交给浏览器", middle.defaultPrevented === false, String(middle.defaultPrevented));

  unsubscribe();
  const afterUnsubscribe = received.length;
  click(makeEvent(link));
  check("退订后不再收到意图", received.length === afterUnsubscribe, `${received.length}`);

  // 直接以 /?dsh-gmm=… 打开（中键新开标签的兜底路径）：应用启动时读一次并清掉参数。
  const bootstrapPanels = SELECTED_PANELS.length;
  windowStub.location.search = "?dsh-gmm=1&module=sequence&job=s9";
  windowStub.location.href = `http://127.0.0.1:43120/?dsh-gmm=1&module=sequence&job=s9`;
  const bootstrapReceived = [];
  const unsubscribeBootstrap = test.subscribeIntent((intent) => bootstrapReceived.push(intent));
  // apply 时会执行 consumeUrlIntent（effect 在桩里是立即执行）。
  bundle.apply(fakeCtx);
  check("以深链接打开时会切面板", SELECTED_PANELS.length === bootstrapPanels + 1, `${SELECTED_PANELS.length}`);
  check("地址栏里的参数被清掉", windowStub.location.search === "", windowStub.location.search);
  unsubscribeBootstrap();
  CLICK_LISTENERS.splice(0, CLICK_LISTENERS.length);
}

// ── 功能管理：隐藏的模块在界面上也必须真的消失 ────────────────────────────
//
// 「隐藏」是双向的（工具面由 verify-tools.mjs 钉），这里只管界面这一半：
// 页签、侧栏菜单、以及全隐藏时的空态。设置页的勾选要能写回宿主。
section("功能管理（隐藏模块）");
{
  const test = bundle.__test ?? {};
  const { visibleModulesOf, normalizeHiddenKeys, StudioGlyph, ConfigSection } = test;
  check(
    "测试把手导出可见性工具",
    typeof visibleModulesOf === "function" && typeof normalizeHiddenKeys === "function" && typeof StudioGlyph === "function",
    Object.keys(test).join("、")
  );

  // 收敛口径：只留已知模块，顺序固定 —— 与宿主 normalizeHiddenModules 同口径。
  check(`空数组 = 全部 ${MODULE_COUNT} 个模块可见`, visibleModulesOf([]).length === MODULE_COUNT, `${visibleModulesOf([]).length}`);
  check(
    "隐藏 rig / iso 后剩下的都还在（顺序固定）",
    JSON.stringify(visibleModulesOf(["rig", "iso"]).map((entry) => entry.key)) ===
      JSON.stringify(MODULE_KEYS.filter((key) => key !== "rig" && key !== "iso")),
    JSON.stringify(visibleModulesOf(["rig", "iso"]).map((entry) => entry.key))
  );
  check(
    "不认识的 key 被丢掉、顺序固定",
    JSON.stringify(normalizeHiddenKeys(["nope", "iso", "sprite"])) === JSON.stringify(["sprite", "iso"]),
    JSON.stringify(normalizeHiddenKeys(["nope", "iso", "sprite"]))
  );

  const tabs = (tree) => byClass(tree, "SPR_module").map((node) => node.props?.["data-module"]);
  const all = renderStage(makeProject(), "images", makeTasks());
  check(`默认 ${MODULE_COUNT} 个页签都在`, tabs(all.tree).length === MODULE_COUNT, tabs(all.tree).join("、"));
  check("默认没有「已隐藏」提示", byClass(all.tree, "SPR_modulesHiddenNote").length === 0);

  const some = renderStage(makeProject(), "images", makeTasks(), ["rig", "iso"]);
  check("隐藏后对应页签不再渲染", !tabs(some.tree).includes("rig") && !tabs(some.tree).includes("iso"), tabs(some.tree).join("、"));
  const visibleKeys = MODULE_KEYS.filter((key) => key !== "rig" && key !== "iso");
  check(`其余页签保留（${visibleKeys.length} 个）`, tabs(some.tree).join("、") === visibleKeys.join("、"), tabs(some.tree).join("、"));
  check("出现「已隐藏 N 个功能」提示", byClass(some.tree, "SPR_modulesHiddenNote").length === 1);

  // 当前选中的模块被隐藏时，界面必须落到第一个可见模块，而不是渲染一个被隐藏的模块。
  const fallback = renderStage(makeProject(), "images", makeTasks(), ["sprite"]);
  check(
    "选中的模块被隐藏时落到第一个可见模块",
    tabs(fallback.tree).join("、") === MODULE_KEYS.filter((key) => key !== "sprite").join("、"),
    tabs(fallback.tree).join("、")
  );
  check("被隐藏模块的界面不再渲染", byClass(fallback.tree, "SPR_moduleTitle").map(textOf).includes("图片生成"));

  const none = renderStage(makeProject(), "images", makeTasks(), MODULE_KEYS);
  check("全隐藏时一个页签都没有", tabs(none.tree).length === 0, tabs(none.tree).join("、"));
  check(
    "全隐藏时给出去哪打开的提示",
    textOf(none.tree).includes("所有功能都已被隐藏") && textOf(none.tree).includes("功能管理"),
    textOf(none.tree).slice(0, 120)
  );

  // ── 顶部模块栏的图标 / 单行标题 / 悬停与无障碍提示 ─────────────────────
  {
    const navs = collect(all.tree, (node) => node.props?.className === "SPR_modules SPR_modulesNav");
    check("顶部模块栏带独立作用域类", navs.length === 1, `${navs.length} 个`);
    const buttons = byClass(all.tree, "SPR_module");
    const svgsOf = (button) => collect(button, (node) => node.type === "svg");
    const iconLists = buttons.map(svgsOf);
    check(
      "每个模块页签都有一个线性图标",
      buttons.length === MODULE_COUNT && iconLists.every((list) => list.length === 1),
      iconLists.map((list) => list.length).join("、")
    );
    const signature = (svg) =>
      JSON.stringify(
        collect(svg, (node) => typeof node.type === "string" && node.type !== "svg").map((node) => [
          node.type,
          node.props?.d ?? "",
          node.props?.cx ?? "",
          node.props?.cy ?? "",
          node.props?.r ?? ""
        ])
      );
    check(
      "八种模块图标各不相同（不是同一个占位图）",
      new Set(iconLists.map((list) => signature(list[0]))).size === MODULE_COUNT,
      `${new Set(iconLists.map((list) => signature(list[0]))).size} 种`
    );
    check(
      "图标使用 currentColor 描边线性风格且对读屏隐藏",
      iconLists.every(([svg]) =>
        svg !== undefined &&
        svg.props?.fill === "none" &&
        svg.props?.stroke === "currentColor" &&
        svg.props?.["aria-hidden"] === "true"
      )
    );
    const titleOf = (button) => textOf(collect(button, (node) => node.props?.className === "SPR_moduleTitle")[0]);
    const expectedTitles = visibleModulesOf([]).map((entry) => entry.title);
    check(
      "页签标题仍是完整的单行标题文本",
      buttons.map(titleOf).join("、") === expectedTitles.join("、"),
      buttons.map(titleOf).join("、")
    );
    const hints = buttons.map((button) => {
      const hint = collect(button, (node) => node.props?.className === "SPR_moduleHint")[0];
      return {
        button,
        hintText: textOf(hint),
        describedBy: button.props?.["aria-describedby"],
        hintId: hint?.props?.id,
        title: button.props?.title
      };
    });
    check(
      "说明移到悬停提示（title）",
      hints.every((entry) => typeof entry.title === "string" && entry.title.length > 0 && entry.title === entry.hintText),
      hints.map((entry) => entry.title).join(" | ").slice(0, 120)
    );
    check(
      "说明通过 aria-describedby 关联到读屏可见的隐藏文本",
      hints.every((entry) => typeof entry.describedBy === "string" && entry.describedBy === entry.hintId),
      hints.map((entry) => entry.describedBy).join("、")
    );
    const rigButton = buttons.find((button) => button.props?.["data-module"] === "rig");
    check(
      "实验性角标仍留在 rig 页签里",
      rigButton !== undefined && collect(rigButton, (node) => node.props?.className === "SPR_expTag").length === 1
    );
    const activeButtons = buttons.filter((button) => button.props?.["data-active"] === "true");
    check(
      "当前页签标有 aria-current",
      activeButtons.length === 1 && activeButtons[0].props?.["aria-current"] === "true"
    );
    const hiddenHints = buttons.filter((button) => collect(button, (node) => node.props?.className === "SPR_moduleHint").length === 1);
    check("每个页签仍保留说明原文（供悬停 / 读屏 / 搜索）", hiddenHints.length === MODULE_COUNT);
  }

  // ── 侧栏入口的菜单按钮 ──────────────────────────────────────────────────
  //
  // StudioGlyph 渲染在宿主 `<button class=…panelRow>` **内部**，所以它只能自己
  // 挂一个 `span[role=button]` 的触发器，并把这一下点击 stopPropagation 掉。
  // Hook 顺序：0 useHiddenModules / 1 open / 2 anchor / 3 rootRef / 4 menuRef。
  function renderRail(hidden, open = true) {
    HOOK.slots = [hidden, open, { left: 300, top: 120, bottom: 140 }];
    HOOK.cursor = 0;
    hookOverflow = false;
    return StudioGlyph({ size: 18, api: undefined, studioCtx: fakeCtx });
  }

  const closed = renderRail([], false);
  const trigger = byClass(closed, "SPR_railMenuBtn");
  check("入口上有菜单按钮", trigger.length === 1, `${trigger.length} 个`);
  check("菜单按钮带 aria 契约", trigger[0]?.props?.role === "button" && trigger[0]?.props?.["aria-haspopup"] === "menu", JSON.stringify({ role: trigger[0]?.props?.role, haspopup: trigger[0]?.props?.["aria-haspopup"] }));
  check("菜单默认不展开", byClass(closed, "SPR_railMenu").length === 0);
  check("图标本体还在", collect(closed, (node) => node.type === "svg").length >= 1);

  // 点一下菜单按钮：必须 preventDefault + 拦住冒泡，否则会顺带把面板切了。
  let toggled = false;
  const triggerEvent = {
    currentTarget: { getBoundingClientRect: () => ({ left: 10, top: 100, right: 46, bottom: 136 }) },
    preventDefault: () => {
      toggled = true;
    },
    stopPropagation: () => {
      toggled = true;
    }
  };
  trigger[0].props.onClick(triggerEvent);
  check("点菜单按钮时拦住冒泡（不会顺手切面板）", toggled === true);

  const opened = renderRail(["rig"], true);
  const menu = byClass(opened, "SPR_railMenu");
  check("展开后出现菜单", menu.length === 1, `${menu.length} 个`);
  const items = byClass(opened, "SPR_railMenuItem");
  check(`菜单列出全部可见模块（${MODULE_COUNT - 1} 个）`, items.length === MODULE_COUNT - 1, `${items.length} 个`);
  check(
    "被隐藏的模块不在菜单里",
    !items.some((node) => node.props?.["data-module"] === "rig"),
    items.map((node) => node.props?.["data-module"]).join("、")
  );
  check("菜单里能直接点进某个功能", typeof items[0]?.props?.onClick === "function");
  check("菜单容器吞掉点击，不会冒泡到宿主按钮", typeof menu[0]?.props?.onClick === "function" && typeof menu[0]?.props?.onMouseDown === "function");
  check("菜单底部说明隐藏了几个", textOf(opened).includes("已隐藏 1 个功能"), textOf(opened).slice(0, 80));

  // 点某一项 → 广播意图 + 切到工作台面板（与深链接同一条路径）。
  const received = [];
  const unsubscribe = test.subscribeIntent((intent) => received.push(intent));
  const panelsBefore = SELECTED_PANELS.length;
  items.find((node) => node.props?.["data-module"] === "sequence").props.onClick({
    preventDefault() {},
    stopPropagation() {}
  });
  check("点菜单项会切到工作台面板", SELECTED_PANELS.length === panelsBefore + 1 && SELECTED_PANELS.at(-1) === bundle.GAME_STUDIO_PANEL_ID, SELECTED_PANELS.at(-1));
  check("点菜单项广播对应模块的意图", JSON.stringify(received.at(-1)) === JSON.stringify({ module: "sequence" }), JSON.stringify(received.at(-1)));
  unsubscribe();

  const railAllHidden = renderRail(MODULE_KEYS, true);
  check("全隐藏时菜单给出提示而不是空菜单", byClass(railAllHidden, "SPR_railMenuEmpty").length === 1 && byClass(railAllHidden, "SPR_railMenuItem").length === 0);

  // ── 设置页的「功能管理」分组 ────────────────────────────────────────────
  check("设置页组件已注册", typeof ConfigSection === "function", typeof ConfigSection);
  if (typeof ConfigSection === "function") {
    const featureConfig = {
      hiddenModules: ["rig"],
      imageProvider: "ark",
      customProtocol: "openai",
      customBaseUrl: "https://api.openai.com/v1",
      customModel: "gpt-image-1",
      customSize: "1024x1024",
      customWorkflow: "",
      customApiKeySet: false,
      customApiKeyHint: "",
      customProtocols: [],
      imageProviderSummary: "火山方舟 · doubao-seedream-5-0-flash-260915",
      imageProviderBlocker: "尚未配置火山方舟 API Key（设置 → 游戏素材大师 → 生图后端 → 火山方舟）",
      customImageBlocker: null,
      arkApiKeySet: false,
      minimaxApiKeySet: false,
      arkModel: "doubao-seedream-5-0-flash-260915",
      arkRedrawModel: "",
      arkSize: "2K",
      arkBaseUrl: "https://ark.example/api/v3",
      arkModels: [],
      minimaxModel: "MiniMax-H3",
      minimaxDuration: 5,
      minimaxResolution: "2K",
      minimaxBaseUrl: "https://api.minimaxi.com",
      minimaxModels: [],
      minimaxHosts: [],
      cellWidth: 256,
      cellHeight: 256,
      frameCount: 8,
      concurrency: 3,
      keyLow: 14,
      keyHigh: 80,
      despill: 0.65,
      edgeShrink: 0,
      bgTolerance: 90,
      workingLongEdge: 768,
      pixelSize: 0,
      fillRatio: 0.94,
      bottomMargin: 2,
      dataRoot: "/tmp/dsh-gmm"
    };

    const saved = [];
    const configApi = {
      getConfig: () => Promise.resolve(featureConfig),
      saveConfig: (payload) => {
        saved.push(payload);
        return Promise.resolve({ ...featureConfig, ...payload });
      },
      testArk: () => Promise.resolve({}),
      testMinimax: () => Promise.resolve({})
    };

    // Hook 顺序（位置桩）：0 useLocaleTick / 1 config / 2 arkKey / 3 customKey /
    // 4 toapisKey / 5 minimaxKey / 6 notice / 7 testing / 8 workflowDraft /
    // 9 comfyWorkflowDraft / 10 comfyProbe / 11 comfyCookie / 12 musicKey /
    // 13 scorePaths / 14 sfxKey / 15 settingsTab。
    HOOK.slots = [0, featureConfig, "", "", "", null, null, "", undefined, undefined, undefined, undefined, undefined, undefined, undefined, "image"];
    HOOK.cursor = 0;
    hookOverflow = false;
    const settings = ConfigSection({ api: configApi });

    const rows = collect(settings, (node) => typeof node.props?.["data-feature"] === "string");
    check(`设置页有 ${MODULE_COUNT} 个功能开关`, rows.length === MODULE_COUNT, `${rows.length} 个`);
    const rigRow = rows.find((node) => node.props["data-feature"] === "rig");
    check("被隐藏的那一行标成已隐藏", rigRow?.props?.["data-hidden"] === "true");
    const checkboxes = collect(settings, (node) => typeof node.props?.["data-testid"] === "string" && node.props["data-testid"].startsWith("cfg-feature-"));
    check(`每个开关都有可点的勾选框（${MODULE_COUNT} 个）`, checkboxes.length === MODULE_COUNT, `${checkboxes.length} 个`);
    check(
      "勾选框与隐藏状态一致（rig 未勾）",
      checkboxes.find((node) => node.props["data-testid"] === "cfg-feature-rig")?.props?.checked === false &&
        checkboxes.find((node) => node.props["data-testid"] === "cfg-feature-sprite")?.props?.checked === true
    );

    // 重新勾上 rig → 写回宿主的 hiddenModules 应当只剩空数组。
    checkboxes.find((node) => node.props["data-testid"] === "cfg-feature-rig").props.onChange({ target: { checked: true } });
    check("勾选后写回宿主", JSON.stringify(saved.at(-1)) === JSON.stringify({ hiddenModules: [] }), JSON.stringify(saved.at(-1)));

    // 隐藏 sprite → hiddenModules 按固定顺序排列。
    checkboxes.find((node) => node.props["data-testid"] === "cfg-feature-sprite").props.onChange({ target: { checked: false } });
    check("取消勾选后写回宿主", JSON.stringify(saved.at(-1)) === JSON.stringify({ hiddenModules: ["sprite", "rig"] }), JSON.stringify(saved.at(-1)));
    check("设置页说明隐藏后 AI 也调不到", textOf(settings).includes("对话里的 AI 也无法调用它"));

    /**
     * 生图后端：ark / custom 两组配置同屏，只由「当前使用」那一个下拉决定用哪一组。
     *
     * 这两组**必须同时渲染**：用户经常要先配好自定义服务、点一次「测试连接」，
     * 确认能出图之后再把它切成当前后端。只渲染「当前那一组」的话，
     * 没配火山方舟 Key 的用户连自己的本地服务都配不上。
     */
    const providerSelect = collect(settings, (node) => node.props?.["data-testid"] === "cfg-image-provider")[0];
    check("设置页有「生图后端」选择器", providerSelect !== undefined);
    check("后端选择器包含 ark / custom / toapis", JSON.stringify(collect(providerSelect, (node) => node.type === "option").map(node=>node.props.value).sort()) === JSON.stringify(["ark","custom","toapis"]));
    check("ToAPIs 独立设置组存在", collect(settings,node=>node.props?.["data-testid"] === "cfg-toapis").length === 1);
    check("ToAPIs API Key 使用密码框", collect(collect(settings,node=>node.props?.["data-testid"] === "cfg-toapis")[0],node=>node.props?.type === "password").length === 1);
    check("缺 Key 时给出「还不能开跑」的提示，而不是静默", textOf(settings).includes("还不能开跑"));
    check("火山方舟那一组标注了当前使用", textOf(settings).includes("当前使用"));

    // 幕布：纯色（默认）/ 透明（Seedream 5.5 原生 Alpha）。选了就要写回宿主。
    const backdropSelect = collect(settings, (node) => node.props?.["data-testid"] === "cfg-key-backdrop")[0];
    check("设置页有「幕布」选择器", backdropSelect !== undefined);
    check(
      "幕布选项含纯色与透明",
      JSON.stringify(collect(backdropSelect, (node) => node.type === "option").map((node) => node.props.value)) === JSON.stringify(["color", "transparent"])
    );
    backdropSelect.props.onChange({ target: { value: "transparent" } });
    check("选透明幕布后写回宿主", JSON.stringify(saved.at(-1)) === JSON.stringify({ keyBackdrop: "transparent" }), JSON.stringify(saved.at(-1)));

    // 默认协议是 openai：协议下拉、地址、模型名、尺寸、测试按钮都要在。
    check("自定义那一组有协议下拉（三种协议由宿主给）", collect(settings, (node) => node.props?.["data-testid"] === "cfg-custom-protocol").length === 1);
    check("自定义那一组有 Base URL 与模型名输入框", collect(settings, (node) => node.props?.["data-testid"] === "cfg-custom-base-url").length === 1 && collect(settings, (node) => node.props?.["data-testid"] === "cfg-custom-model").length === 1);
    check("自定义那一组有输出尺寸输入框", collect(settings, (node) => node.props?.["data-testid"] === "cfg-custom-size").length === 1);
    check("OpenAI 协议不显示 ComfyUI 的工作流文本框（调了也没用的控件不该出现）", collect(settings, (node) => node.props?.["data-testid"] === "cfg-custom-workflow").length === 0);
    check("自定义那一组也有自己的「测试连接」", textOf(settings).includes("测试连接（会真实生成 1 张测试图"));

    // ── 分类页签：六个入口、六个面板常驻挂载 ──────────────────────────────
    const tabButtons = collect(settings, (node) => typeof node.props?.["data-testid"] === "string" && node.props["data-testid"].startsWith("cfg-tab-"));
    const panels = collect(settings, (node) => typeof node.props?.["data-testid"] === "string" && node.props["data-testid"].startsWith("cfg-panel-"));
    check("设置页有 6 个分类页签", tabButtons.length === 6, `${tabButtons.length} 个`);
    check("默认停在「生图」页签", tabButtons.find((node) => node.props["data-testid"] === "cfg-tab-image")?.props?.["data-active"] === "true");
    check("六个页签面板都常驻挂载（只是 hidden）", panels.length === 6, `${panels.length} 个`);
    check("非当前面板被 hidden", panels.find((node) => node.props["data-testid"] === "cfg-panel-music")?.props?.hidden === true);
    check("当前面板没有 hidden", panels.find((node) => node.props["data-testid"] === "cfg-panel-image")?.props?.hidden === false);
    // 当前生图后端（ark）展开，另外两张折叠；内容仍在树里，方便先配置再切换。
    const arkGroup = collect(settings, (node) => node.props?.["data-testid"] === "cfg-ark-group")[0];
    const customGroup = collect(settings, (node) => node.props?.["data-testid"] === "cfg-custom-group")[0];
    check("当前后端卡默认展开", arkGroup?.props?.["data-open"] === "true");
    check("非当前后端卡默认折叠", customGroup?.props?.["data-open"] === "false");
    check("折叠的后端仍渲染，可先配置再切换", collect(customGroup, (node) => node.props?.["data-testid"] === "cfg-custom-protocol").length === 1);
    check("ToAPIs 视频单独成组", collect(settings, (node) => node.props?.["data-testid"] === "cfg-toapis-video").length === 1);
    const miscPanel = panels.find((node) => node.props["data-testid"] === "cfg-panel-misc");
    check("ffmpeg 状态归到「功能与数据」", textOf(miscPanel).includes("ffmpeg"));
    check("数据路径也在「功能与数据」里", textOf(miscPanel).includes("所有项目"));

    // 切到 ComfyUI：工作流文本框与保存按钮出现（UTF-8 JSON 不能每敲一个字就提交一次）。
    const comfyConfig = {
      ...featureConfig,
      imageProvider: "custom",
      customProtocol: "comfyui",
      customBaseUrl: "http://127.0.0.1:8188",
      customModel: "sdxl.safetensors",
      customSize: "1024x1024",
      customWorkflow: '{"1":{}}',
      customProtocols: [
        { id: "openai", label: "OpenAI API", baseUrl: "https://api.openai.com/v1", hint: "hint" },
        { id: "comfyui", label: "ComfyUI API", baseUrl: "http://127.0.0.1:8188", hint: "hint" },
        { id: "sdwebui", label: "Stable Diffusion WebUI API", baseUrl: "http://127.0.0.1:7860", hint: "hint" }
      ],
      imageProviderSummary: "自定义 · ComfyUI API · http://127.0.0.1:8188",
      imageProviderBlocker: null,
      customImageBlocker: null
    };
    const saved2 = [];
    const api2 = {
      getConfig: () => Promise.resolve(comfyConfig),
      saveConfig: (payload) => {
        saved2.push(payload);
        return Promise.resolve({ ...comfyConfig, ...payload });
      },
      testArk: () => Promise.resolve({}),
      testCustomImage: () => Promise.resolve({ provider: "自定义 · ComfyUI API", bytes: 1 }),
      testMinimax: () => Promise.resolve({})
    };
    HOOK.slots = [0, comfyConfig, "", "", "", null, null, null, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "image"];
    HOOK.cursor = 0;
    hookOverflow = false;
    const comfySettings = ConfigSection({ api: api2 });
    const workflowBox = collect(comfySettings, (node) => node.props?.["data-testid"] === "cfg-custom-workflow")[0];
    check("切到 ComfyUI 后出现工作流文本框", workflowBox !== undefined);
    check("工作流文本框里是已经存过的那份", workflowBox?.props?.value === '{"1":{}}', String(workflowBox?.props?.value).slice(0, 40));
    check("后端切换器选中自定义", collect(comfySettings, (node) => node.props?.["data-testid"] === "cfg-image-provider")[0]?.props?.value === "custom");
    check("切到自定义后该卡展开", collect(comfySettings, (node) => node.props?.["data-testid"] === "cfg-custom-group")[0]?.props?.["data-open"] === "true");
    check("非当前 Ark 卡折叠", collect(comfySettings, (node) => node.props?.["data-testid"] === "cfg-ark-group")[0]?.props?.["data-open"] === "false");
    check("后端就绪时给出「后端已就绪」而不是阻塞提示", textOf(comfySettings).includes("后端已就绪") && !textOf(comfySettings).includes("还不能开跑"));
    // NumField 是函数组件，`textOf` 展不开它，只能按 props.label 找。
    check(
      "ComfyUI 下显示采样步数 / CFG 等高级参数",
      collect(comfySettings, (node) => node.props?.label === "采样步数").length === 1 &&
        collect(comfySettings, (node) => node.props?.label === "CFG / 引导强度").length === 1
    );
    check("超时对所有协议都显示（不受协议条件块影响）", collect(comfySettings, (node) => node.props?.label === "请求超时（毫秒，本地模型建议给足）").length === 1);
    check("协议说明里写出真实端点", textOf(comfySettings).includes("请求端点"));
    // 每敲一个字都不发请求：草稿只在变化后由「保存工作流」提交。
    workflowBox.props.onChange({ target: { value: '{"1":{"a":1}}' } });
    check("改工作流不立刻写配置（大 JSON 每字符一次往返会卡）", saved2.length === 0, JSON.stringify(saved2));

    // 宿主算好的「没找到提示词注入点」提醒要显示在工作流输入框下面。
    const warnedConfig = {
      ...comfyConfig,
      customWorkflowWarning: "没找到提示词注入点：工作流里既没有 {{prompt}} 占位符，也没探测到提示词输入"
    };
    HOOK.slots = [0, warnedConfig, "", "", "", null, null, null, undefined, undefined, undefined, undefined, undefined, undefined, undefined, "image"];
    HOOK.cursor = 0;
    hookOverflow = false;
    const warnedSettings = ConfigSection({
      api: { ...api2, getConfig: () => Promise.resolve(warnedConfig) }
    });
    const warningNode = collect(warnedSettings, (node) => node.props?.["data-testid"] === "cfg-custom-workflow-warning")[0];
    check(
      "生图工作流缺提示词注入点时设置页显示提醒（含 {{prompt}}）",
      warningNode !== undefined && textOf(warningNode).includes("{{prompt}}"),
      String(warningNode === undefined ? "" : textOf(warningNode)).slice(0, 60)
    );
  }

  // 收尾：把共享状态复位，免得影响后续断言。
  test.publishHiddenModules([]);
}

section("骨骼语义保存：真实组件事件的业务失败反馈");
{
  const { RigSemanticsPanel } = bundle.__test ?? {};
  check("产物暴露骨骼语义面板测试入口", typeof RigSemanticsPanel === "function");
  if (typeof RigSemanticsPanel === "function") {
    const notices = [], calls = [], pending = [];
    let response = { ok: false, touched: 0, errors: [{ message: "父级链成环：torso → head → torso" }], warnings: [] };
    const run = (fn, text, key) => {
      const operation = Promise.resolve().then(fn).then((value) => {
        notices.push({ kind: "ok", text, key }); return value;
      }, (error) => { notices.push({ kind: "error", text: error.message, key }); });
      pending.push(operation);
      return operation;
    };
    HOOK.slots = []; HOOK.cursor = 0;
    const tree = RigSemanticsPanel({
      job: { id: "rfixture", parts: [
        { name: "torso", status: "ready", role: "torso", parent: null },
        { name: "head", status: "ready", role: "head", parent: "torso" }
      ] },
      api: { setRigSemantics: (payload) => { calls.push(payload); return Promise.resolve(response); } },
      run, activeKey: "rig:layout"
    });
    const parent = collect(tree, (node) => node.props?.["data-testid"] === "rig-sem-parent-torso")[0];
    check("语义面板父级下拉有可执行事件", typeof parent?.props?.onChange === "function");
    if (parent?.props?.onChange) {
      parent.props.onChange({ target: { value: "head" } });
      await pending.at(-1);
      check("成环业务结果显示具体错误", notices.at(-1)?.kind === "error" && notices.at(-1).text.includes("父级链成环"));
      check("成环没有显示已更新成功", notices.every((n) => n.kind !== "ok"));
      response = { ok: true, touched: 1, errors: [], warnings: [] };
      parent.props.onChange({ target: { value: "" } });
      await pending.at(-1);
      check("选 root 发送明确的 null 父级", calls.at(-1).parts[0].parent === null);
      check("合法语义变更仍显示成功", notices.at(-1)?.kind === "ok" && notices.at(-1).text.includes("已更新"));
      response = { ok: false, touched: 0, errors: [], warnings: [] };
      parent.props.onChange({ target: { value: "head" } });
      await pending.at(-1);
      check("无详细错误时仍显示语义校验失败", notices.at(-1)?.kind === "error" && notices.at(-1).text.includes("语义校验失败"));
    }
  }
}

section("草稿合并：轮询不许覆盖用户正在输入的内容");
{
  // 真机反馈：「这个提示词是无法替换的呀，我替换的时候它一秒钟又换回来。」
  // 根因：有任务在跑时界面每 2.5~5 秒拉一次项目 / 任务，load() 无条件拿宿主的值
  // 整份覆盖草稿 —— 用户正在长文本框里替换提示词，刚打进去的内容就被打回原形。
  // 现在只有「草稿 === 上一次宿主值」（没改过）的字段才跟着宿主走。
  const { mergeDrafts } = bundle.__test ?? {};
  check("产物暴露草稿合并测试入口", typeof mergeDrafts === "function");
  if (typeof mergeDrafts === "function") {
    const SERVER = "[Static shot] 固定机位…";
    // 没改过：跟着宿主更新（切语言 / 重置默认都靠这条）。
    check("没改过的提示词跟着宿主更新", mergeDrafts(SERVER, SERVER, "新模板", false) === "新模板");
    check("草稿还没初始化时用宿主的值", mergeDrafts(undefined, "", SERVER, false) === SERVER);
    // 改过：轮询（宿主值没变）不能把它打回去。
    const TYPED = "我自己的提示词：镜头不动，走三步就行。";
    let draft = mergeDrafts(SERVER, SERVER, SERVER, false);
    draft = TYPED; // 用户输入（受控 textarea 的 local state）
    for (let i = 0; i < 5; i++) draft = mergeDrafts(draft, SERVER, SERVER, false);
    check("连续 5 次轮询后仍是用户输入的内容", draft === TYPED, draft);
    // 换项目 / 明确重置：整份换成宿主的。
    check("force 时即使改过也换成宿主的值", mergeDrafts(TYPED, SERVER, "默认模板", true) === "默认模板");

    // 对象草稿（八方向提示词 / 参数）：逐字段判断，别互相牵连。
    const before = { front: "A", back: "B" };
    const merged = mergeDrafts({ front: "用户改过的 A", back: "B" }, before, { front: "A2", back: "B2" }, false);
    check("改过的方向留住、没改过的方向跟着宿主更新", merged.front === "用户改过的 A" && merged.back === "B2", JSON.stringify(merged));
    check("对象草稿在 force 时整份替换", JSON.stringify(mergeDrafts({ front: "X" }, before, { front: "A2", back: "B2" }, true)) === JSON.stringify({ front: "A2", back: "B2" }));

    // 同一份逻辑也用于模块②③④ 的参数草稿（尺寸 / 网格这些）。
    const oldSettings = { size: "1024x1024", count: 2, animations: ["idle"] };
    const nextSettings = { size: "1024x1024", count: 8, animations: ["idle", "walk"] };
    const settings = mergeDrafts({ ...oldSettings, count: 4 }, oldSettings, nextSettings, false);
    check("正在改的参数不被轮询冲掉，其余参数照常同步", settings.count === 4 && settings.animations.join() === "idle,walk", JSON.stringify(settings));
    // 宿主回包缺字段（老版本）时不能把草稿里的键吞掉判断成「改过」——缺的键直接用宿主的。
    check("草稿里没有的字段直接用宿主的值", mergeDrafts({}, oldSettings, nextSettings, false).count === 8);
  }
}


section("图片提示词保存与生成时序");
{
  const job = makeImageJob({ prompt: "previous saved prompt" });
  const calls = [];
  let releaseFirst, signalGenerated;
  const firstSave = new Promise(resolve => { releaseFirst = resolve; });
  const generated = new Promise(resolve => { signalGenerated = resolve; });
  const apiQueued = {
    saveImageJob: async payload => {
      calls.push({ type: "save", prompt: payload.prompt });
      if (calls.filter(x => x.type === "save").length === 1) await firstSave;
      job.prompt = payload.prompt;
      return { ok: true };
    },
    runImageJob: async () => {
      calls.push({ type: "generate", prompt: job.prompt });
      signalGenerated();
      return { started: true };
    },
    getImageJob: async () => job,
    listImageJobs: async () => ({ jobs: [job] })
  };
  HOOK.slots = [0, [job], job.id, job, null, false, "latest typed prompt", "", {...job.settings}, {...job.keying}, undefined, {}, null, undefined, undefined, undefined, undefined, undefined, undefined, null, null, "idle"];
  HOOK.cursor = 0;
  const tree = ImageModule({ api: apiQueued });
  const prompt = byTag(tree, "textarea").find(node => node.props.placeholder === "描述你要生成的图片…");
  const generate = byTag(tree, "button").find(node => (/^生成 [0-9]+ 张$/).test(textOf(node)));
  check("真渲染中存在提示词和生成入口", Boolean(prompt && generate));
  prompt.props.onBlur();
  generate.props.onClick();
  await new Promise(resolve => setImmediate(resolve));
  check("失焦保存未完成时不提交生成", calls.length === 1 && calls[0].type === "save", JSON.stringify(calls));
  releaseFirst();
  await generated;
  check("所有保存完成后才使用最新提示词生成", calls.map(x=>x.type).join(",") === "save,save,generate" && calls.at(-1).prompt === "latest typed prompt", JSON.stringify(calls));
}

section("项目 / 任务行：选择与复制是两个独立键盘可达的原生按钮");
{
  const { ProjRow } = bundle.__test ?? {};
  check("产物暴露可复用行组件 ProjRow", typeof ProjRow === "function", typeof ProjRow);
  if (typeof ProjRow === "function") {
    const longName = "一个非常非常长的项目名称，用来验证省略号和完整名称提示不被挤掉 Alpha";
    const picked = [];
    const row = ProjRow({
      id: "proj-123",
      name: longName,
      meta: "图 1/8 · 视频 2/8 · 帧 3/8",
      active: true,
      onSelect: (id) => picked.push(id)
    });
    check("行外层不是 button（避免嵌套按钮）", row.type !== "button");
    check("行外层带 SPR_projRow / SPR_projItem 与选中态", String(row.props?.className ?? "").includes("SPR_projRow") && String(row.props?.className ?? "").includes("SPR_projItem") && row.props?.["data-active"] === "true", String(row.props?.className ?? ""));
    const buttons = collect(row, (node) => node.type === "button");
    check("行里恰好两个原生按钮（选择 + 复制）", buttons.length === 2 && buttons.every((node) => node.props?.type === "button"), `${buttons.length} 个`);
    check("没有 role=button 的 span 替身", collect(row, (node) => node.props?.role === "button").length === 0);
    const [selectButton, copyButton] = buttons;
    check("选择按钮是独立主区域且带完整名称 title", selectButton?.props?.className === "SPR_projRowMain" && selectButton?.props?.title === longName);
    check("选中项用 aria-current 标识", selectButton?.props?.["aria-current"] === "true");
    selectButton?.props?.onClick?.();
    check("点选择按钮触发选择", picked.join(",") === "proj-123", picked.join(","));
    const nameNode = collect(row, (node) => node.props?.className === "SPR_projName")[0];
    check("长名称可截断且 title 给完整名称", nameNode !== undefined && nameNode.props?.title === longName && textOf(nameNode) === longName);
    const metaNode = collect(row, (node) => node.props?.className === "SPR_projMeta")[0];
    check("元数据在名称下方独立层次", metaNode !== undefined && textOf(metaNode) === "图 1/8 · 视频 2/8 · 帧 3/8");
    check("复制按钮是原生 button 且文案带具体 ID", copyButton?.props?.type === "button" && String(copyButton?.props?.["aria-label"] ?? "").includes("proj-123") && String(copyButton?.props?.title ?? "").includes("proj-123"), String(copyButton?.props?.["aria-label"] ?? ""));
    check("复制按钮与选择按钮的事件互相独立", copyButton?.props?.onClick !== selectButton?.props?.onClick && selectButton?.props?.onClick !== undefined);
    check("复制按钮不在选择按钮内部（无嵌套）", selectButton !== undefined && collect({ type: "div", props: {}, children: selectButton.children }, (node) => node.type === "button").length === 0);

    const idle = ProjRow({ id: "p2", name: "未选中", meta: null, active: false, onSelect: () => {} });
    const idleSelect = collect(idle, (node) => node.type === "button" && node.props?.className === "SPR_projRowMain")[0];
    check("未选中行不设 aria-current、外层 data-active=false", idleSelect?.props?.["aria-current"] === undefined && idle.props?.["data-active"] === "false");

    const menuRow = ProjRow({ id: "m1", name: "菜单项", active: true, className: "SPR_mapEdMenuItem", onSelect: () => {} });
    check("行组件可复用于地图切换菜单且仍是两个按钮", String(menuRow.props?.className ?? "").includes("SPR_mapEdMenuItem") && collect(menuRow, (node) => node.type === "button").length === 2);
  }

  // 音效侧栏元信息以前是裸模板串（切英文后「3 条」仍是中文）；现在必须走 T()。
  check("音效侧栏计数走词条表（英文能翻）", source.includes('T("{n0} 条音效"') && source.includes('T("最近 {n0}s"'));
  check("不再有未翻译的条数模板", !source.includes("${entry.takes ?? 0} 条"));
}

section("共享反馈：骨架 / 空态 / 真实进度 / 复制按钮 / 微交互");
{
  const {
    LoadingOverlay,
    MediaBox,
    BusyBadge,
    LoadingState,
    EmptyState,
    InlineNotice,
    CopyIdButton,
    progressRatio
  } = bundle.__test ?? {};

  check(
    "进度比例支持 0..1 与 0..100，并夹在 0..1（非数字 = 无进度）",
    progressRatio(0.4) === 0.4 &&
      progressRatio(40) === 0.4 &&
      progressRatio(-1) === 0 &&
      progressRatio(200) === 1 &&
      progressRatio(undefined) === null &&
      progressRatio(Number.NaN) === null
  );

  const withProgress = LoadingOverlay({ show: true, text: "正在生成…", progress: 0.35 });
  check(
    "有真实进度时遮罩画进度条（不转圈），宽度与 aria-valuenow 对应 35%",
    byClass(withProgress, "SPR_ovlProgress").length === 1 &&
      byClass(withProgress, "SPR_ovlProgress")[0]?.props?.["aria-valuenow"] === 35 &&
      byClass(withProgress, "SPR_ovlProgressFill")[0]?.props?.style?.width === "35%" &&
      byClass(withProgress, "SPR_spin").length === 0
  );
  const noProgress = LoadingOverlay({ show: true, text: "正在生成…" });
  check(
    "无进度时保持忙碌转圈，不假装进度条",
    byClass(noProgress, "SPR_spin").length === 1 &&
      byClass(noProgress, "SPR_ovlProgress").length === 0 &&
      textOf(noProgress).includes("正在生成…")
  );
  const zeroProgress = LoadingOverlay({ show: true, text: "排队中…", progress: 0 });
  check(
    "进度 0 也是真实进度（0% 进度条，不退回转圈）",
    byClass(zeroProgress, "SPR_ovlProgressFill")[0]?.props?.style?.width === "0%" &&
      byClass(zeroProgress, "SPR_spin").length === 0
  );

  const media = MediaBox({ overlay: true, text: "生成中", progress: 0.5, children: null });
  check(
    "MediaBox 把真实进度透传给遮罩",
    byClass(media, "SPR_ovlProgressFill")[0]?.props?.style?.width === "50%"
  );

  const badgeProgress = BusyBadge({ show: true, text: "有任务在跑…", progress: 0.5 });
  check(
    "BusyBadge 有进度时显示进度条 + 百分比",
    byClass(badgeProgress, "SPR_busyBar").length === 1 &&
      byClass(badgeProgress, "SPR_busyBarFill")[0]?.props?.style?.width === "50%" &&
      textOf(badgeProgress).includes("50%") &&
      textOf(badgeProgress).includes("有任务在跑…")
  );
  const badgeBusy = BusyBadge({ show: true, text: "处理中" });
  check(
    "BusyBadge 无进度时仍是转圈",
    byClass(badgeBusy, "SPR_spinSm").length === 1 &&
      byClass(badgeBusy, "SPR_busyBar").length === 0
  );

  const loading = LoadingState({ label: "正在载入…", rows: 2 });
  check(
    "加载态用轻量骨架占位（不摆假内容），带 role=status / aria-busy",
    byClass(loading, "SPR_skel").length >= 3 &&
      loading.props?.role === "status" &&
      loading.props?.["aria-busy"] === "true" &&
      textOf(loading).includes("正在载入…")
  );

  const empty = EmptyState({ art: "image", title: "还没有图片", hint: "先上传一张" });
  const art = collect(empty, (node) => node.type === "svg" && node.props?.className === "SPR_emptyArt")[0];
  check(
    "空状态带线性 SVG 引导（stroke=currentColor、无填充）与主文案 / 说明",
    art !== undefined &&
      art.props.fill === "none" &&
      art.props.stroke === "currentColor" &&
      textOf(empty).includes("还没有图片") &&
      textOf(empty).includes("先上传一张")
  );
  const variants = ["image", "video", "music", "audio", "list", "spark", "box"];
  check(
    "常见空状态插图都有线稿版本",
    variants.every((variant) => collect(EmptyState({ art: variant, title: variant }), (n) => n.type === "svg").length === 1)
  );

  let closed = 0;
  const okNotice = InlineNotice({ notice: { kind: "ok", text: "已保存" } });
  const errNotice = InlineNotice({ notice: { kind: "error", text: "保存失败" }, onClose: () => { closed += 1; } });
  const closeButtons = collect(
    errNotice,
    (node) => node.type === "button" && String(node.props?.className ?? "").split(/\s+/u).includes("SPR_noteClose")
  );
  check(
    "成功提示 role=status + 对勾图标",
    okNotice.props?.role === "status" &&
      okNotice.props?.["data-kind"] === "ok" &&
      byClass(okNotice, "SPR_noteGlyph").length === 1
  );
  check(
    "错误提示 role=alert + 关闭按钮",
    errNotice.props?.role === "alert" &&
      errNotice.props?.["data-kind"] === "error" &&
      closeButtons.length === 1 &&
      textOf(errNotice).includes("保存失败")
  );
  closeButtons[0]?.props?.onClick?.();
  check("点关闭按钮能清掉提示", closed === 1, `${closed} 次`);

  HOOK.slots = [];
  HOOK.slots[0] = "idle";
  HOOK.cursor = 0;
  const idleCopy = CopyIdButton({ id: "proj-42" });
  check(
    "复制按钮默认是复制线稿 + 复制 ID",
    idleCopy.props?.type === "button" &&
      textOf(idleCopy).includes("复制 ID") &&
      collect(idleCopy, (n) => n.props?.["data-icon"] === "copy").length === 1
  );
  HOOK.slots = [];
  HOOK.slots[0] = "ok";
  HOOK.cursor = 0;
  const okCopy = CopyIdButton({ id: "proj-42" });
  check(
    "复制成功显示对勾 + 已复制",
    okCopy.props?.["data-copied"] === "true" &&
      textOf(okCopy).includes("已复制") &&
      collect(okCopy, (n) => n.props?.["data-icon"] === "check").length === 1
  );
  HOOK.slots = [];
  HOOK.slots[0] = "failed";
  HOOK.cursor = 0;
  const failedCopy = CopyIdButton({ id: "proj-42" });
  check(
    "复制失败显示叉号 + 复制失败",
    failedCopy.props?.["data-failed"] === "true" &&
      textOf(failedCopy).includes("复制失败") &&
      collect(failedCopy, (n) => n.props?.["data-icon"] === "cross").length === 1
  );

  let copied = "";
  let stopped = false;
  Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: { writeText: async (text) => { copied = String(text); } } },
    configurable: true
  });
  HOOK.slots = [];
  HOOK.slots[0] = "idle";
  HOOK.cursor = 0;
  const liveCopy = CopyIdButton({ id: "proj-99" });
  await liveCopy.props.onClick({ stopPropagation() { stopped = true; } });
  check("点复制确实写入剪贴板且不冒泡", copied === "proj-99" && stopped === true, copied);

  Object.defineProperty(globalThis, "navigator", {
    value: { clipboard: { writeText: async () => { throw new Error("denied"); } } },
    configurable: true
  });
  HOOK.slots = [];
  HOOK.slots[0] = "idle";
  HOOK.cursor = 0;
  const rejectedCopy = CopyIdButton({ id: "proj-77" });
  let rejectedThrew = false;
  try {
    await rejectedCopy.props.onClick({ stopPropagation() {} });
  } catch {
    rejectedThrew = true;
  }
  check("剪贴板被拒时走兜底且不抛异常", rejectedThrew === false);

  // 忙碌中的缩略图空位带骨架扫光标记；空闲的没有。
  {
    const project = makeProject();
    project.images.upLeft = { status: "empty" };
    project.jobs = [{ key: "images:all", label: "批量生成八方向图", startedAt: 1, targets: ["upLeft"] }];
    const tree = renderStage(project, "images", makeTasks()).tree;
    check(
      "忙碌中的缩略图空位带 data-busy（骨架扫光）且空闲位不带",
      byClass(tree, "SPR_thumbEmpty").some((node) => node.props["data-busy"] === "true")
    );
    const idleProject = makeProject();
    idleProject.images.upLeft = { status: "empty" };
    const idleTree = renderStage(idleProject, "images", makeTasks()).tree;
    check(
      "空闲缩略图空位不带 data-busy",
      byClass(idleTree, "SPR_thumbEmpty").every((node) => node.props["data-busy"] === undefined)
    );
  }

  // 全隐藏时走共享空态组件（保留原本文案，界面测试用 raw textOf 也能读到）。
  {
    const allHidden = renderStage(makeProject(), "images", makeTasks(), MODULE_KEYS).tree;
    const emptyBox = collect(allHidden, (node) => node.props?.className === "SPR_emptyState")[0];
    check(
      "全隐藏时空状态换成带 SVG 引导的共享空态（文案保留）",
      emptyBox !== undefined && textOf(emptyBox).includes("所有功能都已被隐藏")
    );
  }

  // 新样式统一落在 LoadingOverlay 相关段。
  {
    const from = source.indexOf("/* ── 共享反馈细节");
    const to = source.indexOf("/* ── 实验性标记", from);
    const block = from >= 0 && to > from ? source.slice(from, to) : "";
    check("共享反馈样式集中在 LoadingOverlay 相关段", block.includes(".SPR_skel{") && block.includes(".SPR_ovlProgress{"));
    check(
      "按钮过渡 / 图片淡入 / 拖拽高亮 / 通知 / 复制反馈样式都在共享段",
      [
        ".SPR_btn{transition:",
        "@keyframes SPR_imgFade",
        ".SPR_drop[data-over=true]{",
        ".SPR_noteGlyph{",
        ".SPR_notice-ok",
        ".SPR_copyId[data-copied=true]"
      ].every((needle) => block.includes(needle))
    );
    check(
      "新动画 / 过渡在 prefers-reduced-motion 下全部关闭",
      /@media \(prefers-reduced-motion: reduce\)\{[\s\S]*?\.SPR_skel[\s\S]*?animation:none[\s\S]*?\.SPR_thumb,\.SPR_sourcePreview[\s\S]*?\.SPR_btn[\s\S]*?transition:none/.test(block)
    );
    check(
      "拖拽区高亮只改已有 .SPR_drop，没有新增拖拽区",
      (source.match(/onDrop:/g) ?? []).length === 2 && block.includes(".SPR_drop[data-over=true]{")
    );
    check(
      "真实进度有出处：音乐任务徽章用 songsReady / songsTotal",
      source.includes("progress: (job.songsTotal ?? 0) > 0 ? Math.min(1, (job.songsReady ?? 0) / job.songsTotal) : undefined")
    );
  }
}

section("列表：搜索 / 最近修改排序 / 状态 / 缩略图 / 复制按钮可达性");
{
  const { ProjRow: Row, ListThumb, listSortByUpdated, listFilterByQuery, listStatusOf, listStatusText } = bundle.__test ?? {};
  check("产物暴露列表辅助函数", [ListThumb, listSortByUpdated, listFilterByQuery, listStatusOf, listStatusText].every((fn) => typeof fn === "function"));
  if (typeof listSortByUpdated === "function") {
    const sorted = listSortByUpdated([
      { id: "old", name: "a", updatedAt: 1 },
      { id: "new", name: "b", updatedAt: 3 },
      { id: "mid", name: "c", updatedAt: 2 }
    ]);
    check("列表按最近修改倒序", sorted.map((entry) => entry.id).join(",") === "new,mid,old", sorted.map((entry) => entry.id).join(","));
    const iso = listSortByUpdated([
      { id: "a", updatedAt: "2026-01-01T00:00:00.000Z" },
      { id: "b", updatedAt: "2026-03-01T00:00:00.000Z" }
    ]);
    check("ISO 时间戳同样能排序", iso[0].id === "b", iso.map((entry) => entry.id).join(","));
    const stable = listSortByUpdated([{ id: "a" }, { id: "b" }, { id: "c" }]);
    check("缺少 updatedAt 时保持原顺序（不抖动）", stable.map((entry) => entry.id).join(",") === "a,b,c", stable.map((entry) => entry.id).join(","));

    const items = [
      { id: "p1", name: "Forest Hero" },
      { id: "p2", name: "沙漠角色" },
      { id: "abc", name: "Other" }
    ];
    check("搜索按名称过滤（不区分大小写）", listFilterByQuery(items, "forest").map((entry) => entry.id).join(",") === "p1");
    check("搜索也能按 id 过滤", listFilterByQuery(items, "abc").map((entry) => entry.id).join(",") === "abc");
    check("空搜索显示全部", listFilterByQuery(items, "  ").length === 3);
    check("搜索不修改原数组", items.length === 3);
  }
  if (typeof listStatusOf === "function") {
    check("图片：有在途请求时优先显示生成状态", listStatusOf("image", {total: 2, running: 1, failed: 1}) === "running");
    check("图片：失败的图片不能显示为未开始", listStatusOf("image", {total: 1, failed: 1}) === "error");
    check("图片：全部 ready 即完成，不要求抠像", listStatusOf("image", { total: 2, ready: 2, keyed: 0 }) === "done");
    check("图片：只完成一部分不算完成", listStatusOf("image", { total: 2, ready: 1, keyed: 1 }) === "partial");
    check("图片：一张都没 ready 不算完成", listStatusOf("image", { total: 2, ready: 0, keyed: 0 }) === "empty");
    check("序列帧：只有视频 ready 时不算完成", listStatusOf("sequence", { videoReady: true, frameReady: false, sheetReady: false }) === "partial");
    check("序列帧：三段都完成才算完成", listStatusOf("sequence", { videoReady: true, frameReady: true, sheetReady: true }) === "done");
    check(
      "地图：只有自动 rules 完成时不算完成",
      listStatusOf("map", { stages: { assets: { status: "idle" }, rules: { status: "done" }, paint: { status: "idle" }, export: { status: "idle" } } }) === "empty"
    );
    check(
      "地图：用户阶段全部完成才算完成",
      listStatusOf("map", { stages: { assets: { status: "done" }, rules: { status: "done" }, paint: { status: "done" }, export: { status: "done" } } }) === "done"
    );
    check(
      "地图：任一阶段出错报出错",
      listStatusOf("map", { stages: { assets: { status: "done" }, rules: { status: "done" }, paint: { status: "error" }, export: { status: "idle" } } }) === "error"
    );
    check("音乐：busy 报运行中", listStatusOf("music", { busy: true }) === "running");
    check("音乐：歌曲未全部完成报部分完成", listStatusOf("music", { songsReady: 1, songsTotal: 2 }) === "partial");
    check("音乐：歌曲全部完成才算完成", listStatusOf("music", { songsReady: 2, songsTotal: 2 }) === "done");
    check("音效：错误状态不被当成完成", listStatusOf("sfx", { status: "error", takes: 0 }) === "error");
    check("骨骼：只到骨骼、图集未完成报部分完成", listStatusOf("rig", { rigReady: true, atlasReady: false, hasSource: true }) === "partial");
    check("状态文案本地化有输出", ["running", "done", "partial", "error", "empty"].every((key) => typeof listStatusText(key) === "string" && listStatusText(key).trim() !== ""));
  }
  if (typeof ListThumb === "function") {
    const withSrc = ListThumb({ src: "/dsh-game-material-master/image-assets/i1/out/a.png", kind: "image" });
    const img = collect(withSrc, (node) => node.type === "img")[0];
    const svg = collect(withSrc, (node) => node.type === "svg")[0];
    check("缩略图带懒加载 / 异步解码", img?.props?.loading === "lazy" && img?.props?.decoding === "async");
    check("缩略图同时铺线性图标做失败兜底", svg !== undefined && svg.props?.stroke === "currentColor" && svg.props?.fill === "none");
    const fakeImg = { style: { display: "" } };
    img?.props?.onError?.({ currentTarget: fakeImg });
    check("图片加载失败时隐藏 img 露出图标", fakeImg.style.display === "none");
    const noSrc = ListThumb({ src: null, kind: "sfx" });
    check("没有预览 URL 时只画线性图标（不发请求）", collect(noSrc, (node) => node.type === "img").length === 0 && collect(noSrc, (node) => node.type === "svg").length === 1);
  }
  if (typeof Row === "function") {
    const rich = Row({
      id: "p9",
      name: "带缩略图的行",
      meta: "图 1/8",
      active: false,
      onSelect: () => {},
      thumbSrc: "/preview.png",
      thumbKind: "sprite",
      status: "done",
      statusText: "已完成"
    });
    const richImg = collect(rich, (node) => node.type === "img")[0];
    const status = collect(rich, (node) => node.props?.className === "SPR_projStatus")[0];
    check("ProjRow 内渲染懒加载缩略图", richImg?.props?.src === "/preview.png" && richImg?.props?.loading === "lazy");
    check("ProjRow 显示状态点与文案", status?.props?.["data-status"] === "done" && textOf(status).includes("已完成"));
    check("带缩略图 / 状态时仍只有两个原生按钮", collect(rich, (node) => node.type === "button").length === 2);
    const richNoStatus = Row({ id: "p10", name: "无状态行", onSelect: () => {}, thumbKind: "music" });
    check("未给状态时不画多余状态点", collect(richNoStatus, (node) => node.props?.className === "SPR_projStatus").length === 0);
  }
  check(
    "复制按钮默认隐藏，悬停 / 聚焦 / 触屏可见",
    source.includes(".SPR_projRowCopy{opacity:0") &&
      source.includes(".SPR_projRow:hover .SPR_projRowCopy") &&
      source.includes(".SPR_projRow:focus-within .SPR_projRowCopy") &&
      source.includes(".SPR_projRowCopy:focus-visible") &&
      source.includes("@media (hover:none),(pointer:coarse){.SPR_projRowCopy{opacity:1}}")
  );
  check("地图 / 45° 菜单搜索框用冷色面板变量", source.includes("background:var(--map-panel,#252b35)") && source.includes("border-color:var(--map-border,#3a4350)"));
  check("所有列表都接入搜索（含 JobSidebar / 音乐 / 音效 / 地图 / 45° / 骨骼）", (source.match(/listSearchBox\(/g) ?? []).length >= 8, String((source.match(/listSearchBox\(/g) ?? []).length));
}

report();
