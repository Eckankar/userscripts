// ==UserScript==
// @name         Silence-Aware AudioContext Suspender
// @namespace    https://mathemaniac.org
// @version      0.1.0
// @description  Suspend idle Web Audio contexts after sustained output silence, without cutting off long sounds.
// @match        *://*/*
// @run-at       document-start
// @grant        none
// @sandbox      raw
// @inject-into  page
// @copyright    2026, Sebastian Paaske Tørholm
// @license      MIT
// ==/UserScript==

// Motivation for script:
//
// If a page keeps an AudioContext open, Firefox will hang on to the
// stream. In my linux setup, that means that my headphones (Bose QuietComforts,
// that should automatically switch between my laptop and phone) get locked
// on the active stream from my laptop, even if just silence is playing,
// preventing it from switching to my phone automatically.
//
// I found https://github.com/h43z/audiocontextsuspender/,
// but it doesn't fully handle the problem of streams playing silence.
//
// This extends the method to monitor ongoing streams actively for
// prolonged silences, and shut them down in those cases as well.

(() => {
  try {
    if (localStorage.getItem('disableAudioContextSuspender')) return;
  } catch {
    // localStorage may be unavailable on some pages.
  }

  const NativeAudioContext = window.AudioContext || window.webkitAudioContext;
  if (!NativeAudioContext || !window.AudioNode || !window.AudioScheduledSourceNode) return;

  const SILENCE_MS = 2000;
  const CHECK_MS = 100;
  const MIN_RMS = 0.001; // About -60 dBFS.
  const MIN_POWER = MIN_RMS * MIN_RMS;

  const nativeConnect = AudioNode.prototype.connect;
  const nativeDisconnect = AudioNode.prototype.disconnect;

  const contexts = new WeakMap();
  const tappedOutputs = new WeakMap();

  function stopWatching(meta) {
    if (meta.timer !== null) {
      clearInterval(meta.timer);
      meta.timer = null;
    }
  }

  function watch(ctx, meta) {
    if (meta.timer !== null || ctx.state !== 'running') return;
    meta.lastAudibleAt = performance.now();
    meta.timer = setInterval(() => {
      if (ctx.state !== 'running') {
        stopWatching(meta);
        return;
      }

      meta.analyser.getFloatTimeDomainData(meta.samples);
      let power = 0;
      for (let i = 0; i < meta.samples.length; i++) {
        power += meta.samples[i] * meta.samples[i];
      }

      const now = performance.now();
      if (power / meta.samples.length > MIN_POWER) {
        meta.lastAudibleAt = now;
      }

      if (now - meta.lastAudibleAt < SILENCE_MS || now < meta.keepAliveUntil) return;

      stopWatching(meta);
      meta.autoSuspended = true;
      const wakeAtSuspend = meta.wakeCount;
      ctx.suspend().then(() => {
        // A sound may have started while suspend() was still in progress.
        if (meta.autoSuspended && meta.wakeCount !== wakeAtSuspend) {
          ctx.resume().catch(() => {});
        }
      }).catch(() => {
        meta.autoSuspended = false;
        watch(ctx, meta);
      });
    }, CHECK_MS);
  }

  class MonitoredAudioContext extends NativeAudioContext {
    constructor(...args) {
      super(...args);

      const analyser = this.createAnalyser();
      analyser.fftSize = 2048;
      const silent = this.createGain();
      silent.gain.value = 0;

      // Meter audio via a parallel zero-volume path, leaving actual output alone.
      nativeConnect.call(analyser, silent);
      nativeConnect.call(silent, this.destination);

      const meta = {
        analyser,
        samples: new Float32Array(analyser.fftSize),
        timer: null,
        lastAudibleAt: performance.now(),
        keepAliveUntil: 0,
        wakeCount: 0,
        autoSuspended: false,
      };
      contexts.set(this, meta);

      this.addEventListener('statechange', () => {
        if (this.state === 'running') {
          meta.autoSuspended = false;
          watch(this, meta);
        } else {
          stopWatching(meta);
        }
      });
      watch(this, meta);
    }
  }

  AudioNode.prototype.connect = function(destination, ...args) {
    const result = nativeConnect.call(this, destination, ...args);
    const meta = contexts.get(this.context);
    if (meta && destination === this.context.destination) {
      const output = args[0] ?? 0;
      let outputs = tappedOutputs.get(this);
      if (!outputs) {
        outputs = new Set();
        tappedOutputs.set(this, outputs);
      }
      if (!outputs.has(output)) {
        nativeConnect.call(this, meta.analyser, output, 0);
        outputs.add(output);
      }
    }
    return result;
  };

  AudioNode.prototype.disconnect = function(...args) {
    const result = nativeDisconnect.apply(this, args);
    const outputs = tappedOutputs.get(this);
    const meta = contexts.get(this.context);
    if (!outputs || !meta) return result;

    if (args.length === 0 || typeof args[0] === 'number') {
      // Native disconnect() already removed the meter connections.
      if (args.length === 0) outputs.clear();
      else outputs.delete(args[0]);
    } else if (args[0] === this.context.destination) {
      // Native disconnect(destination) doesn't remove our separate meter tap.
      const toRemove = args.length >= 2 ? [args[1]] : [...outputs];
      for (const output of toRemove) {
        if (outputs.delete(output)) {
          nativeDisconnect.call(this, meta.analyser, output, 0);
        }
      }
    }

    if (outputs.size === 0) tappedOutputs.delete(this);
    return result;
  };

  // AudioBufferSourceNode overrides start() in some browsers, so wrapping
  // AudioScheduledSourceNode.prototype.start alone does not intercept it.
  for (const Ctor of [window.AudioScheduledSourceNode,
                     window.AudioBufferSourceNode,
                     window.OscillatorNode,
                     window.ConstantSourceNode]) {
    const proto = Ctor?.prototype;
    if (!proto || !Object.prototype.hasOwnProperty.call(proto, 'start')) continue;
    const nativeStart = proto.start;
    proto.start = function(...args) {
      // Keep the native scheduling semantics and argument validation.
      const result = nativeStart.apply(this, args);
      const ctx = this.context;
      const meta = contexts.get(ctx);
      if (meta) {
        const now = performance.now();
        const when = typeof args[0] === 'number' ? args[0] : ctx.currentTime;
        const delayMs = Math.max(0, (when - ctx.currentTime) * 1000);
        meta.lastAudibleAt = now;
        meta.keepAliveUntil = Math.max(meta.keepAliveUntil, now + delayMs + SILENCE_MS);
        meta.wakeCount++;
        if (meta.autoSuspended && ctx.state === 'suspended') {
          ctx.resume().catch(() => {});
        }
      }
      return result;
    };
  }

  window.AudioContext = MonitoredAudioContext;
  if (window.webkitAudioContext === NativeAudioContext) {
    window.webkitAudioContext = MonitoredAudioContext;
  }
})();
