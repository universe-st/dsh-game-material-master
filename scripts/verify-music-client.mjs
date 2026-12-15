/**
 * 音乐生成编辑（模块七）· 浏览器半区契约自检（不需要浏览器、不联网）。
 *
 *   node scripts/verify-music-client.mjs
 *
 * 钉住三件事：
 *   ① 静态契约：模块注册、深链接、创建卡的 HTML 结构、设置页字段、提示词步骤；
 *   ② 真渲染：用假 React 把 MusicModule 渲染成元素树，断言歌曲卡 / 编辑器 /
 *      版本 / 导出 / 遮罩真的出现；
 *   ③ 新对话：假 sessions/uiWorkspace 断言「先 createMusicJob、再开不挂靠项目的
 *      对话、把带 jobId 的任务说明作为第一句话发出去」。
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
const musicCss = source.slice(
  source.indexOf("/* ── 音乐生成编辑（模块七）"),
  source.indexOf("/* ── 45° 地图编辑器（模块五 · iso）")
);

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
/** 子组件（MusicPlayButton / MusicWave）还没展开时 props 上是 testId，展开后才是 data-testid。 */
const byPlayerTestId = (tree, id) => [...nodes(tree)].find((node) => node.props?.["data-testid"] === id || node.props?.testId === id);
const textOf = (node) => {
  if (node === null || node === undefined) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return [node.props?.children, node.children].filter(Boolean).map(textOf).join("");
};

