import { COLS, ROWS } from "./config.js";
import { err } from "./ui.js";
import { initGPU, resize, writeTime, device, ctx, computePipe, renderPipe, groups } from "./gpu.js";

/* =============================== 6 · 主循环 ===============================
   提交完就返回, 没有 await —— 没有回读, CPU 和 GPU 自然重叠。
======================================================================== */
let sim = 0, last = performance.now();

function frame(now) {
  sim += Math.min((now - last) / 1000, 0.1);   // 切回前台时别跳一大步
  last = now;
  writeTime(sim);

  const enc = device.createCommandEncoder();
  const pass = enc.beginComputePass();
  pass.setPipeline(computePipe);
  pass.setBindGroup(0, groups.compute);
  pass.dispatchWorkgroups(Math.ceil(COLS / 8), Math.ceil(ROWS / 8));
  pass.end();

  const view = ctx.getCurrentTexture().createView();
  const rp = enc.beginRenderPass({
    colorAttachments: [{ view, loadOp: "clear", storeOp: "store", clearValue: { r: 0, g: 0, b: 0, a: 0 } }],
  });
  rp.setPipeline(renderPipe);
  rp.setBindGroup(1, groups.render);
  rp.draw(3);
  rp.end();
  device.queue.submit([enc.finish()]);

  requestAnimationFrame(frame);
}

try {
  await initGPU();
  resize();
  requestAnimationFrame(frame);
} catch (e) {
  err("WebGPU 初始化失败: " + (e?.message ?? e));
}