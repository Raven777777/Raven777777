(() => {
  'use strict';

  const { CONFIG, AcousticDSP } = window.RoomEQ;

  const state = {
    freqs: AcousticDSP.createLogFreqGrid(CONFIG.MIN_FREQ, CONFIG.MAX_FREQ, CONFIG.NUM_POINTS),
    sampleRate: 48000,
    rawMeasuredDb: null,
    measuredDb: null,
    controlGains: [...CONFIG.HARMAN_PRESETS.standard],
    targetDb: [],
    peqFilters: [],
    predictedDb: null,
    responseBuffer: null,
    stimulusBuffer: null,
    generatedSweep: null,
    hoverIndex: -1
  };

  const el = {};
  function cacheDomElements() {
    const ids = [
      'toastContainer', 'btnLoadDemo', 'btnEmptyDemo', 'emptyOverlay',
      'sweepStartFreq', 'sweepEndFreq', 'sweepDuration', 'sweepSampleRate', 'sweepLevel', 'sweepLevelValue',
      'btnGenerateSweep', 'btnDownloadSweep', 'btnUseSweepStimulus', 'sweepStatus',
      'btnLiveMeasure', 'btnLiveCancel', 'liveStatusBadge', 'liveMeterFill', 'liveLevelText', 'liveStatus',
      'dropResponse', 'inputResponse', 'labelResponse', 'subResponse',
      'dropStimulus', 'inputStimulus', 'labelStimulus', 'subStimulus', 'btnClearStimulus',
      'selMeasureChannel', 'selSmoothing', 'selNormFreq', 'audioStatusBadge',
      'customBadge', 'btnToggleTxtModal', 'btnToggleSliders', 'iconSlidersChevron', 'slidersDrawer', 'targetSlidersContainer',
      'btnRecalcPEQ', 'cfgMinFreq', 'cfgMaxFreq', 'cfgFilterCount', 'cfgMaxBoost', 'cfgMaxCut', 'cfgMaxQ',
      'chkShowMeasured', 'chkShowTarget', 'chkShowPredicted',
      'readoutFreq', 'readoutMeasured', 'readoutTarget', 'readoutPredicted',
      'canvasWrapper', 'freqCanvas', 'statBeforeRmse', 'statAfterRmse', 'statImprovement',
      'chkAutoHeadroom', 'dropAudition', 'inputAudition', 'labelAudition', 'subAudition',
      'btnModeBypass', 'btnModeActive', 'btnAuditionPlay', 'iconPlay', 'iconPause', 'btnAuditionLoop',
      'auditionCurrentTime', 'auditionSeek', 'auditionDuration', 'miniMeterCanvas', 'auditionVolume', 'auditionAudioEl',
      'btnCopyAPO', 'btnDownloadTxt', 'peqTableBody',
      'txtModal', 'btnCloseTxtModal', 'txtCurveEditor', 'btnCopyTargetTxt', 'btnApplyTargetTxt'
    ];
    ids.forEach(id => { el[id] = document.getElementById(id); });
  }


  Object.assign(window.RoomEQ, { state, el, cacheDomElements });
})();
