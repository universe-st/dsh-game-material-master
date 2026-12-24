/**
 * 八方向定义与默认提示词。
 *
 * ── 方位约定 ──────────────────────────────────────────────────────────────
 * 这是 RPG 地图上的八方向行走，不是「抬头 / 低头」。约定画面上方为北：
 *
 *   N  北  = 屏幕上方  = 背对镜头，看不到脸
 *   NE 东北 = 屏幕右上  = 四分之三背面，看不到脸
 *   E  东  = 屏幕右侧  = 右侧脸
 *   SE 东南 = 屏幕右下  = 四分之三正面，看得见脸
 *   S  南  = 屏幕下方  = 正对镜头，完整正脸
 *   SW 西南 = 屏幕左下  = 四分之三正面，看得见脸
 *   W  西  = 屏幕左侧  = 左侧脸
 *   NW 西北 = 屏幕左上  = 四分之三背面，看不到脸
 *
 * 「看不见脸 / 侧脸 / 看得见脸」完全由 Y 轴朝向决定：朝北（屏幕上方）走就是
 * 背对镜头。提示词必须把**转身**和**视线**分开写——只说「朝左上方」时模型
 * 经常理解成抬头仰视，这是上一版提示词的毛病。
 *
 * ── 生成顺序 ──────────────────────────────────────────────────────────────
 * DIRECTIONS 的数组顺序 = 生成顺序（依赖顺序），同层内可并发：
 *   1. front   ← 源图
 *   2. back    ← front
 *   3. downLeft / downRight   ← front
 *   4. upLeft / upRight       ← back
 *   5. left / right           ← front + back
 */

import {
  DEFAULT_KEY_COLOR,
  applyBackdropToPrompt,
  applyKeyColorToPrompt,
  normalizeBackdropMode,
  type BackdropMode,
  type KeyColorLang
} from "./keycolor.js";

export type Compass = "N" | "NE" | "E" | "SE" | "S" | "SW" | "W" | "NW";

/**
 * 提示词语言。取值就是 DSH 的语言 id（zh / en）——界面语言跟着它走，
 * 内置默认提示词也跟着它走，两者不会各说各话。
 */
export type PromptLang = "zh" | "en";

/** 把任意输入规整成提示词语言；认不出来的一律按中文。 */
export function normalizePromptLang(value: unknown): PromptLang {
  return typeof value === "string" && value.trim().toLowerCase().startsWith("en") ? "en" : "zh";
}

export interface DirectionDef {
  /** 节点键，同时用作文件名与远程调用参数。 */
  key: string;
  /** 罗盘方位。 */
  compass: Compass;
  /** 界面上的中文名。 */
  label: string;
  /** 一句话朝向，插进生图提示词的 {facing}。只描述转身，不描述视线方向。 */
  facing: string;
  /** 脸部 / 身体可见部位，插进生图提示词的 {visibility}。 */
  visibility: string;
  /** `facing` 的英文版（默认提示词按语言取用）。 */
  facingEn: string;
  /** `visibility` 的英文版。 */
  visibilityEn: string;
  /** 参考图来源：`source`（用户源图）或其它方向的 key。 */
  refs: string[];
}

