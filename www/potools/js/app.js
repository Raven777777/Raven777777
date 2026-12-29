'use strict';

/* 每个工具的脚本按首次进入时顺序加载，避免进站全部拉取 */
const TOOL_SCRIPTS = {
  gif: ['js/noise.js', 'js/warp.js', 'js/palette.js', 'js/gif.js', 'js/zip.js', 'js/main.js'],
  pixel: ['js/pixel.js'],
  webp: ['js/webp.js'],
  svg: ['js/svg.js'],
};

const toolLoads = {};

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = resolve;
    s.onerror = () => reject(new Error('Failed to load ' + src));
    document.body.appendChild(s);
  });
}

function ensureToolScripts(tool) {
  if (!toolLoads[tool]) {
    toolLoads[tool] = TOOL_SCRIPTS[tool]
      .reduce((p, src) => p.then(() => loadScript(src)), Promise.resolve())
      .catch(err => {
        delete toolLoads[tool];   // 加载失败后允许再次点击重试
        throw err;
      });
  }
  return toolLoads[tool];
}

function currentView() {
  const hash = location.hash.replace(/^#\/?/, '');
  return TOOL_SCRIPTS[hash] ? hash : 'home';
}

function render() {
  const view = currentView();
  document.body.dataset.tool = view;

  document.getElementById('home').hidden = view !== 'home';
  document.querySelectorAll('[data-tool-panel]').forEach(panel => {
    panel.hidden = panel.dataset.toolPanel !== view;
  });

  if (view !== 'home') ensureToolScripts(view).catch(err => console.error(err));
  window.scrollTo(0, 0);
}

addEventListener('hashchange', render);
render();