// ── 静态契约 ────────────────────────────────────────────────────────────
section("1) 模块注册 / 深链接 / 设置页");
check("浏览器模块表有 music", /function make_MODULES\(\)[\s\S]*?key: "music", title: T\("音乐生成编辑"\)/.test(source));
check("OPEN_MODULES 放行 music", source.includes('const OPEN_MODULES = new Set(["sprite", "image", "sequence", "rig", "iso", "map", "music", "sfx"])'));
check("★ origin 上报失败会退避重试（宿主刚重启时不能永远停在 localhost）", source.includes("const send = (attempt)") && source.includes("attempt < 60") && source.includes('addEventListener("focus"') && source.includes("visibilitychange"));
check("解析 music 深链接", (() => {
  const intent = T.parseIntents("?dsh-gmm=1&module=music&job=a1234&stage=edit");
  return intent?.module === "music" && intent?.jobId === "a1234" && intent?.stage === "edit";
})());
check("深链接意图里含 music 的 jobId 字段", source.includes('const jobId = params.get("job")'));
check("设置页有音乐分组与 Key 输入", source.includes("音乐生成（谱乐 AI）") && source.includes('"data-testid": "cfg-music-key"') && source.includes("testMusic"));
check("设置页说明只支持谱乐 AI", /只支持谱乐 AI/.test(source));
check("创建卡有灵感/歌词两个页签", source.includes('"data-testid": "music-create-kind-prompt"') && source.includes('"data-testid": "music-create-kind-lyrics"'));
check("创建卡提交按钮带 data-testid", source.includes('"data-testid": "music-submit"'));
check("编辑器有起止/音量/淡入淡出/标准化控件", ["music-edit-start", "music-edit-end", "music-edit-gain", "music-edit-fade-in", "music-edit-fade-out"].every((id) => source.includes(`testId: "${id}"`)) && source.includes('"data-testid": "music-edit-normalize"'));
check("波形有 data-testid", source.includes('"data-testid": "music-wave"'));
check("导出按钮有 data-testid", source.includes('"data-testid": "music-export"'));
check("模块级文案表加入 rebuilders", source.includes("MUSIC_ENGINES = make_MUSIC_ENGINES();") && source.includes("MUSIC_PHASES = make_MUSIC_PHASES();"));
check("music 的远程方法都在客户端清单里", ["getMusicGuide", "runMusicGeneration", "renderMusicEdit", "exportMusic"].every((method) => source.includes(`["${method}", true]`) || source.includes(`["${method}", false]`)));
check(
  "★ 音乐 CSS 有独立段落（改样式不落进别的模块）",
  musicCss.includes(".SPR_musicCover{") && musicCss.includes(".SPR_musicPlayer{") && musicCss.includes(".SPR_musicWave{"),
  `musicCss=${musicCss.length}B`
);
{
  const coverWidth = Number(/\.SPR_musicCover\{[^}]*width:(\d+)px/.exec(musicCss)?.[1] ?? 0);
  check("★ 封面较旧版 64px 明显放大（≥96px）", coverWidth >= 96, `${coverWidth}px`);
}
check(
  "★ 圆形 SVG 播放按钮（内联 svg + 圆形样式）",
  source.includes("function MusicPlayButton") &&
    source.includes('viewBox: "0 0 24 24"') &&
    /\.SPR_musicPlay\{[^}]*border-radius:50%/.test(musicCss)
);
check(
  "★ 波形已播 / 未播双色（两层柱 + 主题 token）",
  source.includes('className: "SPR_musicBars SPR_musicBarsPlayed"') &&
    /\.SPR_musicBar\{[^}]*var\(--dsw-alias-label-tertiary\)/.test(musicCss) &&
    /\.SPR_musicBarsPlayed \.SPR_musicBar\{[^}]*var\(--dsw-alias-state-business-primary\)/.test(musicCss)
);
check(
  "★ 底部播放栏不覆盖编辑区（位于滚动主区之外、不是 fixed）",
  source.includes('h("div", { className: "SPR_musicMainWrap" }, main, playerBar)') &&
    /\.SPR_musicMainWrap\{[^}]*display:flex/.test(musicCss) &&
    /\.SPR_musicPlayer\{[^}]*flex:none/.test(musicCss) &&
    !/\.SPR_musicPlayer\{[^}]*position:fixed/.test(musicCss)
);
check(
  "★ 版本列表精简为行式网格，并给当前试听版本留出高亮态",
  /\.SPR_musicVersion\{[^}]*grid-template-columns/.test(musicCss) &&
    /\.SPR_musicVersion\[data-active=true\]\{[^}]*var\(--dsw-alias-state-business-primary\)/.test(musicCss)
);
check(
  "★ 响应式规则覆盖封面 / 版本列表 / 底部播放栏",
  /@media \(max-width:720px\)\{[\s\S]*?\.SPR_musicCover\{width:76px[\s\S]*?\.SPR_musicVersion\{grid-template-columns:auto minmax\(0,1fr\)[\s\S]*?\.SPR_musicPlayer\{flex-wrap:wrap/.test(musicCss)
);

// ── 提示词 / 对话桥 ─────────────────────────────────────────────────────
section("2) 新对话提示词");
const prompt = T.buildMusicRequestPrompt({
  jobId: "a1234",
  jobName: "Battle Loop",
  kind: "lyrics",
  prompt: "",
  lyrics: "[Verse]\nline one\nline two",
  note: "90 秒，不要人声",
  title: "Battle",
  tags: "8-bit",
  instrumental: true,
  preferredEngine: "suno",
  reviewMode: "manual",
  lang: "zh"
});
check("提示词含 jobId", prompt.includes("a1234"));
check("提示词含用户完整歌词", prompt.includes("[Verse]\nline one\nline two"));
check("提示词要求先读手册与指南", prompt.includes("action:'guide'") && prompt.includes("getMusicGuide"));
check("提示词要求提交与等待", prompt.includes("runMusicGeneration") && prompt.includes("action:'wait'"));
check("提示词要求后期与导出", prompt.includes("renderMusicEdit") && prompt.includes("exportMusic"));
check("提示词要求贴回链", prompt.includes("openUrl") && prompt.includes("Markdown"));
check("提示词强调 openUrl 是插件入口、music-assets 只是文件直链", prompt.includes("music-assets") && prompt.includes("插件入口"));
check("manual 模式要求停下等确认", /停下等我回复/.test(prompt));
check("不调用其它模块工具", /不要调用其它模块的工具/.test(prompt));

let created = null;
let prompted = null;
let opened = null;
const sessions = {
  create: async () => "s1",
  retain: () => ({
    ready: Promise.resolve(),
    binding: { session: { beginSubmission: () => ({ requestId: "r1", abandon() {} }), prompt: async (blocks, mode, _x, id) => { prompted = { blocks, mode, id }; return { ok: true }; } } },
    release() {}
  })
};
const workspace = { openSession: (id) => { opened = id; } };
const ctxBridge = {
  get: (name) => (name === "sessions" ? sessions : name === "uiWorkspace" ? workspace : undefined),
  inject: (_names, fn) => fn(ctxBridge)
};
T.attachSessionBridge(ctxBridge);
await T.openMusicChat(prompt);
check("新对话：不挂靠项目（sessions.create({})）并打开会话", opened === "s1");
check("新对话：首条消息就是任务说明", prompted?.mode === "queue" && prompted?.blocks?.[0]?.text?.startsWith("【游戏素材大师 · 音乐生成编辑】"));
check("新对话：带 requestId", prompted?.id === "r1");

// ── 真渲染：创建卡 ──────────────────────────────────────────────────────
section("3) 真渲染：创建卡");
const config = {
  musicBlocker: null,
  musicApiKeySet: true,
  musicBaseUrl: "https://api.yourmusic.fun",
  musicModel: "chirp-v6",
  musicTimeoutMs: 120000,
  musicPollTimeoutMs: 900000,
  musicEngines: [],
  musicDocsUrl: "https://api.yourmusic.fun/docs",
  musicConsoleUrl: "https://api.yourmusic.fun/dashboard",
  ffmpeg: { ok: true }
};
function renderMusic(slots) {
  HOOK.slots = slots;
  HOOK.cursor = 0;
  return T.MusicModule({ api: new Proxy({}, { get: () => async () => ({}) }) });
}
const createTree = renderMusic([
  0, null, config, [], null, null, null, false, true, "generate", "prompt", "8-bit battle", "", "", "", "", false, "", "auto", false, null,
  null, null, false, false,
  { start: 0, end: 0, gainDb: 0, fadeIn: 0, fadeOut: 0, normalize: false, lufs: -14, truePeak: -1, format: "mp3", bitrate: 192 },
  null, "", false, false, null, null, null, false, false
]);
check("创建卡出现", byTestId(createTree, "music-create") !== undefined);
check("提交按钮出现", byTestId(createTree, "music-submit") !== undefined);
check("灵感输入框出现", byTestId(createTree, "music-prompt") !== undefined);
check("审核模式下拉出现", byClass(createTree, "SPR_field").some((node) => textOf(node).includes("审核模式")));

// ── 真渲染：任务 / 歌曲 / 编辑 / 版本 ───────────────────────────────────
section("4) 真渲染：任务视图");
const job = {
  module: "music",
  id: "a1",
  name: "测试音乐",
  assetBase: "/dsh-game-material-master/music-assets/a1/",
  busy: false,
  reviewMode: "auto",
  updatedAt: 1,
  songsReady: 1,
  songsTotal: 1,
  source: { kind: "prompt", prompt: "8-bit battle loop", lyrics: "", note: "90 秒", title: "Battle", tags: "8-bit", instrumental: true },
  settings: { engine: "suno", mode: "prompt", model: "chirp-v6" },
  stages: { generate: { status: "done" }, edit: { status: "idle" }, export: { status: "idle" } },
  songs: [{ id: "song1", status: "succeeded", title: "Battle Take", engine: "suno", modelName: "chirp-v6", duration: 3, tags: "8-bit", approved: false, localFile: "songs/song-song1.mp3", file: "songs/song-song1.mp3", url: "http://localhost/dsh-game-material-master/music-assets/a1/songs/song-song1.mp3", coverFile: "songs/cover-song1.jpg", coverUrl: "http://localhost/dsh-game-material-master/music-assets/a1/songs/cover-song1.jpg", wavUrl: null, lrcUrl: null, lyric: "[Verse]\nla la" }],
  versions: [{ id: "v1", songId: "song1", label: "裁剪", status: "ready", format: "mp3", duration: 2, size: 1234, preview: false, by: "human", createdAt: 1, file: "versions/v1.mp3", url: "http://localhost/dsh-game-material-master/music-assets/a1/versions/v1.mp3" }],
  tools: [{ id: "t1", kind: "style-analysis", status: "succeeded", result: { description: "bright", genres: ["chiptune"] }, files: [] }],
  exports: [],
  log: [{ at: 1, level: "info", message: "hello" }]
};
const jobTree = renderMusic([
  0, null, config, [{ id: "a1", name: "测试音乐", songsReady: 1, songsTotal: 1, versions: 1, updatedAt: 1, busy: false }], "a1", job, null, false, false, "generate", "prompt", "", "", "", "", "", true, "", "auto", false, "song1",
  null, null, false, false,
  { start: 0, end: 3, gainDb: 0, fadeIn: 0, fadeOut: 0, normalize: false, lufs: -14, truePeak: -1, format: "mp3", bitrate: 192 },
  [0.1, 0.5, 1], "/dsh-game-material-master/music-assets/a1/songs/song-song1.mp3", false, false, null, null, null, false, false,
  undefined, undefined, undefined, undefined, false, 1.5, 3, null
]);
check("歌曲卡出现", byTestId(jobTree, "music-song-song1") !== undefined);
const coverImg = [...nodes(byClass(jobTree, "SPR_musicCover")[0])].find((node) => node.type === "img");
check(
  "★ 封面走 assetBase 相对路径（绝对地址的 origin 可能还是 localhost：图会裂）",
  coverImg !== undefined && coverImg.props?.src === "/dsh-game-material-master/music-assets/a1/songs/cover-song1.jpg",
  String(coverImg?.props?.src)
);
check(
  "★ 点已选中的「试听 / 编辑」也会把试听源切回原曲（否则先试听版本后看起来没反应）",
  /onClick: \(\) => \{\s*setSelectedSongId\(song\.id\);/.test(source) && source.includes("setAudioSrc(musicAssetUrl(job, song.file, song.url))")
);
check(
  "★ 歌曲音频不在渲染时直接取 song.url（宿主 origin 没上报时会指到 localhost，播放键点了没反应）",
  !source.includes('h("audio", { className: "SPR_musicAudio", controls: true, preload: "metadata", src: audioSrc === "" ? undefined : audioSrc })') ||
    source.includes("musicAssetUrl(job, selectedSong.file") && source.includes("musicAssetUrl(job, version.file")
);
const versionDownload = [...nodes(byTestId(jobTree, "music-version-v1"))].find((node) => node.type === "a" && node.props?.download !== undefined);
check(
  "★ 版本下载也优先用 assetBase（不把 localhost 绝对地址交给浏览器）",
  versionDownload !== undefined && String(versionDownload.props?.href).startsWith("/dsh-game-material-master/music-assets/a1/versions/"),
  String(versionDownload?.props?.href)
);
check("编辑器出现", byTestId(jobTree, "music-editor") !== undefined);
check("编辑器在任务视图里出现（控件由 NumField 渲染，静态契约已覆盖）", byTestId(jobTree, "music-editor") !== undefined);
check("渲染按钮出现", byTestId(jobTree, "music-render") !== undefined);
check("版本卡出现", byTestId(jobTree, "music-version-v1") !== undefined);
check("导出按钮出现", byTestId(jobTree, "music-export") !== undefined);
check("波形由组件渲染（静态契约已覆盖）", source.includes('"data-testid": "music-wave"'));
check("工具结果显示风格/标签", textOf(jobTree).includes("chiptune"));
check("日志折叠出现", textOf(jobTree).includes("任务日志"));
const jobPlayer = byTestId(jobTree, "music-player");
check("★ 底部播放栏出现且只在播放器里挂 audio", jobPlayer !== undefined && [...nodes(byTestId(jobTree, "music-editor"))].every((node) => node.type !== "audio"));
const playerAudio = [...nodes(jobPlayer)].find((node) => node.type === "audio");
check(
  "★ 播放器 audio 走 assetBase 相对路径（不用 localhost 绝对地址）",
  String(playerAudio?.props?.src) === "/dsh-game-material-master/music-assets/a1/songs/song-song1.mp3",
  String(playerAudio?.props?.src)
);
check(
  "播放栏分层显示歌名 / 引擎 / 时长",
  textOf(jobPlayer).includes("Battle Take") &&
    textOf(jobPlayer).includes("suno") &&
    textOf(jobPlayer).includes("chirp-v6") &&
    textOf(jobPlayer).includes("0:03")
);
check("歌曲卡有独立圆形播放按钮", byPlayerTestId(jobTree, "music-song-play-song1") !== undefined && byPlayerTestId(jobTree, "music-player-toggle") !== undefined);
{
  const wave = T.MusicWave({ peaks: [0.1, 0.5, 1], start: 0, end: 3, duration: 3, progress: 0.5, onSeek: () => {} });
  const playedBars = [...nodes(wave)].find((node) => String(node.props?.className ?? "").includes("SPR_musicBarsPlayed"));
  check(
    "★ 波形按真实播放进度裁出已播段（1.5s / 3s = 50%）",
    wave?.props?.["data-progress"] === "0.500" && playedBars?.props?.style?.clipPath === "inset(0 50% 0 0)",
    `${wave?.props?.["data-progress"]} / ${playedBars?.props?.style?.clipPath}`
  );
  check("波形可点击 / 键盘定位播放进度", wave?.props?.role === "slider" && wave?.props?.["data-seekable"] === "true" && typeof wave?.props?.onClick === "function");
  const playBtn = T.MusicPlayButton({ playing: false, testId: "demo-play" });
  const pauseBtn = T.MusicPlayButton({ playing: true, testId: "demo-pause" });
  check(
    "★ 圆形 SVG 按钮真的画出播放三角 / 暂停双条",
    playBtn?.type === "button" &&
      playBtn?.props?.className === "SPR_musicPlay" &&
      [...nodes(playBtn)].some((node) => node.type === "path") &&
      [...nodes(pauseBtn)].filter((node) => node.type === "rect").length === 2 &&
      playBtn?.props?.["aria-label"] === "播放" &&
      pauseBtn?.props?.["aria-label"] === "暂停"
  );
}
check(
  "★ 编辑版本卡有选中试听态（卡片高亮 + 当前试听标记）",
  (() => {
    const activeTree = renderMusic([
      0, null, config, [{ id: "a1", name: "测试音乐", songsReady: 1, songsTotal: 1, versions: 1, updatedAt: 1, busy: false }], "a1", job, null, false, false, "generate", "prompt", "", "", "", "", "", true, "", "auto", false, "song1",
      null, null, false, false,
      { start: 0, end: 3, gainDb: 0, fadeIn: 0, fadeOut: 0, normalize: false, lufs: -14, truePeak: -1, format: "mp3", bitrate: 192 },
      [0.1, 0.5, 1], "/dsh-game-material-master/music-assets/a1/versions/v1.mp3", false, false, null, null, null, false, false,
      undefined, undefined, undefined, undefined, true, 1, 2, {
        kind: "version",
        id: "v1",
        title: "裁剪",
        subtitle: "Battle Take · 0:02",
        duration: 2,
        coverFile: "songs/cover-song1.jpg",
        coverUrl: "http://localhost/dsh-game-material-master/music-assets/a1/songs/cover-song1.jpg"
      }
    ]);
    const card = byTestId(activeTree, "music-version-v1");
    const player = byTestId(activeTree, "music-player");
    const nowChip = [...nodes(card)].find((node) => node.props?.text === "正在试听");
    return (
      card?.props?.["data-active"] === "true" &&
      nowChip !== undefined &&
      player?.props?.["data-playing"] === "true" &&
      textOf(player).includes("裁剪") &&
      byPlayerTestId(activeTree, "music-version-play-v1")?.props?.playing === true
    );
  })()
);

// ── 谱曲模式 ────────────────────────────────────────────────────────────
section("4b) 谱曲模式：创建卡 / 谱曲卡 / 提示词 / 深链接");
const composeConfig = {
  ...config,
  musicApiKeySet: true,
  musicScoreStatus: {
    ok: true,
    renderer: "builtin",
    python: { ok: true, path: "/usr/bin/python3", version: "3.12.0" },
    scoremill: { ok: true, version: "0.5.0" },
    fluidsynth: { ok: false },
    soundfont: { ok: false },
    ffmpeg: { ok: true, path: "ffmpeg", version: "8.1.1" },
    blocker: null,
    warnings: ["没找到 FluidSynth：试听会用插件内置的简易音源。"],
    checkedAt: 1
  }
};
const composeCreateTree = renderMusic([
  0, null, composeConfig, [], null, null, null, false, true, "compose", "prompt", "一首战斗曲", "", "", "", "", true, "", "auto", false, null,
  null, null, false, false,
  { start: 0, end: 0, gainDb: 0, fadeIn: 0, fadeOut: 0, normalize: false, lufs: -14, truePeak: -1, format: "mp3", bitrate: 192 },
  null, "", false, false, null, null, null, false, false
]);
check("★ 创建卡有「AI 生成 / 谱曲模式」两个页签", byTestId(composeCreateTree, "music-workflow-generate") !== undefined && byTestId(composeCreateTree, "music-workflow-compose") !== undefined);
check("★ 谱曲模式显示想法输入框（不是歌词页签）", byTestId(composeCreateTree, "music-compose-prompt") !== undefined && byTestId(composeCreateTree, "music-prompt") === undefined);
check("★ 谱曲模式显示依赖状态", textOf(composeCreateTree).includes("谱曲依赖") && textOf(composeCreateTree).includes("0.5.0"));
check("★ 谱曲模式提交按钮文案", textOf(byTestId(composeCreateTree, "music-submit")).includes("开始谱曲"));
check("★ 谱曲模式不因缺谱乐 Key 禁用（composeConfig 有 Key；静态上也不读 musicBlocker）", source.includes("compose ? scoreStatus === undefined || scoreBlocker !== null : config?.musicBlocker"));

const composeIntent = T.parseIntents("?dsh-gmm=1&module=music&job=a1234&stage=compose&score=c123");
check("★ 深链接解析 score", composeIntent?.stage === "compose" && composeIntent?.score === "c123", JSON.stringify(composeIntent));

const composePrompt = T.buildComposeRequestPrompt({
  jobId: "a1234",
  jobName: "战斗曲",
  prompt: "一首战斗曲",
  lyrics: "",
  note: "90 秒",
  title: "Battle",
  instrumental: true,
  reviewMode: "manual",
  lang: "zh",
  scoreStatus: composeConfig.musicScoreStatus
});
check("★ 谱曲提示词要求先输出方案", composePrompt.includes("分析并输出方案") && composePrompt.includes("用用户的语言"));
check("★ 谱曲提示词要求保存方案", composePrompt.includes("saveMusicScorePlan"));
check("★ 谱曲提示词要求 local scoremill 脚本", composePrompt.includes("compose.py") && composePrompt.includes("runMusicScore") && composePrompt.includes("s.save('score.mid')"));
check("★ 谱曲提示词要求 manual 停下等确认", composePrompt.includes("停下"));
check("★ 谱曲提示词要求逐版修改且保留旧版", composePrompt.includes("basedOn") && composePrompt.includes("旧 MIDI"));
check("★ 谱曲提示词说明 Suno 计费且先上传试听音频", composePrompt.includes("submitMusicScoreToSuno") && composePrompt.includes("试听音频") && composePrompt.includes("cover") && composePrompt.includes("copyrightAudio") && composePrompt.includes("绝不自动提交"));

const composeJob = {
  module: "music",
  id: "a2",
  name: "战斗曲",
  assetBase: "/dsh-game-material-master/music-assets/a2/",
  busy: false,
  workflow: "compose",
  reviewMode: "auto",
  updatedAt: 1,
  songsReady: 0,
  songsTotal: 0,
  source: { kind: "prompt", prompt: "一首战斗曲", lyrics: "", note: "90 秒", title: "Battle", tags: "", instrumental: true },
  settings: { engine: "suno", mode: "custom", model: "chirp-v6" },
  scorePlan: {
    summary: "前 8 小节压抑，中段铜管主题，结尾 unresolved。",
    style: "chiptune",
    mood: "tense",
    key: "D minor",
    tempo: 150,
    timeSignature: "4/4",
    structure: [{ name: "INTRO", bars: 8, energy: "p" }, { name: "MAIN", bars: 16, energy: "f" }],
    instrumentation: [{ name: "lead" }, { name: "bass" }],
    instrumental: true
  },
  currentScoreId: "c1",
  compositions: [{
    id: "c1",
    label: "第 1 版",
    title: "Battle",
    plan: { summary: "前 8 小节压抑，中段铜管主题，结尾 unresolved。", style: "chiptune", tempo: 150, timeSignature: "4/4", structure: [{ name: "INTRO", bars: 8 }], instrumentation: [{ name: "lead" }], instrumental: true },
    script: "from scoremill import Song\n",
    scriptFile: "scores/c1/compose.py",
    midiFile: "scores/c1/score.mid",
    midiUrl: "http://localhost/dsh-game-material-master/music-assets/a2/scores/c1/score.mid",
    audioFile: "scores/c1/preview.mp3",
    audioUrl: "http://localhost/dsh-game-material-master/music-assets/a2/scores/c1/preview.mp3",
    audioRenderer: "builtin",
    midi: { duration: 32, bars: 24, tempo: 150, timeSignature: "4/4", tracks: 1, channels: 2, notes: 120 },
    status: "ready",
    approved: false,
    createdAt: 1,
    updatedAt: 1
  }],
  stages: { compose: { status: "done" }, generate: { status: "idle" }, edit: { status: "idle" }, export: { status: "idle" } },
  songs: [],
  versions: [],
  tools: [],
  exports: [],
  log: []
};
const composeJobTree = renderMusic([
  0, null, composeConfig, [{ id: "a2", name: "战斗曲", workflow: "compose", songsReady: 0, songsTotal: 0, versions: 0, compositions: 1, updatedAt: 1, busy: false }], "a2", composeJob, null, false, false, "compose", "prompt", "", "", "", "", "", true, "", "auto", false, null,
  "c1", [0.1, 0.4, 1], false, false,
  { start: 0, end: 32, gainDb: 0, fadeIn: 0, fadeOut: 0, normalize: false, lufs: -14, truePeak: -1, format: "mp3", bitrate: 192 },
  null, "", false, false, null, null, null, false, false
]);
check("★ 谱曲卡出现", byTestId(composeJobTree, "music-score") !== undefined);
check("★ 谱曲方案与段落出现", textOf(composeJobTree).includes("前 8 小节压抑") && textOf(composeJobTree).includes("INTRO 8小节"));
check("★ 谱曲版本卡出现", byTestId(composeJobTree, "music-score-c1") !== undefined);
check("★ 谱曲版本有 MIDI 下载 / 试听 / Suno 按钮", textOf(composeJobTree).includes("下载 MIDI") && textOf(composeJobTree).includes("用这首音频生成 Suno 正式版") && textOf(composeJobTree).includes("导出乐谱包"));
const scorePlayBtn = byPlayerTestId(composeJobTree, "music-score-play-c1");
check(
  "★ 谱曲试听走 assetBase 相对路径（统一播放栏，卡片上不再嵌原生 audio）",
  scorePlayBtn !== undefined &&
    String(scorePlayBtn.props?.src).startsWith("/dsh-game-material-master/music-assets/a2/scores/c1/") &&
    [...nodes(byTestId(composeJobTree, "music-score-c1"))].every((node) => node.type !== "audio"),
  String(scorePlayBtn?.props?.src)
);
check("★ 谱曲版本可查看 compose.py", textOf(composeJobTree).includes("查看 compose.py"));
const submitSunoSource = source.slice(source.indexOf("const submitScoreToSuno"), source.indexOf("const exportScore"));
check(
  "★ Suno 提交后用 loadJob 刷新（旧快照晚到会覆盖成「没歌」，切走再回来才恢复）",
  submitSunoSource.includes("await loadJob(job.id)") && !submitSunoSource.includes("setJob(await api.getMusicJob"),
  submitSunoSource.slice(0, 120)
);
const pollBlock = source.slice(source.indexOf("// 有任务在跑时轮询"), source.indexOf("const selectedSong"));
check(
  "★ 任务轮询用 setInterval 且不依赖 updatedAt（否则只刷新一次就停住）",
  pollBlock.includes("setInterval") && pollBlock.includes("void loadJob(jobId)") && !pollBlock.includes("job?.updatedAt"),
  pollBlock.slice(0, 160)
);

// ── 行为测试：可控延迟的轮询 / 切换 / 新建 / 侧栏同步 ────────────────────
section("4c) 行为测试：可控延迟（新建 / 切换 / 轮询 / 侧栏同步）");
{
  const deferred = () => {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const activeIntervals = new Map();
  let nextIntervalId = 1;
  windowStub.setInterval = (fn, ms) => {
    const id = nextIntervalId++;
    activeIntervals.set(id, { fn, ms });
    return id;
  };
  windowStub.clearInterval = (id) => {
    activeIntervals.delete(id);
  };
  const fireIntervals = () => {
    for (const entry of [...activeIntervals.values()]) entry.fn();
  };

  function createHookedReact() {
    const slots = [];
    let cursor = 0;
    let Component = null;
    let componentProps = null;
    let tree = null;
    let mounted = false;
    let disposed = false;
    let flushing = false;
    let renderQueued = false;
    let pendingEffects = [];

    const sameDeps = (a, b) => {
      if (a === undefined || b === undefined) return false;
      if (a.length !== b.length) return false;
      for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
      return true;
    };

    let scheduleRender = () => {};
    const useEffectImpl = (fn, deps) => {
      const index = cursor++;
      let slot = slots[index];
      if (slot === undefined) {
        slot = { kind: "effect", deps: undefined, cleanup: undefined };
        slots[index] = slot;
      }
      if (slot.kind !== "effect") throw new Error(`hook 顺序变了：slot ${index} 不是 effect`);
      if (!sameDeps(slot.deps, deps)) {
        slot.deps = deps;
        pendingEffects.push({ fn, slot });
      }
    };
    const react = {
      Fragment: Symbol.for("react.fragment"),
      createElement(type, props, ...children) {
        return { type, props: props ?? {}, children };
      },
      useState(initial) {
        const index = cursor++;
        let slot = slots[index];
        if (slot === undefined) {
          const value = typeof initial === "function" ? initial() : initial;
          slot = { kind: "state", value, setter: null };
          slot.setter = (action) => {
            const prev = slot.value;
            const next = typeof action === "function" ? action(prev) : action;
            if (Object.is(prev, next)) return;
            slot.value = next;
            scheduleRender();
          };
          slots[index] = slot;
        }
        if (slot.kind !== "state") throw new Error(`hook 顺序变了：slot ${index} 不是 state`);
        return [slot.value, slot.setter];
      },
      useRef(initial) {
        const index = cursor++;
        let slot = slots[index];
        if (slot === undefined) {
          slot = { kind: "ref", current: initial };
          slots[index] = slot;
        }
        if (slot.kind !== "ref") throw new Error(`hook 顺序变了：slot ${index} 不是 ref`);
        return slot;
      },
      useCallback(fn, deps) {
        const index = cursor++;
        let slot = slots[index];
        if (slot === undefined || slot.kind !== "callback" || !sameDeps(slot.deps, deps)) {
          slot = { kind: "callback", deps, value: fn };
          slots[index] = slot;
        }
        return slot.value;
      },
      useMemo(fn, deps) {
        const index = cursor++;
        let slot = slots[index];
        if (slot === undefined || slot.kind !== "memo" || !sameDeps(slot.deps, deps)) {
          slot = { kind: "memo", deps, value: fn() };
          slots[index] = slot;
        }
        return slot.value;
      },
      useEffect: useEffectImpl,
      useLayoutEffect: useEffectImpl,
      useContext() {
        return undefined;
      }
    };

    const runEffects = (effects) => {
      for (const entry of effects) {
        if (disposed) break;
        if (typeof entry.slot.cleanup === "function") {
          const cleanup = entry.slot.cleanup;
          entry.slot.cleanup = undefined;
          cleanup();
        }
        const result = entry.fn();
        entry.slot.cleanup = typeof result === "function" ? result : undefined;
      }
    };
    const renderOnce = () => {
      cursor = 0;
      const effects = [];
      pendingEffects = effects;
      tree = Component(componentProps);
      pendingEffects = [];
      runEffects(effects);
    };
    const flush = () => {
      if (flushing || disposed) return;
      flushing = true;
      try {
        let guard = 0;
        while (renderQueued && !disposed) {
          if (guard++ > 100) throw new Error("渲染次数过多（可能状态死循环）");
          renderQueued = false;
          renderOnce();
        }
      } finally {
        flushing = false;
      }
    };
    scheduleRender = () => {
      if (!mounted || disposed) return;
      renderQueued = true;
      if (flushing) return;
      flush();
    };
    const runtime = {
      mount(comp, props) {
        Component = comp;
        componentProps = props;
        mounted = true;
        renderQueued = true;
        flush();
      },
      unmount() {
        if (disposed) return;
        disposed = true;
        for (const slot of slots) {
          if (slot.kind === "effect" && typeof slot.cleanup === "function") {
            const cleanup = slot.cleanup;
            slot.cleanup = undefined;
            cleanup();
          }
        }
      },
      getTree() {
        return tree;
      }
    };
    return { react, runtime };
  }

  const makeBridge = () => {
    const sessions = {
      create: async () => "s-behavior",
      retain: () => ({
        ready: Promise.resolve(),
        binding: {
          session: {
            beginSubmission: () => ({ requestId: "r-behavior", abandon() {} }),
            prompt: async () => ({ ok: true })
          }
        },
        release() {}
      })
    };
    const workspace = { openSession() {} };
    const ctx = {
      get: (name) => (name === "sessions" ? sessions : name === "uiWorkspace" ? workspace : undefined),
      inject: (_names, fn) => fn(ctx)
    };
    return ctx;
  };

  const newBehavior = () => {
    const { react, runtime } = createHookedReact();
    const behaviorBundle = LOADED[0].factory((name) => {
      if (name === "react") return react;
      throw new Error(`未预期的 require(${name})`);
    });
    const TB = behaviorBundle.__test;
    TB.attachSessionBridge(makeBridge());
    activeIntervals.clear();
    return { TB, runtime };
  };

  const makeBehaviorApi = (initialHandlers) => {
    const calls = [];
    const state = { handlers: { ...initialHandlers } };
    const api = new Proxy({}, {
      get(_target, prop) {
        const name = String(prop);
        return (...args) => {
          calls.push({ name, args });
          const handler = state.handlers[name];
          if (typeof handler === "function") return Promise.resolve(handler(...args));
          return Promise.resolve({});
        };
      }
    });
    return { api, calls, state };
  };

  const makeJob = (id, overrides = {}) => ({
    module: "music",
    id,
    name: `任务 ${id}`,
    assetBase: `/dsh-game-material-master/music-assets/${id}/`,
    busy: false,
    workflow: "generate",
    reviewMode: "auto",
    createdAt: 1,
    updatedAt: 1,
    songsReady: 0,
    songsTotal: 0,
    source: { kind: "prompt", prompt: "idea", lyrics: "", note: "", title: "", tags: "", instrumental: false },
    settings: { engine: "suno", mode: "prompt", model: "chirp-v6" },
    stages: { generate: { status: "idle" }, edit: { status: "idle" }, export: { status: "idle" } },
    generations: [],
    songs: [],
    versions: [],
    compositions: [],
    tools: [],
    exports: [],
    log: [],
    ...overrides
  });
  const makeSummary = (id, overrides = {}) => ({
    id,
    name: `任务 ${id}`,
    createdAt: 1,
    updatedAt: 1,
    workflow: "generate",
    songsReady: 0,
    songsTotal: 0,
    versions: 0,
    compositions: 0,
    engines: [],
    busy: false,
    reviewMode: "auto",
    ...overrides
  });
  const clickButtonByText = (tree, text, index = 0) => {
    const candidates = [...nodes(tree)].filter((node) => typeof node.props?.onClick === "function" && textOf(node) === text);
    if (candidates.length <= index) throw new Error(`找不到按钮：${text}#${index}`);
    candidates[index].props.onClick();
  };
  const jobRowOf = (tree, id) => [...nodes(tree)].find((node) => node.props?.id === id && typeof node.props?.onSelect === "function");
  const selectJobRow = (tree, id) => {
    const row = jobRowOf(tree, id);
    if (row === undefined) throw new Error(`找不到任务行：${id}`);
    row.props.onSelect(id);
  };

  // ① 新建音乐：清掉 jobId、让在途请求失效；旧轮询晚到不能夺回选择。
  {
    const { TB, runtime } = newBehavior();
    const poll = deferred();
    let jobCalls = 0;
    const jobA = makeJob("a1", { name: "旧任务", busy: true });
    const { api } = makeBehaviorApi({
      getConfig: () => config,
      listMusicJobs: () => ({ jobs: [makeSummary("a1", { name: "旧任务", busy: true })] }),
      getMusicJob: () => {
        jobCalls++;
        return jobCalls === 1 ? jobA : poll.promise;
      }
    });
    runtime.mount(TB.MusicModule, { api });
    await settle();
    selectJobRow(runtime.getTree(), "a1");
    await settle();
    check("行为：选中任务后主视图显示任务名", textOf(runtime.getTree()).includes("旧任务"));
    check("行为：busy 任务注册轮询定时器", activeIntervals.size === 1, `intervals=${activeIntervals.size}`);
    fireIntervals();
    clickButtonByText(runtime.getTree(), "新建音乐", 0);
    await settle();
    const afterNew = runtime.getTree();
    check(
      "行为：新建音乐清掉 jobId 并显示创建卡",
      byTestId(afterNew, "music-create") !== undefined &&
        jobRowOf(afterNew, "a1")?.props?.active === false &&
        !textOf(afterNew).includes("旧任务")
    );
    poll.resolve(jobA);
    await settle();
    const afterStale = runtime.getTree();
    check(
      "行为：旧轮询晚到不能夺回选择",
      byTestId(afterStale, "music-create") !== undefined &&
        jobRowOf(afterStale, "a1")?.props?.active === false &&
        !textOf(afterStale).includes("旧任务")
    );
    runtime.unmount();
  }

  // ② 切换任务时，旧任务的轮询定时器不能抢回选择。
  {
    const { TB, runtime } = newBehavior();
    const switchDeferred = deferred();
    const stalePoll = deferred();
    let jobCalls = 0;
    const jobA = makeJob("a1", { name: "任务 a1", busy: true });
    const jobB = makeJob("a2", { name: "任务 a2", busy: false });
    const { api, calls } = makeBehaviorApi({
      getConfig: () => config,
      listMusicJobs: () => ({ jobs: [makeSummary("a1", { name: "任务 a1", busy: true }), makeSummary("a2", { name: "任务 a2", busy: false })] }),
      getMusicJob: ({ jobId }) => {
        jobCalls++;
        if (jobId === "a2") return switchDeferred.promise;
        if (jobCalls === 1) return jobA;
        return stalePoll.promise;
      }
    });
    runtime.mount(TB.MusicModule, { api });
    await settle();
    selectJobRow(runtime.getTree(), "a1");
    await settle();
    check("行为：切换前在 a1 并开始轮询", textOf(runtime.getTree()).includes("任务 a1") && activeIntervals.size === 1);
    selectJobRow(runtime.getTree(), "a2");
    const callsAfterSelect = calls.length;
    fireIntervals();
    switchDeferred.resolve(jobB);
    await settle();
    stalePoll.resolve(jobA);
    await settle();
    const finalTree = runtime.getTree();
    const lateA1 = calls.slice(callsAfterSelect).filter((call) => call.name === "getMusicJob" && call.args?.[0]?.jobId === "a1");
    check("行为：切换任务时旧轮询不再发请求打断", lateA1.length === 0, `late=${lateA1.length}`);
    check(
      "行为：切换任务最终停在用户选的任务",
      textOf(finalTree).includes("任务 a2") &&
        jobRowOf(finalTree, "a2")?.props?.active === true &&
        jobRowOf(finalTree, "a1")?.props?.active === false
    );
    runtime.unmount();
  }

  // ③ 生成完成后，轮询回来的 summary 要同步侧栏数字。
  {
    const { TB, runtime } = newBehavior();
    const poll = deferred();
    let jobCalls = 0;
    const jobA = makeJob("a1", { name: "任务 a1", busy: true });
    const done = makeJob("a1", {
      name: "任务 a1",
      busy: false,
      songsReady: 2,
      songsTotal: 2,
      songs: [
        { id: "s1", status: "succeeded", title: "一", engine: "suno", duration: 2 },
        { id: "s2", status: "succeeded", title: "二", engine: "suno", duration: 2 }
      ],
      versions: [{ id: "v1", songId: "s1", label: "裁剪", status: "ready", format: "mp3", duration: 2, file: "versions/v1.mp3" }]
    });
    const { api } = makeBehaviorApi({
      getConfig: () => config,
      listMusicJobs: () => ({ jobs: [makeSummary("a1", { name: "任务 a1", busy: true })] }),
      getMusicJob: () => {
        jobCalls++;
        return jobCalls === 1 ? jobA : poll.promise;
      }
    });
    runtime.mount(TB.MusicModule, { api });
    await settle();
    selectJobRow(runtime.getTree(), "a1");
    await settle();
    check(
      "行为：生成前侧栏显示 0/0 与 0 个版本",
      jobRowOf(runtime.getTree(), "a1")?.props?.meta === "0/0 首 · 0 个版本",
      String(jobRowOf(runtime.getTree(), "a1")?.props?.meta)
    );
    fireIntervals();
    poll.resolve(done);
    await settle();
    const after = runtime.getTree();
    check(
      "行为：轮询拿到生成完成结果后侧栏数字同步",
      jobRowOf(after, "a1")?.props?.meta === "2/2 首 · 1 个版本",
      String(jobRowOf(after, "a1")?.props?.meta)
    );
    check("行为：任务完成后轮询自动停止", activeIntervals.size === 0, `intervals=${activeIntervals.size}`);
    runtime.unmount();
  }

  // ④ 表单新建：旧任务的在途轮询同样不能把选择夺回旧任务。
  {
    const { TB, runtime } = newBehavior();
    const createDeferred = deferred();
    const poll = deferred();
    let jobCalls = 0;
    const jobA = makeJob("a1", { name: "任务 a1", busy: true });
    const created = makeJob("a2", { name: "新任务", busy: false });
    const { api, calls } = makeBehaviorApi({
      getConfig: () => config,
      listMusicJobs: () => ({ jobs: [makeSummary("a1", { name: "任务 a1", busy: true })] }),
      getMusicJob: () => {
        jobCalls++;
        return jobCalls === 1 ? jobA : poll.promise;
      },
      createMusicJob: () => createDeferred.promise
    });
    runtime.mount(TB.MusicModule, { api });
    await settle();
    selectJobRow(runtime.getTree(), "a1");
    await settle();
    clickButtonByText(runtime.getTree(), "新建音乐", 1);
    await settle();
    const promptNode = byTestId(runtime.getTree(), "music-prompt");
    check("行为：任务页「新建音乐」展开创建卡", promptNode !== undefined);
    promptNode.props.onChange({ target: { value: "新的灵感" } });
    byTestId(runtime.getTree(), "music-submit").props.onClick();
    await settle();
    fireIntervals();
    createDeferred.resolve(created);
    await settle();
    poll.resolve(jobA);
    await settle();
    const finalTree = runtime.getTree();
    check("行为：新建任务确实调用 createMusicJob", calls.some((call) => call.name === "createMusicJob"));
    check(
      "行为：表单新建后旧轮询晚到不能夺回选择",
      textOf(finalTree).includes("新任务") &&
        jobRowOf(finalTree, "a2")?.props?.active === true &&
        jobRowOf(finalTree, "a1")?.props?.active === false &&
        !textOf(finalTree).includes("任务 a1")
    );
    runtime.unmount();
  }

  // ⑤ 同一任务轮询慢于 4 秒：pending 防重叠，不能把成功结果都当作过期丢掉。
  {
    const { TB, runtime } = newBehavior();
    const slow = deferred();
    let jobCalls = 0;
    const jobA = makeJob("a1", { name: "任务 a1", busy: true });
    const done = makeJob("a1", {
      name: "任务 a1",
      busy: true,
      songsReady: 1,
      songsTotal: 1,
      songs: [{ id: "s1", status: "succeeded", title: "一", engine: "suno", duration: 2 }]
    });
    const { api, calls } = makeBehaviorApi({
      getConfig: () => config,
      listMusicJobs: () => ({ jobs: [makeSummary("a1", { name: "任务 a1", busy: true })] }),
      getMusicJob: () => {
        jobCalls++;
        return jobCalls === 1 ? jobA : slow.promise;
      }
    });
    runtime.mount(TB.MusicModule, { api });
    await settle();
    selectJobRow(runtime.getTree(), "a1");
    await settle();
    fireIntervals();
    fireIntervals();
    fireIntervals();
    const a1Requests = () => calls.filter((call) => call.name === "getMusicJob" && call.args?.[0]?.jobId === "a1");
    check("行为：慢轮询未返回前定时器不重复发请求", a1Requests().length === 2, `getMusicJob=${a1Requests().length}`);
    slow.resolve(done);
    await settle();
    const after = runtime.getTree();
    check(
      "行为：慢轮询结果仍能生效并同步侧栏",
      jobRowOf(after, "a1")?.props?.meta === "1/1 首 · 0 个版本" && textOf(after).includes("1/1 首就绪 · 0 个版本"),
      String(jobRowOf(after, "a1")?.props?.meta)
    );
    fireIntervals();
    check("行为：慢轮询返回后定时器可以继续下一轮", a1Requests().length === 3, `getMusicJob=${a1Requests().length}`);
    runtime.unmount();
  }

  // ⑥ 切换任务失败：恢复 A 的视图，A 的刷新 / 轮询仍可用。
  {
    const { TB, runtime } = newBehavior();
    const failSwitch = deferred();
    let a1Calls = 0;
    const jobA = makeJob("a1", { name: "任务 a1", busy: true });
    const refreshedA = makeJob("a1", {
      name: "任务 a1",
      busy: false,
      songsReady: 1,
      songsTotal: 1,
      songs: [{ id: "s1", status: "succeeded", title: "一", engine: "suno", duration: 2 }]
    });
    const { api } = makeBehaviorApi({
      getConfig: () => config,
      listMusicJobs: () => ({ jobs: [makeSummary("a1", { name: "任务 a1", busy: true }), makeSummary("a2", { name: "任务 a2", busy: false })] }),
      getMusicJob: ({ jobId }) => {
        if (jobId === "a2") return failSwitch.promise;
        a1Calls++;
        return a1Calls === 1 ? jobA : refreshedA;
      }
    });
    runtime.mount(TB.MusicModule, { api });
    await settle();
    selectJobRow(runtime.getTree(), "a1");
    await settle();
    selectJobRow(runtime.getTree(), "a2");
    failSwitch.reject(new Error("B 加载失败"));
    await settle();
    const afterFail = runtime.getTree();
    check(
      "行为：切换任务失败后仍停在 A",
      textOf(afterFail).includes("任务 a1") &&
        textOf(afterFail).includes("B 加载失败") &&
        jobRowOf(afterFail, "a1")?.props?.active === true &&
        jobRowOf(afterFail, "a2")?.props?.active === false
    );
    fireIntervals();
    await settle();
    const afterResume = runtime.getTree();
    check(
      "行为：切换失败后 A 的轮询仍可继续刷新",
      a1Calls === 2 &&
        jobRowOf(afterResume, "a1")?.props?.meta === "1/1 首 · 0 个版本" &&
        activeIntervals.size === 0,
      `a1Calls=${a1Calls} intervals=${activeIntervals.size}`
    );
    runtime.unmount();
  }

  // ⑦ 已有生成保护：缺 Key / 被 blocker 拦住时绝不创建任务。
  {
    const { TB, runtime } = newBehavior();
    const blockedConfig = { ...config, musicBlocker: "还没配置谱乐 AI Key" };
    const { api, calls } = makeBehaviorApi({
      getConfig: () => blockedConfig,
      listMusicJobs: () => ({ jobs: [] })
    });
    runtime.mount(TB.MusicModule, { api });
    await settle();
    const promptNode = byTestId(runtime.getTree(), "music-prompt");
    promptNode.props.onChange({ target: { value: "只想测试拦截" } });
    byTestId(runtime.getTree(), "music-submit").props.onClick();
    await settle();
    check(
      "行为：缺 Key 时提交被生成保护拦下（不创建任务）",
      calls.every((call) => call.name !== "createMusicJob") && textOf(runtime.getTree()).includes("还没配置谱乐 AI Key")
    );
    runtime.unmount();
  }

  // ⑧ 版本试听：点版本播放后切换底部播放栏与高亮，但不改变正在编辑的原曲。
  {
    const { TB, runtime } = newBehavior();
    const versionJob = makeJob("a1", {
      name: "版本试听",
      songsReady: 1,
      songsTotal: 1,
      songs: [{ id: "s1", status: "succeeded", title: "原曲", engine: "suno", modelName: "chirp-v6", duration: 3, file: "songs/s1.mp3", coverFile: "songs/c.jpg" }],
      versions: [{ id: "v1", songId: "s1", label: "裁剪版", status: "ready", format: "mp3", duration: 2, preview: true, by: "human", file: "versions/v1.mp3", url: "" }]
    });
    const { api } = makeBehaviorApi({
      getConfig: () => config,
      listMusicJobs: () => ({ jobs: [makeSummary("a1", { name: "版本试听", songsReady: 1, songsTotal: 1, versions: 1 })] }),
      getMusicJob: () => versionJob
    });
    runtime.mount(TB.MusicModule, { api });
    await settle();
    selectJobRow(runtime.getTree(), "a1");
    await settle();
    const loaded = runtime.getTree();
    check(
      "行为：任务加载后原曲是当前试听源",
      textOf(byTestId(loaded, "music-player")).includes("原曲") && byTestId(loaded, "music-version-v1")?.props?.["data-active"] === "false"
    );
    byPlayerTestId(loaded, "music-version-play-v1").props.onClick();
    await settle();
    const switched = runtime.getTree();
    const switchedCard = byTestId(switched, "music-version-v1");
    check(
      "行为：点版本播放后版本卡高亮并标记「当前试听」",
      switchedCard?.props?.["data-active"] === "true" &&
        [...nodes(switchedCard)].some((node) => node.props?.text === "当前试听")
    );
    check(
      "行为：底部播放栏切到该版本，编辑器仍编辑原曲",
      textOf(byTestId(switched, "music-player")).includes("裁剪版") &&
        textOf(byTestId(switched, "music-editor")).includes("原曲")
    );
    runtime.unmount();
  }
}

// ── 功能管理 ────────────────────────────────────────────────────────────
section("5) 功能管理");
check("music 在可见模块里", T.visibleModulesOf([]).some((entry) => entry.key === "music"));
check("隐藏 music 后不在可见模块里", !T.visibleModulesOf(["music"]).some((entry) => entry.key === "music"));
check("normalizeHiddenKeys 保留 music", T.normalizeHiddenKeys(["music", "nope"]).includes("music"));

console.log("");
if (failures.length > 0) {
  console.error(`失败 ${failures.length} 项：${failures.join("、")}`);
  process.exit(1);
}
console.log(`共 ${checks} 项检查，全部通过。`);