export const DIRECTIONS: DirectionDef[] = [
  {
    key: "front",
    compass: "S",
    label: "南 · 正对镜头",
    facing: "角色向正南行走（约定：画面上方为北、下方为南），正面朝着镜头迎面走来。",
    visibility: "完整正脸：双眼、鼻子、嘴全部清晰可见，双眼平视正前方（镜头）、不斜视。身体正对镜头，不要侧身。",
    facingEn: "The character walks due south (convention: the top of the image is north, the bottom is south), walking straight toward the camera with the front of the body facing the lens.",
    visibilityEn: "Full front view: both eyes, nose and mouth all clearly visible, both eyes looking straight ahead (at the camera) with no side-glancing. The body faces the camera straight on; do not turn the body sideways.",
    refs: ["source"]
  },
  {
    key: "back",
    compass: "N",
    label: "北 · 背对镜头",
    facing: "角色向正北行走（画面上方为北），背对镜头向画面深处走去。",
    visibility: "完全看不到脸：镜头拍到的是**正背面**——后脑勺、头发后侧与平整的后背。不得出现眼睛、鼻子、嘴或任何五官。也不要侧身。",
    facingEn: "The character walks due north (the top of the image is north), walking away from the camera toward the depth of the image with its back to the lens.",
    visibilityEn: "The face is completely invisible: the camera captures a **straight back view** - the back of the head, the rear of the hair and the flat back. No eyes, nose, mouth or any facial features may appear. Do not turn the body sideways either.",
    refs: ["front"]
  },
  {
    key: "downLeft",
    compass: "SW",
    label: "西南 · 四分之三正面",
    facing: "角色向西南行走（约定：画面左下方为西南），身体绕竖轴转向镜头的左前方约 45 度。",
    visibility: "能看到正脸，但脸和身体一起明显转向画面左侧约 45 度（四分之三正面）：双眼都可见，右耳比左耳更靠近镜头，鼻尖指向画面左下，视线沿行进方向看向画面左下、不看镜头。不要正对镜头。",
    facingEn: "The character walks southwest (convention: the lower-left of the image is southwest), the body rotating around the vertical axis about 45 degrees to the camera's front-left.",
    visibilityEn: "The front of the face is visible, but the face and body are both clearly turned about 45 degrees toward the left side of the image (a three-quarter front view): both eyes are visible, the right ear is closer to the camera than the left ear, the tip of the nose points toward the lower-left of the image, and the gaze follows the walking direction toward the lower-left of the image, not looking at the camera. Do not face the camera straight on.",
    refs: ["front"]
  },
  {
    key: "downRight",
    compass: "SE",
    label: "东南 · 四分之三正面",
    facing: "角色向东南行走（约定：画面右下方为东南），身体绕竖轴转向镜头的右前方约 45 度。",
    visibility: "能看到正脸，但脸和身体一起明显转向画面右侧约 45 度（四分之三正面）：双眼都可见，左耳比右耳更靠近镜头，鼻尖指向画面右下，视线沿行进方向看向画面右下、不看镜头。不要正对镜头。",
    facingEn: "The character walks southeast (convention: the lower-right of the image is southeast), the body rotating around the vertical axis about 45 degrees to the camera's front-right.",
    visibilityEn: "The front of the face is visible, but the face and body are both clearly turned about 45 degrees toward the right side of the image (a three-quarter front view): both eyes are visible, the left ear is closer to the camera than the right ear, the tip of the nose points toward the lower-right of the image, and the gaze follows the walking direction toward the lower-right of the image, not looking at the camera. Do not face the camera straight on.",
    refs: ["front"]
  },
  {
    key: "upLeft",
    compass: "NW",
    label: "西北 · 四分之三背面",
    facing: "角色向西北行走（画面左上方为西北），背对镜头，身体绕竖轴转开约 45 度。",
    visibility: "完全看不到脸：只看到后脑勺、头发后侧，以及后背偏左的一侧（身体绕竖轴侧转约 45 度，不是正背面）。不得出现眼睛、鼻子、嘴或任何五官。",
    facingEn: "The character walks northwest (the upper-left of the image is northwest), with its back to the camera, the body rotated about 45 degrees around the vertical axis.",
    visibilityEn: "The face is completely invisible: only the back of the head, the rear of the hair, and the left-hand side of the back are seen (the body is turned about 45 degrees around the vertical axis, not a straight back view). No eyes, nose, mouth or any facial features may appear.",
    refs: ["back"]
  },
  {
    key: "upRight",
    compass: "NE",
    label: "东北 · 四分之三背面",
    facing: "角色向东北行走（画面右上方为东北），背对镜头，身体绕竖轴转开约 45 度。",
    visibility: "完全看不到脸：只看到后脑勺、头发后侧，以及后背偏右的一侧（身体绕竖轴侧转约 45 度，不是正背面）。不得出现眼睛、鼻子、嘴或任何五官。",
    facingEn: "The character walks northeast (the upper-right of the image is northeast), with its back to the camera, the body rotated about 45 degrees around the vertical axis.",
    visibilityEn: "The face is completely invisible: only the back of the head, the rear of the hair, and the right-hand side of the back are seen (the body is turned about 45 degrees around the vertical axis, not a straight back view). No eyes, nose, mouth or any facial features may appear.",
    refs: ["back"]
  },
  {
    key: "left",
    compass: "W",
    label: "西 · 左侧脸",
    facing: "角色向正西行走（约定：画面左侧为西），朝画面左侧行走。",
    visibility: "镜头拍到的是角色的左侧面：身体完全侧对镜头，两只肩膀一前一后、连线与画面垂直，鼻尖指向画面左侧，视线与画面平行、沿行进方向看向画面左侧、不看镜头。只能看到左半边侧脸——左眼的侧面轮廓、鼻梁侧影、左半边嘴；看不到右眼，右半边脸被头部完全挡住。不要正对镜头，也不要背对镜头。",
    facingEn: "The character walks due west (convention: the left side of the image is west), walking toward the left side of the image.",
    visibilityEn: "The camera captures the character's left side: the body is fully in profile to the camera, the two shoulders are one in front of the other with the line between them perpendicular to the image plane, the tip of the nose points toward the left side of the image, and the gaze is parallel to the image plane and follows the walking direction toward the left side of the image, not looking at the camera. Only the left half of the profile is visible - the profile contour of the left eye, the side profile of the nose bridge, the left half of the mouth; the right eye cannot be seen, and the right half of the face is completely hidden by the head. Do not face the camera straight on and do not turn your back to the camera.",
    refs: ["front", "back"]
  },
  {
    key: "right",
    compass: "E",
    label: "东 · 右侧脸",
    facing: "角色向正东行走（约定：画面右侧为东），朝画面右侧行走。",
    visibility: "镜头拍到的是角色的右侧面：身体完全侧对镜头，两只肩膀一前一后、连线与画面垂直，鼻尖指向画面右侧，视线与画面平行、沿行进方向看向画面右侧、不看镜头。只能看到右半边侧脸——右眼的侧面轮廓、鼻梁侧影、右半边嘴；看不到左眼，左半边脸被头部完全挡住。不要正对镜头，也不要背对镜头。",
    facingEn: "The character walks due east (convention: the right side of the image is east), walking toward the right side of the image.",
    visibilityEn: "The camera captures the character's right side: the body is fully in profile to the camera, the two shoulders are one in front of the other with the line between them perpendicular to the image plane, the tip of the nose points toward the right side of the image, and the gaze is parallel to the image plane and follows the walking direction toward the right side of the image, not looking at the camera. Only the right half of the profile is visible - the profile contour of the right eye, the side profile of the nose bridge, the right half of the mouth; the left eye cannot be seen, and the left half of the face is completely hidden by the head. Do not face the camera straight on and do not turn your back to the camera.",
    refs: ["front", "back"]
  }
];

export const DIRECTION_KEYS: string[] = DIRECTIONS.map((d) => d.key);

export function directionOf(key: string): DirectionDef | undefined {
  return DIRECTIONS.find((d) => d.key === key);
}

/** 罗盘顺时针顺序，用于整图行序。 */
export const COMPASS_ORDER: Compass[] = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

/** 默认整图行序：北 → 东北 → 东 → 东南 → 南 → 西南 → 西 → 西北（罗盘顺时针）。 */
export const DEFAULT_ROW_ORDER: string[] = COMPASS_ORDER.map(
  (compass) => DIRECTIONS.find((direction) => direction.compass === compass)?.key ?? ""
).filter((key) => key !== "");

/**
 * 生图提示词模板。
 *
 * `{facing}` 只描述**转身**（角色朝哪个方位走），`{visibility}` 描述**镜头看到什么**。
 * 两者必须分开写：合成一句时，模型会把「朝画面左上方」理解成抬头仰视。
 */
