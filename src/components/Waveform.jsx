import { useEffect, useRef } from 'react';

// Draws a min/max peak waveform from an AudioBuffer onto a canvas.
export default function Waveform({ buffer, color = '#d4af37', height = 52 }) {
  const ref = useRef(null);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !buffer) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(10, Math.floor(canvas.clientWidth * dpr));
    const h = Math.floor(height * dpr);
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);
    const data = buffer.getChannelData(0);
    const step = Math.max(1, Math.floor(data.length / w));
    ctx.fillStyle = color;
    const mid = h / 2;
    for (let x = 0; x < w; x++) {
      let min = 1;
      let max = -1;
      const start = x * step;
      const end = Math.min(start + step, data.length);
      for (let i = start; i < end; i += 4) {
        const v = data[i];
        if (v < min) min = v;
        if (v > max) max = v;
      }
      const y1 = mid - max * (mid - 1);
      const y2 = mid - min * (mid - 1);
      ctx.fillRect(x, y1, 1, Math.max(1, y2 - y1));
    }
  }, [buffer, color, height]);

  return <canvas ref={ref} className="wave-canvas" style={{ height }} />;
}
