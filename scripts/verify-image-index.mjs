#!/usr/bin/env node
/**
 * 图片单张重试（runImageJob index）的宿主半区回归：纯本地、零计费。
 *
 * 起一个本地假生图服务端，钉住：
 *   - getImageJob 返回 supportsRunImageIndex 能力标记；
 *   - runImageJob({ index }) 只提交那一张（第 3 张重试不会重提前两张）；
 *   - 单张重试不改 settings.count、不动其他张；
 *   - index 校验：非负整数、必须存在、来源必须是 generated、与 count 互斥；
 *   - 同一张正在生成时再次提交被拒绝（kickImageItem 只启动一次）；
 *   - wire 的 runImageJob schema 保留 index 字段（不丢字段），并兼容 count。
 */

import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = await mkdtemp(join(tmpdir(), "dsh-gmm-image-index-"));
process.env.DSH_HOME = HOME;

const { Context } = await import("@deepseek-ai/cordis");
const plugin = await import("../lib/index.js");
const imagegen = await import("../lib/imagegen.js");
const { encodePng } = await import("../lib/png.js");
const { METHODS } = await import("../lib/wire.js");

const failures = [];
let checks = 0;
function check(name, ok, detail) {
  checks++;
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  if (!ok) failures.push(name);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

async function waitFor(fn, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await fn()) return true;
    await sleep(30);
  }
  return false;
}

async function rejects(fn, pattern) {
  try {
    await fn();
    return false;
  } catch (error) {
    return pattern.test(String(error?.message ?? error));
  }
}

/** 2×2 的小 PNG。 */
const PNG_B64 = encodePng(Buffer.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 0, 255]), 2, 2).toString("base64");

const received = [];
let holdPromise = null;
let releaseHold = null;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "POST" && url.pathname.endsWith("/images/generations")) {
    received.push(url.pathname);
    await readBody(req);
    if (holdPromise !== null) await holdPromise;
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ data: [{ b64_json: PNG_B64 }] }));
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: { message: `unexpected path ${url.pathname}` } }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;
const armHold = () => {
  holdPromise = new Promise((resolve) => {
    releaseHold = resolve;
  });
};
const dropHold = () => {
  if (releaseHold !== null) releaseHold();
  releaseHold = null;
  holdPromise = null;
};