export const DEFAULT_IMAGE_PROMPT = [
  "【机位】固定正对角色的摄像机，镜头与角色胸口齐平，不俯视也不仰视。角色直立站在地面上，双脚着地。",
  "【转身方式】角色只绕自身竖直轴转身来改变面朝的方向，身体始终保持直立。严格禁止抬头、低头、仰视、俯视、弯腰、后仰或身体倾斜；视线始终水平，既不向上看也不向下看。",
  "【一致性】以下所有图都是同一个角色在原地绕竖轴转身得到的，身高、体型、脸型、发型、服装、配色必须完全一致，只有身体朝向不同。",
  "【主体】把参考图中的人物当作唯一主体，完整保留其五官、发型、发色、服装款式、配色和整体画风，必须看起来是同一个人。",
  "【朝向】{facing}",
  "【可见部位】{visibility}",
  "【视线】眼睛始终看向角色自身的正前方（与头部、脸部朝向和行进方向一致）：目光平视、专注，不斜视、不侧目、不左右乱瞄、不翻白眼；除正面方向正对镜头外，不要看向镜头。",
  "【画风】平涂赛璐璐上色，色块边界清晰，避免写实光影、渐变、景深与噪点。",
  "【背景】纯色绿幕，颜色是标准 chroma key 绿 #00FF00，整幅背景颜色完全均匀一致，不要任何阴影、渐变或噪点。",
  "【硬性要求】背景必须绝对纯净：不要地面、不要投影、不要文字、不要边框、不要棋盘格、不要任何道具或装饰。人物是画面中唯一对象，尽量占满画面高度（约 80%），全身完整居中且不裁切、不被遮挡。"
].join("\n");

/**
 * `DEFAULT_IMAGE_PROMPT` 的英文版。
 *
 * 两版必须**逐行对应**：段数与 `{facing}` / `{visibility}` 的位置都一样。
 * 中英两版是同一份提示词工程结论，不是「翻译给界面看的」——它们会真的发给生图模型。
 */
const DEFAULT_IMAGE_PROMPT_EN = [
  "[Camera] Fixed camera positioned directly in front of the character, lens level with the character's chest, neither looking down nor looking up. The character stands upright on the ground, both feet planted on the floor.",
  "[Turn method] The character turns only around its own vertical axis to change the direction it faces, and the body always stays upright. Strictly forbidden: tilting the head up, tilting the head down, looking up, looking down, bending at the waist, leaning backward, or tilting the body. The gaze stays horizontal at all times, neither looking up nor looking down.",
  "[Consistency] All the images below are the same character turning in place around its vertical axis; height, build, face shape, hairstyle, clothing and color scheme must be exactly identical, only the body orientation differs.",
  "[Subject] Treat the person in the reference image as the only subject; fully preserve their facial features, hairstyle, hair color, clothing style, color scheme and overall art style; it must look like the exact same person.",
  "[Facing] {facing}",
  "[Visible parts] {visibility}",
  "[Gaze] The eyes always look straight ahead in the direction the character itself is facing (matching the head direction, the face direction and the walking direction). The gaze is level and focused: no side-glancing, no looking sideways, no darting eyes, no eye-rolling. Except for the straight-on front view, do not look at the camera.",
  "[Art style] Flat cel-shaded coloring, crisp boundaries between color blocks, avoid realistic lighting and shading, gradients, depth of field and noise.",
  "[Background] Solid green screen, the color is standard chroma key green #00FF00, the whole background is a completely uniform single color, with no shadows, gradients or noise of any kind.",
  "[Hard requirements] The background must be absolutely clean: no ground, no cast shadow, no text, no border, no checkerboard, no props or decorations of any kind. The character is the only object in the frame, should fill the frame height as much as possible (about 80%), full body complete and centered, not cropped and not occluded."
].join("\n");

// ── 转圈截帧（「八方向绿幕图」的默认生成方式）──────────────────────────────
//
// 思路和「逐方向生图」相反：**一次生成、多次截取**。
// 逐方向生图是八次独立的 Seedream 调用，模型每次都要「重新理解」角色，
// 于是脸型、发色、服装细节常常在八个方向之间漂移；转圈模式只让视频模型
// 绕竖轴转一圈，八个方向出自**同一段视频**，一致性天然成立——
// 代价是分辨率取决于视频（默认 768P/2K，够做精灵图）与转速是否均匀。
//
// 转圈模式下八个方向不再「逐个生成」，而是落在时间轴上的八个截帧位置：
// 界面用一条轴 + 八个可拖动的圆圈来调，宿主按 picks 把那八帧写成
// `images/<方向>.png`——下游（行走视频 / 抽帧 / 整图）完全不必知道这件事。

/**
 * 转圈视频提示词模板（MiniMax 图生视频，八方向共用一段）。
 *
 * 三条硬要求，缺一条这个模式就不成立：
 *   1. **起始姿态 = 参考图**（否则第一帧就不是角色正面，整圈都对不上）；
 *   2. **转速均匀 + 转满一整圈**（否则八个方向在时间轴上不是等分的，
 *      默认的截帧位置会整体偏掉）；
 *   3. **除旋转外不许有任何动作**（走路 / 摆手都会让某一帧的姿势和别的不一致）。
 */
export const DEFAULT_TURN_PROMPT = [
  "[固定机位] 固定机位、固定焦距、固定构图，镜头完全静止不动，镜头高度与角色胸口齐平，不俯视也不仰视。绿幕背景保持原样不变。",
  "[起始姿态] 画面开始时角色必须就是参考图里的样子：正面站姿面对镜头，双脚着地，双臂自然垂下，完整保留参考图的五官、发型、发色、服装款式、配色与整体画风，必须看起来是同一个人。",
  "[动作] 画面中只有这一个角色，角色原地绕自身竖直轴以完全均匀的速度旋转满一整圈（360 度），转速从头到尾不变，最后回到与开始时完全相同的朝向，首尾能够无缝接上。",
  "[视线与眼神] 眼睛始终看向角色自身的正前方（与头部、身体朝向一致，视线跟随身体一起转动、目光始终落在一个固定方向上）；眼球保持稳定，不斜视、不侧目、不左右乱瞄、不东张西望、不翻白眼；只有正面朝向镜头时看镜头，其余角度都不看镜头。",
  "[禁止其它动作] 除了绕竖轴旋转，不要有任何动作：不要行走、不要迈步、不要摆手、不要抬手、不要点头；身体始终保持直立站姿，不要抬头、低头、弯腰、后仰、下蹲或跳动。",
  "[一致性] 旋转过程中身高、体型、脸型、发型、服装、配色与画风必须完全一致，只有身体朝向在变化。",
  "[背景] 纯色绿幕，颜色是标准 chroma key 绿 #00FF00，整幅背景颜色完全均匀一致，全程保持纯绿，不要任何阴影、渐变、地面或投影。",
  "[画面] 角色始终完整居中在画面内、不被裁切；不要出现第二个人或任何其它物体，不出现转场、抖动、缩放、运镜或镜头移动。"
].join("\n");

