import { COLS, ROWS, CHARS, PARAMS } from "./config.js";
import { WGSL } from "./shader.js";
import { err, setRelayout } from "./ui.js";

/* ================================ 4 · 设备 ================================ */
export let device = null, ctx = null, computePipe = null, renderPipe = null, ubo = null;
export const groups = { compute: null, render: null };

let FORMAT = null, canvas = null, cellsTex = null, sampler = null;
let atlasTex = null, uni = null, cellW = 0, DPR = 1;

export async function initGPU() {
  if (!navigator.gpu) { err("这个浏览器没有 WebGPU。用 Chrome / Edge 111+，或 Firefox 141+ / Safari 26+。"); throw new Error("no webgpu"); }
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) { err("拿不到 WebGPU adapter（显卡驱动被禁用？）"); throw new Error("no adapter"); }
  device = await adapter.requestDevice();
  device.addEventListener("uncapturederror", (e) => err("WebGPU 错误: " + e.error.message));

  const shaderModule = device.createShaderModule({ code: WGSL });
  const info = await shaderModule.getCompilationInfo();
  const bad = info.messages.filter(m => m.type === "error");
  if (bad.length) { err("WGSL 编译失败:\n" + bad.map(m => `${m.lineNum}:${m.columnNum} ${m.message}`).join("\n")); throw new Error("bad wgsl"); }

  FORMAT = navigator.gpu.getPreferredCanvasFormat();
  canvas = document.getElementById("field");
  ctx = canvas.getContext("webgpu");
  ctx.configure({ device, format: FORMAT, alphaMode: "premultiplied" });

  computePipe = device.createComputePipeline({ layout: "auto", compute: { module: shaderModule, entryPoint: "shade" } });
  renderPipe = device.createRenderPipeline({
    layout: "auto",
    vertex: { module: shaderModule, entryPoint: "quad" },
    fragment: { module: shaderModule, entryPoint: "draw", targets: [{ format: FORMAT }] },
    primitive: { topology: "triangle-list" },
  });

  cellsTex = device.createTexture({
    size: [COLS, ROWS], format: "r32uint",
    usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
  });
  sampler = device.createSampler({ magFilter: "linear", minFilter: "linear" });
  DPR = Math.min(window.devicePixelRatio || 1, 2);      // 3x 屏没必要
  ubo = device.createBuffer({ size: 32, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
  uni = new Float32Array([
    0, PARAMS.spin[0], PARAMS.spin[1], PARAMS.spin[2],
    ...PARAMS.pose.map(d => d * Math.PI / 180), 0,
  ]);

  setRelayout(resize);
}

/* ========================= 5 · 尺寸 / 字形图集 =========================
   格子必须落成整数像素, 否则每格之间会有缝、字也会花。所以:
   先在 CSS 像素里定一个正方形边长, 再向下取整到每格宽 cellW 个设备像素。
   图集随格子一起重建, 一个格子一张, 排成一行。
=================================================================== */
function buildAtlas(cw, ch) {
  const src = document.createElement("canvas");
  src.width = CHARS.length * cw; src.height = ch;
  const g = src.getContext("2d");
  const font = (px) => `${px}px ui-monospace, "Cascadia Mono", Consolas, "DejaVu Sans Mono", monospace`;
  let size = Math.max(6, Math.round(cw * 1.55));           // 等宽字体 advance≈0.6em, 大致铺满格宽
  g.font = font(size);
  const adv = g.measureText("M").width;                    // 换字体也可能变宽, 宽了就缩小以免串格
  if (adv > cw) { size = Math.max(6, Math.round(size * cw / adv)); g.font = font(size); }
  g.textAlign = "center";
  g.textBaseline = "alphabetic";
  g.fillStyle = "#fff";
  for (let i = 0; i < CHARS.length; i++) g.fillText(CHARS[i], (i + 0.5) * cw, ch * 0.5 + size * 0.35);

  atlasTex?.destroy();
  atlasTex = device.createTexture({
    size: [src.width, src.height], format: "rgba8unorm",
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
  });
  device.queue.copyExternalImageToTexture({ source: src }, { texture: atlasTex }, [src.width, src.height]);
}

function bindGroups() {
  groups.compute = device.createBindGroup({
    layout: computePipe.getBindGroupLayout(0),
    entries: [{ binding: 0, resource: { buffer: ubo } }, { binding: 1, resource: cellsTex.createView() }],
  });
  groups.render = device.createBindGroup({
    layout: renderPipe.getBindGroupLayout(1),
    entries: [
      { binding: 0, resource: cellsTex.createView() },
      { binding: 1, resource: atlasTex.createView() },
      { binding: 2, resource: sampler },
    ],
  });
}

export function resize() {
  const side = Math.min(innerHeight * 0.88, innerWidth * 0.48);   // CSS 像素, 正方形
  const cw = Math.max(3, Math.floor((side * DPR) / COLS));        // 每格宽 (设备像素), 高 = 2cw
  if (cw === cellW) return;
  cellW = cw;
  canvas.width = COLS * cw;
  canvas.height = ROWS * 2 * cw;
  canvas.style.width = canvas.style.height = (canvas.width / DPR) + "px";
  buildAtlas(cw, 2 * cw);
  bindGroups();
}

export function writeTime(t) {
  uni[0] = t;
  device.queue.writeBuffer(ubo, 0, uni);
}