let code = 1;
try {
  const ctx = new Context();
  ctx.provide("typert", { register: () => () => {} });
  ctx.provide("webServer", { register: () => () => {} });
  plugin.apply(ctx);
  const studio = ctx.get("gameStudio");
  check("gameStudio 已挂载", studio !== undefined && typeof studio.runImageJob === "function");

  // ── wire：index 必须进 schema，否则 typert 会静默丢掉它 ──────────────
  console.log("\nwire schema");
  {
    const spec = METHODS.find((entry) => entry.method === "runImageJob");
    const parsed = spec.payload.parse({ jobId: "i123456", index: 2 });
    check("runImageJob payload 保留 index", parsed.index === 2 && parsed.count === undefined, JSON.stringify(parsed));
    const parsedCount = spec.payload.parse({ jobId: "i123456", count: 3 });
    check("runImageJob payload 仍兼容 count", parsedCount.count === 3 && parsedCount.index === undefined, JSON.stringify(parsedCount));
  }

  // ── 本机假生图服务（OpenAI 兼容）──────────────────────────────────────
  await studio.saveConfig({
    imageProvider: "custom",
    customProtocol: "openai",
    customBaseUrl: `${ORIGIN}/custom`,
    customApiKey: "sk-local-test",
    customModel: "mock-image",
    customSize: "1024x1024",
    keyBackdrop: "color"
  });

  const created = await studio.createImageJob({ name: "单张重试回归" });
  const jobId = created.jobId;
  await studio.saveImageJob({ jobId, prompt: "一只测试猫", settings: { count: 5 } });
  const job = await imagegen.readImageJob(jobId);
  job.items = [
    { index: 0, status: "ready", source: "generated", file: "out/img-00.png", updatedAt: 111 },
    { index: 1, status: "ready", source: "generated", file: "out/img-01.png", updatedAt: 222 },
    { index: 2, status: "error", source: "generated", error: "上一次失败", updatedAt: 333 }
  ];
  await imagegen.writeImageJob(job);

  // ── 能力标记 ───────────────────────────────────────────────────────────
  console.log("\n能力标记");
  const view = await studio.getImageJob({ jobId });
  check("getImageJob 返回 supportsRunImageIndex", view.supportsRunImageIndex === true, String(view.supportsRunImageIndex));

  // ── 第 3 张重试只提交第 3 张 ──────────────────────────────────────────
  console.log("\n第 3 张重试");
  received.length = 0;
  const before = await studio.getImageJob({ jobId });
  armHold();
  const kicked = await studio.runImageJob({ jobId, index: 2 });
  check("按 index 提交单张被接受", kicked?.started === true, JSON.stringify(kicked));
  check("只向假服务端发出 1 个请求（前两张没被重提）", await waitFor(() => received.length === 1), `${received.length} 个`);
  check(
    "同一张正在生成时再次提交会被拒绝（kickImageItem 只启动一次）",
    await rejects(() => studio.runImageJob({ jobId, index: 2 }), /已经在生成中/),
    ""
  );
  dropHold();
  check(
    "第 3 张生成完成",
    await waitFor(async () => (await studio.getImageJob({ jobId })).items[2]?.status === "ready"),
    ""
  );
  await sleep(50);
  const after = await studio.getImageJob({ jobId });
  check("整个过程假服务端只收到 1 个请求（没有重提前两张）", received.length === 1, `${received.length} 个`);
  check(
    "前两张原样保留（updatedAt 没变）",
    after.items[0]?.updatedAt === before.items[0]?.updatedAt && after.items[1]?.updatedAt === before.items[1]?.updatedAt,
    `${after.items[0]?.updatedAt}/${after.items[1]?.updatedAt}`
  );
  check("第 3 张已生成成功并写入文件", after.items[2]?.status === "ready" && typeof after.items[2]?.file === "string", `${after.items[2]?.status} / ${after.items[2]?.file}`);
  check("单张重试不改 settings.count", after.settings.count === 5, String(after.settings.count));
  check(
    "日志只记了第 3 张的生成",
    after.log.some((entry) => /第 3 张生成完成/.test(entry.message)) &&
      after.log.length > before.log.length &&
      !after.log.slice(before.log.length).some((entry) => /第 [12] 张/.test(entry.message)),
    after.log.slice(before.log.length).map((entry) => entry.message).join(" | ")
  );

  // ── index 校验 ─────────────────────────────────────────────────────────
  console.log("\nindex 校验");
  const requestCount = received.length;
  check(
    "index 与 count 互斥",
    await rejects(() => studio.runImageJob({ jobId, index: 0, count: 2 }), /不能同时/),
    ""
  );
  check("index 必须是整数", await rejects(() => studio.runImageJob({ jobId, index: 1.5 }), /整数/));
  check("index 不能为负", await rejects(() => studio.runImageJob({ jobId, index: -1 }), /非负整数/));
  check("index 超出已有图片范围要拒绝", await rejects(() => studio.runImageJob({ jobId, index: 3 }), /没有第 4 张/));
  check("校验失败时没有发出任何生图请求", received.length === requestCount, `${received.length} vs ${requestCount}`);

  const uploadJob = await studio.createImageJob({ name: "上传图不可按 index 重生成" });
  await studio.saveImageJob({ jobId: uploadJob.jobId, prompt: "上传测试" });
  await studio.addImageItem({ jobId: uploadJob.jobId, name: "up.png", data: PNG_B64 });
  const uploadView = await studio.getImageJob({ jobId: uploadJob.jobId });
  check("上传图来源是 uploaded", uploadView.items[0]?.source === "uploaded", uploadView.items[0]?.source);
  check(
    "上传图不能用 index 重新生成",
    await rejects(() => studio.runImageJob({ jobId: uploadJob.jobId, index: 0 }), /上传的图片/),
    ""
  );
  check("上传图被拒绝时也没有发请求", received.length === requestCount, `${received.length} vs ${requestCount}`);

  console.log(`\n共 ${checks} 项检查，失败 ${failures.length} 项。`);
  if (failures.length > 0) {
    console.error(`失败项：${failures.join("、")}`);
  } else {
    console.log("图片单张重试回归全部通过。");
    code = 0;
  }
} catch (error) {
  console.error("\n测试本身崩溃：", error);
  code = 1;
} finally {
  dropHold();
  await new Promise((resolve) => server.close(resolve));
  await rm(HOME, { recursive: true, force: true });
}
process.exit(code);