/** `DEFAULT_TURN_PROMPT` 的英文版（逐行对应）。 */
const DEFAULT_TURN_PROMPT_EN = [
  "[Static camera] Fixed camera position, fixed focal length, fixed framing, the camera stays completely motionless, camera height level with the character's chest, neither looking down nor looking up. The green screen background stays exactly as it is.",
  "[Start pose] At the start of the clip the character must look exactly as in the reference image: a front-facing standing pose facing the camera, both feet on the ground, arms hanging naturally at the sides, fully preserving the reference image's facial features, hairstyle, hair color, clothing style, color scheme and overall art style; it must look like the exact same person.",
  "[Motion] There is only this one character in the frame; the character rotates in place around its own vertical axis at a completely even speed for a full circle (360 degrees), the rotation speed stays constant from beginning to end, and it finishes facing exactly the same direction as at the start, so the first and last frames connect seamlessly.",
  "[Gaze] The eyes always look straight ahead in the direction the character itself is facing (in sync with the head and body, the gaze turns with the body and stays fixed on one direction); the eyeballs stay steady: no side-glancing, no looking sideways, no darting eyes, no looking around, no eye-rolling. Only look at the camera when the front of the body faces the camera; at all other angles do not look at the camera.",
  "[No other motion] Apart from rotating around the vertical axis, there must be no other movement: no walking, no stepping, no swinging the arms, no raising the arms, no nodding. The body always stays in an upright standing pose; do not tilt the head up, tilt the head down, bend at the waist, lean backward, crouch or jump.",
  "[Consistency] During the rotation the height, build, face shape, hairstyle, clothing, color scheme and art style must stay exactly identical; only the body orientation changes.",
  "[Background] Solid green screen, the color is standard chroma key green #00FF00, the whole background is a completely uniform single color, pure green throughout, with no shadows, gradients, ground or cast shadow.",
  "[Frame] The character stays fully centered inside the frame the whole time, never cropped; no second person and no other object appears, no transitions, no jitter, no zooming, no camera movement or camera motion."
].join("\n");

/**
 * 转圈模式下的八个截帧位置（时间轴上的先后顺序）。
 *
 * `ccw` 是默认值，依据是**实测**：MiniMax-H3 拿到「原地匀速转一整圈」的提示词后，
 * 角色鼻尖先转向画面右侧（俯视看是逆时针）——32 张候选帧里第 8 帧是右侧脸、
 * 第 24 帧是左侧脸。换模型或换提示词后如果反了，界面上点一下「转圈方向」即可，
 * 这只是**默认位置**的排法，用户拖过的圆圈一概以拖过的为准。
 */
export type TurnDirection = "cw" | "ccw";

/**
 * 顺时针（俯视）转圈时，镜头依次看到的朝向：
 * 正南（正面）→ 西南 → 西 → 西北 → 正北（背面）→ 东北 → 东 → 东南。
 *
 * 换算方式：屏幕左下方是西南、左方是西……也就是「脸先转向画面左侧」。
 * 另一圈方向（逆时针）把这串反过来。默认位置按这个顺序等分时间轴；
 * 模型实际往哪边转不确定，所以界面上两个圆圈随时可以拖。
 */
export const TURN_ORDER_CW: string[] = ["front", "downLeft", "left", "upLeft", "back", "upRight", "right", "downRight"];
export const TURN_ORDER_CCW: string[] = ["front", "downRight", "right", "upRight", "back", "upLeft", "left", "downLeft"];

/** 默认转圈方向（见 TurnDirection 的注释）。 */
export const TURN_DIRECTION_DEFAULT: TurnDirection = "ccw";

export function turnOrder(direction: TurnDirection): string[] {
  return direction === "ccw" ? [...TURN_ORDER_CCW] : [...TURN_ORDER_CW];
}

/**
 * 候选帧数的默认值与可调范围。转一整圈均分：32 帧 ≈ 每帧 11.25°。
 *
 * 上限**不是**由「够不够精细」定的，而是条带的物理极限：整圈候选帧会被拼成一张
 * 单行条带（`composeSheet`，一格 96px），512 帧就是 49152px 宽，再往上 PNG 编码与
 * 浏览器解码都会顶到单边尺寸的墙。抽帧本身是本机 ffmpeg、不花钱，抽得比视频实际
 * 帧数还多只会拿到重复帧。
 */
export const TURN_FRAME_COUNT_DEFAULT = 32;
export const TURN_FRAME_COUNT_MIN = 8;
export const TURN_FRAME_COUNT_MAX = 512;

/**
 * 默认的八个截帧位置：把整圈（候选帧 0…frameCount-1）均分成八份，
 * 第 k 个方向取第 k 份的起点。轴上的圆圈就是这个下标，拖动即改。
 */
export function defaultTurnPicks(frameCount: number, direction: TurnDirection = TURN_DIRECTION_DEFAULT): Record<string, number> {
  const count = Math.max(TURN_FRAME_COUNT_MIN, Math.round(frameCount));
  const order = turnOrder(direction);
  const picks: Record<string, number> = {};
  order.forEach((key, index) => {
    picks[key] = Math.min(count - 1, Math.round((index * count) / order.length));
  });
  return picks;
}

/**
 * 视频提示词模板（MiniMax 图生视频）。
 * 同样要防俯仰：视频模型也会把「朝上」理解成抬头。
 */
export const DEFAULT_VIDEO_PROMPT = [
  "[Static shot] 固定机位、固定焦距、固定构图，镜头完全静止不动，镜头高度与角色胸口齐平，不俯视也不仰视。绿幕背景保持原样不变。",
  "画面中只有这一个角色，保持图中的朝向和位置不变——不要转身、不要改变面朝的方向。原地做出自然的行走动作：双腿交替迈步，手臂自然摆动，完整走三步。",
  "行走过程中身体保持直立，视线始终水平并看向角色自身的正前方（行进方向），不斜视、不左右乱瞄；不要抬头、低头或身体起伏变形。",
  "保持平涂色块和干净的绿幕，不要补充纹理、光影或背景细节。",
  "不要走出画面、不要出现第二个人或任何其它物体，不出现转场、抖动、缩放、运镜或镜头移动。"
].join("\n");

