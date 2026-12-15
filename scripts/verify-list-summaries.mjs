/**
 * 列表摘要的缩略图 URL 回归（纯本地，不联网、不读详情、不计费）。
 *
 * 覆盖：七类宿主的 `preview` 字段只从已读到的任务/项目数据派生、路径对应真实产物、
 * 走 `assetBasePath`（反代路径前缀会带上）；没有产物时不给假 URL（地图/45°）。
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const HOME = await mkdtemp(join(tmpdir(), "dsh-gmm-list-"));
process.env.DSH_HOME = HOME;

const store = await import("../lib/store.js");
const imagegen = await import("../lib/imagegen.js");
const seqgen = await import("../lib/seqgen.js");
const riggen = await import("../lib/riggen.js");
const mapgen = await import("../lib/mapgen.js");
const isogen = await import("../lib/isogen.js");
const musicgen = await import("../lib/musicgen.js");
const links = await import("../lib/links.js");

const failures = [];
let checks = 0;
function check(name, ok, detail) {
  checks++;
  console.log(`  ${ok ? "✓" : "✗"} ${name}${detail === undefined ? "" : ` — ${detail}`}`);
  if (!ok) failures.push(name);
}
function encodeSegments(relative) {
  return relative.split("/").map(encodeURIComponent).join("/");
}

try {
  // 1) 八方向：正面图优先；反代前缀必须带进 URL。
  const project = await store.createProject("列表测试项目");
  await store.patchProject(project.id, (draft) => {
    draft.images.front = { status: "ready", file: "images/front.png", approved: false };
    draft.images.left = { status: "ready", file: "images/left.png", approved: false };
  });
  let projectSummary = (await store.listProjects()).find((entry) => entry.id === project.id);
  check(
    "八方向摘要：preview 指向正面角色图",
    projectSummary?.preview === `/dsh-game-material-master/assets/${project.id}/images/front.png`,
    String(projectSummary?.preview)
  );

  links.rememberClientOrigin("https://proxy.example", "/prefix");
  projectSummary = (await store.listProjects()).find((entry) => entry.id === project.id);
  check(
    "反代前缀：preview 自动带上应用路径前缀",
    projectSummary?.preview === `/prefix/dsh-game-material-master/assets/${project.id}/images/front.png`,
    String(projectSummary?.preview)
  );
  links.rememberClientOrigin("https://proxy.example", "");

  // 2) 图片：第一张 ready 的成品，优先 keyed；没有 keyed 也照样给预览（抠像可选）。
  const imageJob = await imagegen.createImageJob("列表测试图片");
  const imageRaw = await imagegen.readImageJob(imageJob.id);
  imageRaw.items = [
    { index: 0, status: "ready", file: "out/a.png", keyedFile: "keyed/a.png", source: "generated" },
    { index: 1, status: "ready", file: "out/b.png", source: "generated" }
  ];
  await imagegen.writeImageJob(imageRaw);
  let imageSummary = (await imagegen.listImageJobs()).find((entry) => entry.id === imageJob.id);
  check(
    "图片摘要：preview 指向第一张成品（优先抠像 PNG）",
    imageSummary?.preview === `/dsh-game-material-master/image-assets/${imageJob.id}/${encodeSegments("keyed/a.png")}`,
    String(imageSummary?.preview)
  );

  const imageNoKey = await imagegen.createImageJob("列表测试图片未抠像");
  const imageNoKeyRaw = await imagegen.readImageJob(imageNoKey.id);
  imageNoKeyRaw.items = [{ index: 0, status: "ready", file: "out/only.png", source: "generated" }];
  await imagegen.writeImageJob(imageNoKeyRaw);
  imageSummary = (await imagegen.listImageJobs()).find((entry) => entry.id === imageNoKey.id);
  check(
    "图片摘要：未抠像的任务也有 preview（不要求 keyed）",
    imageSummary?.preview === `/dsh-game-material-master/image-assets/${imageNoKey.id}/${encodeSegments("out/only.png")}`,
    String(imageSummary?.preview)
  );

  // 3) 序列帧：首帧优先 keyed，其次原始抽帧。
  const seqJob = await seqgen.createSequenceJob("列表测试序列帧");
  const seqRaw = await seqgen.readSequenceJob(seqJob.id);
  seqRaw.frames = { status: "ready", count: 2, files: ["frames/front/f00.png", "frames/front/f01.png"], keyed: ["keyed/front/f00.png"], approved: false };
  await seqgen.writeSequenceJob(seqRaw);
  let seqSummary = (await seqgen.listSequenceJobs()).find((entry) => entry.id === seqJob.id);
  check(
    "序列帧摘要：preview 指向首帧（优先抠像帧）",
    seqSummary?.preview === `/dsh-game-material-master/sequence-assets/${seqJob.id}/${encodeSegments("keyed/front/f00.png")}`,
    String(seqSummary?.preview)
  );

  // 4) 骨骼：原图（角色参考图）。
  const rigJob = await riggen.createRigJob("列表测试骨骼");
  const rigRaw = await riggen.readRigJob(rigJob.id);
  rigRaw.source = { file: "source/hero.png", name: "hero.png", width: 64, height: 64 };
  await riggen.writeRigJob(rigRaw);
  const rigSummary = (await riggen.listRigJobs()).find((entry) => entry.id === rigJob.id);
  check(
    "骨骼摘要：preview 指向 uploaded 原图",
    rigSummary?.preview === `/dsh-game-material-master/rig-assets/${rigJob.id}/${encodeSegments("source/hero.png")}`,
    String(rigSummary?.preview)
  );

  // 5) 地图 / 45°：没有 preview/map.png 时不得伪造路径；生成后给真实 URL。
  const mapProject = await mapgen.createMapProject("列表测试地图", { cols: 8, rows: 8 });
  let mapSummary = (await mapgen.listMapProjects()).find((entry) => entry.id === mapProject.id);
  check("地图摘要：还没预览时不返回假 preview", mapSummary !== undefined && mapSummary.preview === undefined, String(mapSummary?.preview));
  await mkdir(join(mapgen.mapProjectDir(mapProject.id), "preview"), { recursive: true });
  await writeFile(join(mapgen.mapProjectDir(mapProject.id), "preview", "map.png"), Buffer.from([]));
  mapSummary = (await mapgen.listMapProjects()).find((entry) => entry.id === mapProject.id);
  check(
    "地图摘要：preview 指向 preview/map.png",
    mapSummary?.preview === `/dsh-game-material-master/map-assets/${mapProject.id}/preview/map.png`,
    String(mapSummary?.preview)
  );

  const isoProject = await isogen.createIsoProject("列表测试45", { cols: 8, rows: 8 });
  let isoSummary = (await isogen.listIsoProjects()).find((entry) => entry.id === isoProject.id);
  check("45° 摘要：还没预览时不返回假 preview", isoSummary !== undefined && isoSummary.preview === undefined, String(isoSummary?.preview));
  await mkdir(join(isogen.isoProjectDir(isoProject.id), "preview"), { recursive: true });
  await writeFile(join(isogen.isoProjectDir(isoProject.id), "preview", "map.png"), Buffer.from([]));
  isoSummary = (await isogen.listIsoProjects()).find((entry) => entry.id === isoProject.id);
  check(
    "45° 摘要：preview 指向 preview/map.png",
    isoSummary?.preview === `/dsh-game-material-master/iso-assets/${isoProject.id}/preview/map.png`,
    String(isoSummary?.preview)
  );

  // 6) 音乐：已完成歌曲的封面。
  const musicJob = await musicgen.createMusicJob({ name: "列表测试音乐" });
  const musicRaw = await musicgen.readMusicJob(musicJob.id);
  musicRaw.songs.push({
    id: "s1",
    generationId: "g1",
    engine: "suno",
    status: "succeeded",
    coverFile: "songs/s1-cover.jpg",
    createdAt: Date.now(),
    updatedAt: Date.now()
  });
  await musicgen.writeMusicJob(musicRaw);
  const musicSummary = (await musicgen.listMusicJobs()).find((entry) => entry.id === musicJob.id);
  check(
    "音乐摘要：preview 指向第一首已完成歌曲的封面",
    musicSummary?.preview === `/dsh-game-material-master/music-assets/${musicJob.id}/${encodeSegments("songs/s1-cover.jpg")}`,
    String(musicSummary?.preview)
  );
} finally {
  await rm(HOME, { recursive: true, force: true });
}

console.log("");
if (failures.length > 0) {
  console.error(`失败 ${failures.length} 项：${failures.join("、")}`);
  process.exit(1);
}
console.log(`共 ${checks} 项检查，全部通过。`);
