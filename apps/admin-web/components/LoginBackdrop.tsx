'use client';

import { useEffect, useRef } from 'react';
import { usePrefs } from '@/hooks/usePrefs';
import { getPrefs } from '@/lib/prefs';

const LINK = 160;

/**
 * Living background of the login screen: installations (dots) linked when near, with heartbeats travelling the links.
 * Decorative, drawn only after hydration (so it never competes with the first paint), capped at 30 fps, and a single
 * still frame under prefers-reduced-motion. Colours come from the canvas's CSS (`color` and `--pulse`), so it follows
 * the device theme.
 */
export default function LoginBackdrop() {
  const ref = useRef<HTMLCanvasElement>(null);
  const enabled = usePrefs().loginBackdrop === 'on';

  useEffect(() => {
    const canvas = ref.current;
    // jsdom has no canvas implementation.
    if (!canvas || typeof CanvasRenderingContext2D === 'undefined') return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const still = window.matchMedia('(prefers-reduced-motion: reduce)');
    const scheme = window.matchMedia('(prefers-color-scheme: dark)');
    let w = 0;
    let h = 0;
    let frame = 0;
    let last = 0;
    let sinceBeat = 0;
    let nodes: { x: number; y: number; vx: number; vy: number }[] = [];
    let beats: { a: number; b: number; t: number }[] = [];

    const near = (i: number, j: number) => Math.hypot(nodes[i]!.x - nodes[j]!.x, nodes[i]!.y - nodes[j]!.y);

    function draw(dt: number) {
      const style = getComputedStyle(canvas!);
      const ink = style.color;
      const pulse = style.getPropertyValue('--pulse').trim() || ink;
      ctx!.clearRect(0, 0, w, h);

      for (const n of nodes) {
        n.x += n.vx * dt;
        n.y += n.vy * dt;
        if (n.x < 0 || n.x > w) n.vx = -n.vx;
        if (n.y < 0 || n.y > h) n.vy = -n.vy;
      }

      ctx!.strokeStyle = ink;
      ctx!.fillStyle = ink;
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const d = near(i, j);
          if (d > LINK) continue;
          ctx!.globalAlpha = 0.22 * (1 - d / LINK);
          ctx!.beginPath();
          ctx!.moveTo(nodes[i]!.x, nodes[i]!.y);
          ctx!.lineTo(nodes[j]!.x, nodes[j]!.y);
          ctx!.stroke();
        }
        ctx!.globalAlpha = 0.4;
        ctx!.beginPath();
        ctx!.arc(nodes[i]!.x, nodes[i]!.y, 2, 0, Math.PI * 2);
        ctx!.fill();
      }

      sinceBeat += dt;
      if (sinceBeat > 0.5 && nodes.length > 1) {
        sinceBeat = 0;
        const a = Math.floor(Math.random() * nodes.length);
        const b = nodes.findIndex((_, j) => j !== a && near(a, j) < LINK);
        if (b >= 0) beats.push({ a, b, t: 0 });
      }
      beats = beats.filter((beat) => (beat.t += dt * 0.9) < 1.6);
      ctx!.strokeStyle = pulse;
      ctx!.fillStyle = pulse;
      for (const { a, b, t } of beats) {
        const from = nodes[a]!;
        const to = nodes[b]!;
        ctx!.globalAlpha = 1;
        ctx!.beginPath();
        if (t < 1) {
          // On the way.
          ctx!.arc(from.x + (to.x - from.x) * t, from.y + (to.y - from.y) * t, 2.5, 0, Math.PI * 2);
          ctx!.fill();
        } else {
          // Arrived: one fading ring.
          ctx!.globalAlpha = (1.6 - t) / 0.6;
          ctx!.arc(to.x, to.y, 3 + (t - 1) * 24, 0, Math.PI * 2);
          ctx!.stroke();
        }
      }
      ctx!.globalAlpha = 1;
    }

    function tick(now: number) {
      frame = requestAnimationFrame(tick);
      if (now - last < 33) return;
      draw(Math.min((now - last) / 1000, 0.1));
      last = now;
    }

    function run() {
      cancelAnimationFrame(frame);
      if (still.matches || getPrefs().motion === 'off') draw(0);
      else frame = requestAnimationFrame(tick);
    }

    function resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
      w = canvas!.clientWidth;
      h = canvas!.clientHeight;
      canvas!.width = w * dpr;
      canvas!.height = h * dpr;
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      const count = Math.min(70, Math.round((w * h) / 17000));
      nodes = Array.from({ length: count }, () => ({
        x: Math.random() * w,
        y: Math.random() * h,
        vx: (Math.random() - 0.5) * 16,
        vy: (Math.random() - 0.5) * 16,
      }));
      beats = [];
      draw(0);
    }

    const repaint = () => draw(0);
    resize();
    run();
    window.addEventListener('resize', resize);
    still.addEventListener('change', run);
    scheme.addEventListener('change', repaint);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('resize', resize);
      still.removeEventListener('change', run);
      scheme.removeEventListener('change', repaint);
    };
  }, [enabled]);

  if (!enabled) return null;
  return <canvas ref={ref} className="login-backdrop" aria-hidden="true" />;
}
