import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
const script = await readFile(new URL('../extension/timeline.js', import.meta.url), 'utf8');

function fixture() {
  const frames = new Map(),
    observers = [],
    paints = [];
  let id = 0,
    canvas,
    barWidth = 1000;
  const bar = {
    isConnected: true,
    getBoundingClientRect: () => ({ left: 110, right: 110 + barWidth, top: 540, width: barWidth }),
  };
  const context = {
    clearRect() {
      paints.length = 0;
    },
    fillRect(...coords) {
      paints.push([this.fillStyle, ...coords]);
    },
  };
  const window = Object.assign(new EventTarget(), {
    devicePixelRatio: 1,
    requestAnimationFrame: (fn) => {
      frames.set(++id, fn);
      return id;
    },
    cancelAnimationFrame: (id) => frames.delete(id),
  });
  const document = Object.assign(new EventTarget(), {
    createElement() {
      return {
        style: {},
        hidden: false,
        getContext: () => context,
        setAttribute(k, v) {
          this[k] = v;
        },
        remove() {
          this.isConnected = false;
        },
      };
    },
  });
  const player = {
    clientWidth: 1020,
    clientHeight: 600,
    querySelector: () => bar,
    appendChild(el) {
      canvas = el;
      el.isConnected = true;
    },
    getBoundingClientRect: () => ({ left: 100, right: 1120, top: 0, bottom: 600, width: 1020, height: 600 }),
  };
  const video = { closest: () => player };
  class Observer {
    constructor(callback) {
      this.callback = callback;
      observers.push(this);
    }
    observe() {}
    unobserve() {}
    disconnect() {
      this.stopped = true;
    }
  }
  const env = { window, document, ResizeObserver: Observer, MutationObserver: Observer, AbortController };
  runInNewContext(script, env);
  return {
    api: env.tracciaTimeline,
    video,
    player,
    window,
    observers,
    paints,
    frames,
    get canvas() {
      return canvas;
    },
    barSize(n) {
      barWidth = n;
    },
    flush() {
      for (const fn of frames.values()) fn();
      frames.clear();
    },
  };
}

test('la doppia barra colloca il minuto 45 su cinque ore e conserva i tratti saltati', () => {
  const f = fixture();
  const state = {
    duration: 18000,
    translatedRanges: [
      [0, 180],
      [2700, 2880],
    ],
    voicedRanges: [[2700, 2790]],
  };
  f.api.update(f.video, state);
  f.flush();
  assert.equal(f.canvas.style.left, '10px');
  assert.equal(f.canvas.style.top, '532px');
  assert.equal(f.canvas.style.width, '1000px');
  assert.equal(f.canvas.style.pointerEvents, 'none');
  assert.equal(f.canvas.role, 'img');
  assert.match(f.canvas['aria-label'], /testo tradotto/);
  assert.equal(f.paints.length, 3);
  assert.deepEqual(
    f.paints.map(([color, x, y, width]) => [x, y, width]),
    [
      [0, 0, 10],
      [150, 0, 10],
      [150, 3.5, 5],
    ]
  );
  f.api.update(f.video, structuredClone(state));
  assert.equal(f.frames.size, 0);
  f.api.update(f.video, { ...state, ad: true });
  assert.equal(f.canvas.hidden, true);
  f.api.update(f.video, state);
  assert.equal(f.canvas.hidden, false);
  f.barSize(800);
  f.observers[0].callback();
  f.flush();
  assert.equal(f.canvas.style.width, '800px');
  assert.equal(f.paints[1][1], 120);
});
test('la barra segue il player sostituito e rilascia canvas e osservatori a fine sessione', () => {
  const f = fixture();
  const state = { duration: 180, translatedRanges: [], voicedRanges: [] };
  f.api.update(f.video, state);
  f.flush();
  const old = f.canvas;
  f.api.update({ closest: () => ({ ...f.player }) }, state);
  f.flush();
  assert.equal(old.isConnected, false);
  assert.ok(f.canvas.isConnected);
  f.api.update(f.video, { ...state, duration: Infinity });
  assert.equal(f.canvas.isConnected, false);
  assert.ok(f.observers.every((o) => o.stopped));
  f.api.update(f.video, state);
  f.flush();
  f.api.clear();
  assert.equal(f.canvas.isConnected, false);
  f.window.dispatchEvent(new Event('resize'));
  assert.equal(f.frames.size, 0);
});
