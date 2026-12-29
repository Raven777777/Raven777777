window.RoomEQ = window.RoomEQ || {};
(() => {
  'use strict';

  const CONFIG = Object.freeze({
    NUM_POINTS: 240,
    MIN_FREQ: 20,
    MAX_FREQ: 20000,
    CONTROL_FREQS: [20, 30, 50, 80, 150, 300, 500, 1000, 2000, 4000, 8000, 16000, 20000],
    HARMAN_PRESETS: {
      standard:  [4.5, 4.5, 3.8, 2.2, 0.6, 0.0, 0.0, -0.5, -1.2, -2.0, -3.0, -4.5, -5.2],
      cinema:    [6.5, 6.5, 5.5, 3.5, 1.0, 0.0, 0.0, -0.5, -1.2, -2.0, -3.0, -4.5, -5.2],
      nearfield: [2.5, 2.5, 2.0, 1.2, 0.3, 0.0, 0.0, -0.4, -1.0, -1.6, -2.4, -3.5, -4.0],
      flat:      [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0,  0.0,  0.0,  0.0,  0.0,  0.0,  0.0]
    },
    COLORS: {
      wellBg: '#0C0D0F',
      gridZero: 'rgba(142, 149, 162, 0.42)',
      gridMajor: 'rgba(62, 67, 75, 0.65)',
      gridMinor: 'rgba(42, 45, 50, 0.5)',
      axisText: '#8E95A2',
      axisZeroText: '#ECEEF2',
      activeBandFill: 'rgba(16, 185, 129, 0.045)',
      measured: '#00C2D1',
        target: '#FF5500',
      predicted: '#10B981',
      crosshair: 'rgba(236, 238, 242, 0.38)'
    }
  });

  window.RoomEQ.CONFIG = CONFIG;
})();
