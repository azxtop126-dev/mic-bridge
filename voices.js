/* محرك الأصوات: تغيير طبقة الصوت + فلاتر. يشتغل داخل المتصفح بدون أي مكتبة خارجية. */
(function (root) {
  'use strict';

  /* ---------- تغيير الطبقة (delay-line pitch shifter، أسلوب Jungle) ---------- */
  function fadeBuffer(ctx, activeTime, fadeTime) {
    const sr = ctx.sampleRate;
    const length1 = Math.round(activeTime * sr);
    const length2 = Math.round((activeTime - 2 * fadeTime) * sr);
    const length = length1 + length2;
    const buffer = ctx.createBuffer(1, length, sr);
    const p = buffer.getChannelData(0);
    const fadeLength = Math.round(fadeTime * sr);
    const fadeIndex2 = length1 - fadeLength;
    for (let i = 0; i < length1; i++) {
      let v;
      if (i < fadeLength) v = Math.sqrt(i / fadeLength);
      else if (i >= fadeIndex2) v = Math.sqrt(1 - (i - fadeIndex2) / fadeLength);
      else v = 1;
      p[i] = v;
    }
    return buffer;
  }

  function delayTimeBuffer(ctx, activeTime, fadeTime, shiftUp) {
    const sr = ctx.sampleRate;
    const length1 = Math.round(activeTime * sr);
    const length2 = Math.round((activeTime - 2 * fadeTime) * sr);
    const length = length1 + length2;
    const buffer = ctx.createBuffer(1, length, sr);
    const p = buffer.getChannelData(0);
    for (let i = 0; i < length1; i++) p[i] = shiftUp ? (length1 - i) / length : i / length1;
    return buffer;
  }

  class Jungle {
    constructor(ctx) {
      const delayTime = 0.1, fadeTime = 0.05, bufferTime = 0.1;
      this.delayTime = delayTime;
      this.input = ctx.createGain();
      this.output = ctx.createGain();

      const mods = [0, 1, 2, 3].map(() => ctx.createBufferSource());
      const down = delayTimeBuffer(ctx, bufferTime, fadeTime, false);
      const up = delayTimeBuffer(ctx, bufferTime, fadeTime, true);
      mods[0].buffer = down; mods[1].buffer = down; mods[2].buffer = up; mods[3].buffer = up;
      mods.forEach((m) => { m.loop = true; });

      this.modGains = mods.map(() => ctx.createGain());
      this.modGains[2].gain.value = 0; this.modGains[3].gain.value = 0;
      mods.forEach((m, i) => m.connect(this.modGains[i]));

      this.out1 = ctx.createGain(); this.out2 = ctx.createGain();
      const delay1 = ctx.createDelay(); const delay2 = ctx.createDelay();
      this.modGains[0].connect(this.out1); this.modGains[2].connect(this.out1);
      this.modGains[1].connect(this.out2); this.modGains[3].connect(this.out2);
      this.out1.connect(delay1.delayTime); this.out2.connect(delay2.delayTime);

      const fade1 = ctx.createBufferSource(); const fade2 = ctx.createBufferSource();
      const fb = fadeBuffer(ctx, bufferTime, fadeTime);
      fade1.buffer = fb; fade2.buffer = fb; fade1.loop = true; fade2.loop = true;
      const mix1 = ctx.createGain(); const mix2 = ctx.createGain();
      mix1.gain.value = 0; mix2.gain.value = 0;
      fade1.connect(mix1.gain); fade2.connect(mix2.gain);

      this.input.connect(delay1); this.input.connect(delay2);
      delay1.connect(mix1); delay2.connect(mix2);
      mix1.connect(this.output); mix2.connect(this.output);

      const t = ctx.currentTime + 0.05;
      const t2 = t + bufferTime - fadeTime;
      mods[0].start(t); mods[1].start(t2); mods[2].start(t); mods[3].start(t2);
      fade1.start(t); fade2.start(t2);
      this.sources = [...mods, fade1, fade2];
      this.all = [this.input, this.output, ...this.modGains, this.out1, this.out2, delay1, delay2, mix1, mix2];
      this.ctx = ctx;
    }
    /** semitones: موجب = أحد، سالب = أغلظ */
    setPitch(semitones) {
      const r = Math.pow(2, semitones / 12);
      const mult = r > 1 ? r - 1 : 1 - r;
      const upMode = r > 1;
      this.modGains[0].gain.value = upMode ? 0 : 1; this.modGains[1].gain.value = upMode ? 0 : 1;
      this.modGains[2].gain.value = upMode ? 1 : 0; this.modGains[3].gain.value = upMode ? 1 : 0;
      this.out1.gain.value = this.delayTime * mult * 0.5 * 2;
      this.out2.gain.value = this.delayTime * mult * 0.5 * 2;
    }
    stop() {
      this.sources.forEach((s) => { try { s.stop(); } catch (e) {} });
      this.all.forEach((n) => { try { n.disconnect(); } catch (e) {} });
    }
  }

  function distCurve(k) {
    const n = 2048, c = new Float32Array(n), d = Math.tanh(k);
    for (let i = 0; i < n; i++) { const x = (i * 2) / (n - 1) - 1; c[i] = Math.tanh(x * k) / d; }
    return c;
  }

  /* ---------- بناء سلسلة الصوت من وصف بسيط ---------- */
  function buildChain(ctx, s) {
    const nodes = [];
    const stops = [];
    const input = ctx.createGain();
    let tail = input;
    const add = (n) => { tail.connect(n); tail = n; nodes.push(n); return n; };
    const biq = (type, f, g, q) => {
      const b = ctx.createBiquadFilter();
      b.type = type; b.frequency.value = f;
      if (g !== undefined) b.gain.value = g;
      if (q !== undefined) b.Q.value = q;
      return add(b);
    };

    if (s.pitch) {
      const j = new Jungle(ctx);
      j.setPitch(s.pitch);
      tail.connect(j.input); tail = j.output;
      stops.push(() => j.stop());
    }
    if (s.hp) biq('highpass', s.hp);
    if (s.ls) biq('lowshelf', s.ls[0], s.ls[1]);
    if (s.pk) biq('peaking', s.pk[0], s.pk[1], s.pk[2] || 1);
    if (s.hs) biq('highshelf', s.hs[0], s.hs[1]);
    if (s.ring) {
      const g = ctx.createGain(); g.gain.value = 0;
      const o = ctx.createOscillator(); o.type = 'sine'; o.frequency.value = s.ring;
      o.connect(g.gain); o.start();
      stops.push(() => o.stop());
      nodes.push(g, o);
      tail.connect(g); tail = g;
    }
    if (s.dist) { const w = ctx.createWaveShaper(); w.curve = distCurve(s.dist); w.oversample = '2x'; add(w); }
    if (s.lp) biq('lowpass', s.lp);
    if (s.echo) {
      const sum = ctx.createGain();
      const d = ctx.createDelay(1); d.delayTime.value = s.echo.t;
      const fb = ctx.createGain(); fb.gain.value = s.echo.fb;
      const lpf = ctx.createBiquadFilter(); lpf.type = 'lowpass'; lpf.frequency.value = 2600;
      const wet = ctx.createGain(); wet.gain.value = s.echo.mix;
      tail.connect(sum);
      tail.connect(d); d.connect(lpf); lpf.connect(fb); fb.connect(d);
      lpf.connect(wet); wet.connect(sum);
      nodes.push(sum, d, fb, lpf, wet);
      tail = sum;
    }
    if (s.comp) {
      const c = ctx.createDynamicsCompressor();
      c.threshold.value = -30; c.knee.value = 20; c.ratio.value = 8; c.attack.value = 0.005; c.release.value = 0.2;
      add(c);
    }
    const output = ctx.createGain();
    output.gain.value = s.gain || 1;
    tail.connect(output);

    return {
      input,
      output,
      dispose() {
        stops.forEach((f) => { try { f(); } catch (e) {} });
        try { input.disconnect(); } catch (e) {}
        nodes.forEach((n) => { try { n.disconnect(); } catch (e) {} });
        try { output.disconnect(); } catch (e) {}
      },
    };
  }

  /* ---------- الأصوات الثمانية ---------- */
  const VOICES = [
    { id: 'natural', name: 'طبيعي', icon: '🙂', spec: {} },
    { id: 'deep1', name: 'رجل ثقيل', icon: '🧔', spec: { pitch: -3, ls: [220, 5], comp: 1, gain: 1.1 } },
    { id: 'mask', name: 'مقنّع', icon: '🎭', spec: { pitch: -6, ls: [200, 9], pk: [1200, 3, 1], dist: 2, lp: 4200, comp: 1, gain: 1.2 } },
    { id: 'beast', name: 'وحش', icon: '👹', spec: { pitch: -10, ls: [160, 12], dist: 4, lp: 3200, comp: 1, gain: 1.25 } },
    { id: 'kid', name: 'بزر', icon: '🧒', spec: { pitch: 6, hs: [4000, 3], pk: [2600, 3, 1], gain: 1.7 } },
    { id: 'robot', name: 'روبوت', icon: '🤖', spec: { ring: 55, echo: { t: 0.013, fb: 0.5, mix: 0.5 }, hs: [3000, 3], gain: 1.2 } },
    { id: 'radio', name: 'لاسلكي', icon: '📻', spec: { hp: 450, lp: 2800, dist: 3, pk: [1500, 5, 1], comp: 1, gain: 1.1 } },
    { id: 'ghost', name: 'شبح', icon: '👻', spec: { pitch: -2, lp: 3500, echo: { t: 0.27, fb: 0.5, mix: 0.55 } } },
  ];

  const api = { VOICES, buildChain, Jungle };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.MicVoices = api;
})(typeof window !== 'undefined' ? window : globalThis);