/** `DEFAULT_VIDEO_PROMPT` 的英文版（逐行对应）。 */
const DEFAULT_VIDEO_PROMPT_EN = [
  "[Static shot] Fixed camera position, fixed focal length, fixed framing, the camera stays completely motionless, camera height level with the character's chest, neither looking down nor looking up. The green screen background stays exactly as it is.",
  "There is only this one character in the frame; keep the orientation and position from the image unchanged - do not turn around, do not change the direction it faces. Perform a natural walking motion in place: the legs step alternately, the arms swing naturally, walk three complete steps.",
  "While walking the body stays upright, the gaze stays level and looks straight ahead in the direction the character itself is facing (the walking direction), with no side-glancing or darting eyes; do not tilt the head up, tilt the head down, or let the body bob and deform.",
  "Keep the flat color blocks and the clean green screen; do not add texture, lighting or background detail.",
  "Do not walk out of the frame, do not let a second person or any other object appear, no transitions, no jitter, no zooming, no camera movement or camera motion."
].join("\n");

/** 把模板里的两个占位符换成具体方向的描述。 */
export function fillImagePrompt(template: string, facing: string, visibility: string): string {
  return template.replace(/\{facing\}/g, facing).replace(/\{visibility\}/g, visibility);
}

/** 某个语言下的三个默认提示词模板。 */
const TEMPLATES: Record<PromptLang, { image: string; turn: string; video: string }> = {
  zh: { image: DEFAULT_IMAGE_PROMPT, turn: DEFAULT_TURN_PROMPT, video: DEFAULT_VIDEO_PROMPT },
  en: { image: DEFAULT_IMAGE_PROMPT_EN, turn: DEFAULT_TURN_PROMPT_EN, video: DEFAULT_VIDEO_PROMPT_EN }
};

/**
 * 0.13.0 及以前的默认提示词快照（补「视线 / 眼神」约束之前）。
 *
 * ⚠️ 只给**老项目迁移**用：默认提示词在新建项目时会整份落进 `project.json`，
 * 光改上面的 DEFAULT_* 不会影响已经建好的项目。迁移的判据与换语言 / 换底色一样：
 * 只有**整条仍然逐字等于旧默认值**的提示词才升级；用户改过一个字都不动。
 * 中英各一份——旧项目可能是在英文界面下建的。
 */
const LEGACY_IMAGE_PROMPT = [
  "【机位】固定正对角色的摄像机，镜头与角色胸口齐平，不俯视也不仰视。角色直立站在地面上，双脚着地。",
  "【转身方式】角色只绕自身竖直轴转身来改变面朝的方向，身体始终保持直立。严格禁止抬头、低头、仰视、俯视、弯腰、后仰或身体倾斜；视线始终水平，既不向上看也不向下看。",
  "【一致性】以下所有图都是同一个角色在原地绕竖轴转身得到的，身高、体型、脸型、发型、服装、配色必须完全一致，只有身体朝向不同。",
  "【主体】把参考图中的人物当作唯一主体，完整保留其五官、发型、发色、服装款式、配色和整体画风，必须看起来是同一个人。",
  "【朝向】{facing}",
  "【可见部位】{visibility}",
  "【画风】平涂赛璐璐上色，色块边界清晰，避免写实光影、渐变、景深与噪点。",
  "【背景】纯色绿幕，颜色是标准 chroma key 绿 #00FF00，整幅背景颜色完全均匀一致，不要任何阴影、渐变或噪点。",
  "【硬性要求】背景必须绝对纯净：不要地面、不要投影、不要文字、不要边框、不要棋盘格、不要任何道具或装饰。人物是画面中唯一对象，尽量占满画面高度（约 80%），全身完整居中且不裁切、不被遮挡。"
].join("\n");

const LEGACY_IMAGE_PROMPT_EN = [
  "[Camera] Fixed camera positioned directly in front of the character, lens level with the character's chest, neither looking down nor looking up. The character stands upright on the ground, both feet planted on the floor.",
  "[Turn method] The character turns only around its own vertical axis to change the direction it faces, and the body always stays upright. Strictly forbidden: tilting the head up, tilting the head down, looking up, looking down, bending at the waist, leaning backward, or tilting the body. The gaze stays horizontal at all times, neither looking up nor looking down.",
  "[Consistency] All the images below are the same character turning in place around its vertical axis; height, build, face shape, hairstyle, clothing and color scheme must be exactly identical, only the body orientation differs.",
  "[Subject] Treat the person in the reference image as the only subject; fully preserve their facial features, hairstyle, hair color, clothing style, color scheme and overall art style; it must look like the exact same person.",
  "[Facing] {facing}",
  "[Visible parts] {visibility}",
  "[Art style] Flat cel-shaded coloring, crisp boundaries between color blocks, avoid realistic lighting and shading, gradients, depth of field and noise.",
  "[Background] Solid green screen, the color is standard chroma key green #00FF00, the whole background is a completely uniform single color, with no shadows, gradients or noise of any kind.",
  "[Hard requirements] The background must be absolutely clean: no ground, no cast shadow, no text, no border, no checkerboard, no props or decorations of any kind. The character is the only object in the frame, should fill the frame height as much as possible (about 80%), full body complete and centered, not cropped and not occluded."
].join("\n");

const LEGACY_TURN_PROMPT = [
  "[固定机位] 固定机位、固定焦距、固定构图，镜头完全静止不动，镜头高度与角色胸口齐平，不俯视也不仰视。绿幕背景保持原样不变。",
  "[起始姿态] 画面开始时角色必须就是参考图里的样子：正面站姿面对镜头，双脚着地，双臂自然垂下，完整保留参考图的五官、发型、发色、服装款式、配色与整体画风，必须看起来是同一个人。",
  "[动作] 画面中只有这一个角色，角色原地绕自身竖直轴以完全均匀的速度旋转满一整圈（360 度），转速从头到尾不变，最后回到与开始时完全相同的朝向，首尾能够无缝接上。",
  "[禁止其它动作] 除了绕竖轴旋转，不要有任何动作：不要行走、不要迈步、不要摆手、不要抬手、不要点头；身体始终保持直立站姿，不要抬头、低头、弯腰、后仰、下蹲或跳动。",
  "[一致性] 旋转过程中身高、体型、脸型、发型、服装、配色与画风必须完全一致，只有身体朝向在变化。",
  "[背景] 纯色绿幕，颜色是标准 chroma key 绿 #00FF00，整幅背景颜色完全均匀一致，全程保持纯绿，不要任何阴影、渐变、地面或投影。",
  "[画面] 角色始终完整居中在画面内、不被裁切；不要出现第二个人或任何其它物体，不出现转场、抖动、缩放、运镜或镜头移动。"
].join("\n");

