/* ========================= 2 · 文档自适应 / 布局 =========================
   fitDoc: 字号本身已由 min(vh, vw) 缩放, 这一步只是兜底 —— 换系统、换字体
   度量变了也不会撑出滚动条。放在 WebGPU 之前, GPU 挂了文档也照样排好。
   setRelayout: WebGPU 就绪后接管画布重建。
===================================================================== */
const doc = document.getElementById("doc");

export function fitDoc() {
  doc.style.fontSize = "";
  let fs = parseFloat(getComputedStyle(doc).fontSize);
  const budget = innerHeight * 0.93;
  while (doc.scrollHeight > budget && fs > 6) { fs -= 0.4; doc.style.fontSize = fs + "px"; }
}

export function err(msg) {                // 所有报错都走这里: 浮层提示, 不动文档
  console.error(msg);
  let box = document.getElementById("err");
  if (!box) { box = document.createElement("pre"); box.id = "err"; document.body.append(box); }
  box.textContent = msg;
}

let relayout = () => {};                  // 重建画布/图集, 由 gpu.js 赋实际函数
export function setRelayout(fn) { relayout = fn; }

let queued = 0;
addEventListener("resize", () => {
  if (queued) return;
  queued = requestAnimationFrame(() => { queued = 0; relayout(); fitDoc(); });
});
fitDoc();