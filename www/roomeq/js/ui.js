(() => {
  'use strict';

  const { el } = window.RoomEQ;

  let sharedAudioCtx = null;
  function getAudioContext() {
    if (!sharedAudioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      sharedAudioCtx = new AudioContextClass();
    }
    return sharedAudioCtx;
  }

  function showToast(message, type = 'info') {
    const toast = document.createElement('div');
    const styles = {
      info: 'bg-panel border-hairlineHi text-ink',
      success: 'bg-panel border-calGreen text-calGreen',
      warning: 'bg-panel border-braun text-braun',
      error: 'bg-panel border-rose-500 text-rose-300'
    };
    toast.className = `px-3.5 py-2 rounded-[2px] border text-[11px] font-mono transition-all duration-200 translate-y-2 opacity-0 ${styles[type] || styles.info}`;
    toast.textContent = message;
    el.toastContainer.appendChild(toast);
    requestAnimationFrame(() => toast.classList.remove('translate-y-2', 'opacity-0'));
    setTimeout(() => {
      toast.classList.add('opacity-0', 'translate-y-2');
      setTimeout(() => toast.remove(), 220);
    }, 2800);
  }

  function copyTextToClipboard(text) {
    const fallbackCopy = () => {
      const textarea = document.createElement('textarea');
      textarea.value = text;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      try {
        document.execCommand('copy');
        showToast('已复制到剪贴板', 'success');
      } catch {
        showToast('复制失败，请使用下载 TXT', 'error');
      }
      document.body.removeChild(textarea);
    };

    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => showToast('已复制到剪贴板', 'success'),
        fallbackCopy
      );
    } else {
      fallbackCopy();
    }
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }


  Object.assign(window.RoomEQ, { getAudioContext, showToast, copyTextToClipboard, triggerDownload });
})();