const LEGACY_TURN_PROMPT_EN = [
  "[Static camera] Fixed camera position, fixed focal length, fixed framing, the camera stays completely motionless, camera height level with the character's chest, neither looking down nor looking up. The green screen background stays exactly as it is.",
  "[Start pose] At the start of the clip the character must look exactly as in the reference image: a front-facing standing pose facing the camera, both feet on the ground, arms hanging naturally at the sides, fully preserving the reference image's facial features, hairstyle, hair color, clothing style, color scheme and overall art style; it must look like the exact same person.",
  "[Motion] There is only this one character in the frame; the character rotates in place around its own vertical axis at a completely even speed for a full circle (360 degrees), the rotation speed stays constant from beginning to end, and it finishes facing exactly the same direction as at the start, so the first and last frames connect seamlessly.",
  "[No other motion] Apart from rotating around the vertical axis, there must be no other movement: no walking, no stepping, no swinging the arms, no raising the arms, no nodding. The body always stays in an upright standing pose; do not tilt the head up, tilt the head down, bend at the waist, lean backward, crouch or jump.",
  "[Consistency] During the rotation the height, build, face shape, hairstyle, clothing, color scheme and art style must stay exactly identical; only the body orientation changes.",
  "[Background] Solid green screen, the color is standard chroma key green #00FF00, the whole background is a completely uniform single color, pure green throughout, with no shadows, gradients, ground or cast shadow.",
  "[Frame] The character stays fully centered inside the frame the whole time, never cropped; no second person and no other object appears, no transitions, no jitter, no zooming, no camera movement or camera motion."
].join("\n");

const LEGACY_VIDEO_PROMPT = [
  "[Static shot] 固定机位、固定焦距、固定构图，镜头完全静止不动，镜头高度与角色胸口齐平，不俯视也不仰视。绿幕背景保持原样不变。",
  "画面中只有这一个角色，保持图中的朝向和位置不变——不要转身、不要改变面朝的方向。原地做出自然的行走动作：双腿交替迈步，手臂自然摆动，完整走三步。",
  "行走过程中身体保持直立，视线始终水平，不要抬头、低头或身体起伏变形。",
  "保持平涂色块和干净的绿幕，不要补充纹理、光影或背景细节。",
  "不要走出画面、不要出现第二个人或任何其它物体，不出现转场、抖动、缩放、运镜或镜头移动。"
].join("\n");

const LEGACY_VIDEO_PROMPT_EN = [
  "[Static shot] Fixed camera position, fixed focal length, fixed framing, the camera stays completely motionless, camera height level with the character's chest, neither looking down nor looking up. The green screen background stays exactly as it is.",
  "There is only this one character in the frame; keep the orientation and position from the image unchanged - do not turn around, do not change the direction it faces. Perform a natural walking motion in place: the legs step alternately, the arms swing naturally, walk three complete steps.",
  "While walking the body stays upright and the gaze stays horizontal at all times; do not tilt the head up, tilt the head down, or let the body bob and deform.",
  "Keep the flat color blocks and the clean green screen; do not add texture, lighting or background detail.",
  "Do not walk out of the frame, do not let a second person or any other object appear, no transitions, no jitter, no zooming, no camera movement or camera motion."
].join("\n");

/** 旧版里本次改过措辞的五个方向（其余方向的 visibility 逐字未变，沿用现在的即可）。 */
const LEGACY_VISIBILITY: Record<string, { zh: string; en: string }> = {
  front: {
    zh: "完整正脸：双眼、鼻子、嘴全部清晰可见，视线水平看向镜头。身体正对镜头，不要侧身。",
    en: "Full front view: both eyes, nose and mouth all clearly visible, gaze horizontal and looking at the camera. The body faces the camera straight on; do not turn the body sideways."
  },
  downLeft: {
    zh: "能看到正脸，但脸和身体一起明显转向画面左侧约 45 度（四分之三正面）：双眼都可见，右耳比左耳更靠近镜头，鼻尖指向画面左下。不要正对镜头。",
    en: "The front of the face is visible, but the face and body are both clearly turned about 45 degrees toward the left side of the image (a three-quarter front view): both eyes are visible, the right ear is closer to the camera than the left ear, and the tip of the nose points toward the lower-left of the image. Do not face the camera straight on."
  },
  downRight: {
    zh: "能看到正脸，但脸和身体一起明显转向画面右侧约 45 度（四分之三正面）：双眼都可见，左耳比右耳更靠近镜头，鼻尖指向画面右下。不要正对镜头。",
    en: "The front of the face is visible, but the face and body are both clearly turned about 45 degrees toward the right side of the image (a three-quarter front view): both eyes are visible, the left ear is closer to the camera than the right ear, and the tip of the nose points toward the lower-right of the image. Do not face the camera straight on."
  },
  left: {
    zh: "镜头拍到的是角色的左侧面：身体完全侧对镜头，两只肩膀一前一后、连线与画面垂直，鼻尖指向画面左侧，视线与画面平行、不看镜头。只能看到左半边侧脸——左眼的侧面轮廓、鼻梁侧影、左半边嘴；看不到右眼，右半边脸被头部完全挡住。不要正对镜头，也不要背对镜头。",
    en: "The camera captures the character's left side: the body is fully in profile to the camera, the two shoulders are one in front of the other with the line between them perpendicular to the image plane, the tip of the nose points toward the left side of the image, and the gaze is parallel to the image plane and not looking at the camera. Only the left half of the profile is visible - the profile contour of the left eye, the side profile of the nose bridge, the left half of the mouth; the right eye cannot be seen, and the right half of the face is completely hidden by the head. Do not face the camera straight on and do not turn your back to the camera."
  },
  right: {
    zh: "镜头拍到的是角色的右侧面：身体完全侧对镜头，两只肩膀一前一后、连线与画面垂直，鼻尖指向画面右侧，视线与画面平行、不看镜头。只能看到右半边侧脸——右眼的侧面轮廓、鼻梁侧影、右半边嘴；看不到左眼，左半边脸被头部完全挡住。不要正对镜头，也不要背对镜头。",
    en: "The camera captures the character's right side: the body is fully in profile to the camera, the two shoulders are one in front of the other with the line between them perpendicular to the image plane, the tip of the nose points toward the right side of the image, and the gaze is parallel to the image plane and not looking at the camera. Only the right half of the profile is visible - the profile contour of the right eye, the side profile of the nose bridge, the right half of the mouth; the left eye cannot be seen, and the left half of the face is completely hidden by the head. Do not face the camera straight on and do not turn your back to the camera."
  }
};

