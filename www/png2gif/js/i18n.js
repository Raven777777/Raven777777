'use strict';

/* 界面语言：浏览器/系统语言优先，中文→中文，其余一律英语（默认英语） */
const STR = {
  en: {
    title: 'PNG Noise Dither → Transparent GIF',
    appTitle: 'PNG Noise Dither → Transparent GIF',
    tagline: 'Mathematically seamless loop',
    dropA: 'Drop images (multiple allowed)',
    dropB: 'or click to choose',
    outSize: 'Output size',
    outW: 'Output width',
    outH: 'Output height',
    linkLocked: 'Aspect ratio locked',
    linkUnlocked: 'Unlocked: width and height independent',
    colors: 'Colors',
    colorsAria: 'GIF colors',
    originalColors: 'Full color',
    safe: 'Safe margin',
    amp: 'Warp strength',
    freq: 'Noise frequency',
    oct: 'Detail octaves (FBM)',
    frames: 'Loop frames',
    fps: 'Frame rate (GIF delay)',
    pause: 'Pause preview',
    play: 'Play preview',
    export: 'Export Transparent GIF',
    exportN: 'Export {0} GIFs',
    empty: 'No image loaded',
    loadFail: 'Image failed to load',
    loadedN: 'Loaded {0} images (previewing #1)',
    loadedOne: 'Loaded: {0}',
    imageN: 'Image {0}/{1}: ',
    palette: 'Building palette…',
    encoding: 'Rendering & encoding {0} / {1} frames…',
    packing: 'Packing ZIP…',
    doneN: '✓ Done: {0} GIFs ({1}×{2}, {3} frames), packed as ZIP',
    doneOne: '✓ Done: {0}×{1}, {2} frames, {3} KB',
    fail: 'Export failed: {0}',
  },
  zh: {
    title: 'PNG 噪波抖动 → 透明底 GIF',
    appTitle: 'PNG 噪波抖动 → 透明 GIF',
    tagline: '数学上首尾衔接的无缝循环',
    dropA: '拖入 图片（可多选）',
    dropB: '或点击选择',
    outSize: '输出尺寸',
    outW: '输出宽度',
    outH: '输出高度',
    linkLocked: '已锁定宽高比例',
    linkUnlocked: '已解锁，宽高独立',
    colors: '颜色数',
    colorsAria: 'GIF 颜色数',
    originalColors: '原彩',
    safe: '安全边界',
    amp: '扭曲强度',
    freq: '噪波频率',
    oct: '细节层数 (FBM)',
    frames: '循环帧数',
    fps: '帧率 (GIF 延迟)',
    pause: '暂停预览',
    play: '播放预览',
    export: '导出透明 GIF',
    exportN: '批量导出 {0} 张 GIF',
    empty: '尚未载入图片',
    loadFail: '图片载入失败',
    loadedN: '已载入 {0} 张图片（预览第 1 张）',
    loadedOne: '已载入：{0}',
    imageN: '第 {0}/{1} 张：',
    palette: '正在构建调色板…',
    encoding: '渲染并编码  {0} / {1} 帧…',
    packing: '正在打包 ZIP…',
    doneN: '✓ 导出完成：{0} 张 GIF（{1}×{2}，{3} 帧），已打包 ZIP',
    doneOne: '✓ 导出完成：{0}×{1}，{2} 帧，{3} KB',
    fail: '导出失败：{0}',
  },
};

const LANG = (() => {
  const list = navigator.languages?.length ? navigator.languages : [navigator.language];
  const first = String(list.find(Boolean) || '').toLowerCase();
  return first.startsWith('zh') ? 'zh' : 'en';
})();

function t(key, ...args) {
  const s = STR[LANG][key] ?? STR.en[key] ?? key;
  return s.replace(/\{(\d)\}/g, (_, i) => args[i] ?? '');
}

/* HTML 里的语言无关文案：data-i18n / data-i18n-title / data-i18n-aria */
document.documentElement.lang = LANG === 'zh' ? 'zh-CN' : 'en';
document.title = t('title');
document.querySelectorAll('[data-i18n]').forEach(el => { el.textContent = t(el.dataset.i18n); });
document.querySelectorAll('[data-i18n-title]').forEach(el => { el.title = t(el.dataset.i18nTitle); });
document.querySelectorAll('[data-i18n-aria]').forEach(el => { el.setAttribute('aria-label', t(el.dataset.i18nAria)); });