const LEGACY_TEMPLATES: Record<PromptLang, { image: string; turn: string; video: string }> = {
  zh: { image: LEGACY_IMAGE_PROMPT, turn: LEGACY_TURN_PROMPT, video: LEGACY_VIDEO_PROMPT },
  en: { image: LEGACY_IMAGE_PROMPT_EN, turn: LEGACY_TURN_PROMPT_EN, video: LEGACY_VIDEO_PROMPT_EN }
};

/** 一个项目的三个内置默认提示词。 */
export interface PromptBundle {
  /** 八个方向各自的生图提示词。 */
  images: Record<string, string>;
  /** 行走视频提示词。 */
  video: string;
  /** 转圈视频提示词。 */
  turn: string;
}

/**
 * 内置默认提示词（**唯一真源**）。
 *
 * 默认值不止界面要显示，它还真的会发给生图 / 视频模型，所以语言必须跟着 DSH 走：
 * 英文界面下把中文提示词发出去，模型照样能画，但用户读不懂自己在调什么。
 *
 * @param lang - 目标语言；省略按中文。
 * @param keyColor - 纯色幕布的颜色。
 * @param backdrop - `transparent` = 让 Seedream 5.5 直接输出透明 PNG（只作用于
 *   **生图**提示词；视频提示词仍按纯色幕布，因为 MP4 没有透明通道）。
 */
export function defaultPrompts(
  lang: PromptLang = "zh",
  keyColor: string = DEFAULT_KEY_COLOR,
  backdrop: BackdropMode = "color"
): PromptBundle {
  return buildPrompts(lang, keyColor, backdrop, false);
}

/**
 * 0.13.0 及以前的默认提示词（补眼神约束前）。
 *
 * ⚠️ 只给老项目迁移与自检用，不要在新项目里用。
 */
export function legacyDefaultPrompts(
  lang: PromptLang = "zh",
  keyColor: string = DEFAULT_KEY_COLOR,
  backdrop: BackdropMode = "color"
): PromptBundle {
  return buildPrompts(lang, keyColor, backdrop, true);
}

function buildPrompts(
  lang: PromptLang,
  keyColor: string,
  backdrop: BackdropMode,
  legacy: boolean
): PromptBundle {
  const templates = legacy ? LEGACY_TEMPLATES : TEMPLATES;
  const template = templates[lang] ?? templates.zh;
  const colorLang: KeyColorLang = lang === "en" ? "en" : "zh";
  const mode = normalizeBackdropMode(backdrop);
  const images: Record<string, string> = {};
  for (const direction of DIRECTIONS) {
    const facing = lang === "en" ? direction.facingEn : direction.facing;
    const visibility = legacy
      ? (LEGACY_VISIBILITY[direction.key]?.[lang === "en" ? "en" : "zh"] ?? (lang === "en" ? direction.visibilityEn : direction.visibility))
      : (lang === "en" ? direction.visibilityEn : direction.visibility);
    const colored = applyKeyColorToPrompt(fillImagePrompt(template.image, facing, visibility), keyColor, colorLang);
    images[direction.key] = applyBackdropToPrompt(colored, mode, keyColor, colorLang);
  }
  return {
    images,
    video: applyKeyColorToPrompt(template.video, keyColor, colorLang),
    turn: applyKeyColorToPrompt(template.turn, keyColor, colorLang)
  };
}

/** 把八方向默认提示词装配成一张表（每个方向一份，可单独编辑）。 */
export function defaultImagePrompts(
  lang: PromptLang = "zh",
  keyColor: string = DEFAULT_KEY_COLOR,
  backdrop: BackdropMode = "color"
): Record<string, string> {
  return defaultPrompts(lang, keyColor, backdrop).images;
}

/** `localizePrompts` 关心的字段（store 的 `prompts` 是它的超集）。 */
export interface LocalizablePrompts {
  images?: Record<string, string>;
  video?: string;
  turn?: string;
  videoPerDirection?: Record<string, string>;
}

/**
 * 老项目默认提示词迁移：把仍是 0.13.0 旧默认值的条目升级成当前默认值。
 *
 * 判据是「把两边都规范到默认绿幕后的整条文本逐字相等」：
 *   · 老项目可能用蓝幕 / 透明幕布 → 同一条旧模板在对应幕布下也要能认出来；
 *   · 中英各查一遍（项目可能是在英文界面下建的）；
 *   · 只认**整条等于旧默认值**的条目——用户改过一个字都保持原样；
 *   · 换成新默认值时会按项目当前底色 / 原来的幕布（纯色或透明）生成，
 *     不会把透明提示词错换成纯色。
 */
export function migrateLegacyDefaultPrompts(
  prompts: LocalizablePrompts,
  keyColor: string = DEFAULT_KEY_COLOR
): boolean {
  let changed = false;
  const langs: PromptLang[] = ["zh", "en"];
  const modes: BackdropMode[] = ["color", "transparent"];
  const canonical = (text: string, lang: PromptLang): string =>
    applyKeyColorToPrompt(text, DEFAULT_KEY_COLOR, lang === "en" ? "en" : "zh");
  const imagePairs = langs.flatMap((lang) =>
    modes.map((mode) => ({
      lang,
      legacy: legacyDefaultPrompts(lang, DEFAULT_KEY_COLOR, mode),
      target: defaultPrompts(lang, keyColor, mode)
    }))
  );
  if (prompts.images !== undefined) {
    for (const key of DIRECTION_KEYS) {
      const current = prompts.images[key];
      if (typeof current !== "string") continue;
      for (const pair of imagePairs) {
        if (canonical(current, pair.lang) !== canonical(pair.legacy.images[key], pair.lang)) continue;
        if (current !== pair.target.images[key]) {
          prompts.images[key] = pair.target.images[key];
          changed = true;
        }
        break;
      }
    }
  }
  // 视频 / 转圈提示词只按纯色幕布（MP4 没有透明通道），两种幕布下同一条。
  const videoPairs = langs.map((lang) => ({
    lang,
    legacy: legacyDefaultPrompts(lang, DEFAULT_KEY_COLOR, "color"),
    target: defaultPrompts(lang, keyColor, "color")
  }));
  for (const field of ["video", "turn"] as const) {
    const current = prompts[field];
    if (typeof current !== "string") continue;
    for (const pair of videoPairs) {
      if (canonical(current, pair.lang) !== canonical(pair.legacy[field], pair.lang)) continue;
      if (current !== pair.target[field]) {
        prompts[field] = pair.target[field];
        changed = true;
      }
      break;
    }
  }
  if (prompts.videoPerDirection !== undefined) {
    for (const key of Object.keys(prompts.videoPerDirection)) {
      const current = prompts.videoPerDirection[key];
      if (typeof current !== "string") continue;
      for (const pair of videoPairs) {
        if (canonical(current, pair.lang) !== canonical(pair.legacy.video, pair.lang)) continue;
        if (current !== pair.target.video) {
          prompts.videoPerDirection[key] = pair.target.video;
          changed = true;
        }
        break;
      }
    }
  }
  return changed;
}

/**
 * 把「还是内置默认值」的提示词换成目标语言的默认值。
 *
 * 判定标准是**逐字等于**另一语言的默认值：只有从没被改过（或改回了原样）的条目会被换，
 * 用户自己写过的一个字都不动。这样切换语言时，默认提示词跟着走，
 * 手改过的提示词留着手改的内容。
 *
 * @returns 是否真的改了——没改就别写盘。
 */
export function localizePrompts(
  prompts: LocalizablePrompts,
  lang: PromptLang,
  keyColor: string = DEFAULT_KEY_COLOR,
  backdrop: BackdropMode = "color"
): boolean {
  const target = defaultPrompts(lang, keyColor, backdrop);
  const other = defaultPrompts(lang === "en" ? "zh" : "en", keyColor, backdrop);
  let changed = false;
  for (const key of DIRECTION_KEYS) {
    const current = prompts.images?.[key];
    if (typeof current !== "string" || current === target.images[key]) continue;
    if (current === other.images[key]) {
      prompts.images![key] = target.images[key];
      changed = true;
    }
  }
  if (prompts.video !== undefined && prompts.video !== target.video && prompts.video === other.video) {
    prompts.video = target.video;
    changed = true;
  }
  if (prompts.turn !== undefined && prompts.turn !== target.turn && prompts.turn === other.turn) {
    prompts.turn = target.turn;
    changed = true;
  }
  // 单个方向的视频提示词覆盖：同样只换「还是默认值」的那些。
  const per = prompts.videoPerDirection;
  if (per !== undefined && per !== null && typeof per === "object") {
    for (const key of Object.keys(per)) {
      if (per[key] !== target.video && per[key] === other.video) {
        per[key] = target.video;
        changed = true;
      }
    }
  }
  return changed;
}


/**
 * 把项目里**所有**仍是内置默认句式的提示词换成目标底色。
 *
 * 与 `localizePrompts` 是同一套「只认逐字等于默认值」的思路，只是维度从语言
 * 换成了背景色。用户手改过一句，就一个字都不动；老项目里存的「纯绿幕 #00FF00」
 * 会在下次读取 / 生成时自动变成新配色。
 *
 * 中英两种句式都跑一遍：项目可能是在英文界面下建的，也可能中途切过语言。
 */
export function applyKeyColorToPrompts(prompts: LocalizablePrompts, keyColor: string): boolean {
  let changed = false;
  const apply = (text: string): string => {
    const zh = applyKeyColorToPrompt(text, keyColor, "zh");
    return applyKeyColorToPrompt(zh, keyColor, "en");
  };
  if (prompts.images !== undefined) {
    for (const key of DIRECTION_KEYS) {
      const current = prompts.images[key];
      if (typeof current !== "string") continue;
      const next = apply(current);
      if (next !== current) {
        prompts.images[key] = next;
        changed = true;
      }
    }
  }
  if (typeof prompts.video === "string") {
    const next = apply(prompts.video);
    if (next !== prompts.video) {
      prompts.video = next;
      changed = true;
    }
  }
  if (typeof prompts.turn === "string") {
    const next = apply(prompts.turn);
    if (next !== prompts.turn) {
      prompts.turn = next;
      changed = true;
    }
  }
  if (prompts.videoPerDirection !== undefined && prompts.videoPerDirection !== null) {
    for (const key of Object.keys(prompts.videoPerDirection)) {
      const current = prompts.videoPerDirection[key];
      if (typeof current !== "string") continue;
      const next = apply(current);
      if (next !== current) {
        prompts.videoPerDirection[key] = next;
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * 把**生图**提示词里的背景描述同步到目标幕布（颜色 / 透明）。
 *
 * 只动 `images`：视频提示词（`video` / `turn`）保持纯色幕布 —— MP4 没有透明通道，
 * 把「绿幕」改成「透明背景」只会让视频模型画出没法抠的东西。
 * 判定与 `applyKeyColorToPrompts` 同一套：只换内置默认句式，用户手写的一个字不动。
 */
export function applyBackdropToImagePrompts(
  prompts: LocalizablePrompts,
  backdrop: BackdropMode,
  keyColor: string = DEFAULT_KEY_COLOR
): boolean {
  const mode = normalizeBackdropMode(backdrop);
  if (prompts.images === undefined) return false;
  let changed = false;
  for (const key of DIRECTION_KEYS) {
    const current = prompts.images[key];
    if (typeof current !== "string") continue;
    const next = applyBackdropToPrompt(applyBackdropToPrompt(current, mode, keyColor, "zh"), mode, keyColor, "en");
    if (next !== current) {
      prompts.images[key] = next;
      changed = true;
    }
  }
  return changed;
}
