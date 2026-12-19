/* Studio: a multitrack recorder. Voice/audio tracks record a microphone or hold imported sound;
   instrument tracks play synths, or a sampler that pitches one sound across the keyboard; drum
   tracks play 16 pads. Time is kept in beats (4/4), so notes follow the tempo; audio keeps its length.
   Uses $, esc, toast, api, fmtTime, saveAudio, clickBlip and exportFormat from app.js. */
(() => {
  const BEATS_PER_BAR = 4;
  const ZOOMS = [6, 8, 12, 16, 24, 32, 48, 64, 96, 128]; // pixels per beat
  const LOOKAHEAD = 0.15; // seconds of notes scheduled ahead of the playhead
  const MIN_BARS = 32;
  const NOTE_NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
  const noteName = (p) => `${NOTE_NAMES[p % 12]}${Math.floor(p / 12) - 1}`;
  const isBlack = (p) => [1, 3, 6, 8, 10].includes(p % 12);
  const uid = () => Math.random().toString(36).slice(2, 10);
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const TYPE_COLORS = { audio: "#ff6b8b", instrument: "#4ea8ff", drums: "#ffb020" };
  const EXTRA_COLORS = ["#a78bfa", "#36e2b4", "#f472b6", "#facc15", "#60a5fa", "#fb923c", "#34d399"];
  const ICONS = {
    audio: '<rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/>',
    instrument: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M8 4v10M16 4v10M12 14v6M8 14h1M15 14h1"/>',
    drums: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/>',
  };
  const INSTRUMENTS = {
    piano: "Grand piano", epiano: "Electric piano", organ: "Organ", lead: "Synth lead",
    bass: "Synth bass", pad: "Warm pad", pluck: "Pluck", sampler: "Sampler (your sound)",
  };
  const trackName = (kind) => INSTRUMENTS[kind].replace(/ \(.*\)$/, "");
  const PADS = ["Kick", "Snare", "Clap", "Rim", "Closed hat", "Open hat", "Crash", "Ride",
    "Low tom", "Mid tom", "High tom", "Cowbell", "Shaker", "Snap", "808", "Perc"];
  const PAD_KEYS = ["Digit1", "Digit2", "Digit3", "Digit4", "KeyQ", "KeyW", "KeyE", "KeyR",
    "KeyA", "KeyS", "KeyD", "KeyF", "KeyZ", "KeyX", "KeyC", "KeyV"];
  const PIANO_KEYS = ["KeyA", "KeyW", "KeyS", "KeyE", "KeyD", "KeyF", "KeyT", "KeyG", "KeyY", "KeyH", "KeyU", "KeyJ",
    "KeyK", "KeyO", "KeyL", "KeyP", "Semicolon"]; // C up to the E an octave above
  const GM_DRUMS = { 36: 0, 35: 0, 38: 1, 40: 1, 39: 2, 37: 3, 42: 4, 44: 4, 46: 5, 49: 6, 57: 6, 51: 7, 59: 7,
    45: 8, 41: 8, 47: 9, 48: 9, 50: 10, 43: 10, 56: 11, 70: 12, 69: 12, 54: 13 };
  const ROLL_ROW = 14;
  const ROLL_KEYS_W = 54;
  const ROLL_LOW = 24, ROLL_HIGH = 96;

  let project = null;
  let ctx = null, master = null, metroGain = null;
  const nodes = new Map(); // track id -> { input, vol, pan }
  const buffers = new Map(); // file name -> AudioBuffer
  const peaks = new Map(); // file name -> Float32Array
  let drumKit = null;
  let ppb = 32;
  let selTrack = null, selClip = null, editClip = null;
  let playhead = 0; // beats, when stopped
  let undoStack = [], redoStack = [];
  let saveTimer = null, saving = Promise.resolve();
  let openToken = 0;
  let panelTab = "play";
  let octave = 4;
  let selPad = 0;
  let metronome = false, countIn = true, loopOn = false, loop = { start: 0, end: 16 };
  let rafId = null;

  /* ---------------- Small helpers ---------------- */

  const spb = () => 60 / project.bpm;
  const snapBeats = () => Number($("#st-snap").value);
  const snap = (b, e, round = Math.round) => {
    const s = snapBeats();
    return !s || e?.altKey ? b : round(b / s) * s;
  };
  const trackById = (id) => project.tracks.find((t) => t.id === id);
  const clipEnd = (t, c) => c.start + (t.type === "audio" ? c.duration / spb() : c.length);
  const projectEnd = () => Math.max(0, ...project.tracks.flatMap((t) => t.clips.map((c) => clipEnd(t, c))));
  const totalBeats = () => Math.max(MIN_BARS * BEATS_PER_BAR, Math.ceil(projectEnd() / BEATS_PER_BAR + 16) * BEATS_PER_BAR,
    loopOn ? loop.end + 16 : 0);
  const fileUrl = (name) => `/api/studio/${project.id}/files/${name}`;
  const visible = () => !$("#studio-view").classList.contains("hidden");
  function fmtPos(b) {
    const neg = b < 0; b = Math.abs(b);
    const bar = Math.floor(b / BEATS_PER_BAR), beat = Math.floor(b % BEATS_PER_BAR), six = Math.floor((b % 1) * 4);
    return neg ? `-${bar + 1}.${beat + 1}` : `${bar + 1}.${beat + 1}.${six + 1}`;
  }
  const micHelp = () => (window.isSecureContext ? "" :
    `Your browser only allows the microphone on a localhost address. Open <a href="http://localhost:${location.port}${location.hash}">localhost:${location.port}</a> to record.`);

  /* ---------------- Sounds ---------------- */

  function rng(seed) {
    return () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t ^= t + Math.imul(t ^ (t >>> 7), 61 | t); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }

  // The built-in kit, synthesized once per sample rate.
  function makeDrumKit(rate) {
    const make = (dur, seed, fn) => {
      const n = Math.round(dur * rate), out = new Float32Array(n), r = rng(seed);
      let ph = 0, hp1 = 0, hpx = 0;
      const st = { noise: () => r() * 2 - 1, hp(x, a = 0.9) { hp1 = a * (hp1 + x - hpx); hpx = x; return hp1; } };
      for (let i = 0; i < n; i++) {
        const t = i / rate;
        out[i] = fn(t, st, (f) => { ph += (2 * Math.PI * f) / rate; return ph; });
      }
      const peak = out.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1;
      for (let i = 0; i < n; i++) out[i] *= 0.9 / peak;
      const fade = Math.min(n, Math.round(rate * 0.005));
      for (let i = 0; i < fade; i++) out[n - 1 - i] *= i / fade;
      const buf = new AudioBuffer({ length: n, sampleRate: rate, numberOfChannels: 1 });
      buf.copyToChannel(out, 0);
      return buf;
    };
    const metal = (t, fs) => fs.reduce((s, f) => s + Math.sign(Math.sin(2 * Math.PI * f * t)), 0) / fs.length;
    const tom = (f) => (t, s, ph) => Math.sin(ph(f * (1 + 0.6 * Math.exp(-t / 0.05)))) * Math.exp(-t / 0.28) + s.noise() * 0.08 * Math.exp(-t / 0.02);
    return [
      make(0.6, 1, (t, s, ph) => Math.sin(ph(48 + 110 * Math.exp(-t / 0.035))) * Math.exp(-t / 0.22) + s.noise() * 0.25 * Math.exp(-t / 0.003)),
      make(0.4, 2, (t, s, ph) => Math.sin(ph(185 + 40 * Math.exp(-t / 0.02))) * 0.6 * Math.exp(-t / 0.07) + s.hp(s.noise(), 0.8) * 0.9 * Math.exp(-t / 0.13)),
      make(0.45, 3, (t, s) => s.hp(s.noise(), 0.85) * ([0, 0.011, 0.023].reduce((e, o) => e + (t >= o ? Math.exp(-(t - o) / 0.007) : 0), 0) + 0.45 * (t > 0.023 ? Math.exp(-(t - 0.023) / 0.13) : 0))),
      make(0.12, 4, (t, s, ph) => (Math.sin(ph(820)) * 0.8 + Math.sin(2 * Math.PI * 1650 * t) * 0.4) * Math.exp(-t / 0.012) + s.noise() * 0.2 * Math.exp(-t / 0.004)),
      make(0.12, 5, (t, s) => s.hp(s.noise() * 0.7 + metal(t, [3270, 4170, 5410, 6800]) * 0.3, 0.6) * Math.exp(-t / 0.022)),
      make(0.7, 6, (t, s) => s.hp(s.noise() * 0.7 + metal(t, [3270, 4170, 5410, 6800]) * 0.4, 0.6) * Math.exp(-t / 0.22)),
      make(2.2, 7, (t, s) => s.hp(s.noise() * 0.8 + metal(t, [2980, 3810, 4730, 5960, 7230]) * 0.3, 0.7) * Math.exp(-t / 0.7) * Math.min(1, t / 0.002)),
      make(1.8, 8, (t, s) => (metal(t, [3120, 4480, 5320, 6910]) * 0.35 + s.hp(s.noise(), 0.7) * 0.25) * Math.exp(-t / 0.6) + Math.sin(2 * Math.PI * 2650 * t) * 0.2 * Math.exp(-t / 0.05)),
      make(0.7, 9, tom(98)), make(0.6, 10, tom(146)), make(0.5, 11, tom(210)),
      make(0.35, 12, (t) => (Math.sign(Math.sin(2 * Math.PI * 540 * t)) * 0.5 + Math.sign(Math.sin(2 * Math.PI * 800 * t)) * 0.5) * (0.7 * Math.exp(-t / 0.02) + 0.3 * Math.exp(-t / 0.15))),
      make(0.18, 13, (t, s) => s.hp(s.noise(), 0.5) * Math.min(1, t / 0.012) * Math.exp(-t / 0.045)),
      make(0.2, 14, (t, s) => s.hp(s.noise(), 0.75) * Math.exp(-t / 0.016) + Math.sin(2 * Math.PI * 1900 * t) * 0.3 * Math.exp(-t / 0.01)),
      make(1.6, 15, (t, s, ph) => Math.tanh(1.8 * Math.sin(ph(46 + 30 * Math.exp(-t / 0.04)))) * Math.exp(-t / 0.65)),
      make(0.4, 16, (t, s, ph) => Math.sin(ph(330 + 120 * Math.exp(-t / 0.01))) * Math.exp(-t / 0.12)),
    ];
  }

  // One note of a synth preset. Returns a voice to release later.
  function synthVoice(c, dest, kind, midi, vel, when) {
    const f = 440 * 2 ** ((midi - 69) / 12);
    const env = c.createGain(), rel = c.createGain();
    env.gain.value = 0;
    env.connect(rel).connect(dest);
    const oscs = [];
    const osc = (type, freq, { detune = 0, gain = 1, to = env } = {}) => {
      const o = c.createOscillator();
      o.type = type; o.frequency.value = freq; o.detune.value = detune;
      const g = c.createGain(); g.gain.value = gain;
      o.connect(g).connect(to);
      o.start(when); oscs.push(o);
      return o;
    };
    const lowpass = (freq, q = 0.7) => {
      const flt = c.createBiquadFilter();
      flt.type = "lowpass"; flt.frequency.value = freq; flt.Q.value = q;
      flt.connect(env);
      return flt;
    };
    const g = env.gain, peak = 0.22 * (0.35 + 0.65 * vel);
    g.setValueAtTime(0, when);
    let release = 0.2;
    switch (kind) {
      case "piano": {
        const flt = lowpass(Math.min(f * 9, 14000), 0.5);
        flt.frequency.setTargetAtTime(Math.max(f * 2.5, 400), when, 0.35);
        osc("triangle", f, { to: flt }); osc("triangle", f, { detune: 5, gain: 0.6, to: flt });
        osc("sine", f * 2, { gain: 0.3, to: flt }); osc("sine", f * 3, { gain: 0.08, to: flt });
        g.linearRampToValueAtTime(peak * 1.3, when + 0.004);
        g.setTargetAtTime(0, when + 0.004, clamp(1.4 * 2 ** (-(midi - 60) / 20), 0.25, 3));
        release = 0.3;
        break;
      }
      case "epiano": {
        const car = osc("sine", f), mod = c.createOscillator(), idx = c.createGain();
        mod.frequency.value = f; idx.gain.setValueAtTime(f * (1 + 2.5 * vel), when); idx.gain.setTargetAtTime(f * 0.3, when, 0.25);
        mod.connect(idx).connect(car.frequency); mod.start(when); oscs.push(mod);
        osc("sine", f * 2, { gain: 0.15 });
        g.linearRampToValueAtTime(peak * 1.2, when + 0.005);
        g.setTargetAtTime(peak * 0.15, when + 0.005, 1.6);
        release = 0.25;
        break;
      }
      case "organ":
        [[1, 1], [2, 0.7], [3, 0.45], [4, 0.35], [6, 0.15], [8, 0.12]].forEach(([h, a]) => osc("sine", f * h, { gain: a * 0.4 }));
        g.linearRampToValueAtTime(peak, when + 0.012);
        release = 0.08;
        break;
      case "lead": {
        const flt = lowpass(5000, 5);
        flt.frequency.setTargetAtTime(1800, when, 0.2);
        osc("sawtooth", f, { detune: -8, gain: 0.5, to: flt }); osc("sawtooth", f, { detune: 8, gain: 0.5, to: flt });
        osc("square", f / 2, { gain: 0.25, to: flt });
        g.linearRampToValueAtTime(peak * 0.8, when + 0.01);
        g.setTargetAtTime(peak * 0.6, when + 0.01, 0.2);
        release = 0.15;
        break;
      }
      case "bass": {
        const flt = lowpass(Math.min(f * 14, 6000), 7);
        flt.frequency.setTargetAtTime(Math.max(f * 2.5, 120), when, 0.12);
        osc("sawtooth", f, { gain: 0.6, to: flt }); osc("square", f, { detune: 6, gain: 0.35, to: flt }); osc("sine", f, { gain: 0.6, to: env });
        g.linearRampToValueAtTime(peak * 1.3, when + 0.005);
        g.setTargetAtTime(peak * 0.7, when + 0.005, 0.3);
        release = 0.09;
        break;
      }
      case "pad": {
        const flt = lowpass(1500, 1);
        [-14, 0, 14].forEach((d) => osc("sawtooth", f, { detune: d, gain: 0.3, to: flt }));
        osc("sine", f / 2, { gain: 0.3, to: flt });
        g.linearRampToValueAtTime(peak * 0.9, when + 0.45);
        release = 1.1;
        break;
      }
      default: { // pluck
        const flt = lowpass(Math.min(f * 8, 12000), 2);
        flt.frequency.setTargetAtTime(f * 1.2, when, 0.09);
        osc("triangle", f, { to: flt }); osc("sawtooth", f, { gain: 0.35, to: flt });
        g.linearRampToValueAtTime(peak * 1.2, when + 0.003);
        g.setTargetAtTime(0, when + 0.003, 0.3);
        release = 0.12;
      }
    }
    return {
      stop(t) {
        t = Math.max(t, when + 0.01);
        rel.gain.setValueAtTime(1, t);
        rel.gain.setTargetAtTime(0, t, release / 4);
        const end = t + release * 1.5;
        oscs.forEach((o) => o.stop(end));
        oscs[0].onended = () => { env.disconnect(); rel.disconnect(); };
      },
    };
  }

  // A buffer played once, or pitched across the keyboard and held while the key is down.
  function bufferVoice(c, dest, buffer, { rate = 1, vel = 1, when, held = false }) {
    const src = c.createBufferSource(), g = c.createGain();
    src.buffer = buffer; src.playbackRate.value = rate;
    g.gain.setValueAtTime(0, when);
    g.gain.linearRampToValueAtTime(0.9 * (0.3 + 0.7 * vel), when + 0.002);
    src.connect(g).connect(dest);
    src.start(when);
    src.onended = () => g.disconnect();
    return {
      stop(t) {
        if (!held) return;
        t = Math.max(t, when + 0.01);
        g.gain.setValueAtTime(0.9 * (0.3 + 0.7 * vel), t);
        g.gain.setTargetAtTime(0, t, 0.04);
        try { src.stop(t + 0.25); } catch {}
      },
    };
  }

  function playNote(c, track, dest, p, vel, when) {
    if (track.type === "drums") {
      const file = track.pads?.[p]?.file;
      const buf = (file && buffers.get(file)) || drumKit?.[p];
      return buf ? bufferVoice(c, dest, buf, { vel, when }) : null;
    }
    if (track.instrument === "sampler" && track.sample?.file && buffers.has(track.sample.file)) {
      return bufferVoice(c, dest, buffers.get(track.sample.file), { rate: 2 ** ((p - (track.sample.root ?? 60)) / 12), vel, when, held: true });
    }
    return synthVoice(c, dest, track.instrument === "sampler" ? "pluck" : track.instrument, p, vel, when);
  }

  function computePeaks(buffer) {
    const step = 256, n = Math.ceil(buffer.length / step), out = new Float32Array(n);
    const chans = [...Array(buffer.numberOfChannels)].map((_, i) => buffer.getChannelData(i));
    for (let i = 0; i < n; i++) {
      let m = 0;
      for (const d of chans) for (let j = i * step, e = Math.min(d.length, j + step); j < e; j++) { const v = Math.abs(d[j]); if (v > m) m = v; }
      out[i] = m;
    }
    return out;
  }

  async function loadFile(name) {
    if (buffers.has(name)) return buffers.get(name);
    const res = await fetch(fileUrl(name));
    if (!res.ok) throw new Error("Couldn't load a sound");
    const buf = await ctx.decodeAudioData(await res.arrayBuffer());
    buffers.set(name, buf);
    peaks.set(name, computePeaks(buf));
    return buf;
  }

  async function uploadBlob(blob, ext) {
    const res = await fetch(`/api/studio/${project.id}/files?ext=${ext}`, { method: "POST", body: blob });
    if (!res.ok) throw new Error((await res.json().catch(() => ({}))).detail || "Upload failed");
    return (await res.json()).file;
  }

  async function uploadBuffer(buffer) {
    const file = await uploadBlob(encodeWav(buffer), "wav");
    buffers.set(file, buffer);
    peaks.set(file, computePeaks(buffer));
    return file;
  }

  // Decode a file from disk, store it with the project, and keep it ready to play.
  async function importFile(file) {
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    const buffer = await ctx.decodeAudioData(await file.arrayBuffer());
    const name = await uploadBlob(file, ext === "aif" ? "aiff" : ext);
    buffers.set(name, buffer);
    peaks.set(name, computePeaks(buffer));
    return { name, buffer };
  }

  /* ---------------- Mixer graph ---------------- */

  const audible = (t) => !t.muted && (!project.tracks.some((x) => x.solo) || t.solo);

  function graphFor(c, dest, t) {
    const input = c.createGain(), vol = c.createGain(), pan = c.createStereoPanner();
    input.gain.value = audible(t) ? 1 : 0;
    vol.gain.value = t.volume;
    pan.pan.value = t.pan;
    input.connect(vol).connect(pan).connect(dest);
    return { input, vol, pan };
  }

  function syncNodes() {
    const ids = new Set(project.tracks.map((t) => t.id));
    for (const [id, n] of nodes) if (!ids.has(id)) { n.pan.disconnect(); nodes.delete(id); }
    for (const t of project.tracks) {
      if (!nodes.has(t.id)) nodes.set(t.id, graphFor(ctx, master, t));
      const n = nodes.get(t.id), now = ctx.currentTime;
      n.input.gain.setTargetAtTime(audible(t) ? 1 : 0, now, 0.01);
      n.vol.gain.setTargetAtTime(t.volume, now, 0.01);
      n.pan.pan.setTargetAtTime(t.pan, now, 0.01);
    }
  }

  /* ---------------- Transport ---------------- */

  // Playback runs in segments: a segment maps a beat to a context time, and a loop adds one per pass.
  const play = { on: false, segs: [], sched: 0, timer: null, voices: new Set(), sources: new Set(), rec: null };

  function beatNow() {
    if (!play.on) return playhead;
    const now = ctx.currentTime;
    let seg = play.segs[0];
    for (const s of play.segs) if (s.t0 <= now) seg = s;
    return seg.b0 + (now - seg.t0) / spb();
  }

  function scheduleAudio(seg) {
    for (const t of project.tracks) {
      if (t.type !== "audio") continue;
      for (const c of t.clips) {
        const buf = buffers.get(c.file);
        if (!buf) continue;
        const a = Math.max(c.start, seg.b0), b = Math.min(clipEnd(t, c), seg.end);
        if (b <= a) continue;
        const when = seg.t0 + (a - seg.b0) * spb(), dur = (b - a) * spb(), offset = c.offset + (a - c.start) * spb();
        startClip(ctx, nodes.get(t.id).input, buf, when, offset, dur, play.sources);
      }
    }
  }

  function startClip(c, dest, buf, when, offset, dur, keep) {
    const src = c.createBufferSource(), g = c.createGain();
    src.buffer = buf;
    const t0 = Math.max(when, c.currentTime), skip = t0 - when;
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(1, t0 + 0.004);
    g.gain.setValueAtTime(1, Math.max(t0 + 0.004, t0 + dur - skip - 0.004));
    g.gain.linearRampToValueAtTime(0, t0 + dur - skip);
    src.connect(g).connect(dest);
    src.start(t0, offset + skip, Math.max(0, dur - skip));
    keep?.add(src);
    src.onended = () => { keep?.delete(src); g.disconnect(); };
  }

  function scheduleNotes(c, graph, seg, a, b, keep) {
    for (const t of project.tracks) {
      if (t.type === "audio") continue;
      const dest = graph.get(t.id).input;
      for (const clip of t.clips) {
        if (clip.start >= b || clip.start + clip.length <= a) continue;
        for (const n of clip.notes) {
          if (n.t >= clip.length) continue;
          const at = clip.start + n.t;
          if (at < a || at >= b) continue;
          const when = seg.t0 + (at - seg.b0) * spb();
          const end = Math.min(clip.start + Math.min(n.t + n.d, clip.length), seg.end);
          const v = playNote(c, t, dest, n.p, n.v, when);
          if (!v) continue;
          v.stop(seg.t0 + (end - seg.b0) * spb());
          if (keep) { keep.add(v); setTimeout(() => keep.delete(v), (seg.t0 + (end - seg.b0) * spb() - c.currentTime + 2) * 1000); }
        }
      }
    }
  }

  function scheduleClicks(seg, a, b) {
    const recFrom = play.rec ? play.rec.start : -Infinity;
    for (let k = Math.ceil(a); k < b; k++) {
      if (!metronome && k >= recFrom) continue;
      const accent = ((k % BEATS_PER_BAR) + BEATS_PER_BAR) % BEATS_PER_BAR === 0;
      const src = ctx.createBufferSource();
      src.buffer = clickBuffer(accent);
      src.connect(metroGain);
      src.start(seg.t0 + (k - seg.b0) * spb());
      play.sources.add(src);
      src.onended = () => play.sources.delete(src);
    }
  }

  const clickBufs = {};
  function clickBuffer(accent) {
    const key = `${ctx.sampleRate}:${accent}`;
    if (!clickBufs[key]) {
      const data = clickBlip(ctx.sampleRate, accent);
      clickBufs[key] = new AudioBuffer({ length: data.length, sampleRate: ctx.sampleRate, numberOfChannels: 1 });
      clickBufs[key].copyToChannel(data, 0);
    }
    return clickBufs[key];
  }

  function pump() {
    const horizon = ctx.currentTime + LOOKAHEAD;
    for (;;) {
      const seg = play.segs[play.segs.length - 1];
      const segEndT = seg.t0 + (seg.end - seg.b0) * spb();
      const toT = Math.min(horizon, segEndT), toB = seg.b0 + (toT - seg.t0) / spb();
      if (toB > play.sched) {
        scheduleNotes(ctx, nodes, seg, play.sched, toB, play.voices);
        scheduleClicks(seg, play.sched, toB);
        play.sched = toB;
      }
      if (toT < segEndT) break;
      const next = { b0: loop.start, t0: segEndT, end: loop.end };
      play.segs.push(next);
      if (play.segs.length > 3) play.segs.shift();
      play.sched = loop.start;
      scheduleAudio(next);
    }
  }

  function startPlayback(from, { record = null } = {}) {
    ctx.resume();
    const useLoop = loopOn && !record && from < loop.end && loop.end > loop.start;
    const seg = { b0: from, t0: ctx.currentTime + 0.06, end: useLoop ? loop.end : Infinity };
    Object.assign(play, { on: true, segs: [seg], sched: from, rec: record });
    scheduleAudio(seg);
    pump();
    play.timer = setInterval(pump, 25);
    $("#st-play-btn").classList.add("playing");
    loopFrame();
  }

  function stopPlayback() {
    if (!play.on) return;
    const at = beatNow();
    clearInterval(play.timer);
    const now = ctx.currentTime;
    play.voices.forEach((v) => v.stop(now));
    play.sources.forEach((s) => { try { s.stop(now + 0.01); } catch {} });
    play.voices.clear(); play.sources.clear();
    play.on = false;
    playhead = Math.max(0, play.rec ? Math.max(at, play.rec.start) : at);
    $("#st-play-btn").classList.remove("playing");
    const rec = play.rec;
    play.rec = null;
    if (rec) finishRecording(rec);
    updatePlayhead();
  }

  function seekTo(beat) {
    const was = play.on && !play.rec;
    if (play.rec) return;
    if (was) stopPlayback();
    playhead = Math.max(0, beat);
    if (was) startPlayback(playhead);
    updatePlayhead();
  }

  const togglePlay = () => (play.on ? stopPlayback() : startPlayback(playhead));

  /* ---------------- Recording ---------------- */

  let mic = null; // { stream, source, node, chunks }

  const CAPTURE_WORKLET = `registerProcessor("st-capture", class extends AudioWorkletProcessor {
    constructor() { super(); this.buf = new Float32Array(8192); this.n = 0; this.start = 0; this.on = false;
      this.port.onmessage = (e) => { if (e.data === "on") this.on = true; else { this.flush(); this.on = false; this.port.postMessage("done"); } }; }
    flush() { if (this.n) { this.port.postMessage({ frame: this.start, data: this.buf.slice(0, this.n) }); this.n = 0; } }
    process(inputs) { const ch = inputs[0] && inputs[0][0];
      if (this.on && ch) { if (!this.n) this.start = currentFrame; this.buf.set(ch, this.n); this.n += ch.length; if (this.n + 128 > this.buf.length) this.flush(); }
      return true; } });`;

  async function openMic() {
    if (mic) return mic;
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      throw new Error(`The microphone only works on a localhost address: open http://localhost:${location.port}`);
    }
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    const url = URL.createObjectURL(new Blob([CAPTURE_WORKLET], { type: "text/javascript" }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const source = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, "st-capture", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
    const sink = ctx.createGain();
    sink.gain.value = 0;
    source.connect(node).connect(sink).connect(ctx.destination);
    const latency = stream.getAudioTracks()[0]?.getSettings?.().latency || 0;
    const m = { stream, source, node, chunks: [], latency };
    node.port.onmessage = (e) => { if (e.data !== "done") m.chunks.push(e.data); else m.onDone?.(); };
    return (mic = m);
  }

  function closeMic() {
    if (!mic) return;
    mic.stream.getTracks().forEach((t) => t.stop());
    mic.source.disconnect(); mic.node.disconnect();
    mic = null;
  }

  function captureStart() { mic.chunks = []; mic.node.port.postMessage("on"); }

  // Stop capturing; resolves with mono samples and the context frame of the first one.
  function captureStop() {
    const m = mic;
    return new Promise((resolve) => {
      if (!m) return resolve({ frame: 0, data: new Float32Array(0) });
      m.onDone = () => {
        m.onDone = null;
        const chunks = m.chunks;
        if (!chunks.length) return resolve({ frame: 0, data: new Float32Array(0) });
        const first = chunks[0].frame, last = chunks[chunks.length - 1];
        const data = new Float32Array(last.frame + last.data.length - first);
        chunks.forEach((c) => data.set(c.data, c.frame - first));
        resolve({ frame: first, data });
      };
      m.node.port.postMessage("off");
    });
  }

  const outLatency = () => (ctx.outputLatency || 0) + (ctx.baseLatency || 0);

  async function startRecording() {
    const t = trackById(selTrack);
    if (!t) return toast("Select a track to record into", true);
    if (play.on) stopPlayback();
    const from = playhead;
    const rec = { track: t.id, start: from, type: t.type, notes: [], held: new Map() };
    if (t.type === "audio") {
      try { await openMic(); } catch (e) { return toast(e.name === "NotAllowedError" ? "Allow the microphone to record" : e.message, true); }
      captureStart();
      rec.latency = outLatency() + mic.latency;
    }
    const lead = countIn ? BEATS_PER_BAR : 0;
    startPlayback(from - lead, { record: rec });
    rec.t0 = play.segs[0].t0 + lead * spb(); // context time of the record start
    $("#st-rec").classList.add("on");
    $("#st-rec-status").textContent = lead ? "Count-in…" : "Recording";
    renderRecordingClip();
  }

  async function finishRecording(rec) {
    $("#st-rec").classList.remove("on");
    $("#st-rec-status").textContent = "";
    document.querySelector(".st-clip.recording")?.remove();
    const t = trackById(rec.track), pid = project.id;
    if (!t) return;
    if (rec.type === "audio") {
      const { frame, data } = await captureStop();
      if (project?.id !== pid) return;
      const rate = ctx.sampleRate, from = Math.round((rec.t0 + rec.latency) * rate) - frame;
      if (from >= data.length - rate * 0.05) return toast("Nothing was recorded");
      const samples = data.subarray(Math.max(0, from));
      const buffer = ctx.createBuffer(1, samples.length, rate);
      buffer.copyToChannel(samples, 0);
      $("#st-rec-status").textContent = "Saving take…";
      try {
        const file = await uploadBuffer(buffer);
        const takes = t.clips.length + 1;
        change(() => t.clips.push({ id: uid(), file, start: rec.start + Math.max(0, -from) / rate / spb(), offset: 0, duration: buffer.duration, name: `${t.name} take ${takes}` }));
      } catch (e) {
        toast(`Couldn't save the take: ${e.message}`, true);
      } finally {
        $("#st-rec-status").textContent = "";
      }
      return;
    }
    rec.held.forEach((n) => { n.d = Math.max(0.05, playhead - (rec.start + n.t)); rec.notes.push(n); });
    const notes = rec.notes.filter((n) => n.t > -0.25).map((n) => ({ ...n, t: Math.max(0, n.t) }));
    if (!notes.length) return;
    const lastBeat = Math.max(...notes.map((n) => n.t + n.d));
    const start = Math.floor(rec.start / BEATS_PER_BAR) * BEATS_PER_BAR, shift = rec.start - start;
    notes.forEach((n) => { n.t += shift; });
    change(() => t.clips.push({ id: uid(), start, length: Math.max(BEATS_PER_BAR, Math.ceil((lastBeat + shift) / BEATS_PER_BAR) * BEATS_PER_BAR), notes }));
  }

  /* ---------------- Live playing ---------------- */

  const held = new Map(); // key -> voice

  function noteOn(track, p, vel = 0.8, key = `${track.id}:${p}`) {
    ctx.resume();
    if (held.has(key)) noteOff(track, p, key);
    const v = playNote(ctx, track, nodes.get(track.id).vol, p, vel, ctx.currentTime);
    if (v) held.set(key, v);
    flashPad(track, p, true);
    const rec = play.rec;
    if (rec && rec.track === track.id && rec.type !== "audio") {
      const t = beatNow() - outLatency() / spb() - rec.start;
      const n = { p, t: Math.round(t * 1000) / 1000, d: 0.25, v: Math.round(vel * 100) / 100 };
      if (track.type === "drums") rec.notes.push(n);
      else rec.held.set(key, n);
    }
  }

  function noteOff(track, p, key = `${track.id}:${p}`) {
    const v = held.get(key);
    if (v) { v.stop(ctx.currentTime); held.delete(key); }
    flashPad(track, p, false);
    const rec = play.rec;
    const n = rec?.held.get(key);
    if (n) {
      n.d = Math.max(0.05, beatNow() - outLatency() / spb() - rec.start - n.t);
      n.d = Math.round(n.d * 1000) / 1000;
      rec.held.delete(key);
      rec.notes.push(n);
    }
  }

  function releaseAll() {
    held.forEach((v) => v.stop(ctx.currentTime));
    held.clear();
    document.querySelectorAll(".st-key.down, .st-pad.down").forEach((el) => el.classList.remove("down"));
  }

  function flashPad(track, p, on) {
    if (track.id !== selTrack) return;
    const el = document.querySelector(track.type === "drums" ? `.st-pad[data-pad="${p}"]` : `.st-key[data-p="${p}"]`);
    el?.classList.toggle("down", on);
  }

  /* ---------------- Project state, undo and saving ---------------- */

  const snapshot = () => JSON.stringify({ bpm: project.bpm, tracks: project.tracks });

  function change(fn) {
    undoStack.push(snapshot());
    if (undoStack.length > 100) undoStack.shift();
    redoStack = [];
    fn();
    afterChange();
  }

  function restore(from, to) {
    if (!from.length) return;
    to.push(snapshot());
    const s = JSON.parse(from.pop());
    project.bpm = s.bpm;
    project.tracks = s.tracks;
    if (!trackById(selTrack)) selTrack = project.tracks[0]?.id ?? null;
    selClip = null;
    if (editClip && !findClip(editClip)) editClip = null;
    $("#st-bpm").value = project.bpm;
    afterChange();
  }

  function afterChange() {
    syncNodes();
    renderTracks();
    renderPanel();
    scheduleSave();
    $("#st-undo").disabled = !undoStack.length;
    $("#st-redo").disabled = !redoStack.length;
  }

  function scheduleSave() {
    $("#st-saved").textContent = "Unsaved changes";
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 700);
  }

  function saveNow(keepalive = false) {
    clearTimeout(saveTimer);
    saveTimer = null;
    if (!project) return saving;
    const body = JSON.stringify(project), id = project.id;
    saving = saving.then(() => fetch(`/api/studio/${id}`, { method: "PUT", body, keepalive, headers: { "Content-Type": "application/json" } })
      .then((r) => { if (!r.ok) throw new Error(); if (project?.id === id && !saveTimer) $("#st-saved").textContent = "Saved"; })
      .catch(() => { if (project?.id === id) $("#st-saved").textContent = "Couldn't save"; }));
    return saving;
  }

  function findClip(id) {
    for (const t of project.tracks) for (const c of t.clips) if (c.id === id) return { track: t, clip: c };
    return null;
  }

  /* ---------------- Tracks ---------------- */

  function addTrack(type, extra = {}) {
    const count = project.tracks.filter((t) => t.type === type).length;
    const color = count ? EXTRA_COLORS[(project.tracks.length) % EXTRA_COLORS.length] : TYPE_COLORS[type];
    const base = { id: uid(), type, color, volume: 0.8, pan: 0, muted: false, solo: false, clips: [] };
    const t = type === "audio" ? { ...base, name: "Voice" }
      : type === "drums" ? { ...base, name: "Drums", pads: PADS.map(() => null) }
      : { ...base, name: INSTRUMENTS.piano, instrument: "piano", sample: null };
    Object.assign(t, extra);
    change(() => project.tracks.push(t));
    selectTrack(t.id);
    return t;
  }

  function selectTrack(id) {
    if (selTrack === id) {
      const t = trackById(id);
      if (t && t.type !== "audio" && $("#st-panel").classList.contains("hidden")) { $("#st-panel").classList.remove("hidden"); renderPanel(); }
      return;
    }
    releaseAll();
    selTrack = id;
    const t = trackById(id);
    if (editClip && findClip(editClip)?.track.id !== id) editClip = null;
    if (t && t.type !== "audio") { panelTab = editClip ? panelTab : "play"; $("#st-panel").classList.remove("hidden"); }
    document.querySelectorAll(".st-track").forEach((el) => el.classList.toggle("selected", el.dataset.id === id));
    renderPanel();
  }

  function trackHtml(t) {
    const w = totalBeats() * ppb;
    const kind = t.type === "audio" ? "Voice / audio" : t.type === "drums" ? "Drum pads" : INSTRUMENTS[t.instrument];
    return `<div class="st-track${t.id === selTrack ? " selected" : ""}${audible(t) ? "" : " silent"}" data-id="${t.id}" style="--c:${t.color}">
      <div class="st-head">
        <div class="st-head-top">
          <span class="st-ticon">${icon(ICONS[t.type])}</span>
          <input class="st-tname" value="${esc(t.name)}" spellcheck="false" aria-label="Track name">
          <button class="ms mute${t.muted ? " on" : ""}" data-act="mute" title="Mute">M</button>
          <button class="ms solo${t.solo ? " on" : ""}" data-act="solo" title="Solo">S</button>
          <button class="icon-btn st-tdel" data-act="delete" title="Delete track" aria-label="Delete track"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>
        </div>
        <div class="st-head-bottom">
          <span class="st-kind muted">${esc(kind)}</span>
          <input class="range st-vol" type="range" min="0" max="100" value="${Math.round(t.volume * 100)}" title="Volume" aria-label="Volume">
          <input class="range st-pan" type="range" min="-100" max="100" value="${Math.round(t.pan * 100)}" title="Pan: double-click to centre" aria-label="Pan">
        </div>
      </div>
      <div class="st-lane" style="width:${w}px">${t.clips.map((c) => clipHtml(t, c)).join("")}</div>
    </div>`;
  }

  function clipHtml(t, c) {
    const left = c.start * ppb, width = Math.max(4, (clipEnd(t, c) - c.start) * ppb);
    const name = c.name || t.name;
    return `<div class="st-clip ${t.type === "audio" ? "audio" : "midi"}${c.id === selClip ? " selected" : ""}${c.id === editClip ? " editing" : ""}" data-clip="${c.id}" style="left:${left}px;width:${width}px">
      <canvas></canvas><span class="st-clip-name">${esc(name)}</span>
      ${t.type === "audio" ? '<i class="st-edge l"></i>' : ""}<i class="st-edge r"></i>
    </div>`;
  }

  function renderTracks() {
    if (!project) return;
    const beats = totalBeats();
    const grid = $("#st-grid");
    grid.style.setProperty("--beat", `${ppb}px`);
    grid.style.setProperty("--bar", `${ppb * BEATS_PER_BAR}px`);
    grid.style.setProperty("--lane-w", `${beats * ppb}px`);
    $("#st-tracks").innerHTML = project.tracks.map(trackHtml).join("");
    $("#st-empty").classList.toggle("hidden", project.tracks.length > 0);
    document.querySelectorAll("#st-tracks .range").forEach(setRangeFill);
    document.querySelectorAll(".st-clip").forEach(drawClip);
    renderRuler();
    updatePlayhead();
  }

  function setRangeFill(r) {
    if (r.classList.contains("st-pan")) {
      const v = Number(r.value), a = 50 + Math.min(0, v) / 2, b = 50 + Math.max(0, v) / 2;
      r.style.background = `linear-gradient(to right, var(--panel-3) ${a}%, var(--c) ${a}%, var(--c) ${b}%, var(--panel-3) ${b}%)`;
    } else setFill(r);
  }

  function drawClip(el) {
    const found = findClip(el.dataset.clip);
    if (!found) return;
    const { track: t, clip: c } = found;
    const canvas = el.querySelector("canvas");
    const w = Math.min(8000, Math.max(1, Math.round(el.offsetWidth))), h = Math.max(1, el.offsetHeight - 16);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = Math.min(16000, Math.round(w * dpr)); canvas.height = Math.round(h * dpr);
    const g = canvas.getContext("2d");
    g.scale(canvas.width / w, canvas.height / h);
    g.fillStyle = t.color;
    if (t.type === "audio") {
      const pk = peaks.get(c.file), buf = buffers.get(c.file);
      if (!pk || !buf) return;
      const perSec = buf.sampleRate / 256, mid = h / 2;
      for (let x = 0; x < w; x++) {
        const s0 = c.offset + (x / w) * c.duration, s1 = c.offset + ((x + 1) / w) * c.duration;
        let m = 0;
        for (let i = Math.floor(s0 * perSec), e = Math.max(i + 1, Math.floor(s1 * perSec)); i < e && i < pk.length; i++) m = Math.max(m, pk[i]);
        const bh = Math.max(1, m * h * 0.95);
        g.fillRect(x, mid - bh / 2, 1, bh);
      }
      return;
    }
    if (!c.notes.length) return;
    const [lo, hi] = t.type === "drums" ? [0, 15] : [Math.min(...c.notes.map((n) => n.p)) - 2, Math.max(...c.notes.map((n) => n.p)) + 2];
    const rows = hi - lo + 1, rh = Math.max(1.5, Math.min(6, h / rows));
    const top = (h - rows * rh) / 2;
    const bx = w / c.length;
    for (const n of c.notes) {
      if (n.t >= c.length) continue;
      const y = t.type === "drums" ? top + n.p * rh : top + (hi - n.p) * rh;
      g.globalAlpha = 0.45 + 0.55 * n.v;
      g.fillRect(n.t * bx, y, Math.max(2, Math.min(n.d, c.length - n.t) * bx - 1), Math.max(1.5, rh - 0.5));
    }
  }

  function renderRuler() {
    const beats = totalBeats(), bars = beats / BEATS_PER_BAR;
    const step = ppb * BEATS_PER_BAR < 28 ? 4 : ppb * BEATS_PER_BAR < 56 ? 2 : 1;
    let html = "";
    for (let b = 0; b < bars; b += step) html += `<span style="left:${b * BEATS_PER_BAR * ppb}px">${b + 1}</span>`;
    if (loopOn) html += `<div class="st-loop${loopOn ? " on" : ""}" style="left:${loop.start * ppb}px;width:${(loop.end - loop.start) * ppb}px"></div>`;
    $("#st-ruler").innerHTML = html;
  }

  function renderRecordingClip() {
    const rec = play.rec;
    const lane = document.querySelector(`.st-track[data-id="${rec.track}"] .st-lane`);
    if (!lane) return;
    const el = document.createElement("div");
    el.className = "st-clip recording";
    el.style.left = `${rec.start * ppb}px`;
    el.style.width = "0px";
    el.innerHTML = '<span class="st-clip-name">Recording</span>';
    lane.appendChild(el);
  }

  function updatePlayhead() {
    if (!project) return;
    const b = beatNow();
    $("#st-playhead").style.transform = `translateX(${Math.max(0, b) * ppb}px)`;
    $("#st-pos").textContent = fmtPos(b);
    const sec = b * spb();
    $("#st-time").textContent = `${sec < 0 ? "-" : ""}${fmtTime(Math.abs(sec))}.${Math.floor((Math.abs(sec) % 1) * 10)}`;
    const rec = play.rec;
    if (rec) {
      const el = document.querySelector(".st-clip.recording");
      if (el) el.style.width = `${Math.max(0, b - rec.start) * ppb}px`;
      $("#st-rec-status").textContent = b < rec.start ? `Count-in ${Math.ceil(rec.start - b)}` : "Recording";
    }
  }

  function loopFrame() {
    cancelAnimationFrame(rafId);
    const step = () => {
      updatePlayhead();
      if (editClip && panelTab === "edit") drawRoll();
      if (play.on) {
        // Keep the playhead in view.
        const sc = $("#st-scroll"), x = beatNow() * ppb, headW = $(".st-corner").offsetWidth;
        if (x > sc.scrollLeft + sc.clientWidth - headW - 40) sc.scrollLeft = x - 80;
        else if (x < sc.scrollLeft) sc.scrollLeft = Math.max(0, x - 80);
        rafId = requestAnimationFrame(step);
      }
    };
    rafId = requestAnimationFrame(step);
  }

  /* ---------------- Timeline interaction ---------------- */

  const tracksEl = $("#st-tracks");

  tracksEl.addEventListener("click", (e) => {
    const row = e.target.closest(".st-track");
    if (!row) return;
    const t = trackById(row.dataset.id);
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "mute" || act === "solo") {
      t[act === "mute" ? "muted" : "solo"] = !t[act === "mute" ? "muted" : "solo"];
      syncNodes();
      document.querySelectorAll(".st-track").forEach((el) => {
        const x = trackById(el.dataset.id);
        el.classList.toggle("silent", !audible(x));
        el.querySelector(".mute").classList.toggle("on", x.muted);
        el.querySelector(".solo").classList.toggle("on", x.solo);
      });
      scheduleSave();
    } else if (act === "delete") {
      if (t.clips.length && !confirm(`Delete the track "${t.name}" and everything on it?`)) return;
      change(() => { project.tracks = project.tracks.filter((x) => x !== t); });
      if (selTrack === t.id) { selTrack = null; selectTrack(project.tracks[0]?.id ?? null); }
    }
  });

  tracksEl.addEventListener("pointerdown", (e) => {
    const row = e.target.closest(".st-track");
    if (!row || e.target.closest("button")) return;
    selectTrack(row.dataset.id);
    const clipEl = e.target.closest(".st-clip:not(.recording)");
    if (!clipEl) {
      if (e.target.closest(".st-lane")) { selClip = null; document.querySelectorAll(".st-clip.selected").forEach((c) => c.classList.remove("selected")); }
      return;
    }
    if (e.button !== 0) return;
    e.preventDefault();
    const { track: t, clip: c } = findClip(clipEl.dataset.clip);
    selClip = c.id;
    document.querySelectorAll(".st-clip").forEach((el) => el.classList.toggle("selected", el === clipEl));
    const mode = e.target.classList.contains("r") ? "right" : e.target.classList.contains("l") ? "left" : "move";
    const x0 = e.clientX;
    const orig = { start: c.start, end: clipEnd(t, c), offset: c.offset, duration: c.duration, length: c.length };
    let next = null;
    clipEl.setPointerCapture(e.pointerId);
    const move = (ev) => {
      const d = (ev.clientX - x0) / ppb;
      if (Math.abs(ev.clientX - x0) < 3 && !next) return;
      if (mode === "move") {
        const start = Math.max(0, snap(orig.start + d, ev));
        next = { start };
        clipEl.style.left = `${start * ppb}px`;
      } else if (mode === "right") {
        let end = Math.max(orig.start + 0.25, snap(orig.end + d, ev));
        if (t.type === "audio") end = Math.min(end, orig.start + ((buffers.get(c.file)?.duration ?? orig.offset + orig.duration) - orig.offset) / spb());
        next = t.type === "audio" ? { duration: (end - orig.start) * spb() } : { length: end - orig.start };
        clipEl.style.width = `${(end - orig.start) * ppb}px`;
      } else {
        const minStart = orig.start - orig.offset / spb();
        const start = clamp(snap(orig.start + d, ev), Math.max(0, minStart), orig.end - 0.25);
        next = { start, offset: orig.offset + (start - orig.start) * spb(), duration: (orig.end - start) * spb() };
        clipEl.style.left = `${start * ppb}px`;
        clipEl.style.width = `${(orig.end - start) * ppb}px`;
      }
    };
    const up = () => {
      clipEl.removeEventListener("pointermove", move);
      clipEl.removeEventListener("pointerup", up);
      clipEl.removeEventListener("pointercancel", up);
      if (next) change(() => Object.assign(c, next));
    };
    clipEl.addEventListener("pointermove", move);
    clipEl.addEventListener("pointerup", up);
    clipEl.addEventListener("pointercancel", up);
  });

  tracksEl.addEventListener("dblclick", (e) => {
    const row = e.target.closest(".st-track");
    if (!row || e.target.closest(".st-head")) return;
    const t = trackById(row.dataset.id);
    const clipEl = e.target.closest(".st-clip:not(.recording)");
    if (clipEl) {
      if (t.type !== "audio") openEditor(clipEl.dataset.clip);
      return;
    }
    if (t.type === "audio") return;
    const lane = row.querySelector(".st-lane"), beat = (e.clientX - lane.getBoundingClientRect().left) / ppb;
    const start = Math.floor(beat / BEATS_PER_BAR) * BEATS_PER_BAR;
    const clip = { id: uid(), start, length: BEATS_PER_BAR, notes: [] };
    change(() => t.clips.push(clip));
    openEditor(clip.id);
  });

  tracksEl.addEventListener("input", (e) => {
    const row = e.target.closest(".st-track");
    if (!row) return;
    const t = trackById(row.dataset.id);
    if (e.target.classList.contains("st-vol")) t.volume = e.target.value / 100;
    else if (e.target.classList.contains("st-pan")) t.pan = e.target.value / 100;
    else return;
    setRangeFill(e.target);
    syncNodes();
    scheduleSave();
  });
  tracksEl.addEventListener("dblclick", (e) => {
    if (!e.target.classList.contains("st-pan")) return;
    e.target.value = 0;
    e.target.dispatchEvent(new Event("input", { bubbles: true }));
  });
  tracksEl.addEventListener("change", (e) => {
    if (!e.target.classList.contains("st-tname")) return;
    const t = trackById(e.target.closest(".st-track").dataset.id);
    const name = e.target.value.trim() || t.name;
    change(() => { t.name = name; });
  });
  tracksEl.addEventListener("keydown", (e) => { if (e.key === "Enter" && e.target.classList.contains("st-tname")) e.target.blur(); });

  // Ruler: click to move the playhead, shift-drag to mark the loop.
  $("#st-ruler").addEventListener("pointerdown", (e) => {
    const r = $("#st-ruler").getBoundingClientRect();
    const at = (ev) => Math.max(0, (ev.clientX - r.left) / ppb);
    if (!e.shiftKey) {
      seekTo(snap(at(e), e));
      return;
    }
    const a = snap(at(e), e, Math.floor);
    const move = (ev) => {
      const b = snap(at(ev), ev, Math.ceil);
      loop = { start: Math.min(a, b), end: Math.max(a, b) };
      renderRuler();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (loop.end - loop.start < 1) loop = { start: a, end: a + BEATS_PER_BAR };
      setLoop(true);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });

  function setLoop(on) {
    loopOn = on;
    $("#st-loop").setAttribute("aria-pressed", String(on));
    $("#st-loop").classList.toggle("on", on);
    project.loop = { ...loop, on };
    renderRuler();
    scheduleSave();
    if (play.on && !play.rec) { const b = beatNow(); stopPlayback(); playhead = on && b >= loop.end ? loop.start : b; startPlayback(playhead); }
  }

  /* ---------------- Add-track menu and imports ---------------- */

  $("#st-add").addEventListener("click", (e) => {
    e.stopPropagation();
    const menu = $("#st-add-menu"), r = e.currentTarget.getBoundingClientRect(), host = $(".st-main").getBoundingClientRect();
    menu.style.left = `${r.left - host.left}px`;
    menu.style.top = `${r.bottom - host.top + 6}px`;
    menu.classList.toggle("hidden");
  });
  document.addEventListener("click", (e) => { if (!e.target.closest("#st-add-menu")) $("#st-add-menu").classList.add("hidden"); });

  $("#st-add-menu").addEventListener("click", (e) => {
    const kind = e.target.closest("[data-add]")?.dataset.add;
    if (!kind) return;
    $("#st-add-menu").classList.add("hidden");
    if (kind === "import") $("#st-file").click();
    else if (kind === "song") openSongPicker();
    else addTrack(kind);
  });

  async function importAsClip(file, track = null, start = 0) {
    toast(`Importing ${file.name}…`);
    try {
      const { name, buffer } = await importFile(file);
      const title = file.name.replace(/\.[^.]+$/, "");
      const clip = { id: uid(), file: name, start, offset: 0, duration: buffer.duration, name: title };
      if (track) change(() => track.clips.push(clip));
      else addTrack("audio", { name: title, clips: [clip] });
    } catch (e) {
      toast(`Couldn't import ${file.name}: ${e.message || "unsupported audio"}`, true);
    }
  }

  $("#st-file").addEventListener("change", (e) => {
    [...e.target.files].forEach((f) => importAsClip(f));
    e.target.value = "";
  });

  const scrollEl = $("#st-scroll");
  scrollEl.addEventListener("dragover", (e) => { e.preventDefault(); scrollEl.classList.add("drop"); });
  scrollEl.addEventListener("dragleave", () => scrollEl.classList.remove("drop"));
  scrollEl.addEventListener("drop", (e) => {
    e.preventDefault();
    e.stopPropagation(); // not the song upload in app.js
    scrollEl.classList.remove("drop");
    const row = e.target.closest(".st-track");
    const t = row && trackById(row.dataset.id);
    const lane = row?.querySelector(".st-lane");
    const start = lane ? Math.max(0, snap((e.clientX - lane.getBoundingClientRect().left) / ppb)) : 0;
    [...e.dataTransfer.files].forEach((f) => importAsClip(f, t?.type === "audio" ? t : null, start));
  });

  async function openSongPicker() {
    await refreshSongs();
    const ready = songs.filter((s) => s.status === "ready" && s.stems?.length);
    if (!ready.length) return toast("Separate a song in My Songs first", true);
    $("#st-song").innerHTML = ready.map((s) => `<option value="${s.id}">${esc(s.title)}</option>`).join("");
    const fill = () => {
      const s = ready.find((x) => x.id === $("#st-song").value);
      $("#st-stem").innerHTML = sortStems(s.stems).map((n) => `<option value="${n}">${esc(stemMeta(n).label)}</option>`).join("");
    };
    $("#st-song").onchange = fill;
    fill();
    $("#st-song-modal").classList.remove("hidden");
  }
  document.addEventListener("click", (e) => { if (e.target.closest('[data-action="close-st-song"]') || e.target.id === "st-song-modal") $("#st-song-modal").classList.add("hidden"); });
  $("#st-song-add").addEventListener("click", async () => {
    const btn = $("#st-song-add");
    btn.disabled = true;
    try {
      const res = await api(`/api/studio/${project.id}/files/from-song`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ song_id: $("#st-song").value, stem: $("#st-stem").value }),
      });
      const buffer = await loadFile(res.file);
      $("#st-song-modal").classList.add("hidden");
      addTrack("audio", { name: res.name, color: stemMeta($("#st-stem").value).color, clips: [{ id: uid(), file: res.file, start: 0, offset: 0, duration: buffer.duration, name: res.name }] });
    } catch (e) {
      toast(`Couldn't add the track: ${e.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  /* ---------------- Bottom panel: keyboard, pads and editor ---------------- */

  function renderPanel() {
    const t = trackById(selTrack);
    const panel = $("#st-panel");
    if (!t || t.type === "audio") { panel.classList.add("hidden"); return; }
    if (panel.classList.contains("hidden")) return;
    $("#st-panel-title").innerHTML = `<span class="st-ticon" style="--c:${t.color}">${icon(ICONS[t.type])}</span>${esc(t.name)}`;
    document.querySelectorAll("#st-panel-tabs button").forEach((b) => b.setAttribute("aria-checked", String(b.dataset.tab === panelTab)));
    $("#st-play").classList.toggle("hidden", panelTab !== "play");
    $("#st-edit").classList.toggle("hidden", panelTab !== "edit");
    renderTools(t);
    if (panelTab === "play") renderPlay(t);
    else drawRoll();
  }

  function renderTools(t) {
    const midiBtn = navigator.requestMIDIAccess && window.isSecureContext
      ? `<button class="btn ghost sm" data-tool="midi" title="Play this track from a MIDI keyboard or pad controller">${midiInputs ? `MIDI: ${midiInputs}` : "Connect MIDI"}</button>` : "";
    const options = Object.entries(INSTRUMENTS).map(([k, v]) => `<option value="${k}"${k === t.instrument ? " selected" : ""}>${esc(v)}</option>`).join("");
    let html = t.type === "instrument" ? `<select class="st-select" data-tool="instrument" aria-label="Instrument">${options}</select>` : "";
    if (panelTab === "edit") {
      const c = findClip(editClip)?.clip;
      html += c ? `<span class="muted st-tip">Click to add a note, drag to move or stretch it, right-click to delete it.</span>
        <button class="btn ghost sm" data-tool="quantize" title="Move notes to the snap grid">Quantize</button>
        <button class="btn ghost sm" data-tool="clear">Clear</button>`
        : '<span class="muted st-tip">Double-click a clip on this track to edit its notes, or double-click an empty spot to make one.</span>';
    } else if (t.type === "drums") {
      html = `<span class="muted st-tip">Pad ${selPad + 1}: ${esc(padName(t, selPad))}</span>
        <button class="btn ghost sm" data-tool="pad-load">Load sound</button>
        <button class="btn ghost sm" data-tool="pad-rec">${sampling ? "Stop" : "Record sound"}</button>
        <button class="btn ghost sm" data-tool="pad-reset"${t.pads[selPad] ? "" : " disabled"}>Reset pad</button>${midiBtn}`;
    } else {
      if (t.instrument === "sampler") {
        html += `<button class="btn ghost sm" data-tool="sample-load">Load sound</button>
          <button class="btn ghost sm" data-tool="sample-rec">${sampling ? "Stop" : "Record sound"}</button>
          <span class="muted st-tip">${t.sample ? `Plays at its own pitch on ${noteName(t.sample.root ?? 60)}` : "Load or record a sound to play on every key"}</span>`;
      }
      html += `<span class="st-oct"><button class="ms" data-tool="oct-down" title="Octave down (Z)">−</button><span>C${octave}</span><button class="ms" data-tool="oct-up" title="Octave up (X)">+</button></span>${midiBtn}`;
    }
    $("#st-panel-tools").innerHTML = html;
  }

  const padName = (t, i) => t.pads?.[i]?.name || PADS[i];

  function renderPlay(t) {
    if (t.type === "drums") {
      const keyLabel = (k) => k.replace(/^(Key|Digit)/, "");
      $("#st-play").innerHTML = `<div class="st-pads">${PADS.map((_, i) =>
        `<button class="st-pad${i === selPad ? " sel" : ""}${t.pads[i] ? " custom" : ""}" data-pad="${i}" style="--c:${t.color}"><b>${esc(padName(t, i))}</b><kbd>${keyLabel(PAD_KEYS[i])}</kbd></button>`).join("")}</div>`;
      return;
    }
    const lo = 12 * (octave + 1) - 12, hi = lo + 12 * 3; // three octaves, the middle one on the computer keys
    const whites = [];
    for (let p = lo; p <= hi; p++) if (!isBlack(p)) whites.push(p);
    const ww = 100 / whites.length;
    const kb = 12 * (octave + 1);
    let html = "";
    whites.forEach((p, i) => {
      const k = PIANO_KEYS[p - kb];
      html += `<div class="st-key white" data-p="${p}" style="left:${i * ww}%;width:${ww}%">${p % 12 === 0 ? `<span>${noteName(p)}</span>` : ""}${k ? `<kbd>${k.replace("Key", "").replace("Semicolon", ";")}</kbd>` : ""}</div>`;
    });
    whites.forEach((p, i) => {
      const b = p + 1;
      if (b <= hi && isBlack(b)) {
        const k = PIANO_KEYS[b - kb];
        html += `<div class="st-key black" data-p="${b}" style="left:${(i + 1) * ww - ww * 0.32}%;width:${ww * 0.64}%">${k ? `<kbd>${k.replace("Key", "")}</kbd>` : ""}</div>`;
      }
    });
    $("#st-play").innerHTML = `<div class="st-keyboard">${html}</div>`;
  }

  // Mouse and touch on the keys and pads; dragging across keys plays each one.
  const pointerNotes = new Map();
  $("#st-play").addEventListener("pointerdown", (e) => {
    const t = trackById(selTrack);
    if (!t) return;
    const pad = e.target.closest(".st-pad");
    if (pad) {
      selPad = Number(pad.dataset.pad);
      document.querySelectorAll(".st-pad").forEach((p) => p.classList.toggle("sel", p === pad));
      renderTools(t);
      const r = pad.getBoundingClientRect();
      const vel = clamp(1 - (e.clientY - r.top) / r.height * 0.6, 0.4, 1); // nearer the top is louder
      noteOn(t, selPad, vel, `ptr${e.pointerId}`);
      setTimeout(() => flashPad(t, selPad, false), 120);
      return;
    }
    const key = e.target.closest(".st-key");
    if (!key) return;
    e.preventDefault();
    $("#st-play").setPointerCapture(e.pointerId);
    const p = Number(key.dataset.p);
    pointerNotes.set(e.pointerId, p);
    noteOn(t, p, 0.8, `ptr${e.pointerId}`);
  });
  $("#st-play").addEventListener("pointermove", (e) => {
    if (!pointerNotes.has(e.pointerId)) return;
    const t = trackById(selTrack);
    const el = document.elementFromPoint(e.clientX, e.clientY)?.closest(".st-key");
    const p = el ? Number(el.dataset.p) : null;
    const was = pointerNotes.get(e.pointerId);
    if (p === was) return;
    noteOff(t, was, `ptr${e.pointerId}`);
    if (p != null) { pointerNotes.set(e.pointerId, p); noteOn(t, p, 0.8, `ptr${e.pointerId}`); }
    else pointerNotes.set(e.pointerId, null);
  });
  const pointerEnd = (e) => {
    if (!pointerNotes.has(e.pointerId)) return;
    const p = pointerNotes.get(e.pointerId);
    pointerNotes.delete(e.pointerId);
    if (p != null) noteOff(trackById(selTrack), p, `ptr${e.pointerId}`);
  };
  $("#st-play").addEventListener("pointerup", pointerEnd);
  $("#st-play").addEventListener("pointercancel", pointerEnd);

  $("#st-panel-tabs").addEventListener("click", (e) => {
    const tab = e.target.closest("[data-tab]")?.dataset.tab;
    if (!tab) return;
    panelTab = tab;
    releaseAll();
    if (tab === "edit" && !editClip) {
      const t = trackById(selTrack), c = t?.clips.find((x) => x.id === selClip) || t?.clips[0];
      editClip = c?.id ?? null;
    }
    renderPanel();
    renderTracks();
  });
  $("#st-panel-close").addEventListener("click", () => { releaseAll(); $("#st-panel").classList.add("hidden"); });

  let sampling = null; // { kind: "pad" | "sample", track, pad }

  $("#st-panel-tools").addEventListener("click", async (e) => {
    const tool = e.target.closest("[data-tool]")?.dataset.tool;
    const t = trackById(selTrack);
    if (!tool || !t || tool === "instrument") return;
    if (tool === "oct-down" || tool === "oct-up") { shiftOctave(tool === "oct-up" ? 1 : -1); return; }
    if (tool === "midi") return connectMidi();
    if (tool === "quantize" || tool === "clear") {
      const c = findClip(editClip)?.clip;
      if (!c) return;
      const s = snapBeats() || 0.25;
      change(() => {
        if (tool === "clear") c.notes = [];
        else c.notes.forEach((n) => { n.t = Math.round(n.t / s) * s; n.d = Math.max(s, Math.round(n.d / s) * s); });
      });
      return;
    }
    if (tool === "pad-reset") { change(() => { t.pads[selPad] = null; }); return; }
    if (tool === "pad-load" || tool === "sample-load") {
      const input = document.createElement("input");
      input.type = "file"; input.accept = "audio/*";
      input.onchange = async () => {
        const f = input.files[0];
        if (!f) return;
        try {
          const { name } = await importFile(f);
          const label = f.name.replace(/\.[^.]+$/, "").slice(0, 24);
          change(() => { if (tool === "pad-load") t.pads[selPad] = { file: name, name: label }; else t.sample = { file: name, root: 60, name: label }; });
        } catch (err) {
          toast(`Couldn't load ${f.name}: ${err.message || "unsupported audio"}`, true);
        }
      };
      input.click();
      return;
    }
    if (tool === "pad-rec" || tool === "sample-rec") {
      if (sampling) return stopSampling();
      if (play.on) stopPlayback();
      try { await openMic(); } catch (err) { return toast(err.name === "NotAllowedError" ? "Allow the microphone to record" : err.message, true); }
      sampling = { kind: tool === "pad-rec" ? "pad" : "sample", track: t.id, pad: selPad };
      captureStart();
      toast("Recording a sound… press Stop when done");
      renderTools(t);
    }
  });

  async function stopSampling() {
    const s = sampling;
    sampling = null;
    const { data } = await captureStop();
    const t = trackById(s.track);
    if (t) renderTools(t);
    // Trim the silence before the sound starts, and cap it at 10 seconds.
    const rate = ctx.sampleRate, peak = data.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    if (!t || peak < 0.01) return toast("Didn't hear anything: check your microphone", true);
    let a = data.findIndex((v) => Math.abs(v) > peak * 0.08);
    a = Math.max(0, a - Math.round(rate * 0.005));
    const samples = data.slice(a, a + rate * 10);
    for (let i = 0; i < samples.length; i++) samples[i] *= 0.9 / peak;
    const buffer = ctx.createBuffer(1, samples.length, rate);
    buffer.copyToChannel(samples, 0);
    try {
      const file = await uploadBuffer(buffer);
      change(() => { if (s.kind === "pad") t.pads[s.pad] = { file, name: "My sound" }; else t.sample = { file, root: 60, name: "My sound" }; });
    } catch (err) {
      toast(`Couldn't save the sound: ${err.message}`, true);
    }
  }

  $("#st-panel-tools").addEventListener("change", (e) => {
    if (e.target.dataset.tool !== "instrument") return;
    const t = trackById(selTrack), kind = e.target.value;
    const rename = Object.keys(INSTRUMENTS).some((k) => trackName(k) === t.name || INSTRUMENTS[k] === t.name);
    change(() => { t.instrument = kind; if (rename) t.name = trackName(kind); });
    e.target.blur();
  });

  function shiftOctave(d) {
    releaseAll();
    octave = clamp(octave + d, 1, 7);
    const t = trackById(selTrack);
    if (t && t.type === "instrument") { renderTools(t); if (panelTab === "play") renderPlay(t); }
  }

  /* MIDI controllers */
  let midiInputs = 0;
  async function connectMidi() {
    try {
      const access = await navigator.requestMIDIAccess();
      const attach = () => {
        midiInputs = 0;
        access.inputs.forEach((input) => { midiInputs++; input.onmidimessage = onMidi; });
        const t = trackById(selTrack);
        if (t) renderTools(t);
      };
      access.onstatechange = attach;
      attach();
      toast(midiInputs ? `Listening to ${midiInputs} MIDI device${midiInputs > 1 ? "s" : ""}` : "No MIDI device found: plug one in");
    } catch {
      toast("Couldn't use MIDI devices", true);
    }
  }

  function onMidi(e) {
    if (!visible()) return;
    const t = trackById(selTrack);
    if (!t || t.type === "audio") return;
    const [st, d1, d2] = e.data, cmd = st & 0xf0;
    const p = t.type === "drums" ? (GM_DRUMS[d1] ?? (((d1 - 36) % 16) + 16) % 16) : d1;
    if (cmd === 0x90 && d2 > 0) noteOn(t, p, d2 / 127, `midi${d1}`);
    else if (cmd === 0x80 || (cmd === 0x90 && d2 === 0)) { if (t.type !== "drums") noteOff(t, p, `midi${d1}`); else flashPad(t, p, false); }
  }

  /* Piano roll */

  function openEditor(clipId) {
    const f = findClip(clipId);
    if (!f) return;
    editClip = clipId;
    selClip = clipId;
    selectTrack(f.track.id);
    panelTab = "edit";
    $("#st-panel").classList.remove("hidden");
    renderPanel();
    renderTracks();
    // Scroll the roll to the notes, or to middle C.
    requestAnimationFrame(() => {
      if (f.track.type === "drums") return;
      const ps = f.clip.notes.map((n) => n.p);
      const mid = ps.length ? (Math.min(...ps) + Math.max(...ps)) / 2 : 60;
      const box = $("#st-edit");
      box.scrollTop = (ROLL_HIGH - mid) * ROLL_ROW - box.clientHeight / 2;
    });
  }

  function rollGeometry() {
    const f = findClip(editClip);
    if (!f) return null;
    const { track: t, clip: c } = f;
    const drums = t.type === "drums";
    const rows = drums ? 16 : ROLL_HIGH - ROLL_LOW + 1;
    const keysW = drums ? 90 : ROLL_KEYS_W;
    const box = $("#st-edit");
    const room = box.clientWidth - keysW - (box.scrollHeight > box.clientHeight ? 0 : 1);
    const bw = Math.max(16, Math.floor((room / c.length) * 100) / 100);
    return { t, c, drums, rows, bw, h: rows * ROLL_ROW, keysW };
  }
  const rowOf = (g, p) => (g.drums ? p : ROLL_HIGH - p);
  const pitchOf = (g, row) => (g.drums ? row : ROLL_HIGH - row);

  function drawRoll() {
    const canvas = $("#st-roll");
    const g = rollGeometry();
    if (!g) { canvas.width = canvas.height = 0; return; }
    const { c, drums, rows, bw, keysW } = g;
    const w = keysW + c.length * bw, h = g.h, dpr = Math.min(2, devicePixelRatio || 1);
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
      canvas.style.width = `${w}px`; canvas.style.height = `${h}px`;
    }
    const x = canvas.getContext("2d");
    const css = getComputedStyle(document.documentElement);
    const col = (v) => css.getPropertyValue(v).trim();
    x.setTransform(dpr, 0, 0, dpr, 0, 0);
    x.fillStyle = col("--panel"); x.fillRect(0, 0, w, h);
    for (let r = 0; r < rows; r++) {
      const p = pitchOf(g, r);
      if (!drums && isBlack(p)) { x.fillStyle = col("--panel-2"); x.fillRect(keysW, r * ROLL_ROW, w, ROLL_ROW); }
      x.fillStyle = col("--border"); x.fillRect(keysW, r * ROLL_ROW + ROLL_ROW - 1, w, drums || p % 12 === 0 ? 1 : 0.5);
    }
    const s = snapBeats() || 0.25;
    for (let b = 0; b <= c.length + 1e-6; b += Math.min(s, 1)) {
      const strong = Math.abs(b % BEATS_PER_BAR) < 1e-6, beat = Math.abs(b % 1) < 1e-6;
      x.fillStyle = col(strong ? "--muted" : "--border");
      x.globalAlpha = strong ? 0.7 : beat ? 1 : 0.45;
      x.fillRect(keysW + b * bw, 0, 1, h);
    }
    x.globalAlpha = 1;
    const tc = g.t.color;
    for (const n of c.notes) {
      if (n.t >= c.length) continue;
      x.fillStyle = tc;
      x.globalAlpha = 0.5 + 0.5 * n.v;
      x.fillRect(keysW + n.t * bw + 1, rowOf(g, n.p) * ROLL_ROW + 1, Math.max(4, Math.min(n.d, c.length - n.t) * bw - 2), ROLL_ROW - 2);
    }
    x.globalAlpha = 1;
    // Keys or pad names, pinned to the left edge of the visible area.
    const sl = $("#st-edit").scrollLeft;
    for (let r = 0; r < rows; r++) {
      const p = pitchOf(g, r);
      x.fillStyle = drums ? col("--panel-2") : isBlack(p) ? "#1b1d24" : "#e9ebf1";
      x.fillRect(sl, r * ROLL_ROW, keysW - 1, ROLL_ROW - (drums ? 1 : 0.5));
      x.font = "10px Inter, system-ui, sans-serif";
      x.textBaseline = "middle";
      if (drums) { x.fillStyle = col("--text"); x.fillText(padName(g.t, p), sl + 6, r * ROLL_ROW + ROLL_ROW / 2); }
      else if (p % 12 === 0) { x.fillStyle = "#333"; x.fillText(noteName(p), sl + keysW - 26, r * ROLL_ROW + ROLL_ROW / 2); }
    }
    // Playhead
    if (play.on) {
      const b = beatNow() - c.start;
      if (b >= 0 && b <= c.length) { x.fillStyle = col("--text"); x.fillRect(keysW + b * bw, 0, 2, h); }
    }
  }

  const roll = $("#st-roll");
  roll.addEventListener("contextmenu", (e) => e.preventDefault());
  roll.addEventListener("pointerdown", (e) => {
    const g = rollGeometry();
    if (!g) return;
    const r = roll.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    if (px < g.keysW + $("#st-edit").scrollLeft) {
      // Click a key or pad name to hear it.
      const p = pitchOf(g, Math.floor(py / ROLL_ROW));
      noteOn(g.t, p, 0.8, "roll");
      setTimeout(() => noteOff(g.t, p, "roll"), 250);
      return;
    }
    const beat = (px - g.keysW) / g.bw, row = Math.floor(py / ROLL_ROW), p = pitchOf(g, row);
    const hit = g.c.notes.find((n) => rowOf(g, n.p) === row && beat >= n.t && beat <= n.t + n.d);
    if (e.button === 2) {
      if (hit) change(() => { g.c.notes = g.c.notes.filter((n) => n !== hit); });
      return;
    }
    e.preventDefault();
    roll.setPointerCapture(e.pointerId);
    const s = snapBeats() || 0.25;
    undoStack.push(snapshot()); redoStack = [];
    let note = hit, mode;
    if (hit) mode = (beat - hit.t) * g.bw > Math.min(n2w(hit, g) - 6, n2w(hit, g) * 0.7) && !g.drums ? "resize" : "move";
    else {
      note = { p, t: Math.max(0, Math.min(g.c.length - s, snap(beat, e, Math.floor))), d: s, v: 0.8 };
      g.c.notes.push(note);
      mode = g.drums ? "move" : "resize";
    }
    const orig = { ...note }, b0 = beat, r0 = row;
    noteOn(g.t, note.p, note.v, "roll");
    let lastP = note.p;
    const move = (ev) => {
      const nb = (ev.clientX - r.left - g.keysW) / g.bw, nr = Math.floor((ev.clientY - r.top) / ROLL_ROW);
      if (mode === "resize") note.d = Math.max(s / 4, snap(orig.t + orig.d + (nb - b0), ev) - orig.t) || s;
      else {
        note.t = clamp(snap(orig.t + nb - b0, ev), 0, g.c.length - 0.0625);
        note.p = clamp(pitchOf(g, clamp(rowOf(g, orig.p) + nr - r0, 0, g.rows - 1)), 0, 127);
        if (note.p !== lastP) { noteOff(g.t, lastP, "roll"); noteOn(g.t, note.p, note.v, "roll"); lastP = note.p; }
      }
      drawRoll();
    };
    const up = () => {
      roll.removeEventListener("pointermove", move);
      roll.removeEventListener("pointerup", up);
      noteOff(g.t, lastP, "roll");
      const unchanged = hit && note.t === orig.t && note.p === orig.p && note.d === orig.d;
      if (unchanged) undoStack.pop();
      else afterChange();
    };
    roll.addEventListener("pointermove", move);
    roll.addEventListener("pointerup", up);
  });
  const n2w = (n, g) => n.d * g.bw;
  roll.addEventListener("dblclick", (e) => {
    const g = rollGeometry();
    if (!g) return;
    const r = roll.getBoundingClientRect();
    const beat = (e.clientX - r.left - g.keysW) / g.bw, row = Math.floor((e.clientY - r.top) / ROLL_ROW);
    const hit = g.c.notes.find((n) => rowOf(g, n.p) === row && beat >= n.t && beat <= n.t + n.d);
    if (hit) change(() => { g.c.notes = g.c.notes.filter((n) => n !== hit); });
  });
  $("#st-edit").addEventListener("scroll", () => drawRoll());

  /* ---------------- Header controls ---------------- */

  $("#st-name").addEventListener("change", (e) => {
    project.name = e.target.value.trim() || "Untitled project";
    e.target.value = project.name;
    scheduleSave();
  });
  $("#st-name").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
  $("#st-bpm").addEventListener("change", (e) => {
    const bpm = clamp(Math.round(Number(e.target.value) || project.bpm), 40, 240);
    e.target.value = bpm;
    if (bpm === project.bpm) return;
    const wasPlaying = play.on && !play.rec;
    const at = beatNow();
    if (play.on) stopPlayback();
    // Audio keeps its length in seconds, so its clips stay where they start in beats.
    change(() => { project.bpm = bpm; });
    playhead = at;
    if (wasPlaying) startPlayback(at);
  });
  $("#st-snap").addEventListener("change", () => { if (editClip) drawRoll(); localStorage.setItem("abraham.studioSnap", $("#st-snap").value); });
  $("#st-undo").addEventListener("click", () => restore(undoStack, redoStack));
  $("#st-redo").addEventListener("click", () => restore(redoStack, undoStack));
  const zoom = (d) => {
    const sc = $("#st-scroll"), headW = $(".st-corner").offsetWidth;
    const centre = (sc.scrollLeft + (sc.clientWidth - headW) / 2) / ppb;
    ppb = ZOOMS[clamp(ZOOMS.indexOf(ppb) + d, 0, ZOOMS.length - 1)];
    renderTracks();
    sc.scrollLeft = centre * ppb - (sc.clientWidth - headW) / 2;
  };
  $("#st-zoom-in").addEventListener("click", () => zoom(1));
  $("#st-zoom-out").addEventListener("click", () => zoom(-1));
  $("#st-scroll").addEventListener("wheel", (e) => {
    if (!e.ctrlKey && !e.metaKey) return;
    e.preventDefault();
    zoom(e.deltaY < 0 ? 1 : -1);
  }, { passive: false });

  $("#st-play-btn").addEventListener("click", togglePlay);
  $("#st-start").addEventListener("click", () => seekTo(0));
  $("#st-rec").addEventListener("click", () => (play.rec ? stopPlayback() : startRecording()));
  $("#st-metro").addEventListener("click", () => {
    metronome = !metronome;
    $("#st-metro").setAttribute("aria-pressed", String(metronome));
    $("#st-metro").classList.toggle("on", metronome);
    localStorage.setItem("abraham.studioMetronome", metronome ? "1" : "");
  });
  $("#st-countin").addEventListener("click", () => {
    countIn = !countIn;
    $("#st-countin").setAttribute("aria-pressed", String(countIn));
    $("#st-countin").classList.toggle("on", countIn);
    localStorage.setItem("abraham.studioCountIn", countIn ? "1" : "0");
  });
  $("#st-loop").addEventListener("click", () => {
    if (!loopOn && loop.end <= loop.start) loop = { start: 0, end: BEATS_PER_BAR * 4 };
    setLoop(!loopOn);
  });
  $("#st-master").addEventListener("input", (e) => {
    setFill(e.target);
    if (master) master.gain.setTargetAtTime(e.target.value / 100, ctx.currentTime, 0.015);
    localStorage.setItem("abraham.studioMaster", e.target.value);
  });

  $("#st-export").addEventListener("click", async () => {
    const end = projectEnd();
    if (!end) return toast("Nothing to export yet", true);
    const btn = $("#st-export");
    btn.disabled = true;
    toast("Rendering your mix…");
    try {
      const rate = ctx.sampleRate, seconds = end * spb() + 2.5;
      const off = new OfflineAudioContext(2, Math.ceil(seconds * rate), rate);
      const out = off.createGain();
      out.gain.value = $("#st-master").value / 100;
      out.connect(off.destination);
      const graph = new Map(project.tracks.map((t) => [t.id, graphFor(off, out, t)]));
      const seg = { b0: 0, t0: 0, end: Infinity };
      for (const t of project.tracks) {
        if (t.type !== "audio") continue;
        for (const c of t.clips) {
          const buf = buffers.get(c.file);
          if (buf) startClip(off, graph.get(t.id).input, buf, c.start * spb(), c.offset, c.duration);
        }
      }
      scheduleNotes(off, graph, seg, 0, Infinity, null);
      await saveAudio(await off.startRendering(), project.name);
    } catch (e) {
      toast(`Export failed: ${e.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  /* ---------------- Keyboard ---------------- */

  const typing = (e) => e.target.matches("input[type=text], input[type=number], input[type=search], select, textarea");

  document.addEventListener("keydown", (e) => {
    if (!project || !visible() || !$("#st-song-modal").classList.contains("hidden")) return;
    if (typing(e)) return;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && e.code === "KeyZ") { e.preventDefault(); restore(...(e.shiftKey ? [redoStack, undoStack] : [undoStack, redoStack])); return; }
    if (mod && e.code === "KeyY") { e.preventDefault(); restore(redoStack, undoStack); return; }
    if (mod && e.code === "KeyD") { e.preventDefault(); duplicateClip(); return; }
    if (mod || e.altKey) return;
    const t = trackById(selTrack);
    const playing = !$("#st-panel").classList.contains("hidden") && panelTab === "play" && t && t.type !== "audio";
    if (playing && !e.shiftKey) {
      if (t.type === "drums") {
        const i = PAD_KEYS.indexOf(e.code);
        if (i >= 0) { e.preventDefault(); if (!e.repeat) { noteOn(t, i, 0.85, `key${e.code}`); } return; }
      } else {
        const i = PIANO_KEYS.indexOf(e.code);
        if (i >= 0) { e.preventDefault(); if (!e.repeat) noteOn(t, 12 * (octave + 1) + i, 0.8, `key${e.code}`); return; }
        if (e.code === "KeyZ") { shiftOctave(-1); return; }
        if (e.code === "KeyX") { shiftOctave(1); return; }
      }
    }
    if (e.code === "Space") { e.preventDefault(); if (!e.repeat) (play.rec ? stopPlayback() : togglePlay()); }
    else if (e.code === "KeyR") { e.preventDefault(); $("#st-rec").click(); }
    else if (e.code === "KeyM") $("#st-metro").click();
    else if (e.code === "KeyL") $("#st-loop").click();
    else if (e.code === "Home") seekTo(0);
    else if ((e.code === "Delete" || e.code === "Backspace") && selClip) {
      e.preventDefault();
      const f = findClip(selClip);
      if (f) change(() => { f.track.clips = f.track.clips.filter((c) => c !== f.clip); });
      if (editClip === selClip) editClip = null;
      selClip = null;
      renderPanel();
    }
  });

  document.addEventListener("keyup", (e) => {
    if (!project) return;
    if (e.code === "Space" && visible() && e.target.matches("button")) e.preventDefault();
    const t = trackById(selTrack);
    if (!t) return;
    if (t.type === "drums") { const i = PAD_KEYS.indexOf(e.code); if (i >= 0) { held.delete(`key${e.code}`); flashPad(t, i, false); } return; }
    const i = PIANO_KEYS.indexOf(e.code);
    if (i >= 0 && held.has(`key${e.code}`)) noteOff(t, 12 * (octave + 1) + i, `key${e.code}`);
  });
  window.addEventListener("blur", () => { if (project) releaseAll(); });

  function duplicateClip() {
    const f = selClip && findClip(selClip);
    if (!f) return;
    const copy = { ...JSON.parse(JSON.stringify(f.clip)), id: uid(), start: clipEnd(f.track, f.clip) };
    change(() => f.track.clips.push(copy));
    selClip = copy.id;
    renderTracks();
  }

  /* ---------------- Projects list ---------------- */

  async function renderProjects() {
    let list = [];
    try { list = await api("/api/studio"); } catch (e) { toast(e.message, true); }
    $("#studio-empty").classList.toggle("hidden", list.length > 0);
    $("#studio-projects").innerHTML = list.map((p) => `
      <div class="yt-row st-project" data-id="${p.id}">
        <div class="cover" style="background:${coverGradient(p.id)}">${icon('<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>')}</div>
        <div class="yt-text"><span class="song-title">${esc(p.name)}</span>
          <span class="muted">${p.tracks} track${p.tracks === 1 ? "" : "s"} · ${p.bpm} BPM · edited ${fmtDate(p.updated)}</span></div>
        <button class="btn ghost" data-act="open">Open</button>
        <button class="icon-btn" data-act="delete" title="Delete project" aria-label="Delete project"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>
      </div>`).join("");
  }

  $("#studio-projects").addEventListener("click", async (e) => {
    const row = e.target.closest(".st-project");
    if (!row) return;
    if (e.target.closest('[data-act="delete"]')) {
      if (!confirm(`Delete "${row.querySelector(".song-title").textContent}" and its recordings? This can't be undone.`)) return;
      await api(`/api/studio/${row.dataset.id}`, { method: "DELETE" }).catch((err) => toast(err.message, true));
      renderProjects();
      return;
    }
    location.hash = `#/studio/${row.dataset.id}`;
  });

  async function newProject() {
    try {
      const p = await api("/api/studio", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Untitled project" }) });
      location.hash = `#/studio/${p.id}`;
    } catch (e) {
      toast(e.message, true);
    }
  }
  $("#studio-new").addEventListener("click", newProject);
  document.addEventListener("click", (e) => { if (e.target.closest('[data-action="studio-new"]')) newProject(); });

  /* ---------------- Opening and closing ---------------- */

  async function openProject(id) {
    const token = ++openToken;
    closeProject();
    let p;
    try { p = await api(`/api/studio/${id}`); } catch (e) { toast(e.message, true); location.hash = "#/studio"; return; }
    if (token !== openToken) return;
    project = p;
    project.tracks.forEach((t) => { t.clips ||= []; if (t.type === "drums") t.pads ||= PADS.map(() => null); });
    ctx = new AudioContext({ latencyHint: "interactive" });
    master = ctx.createGain();
    master.gain.value = $("#st-master").value / 100;
    master.connect(ctx.destination);
    metroGain = ctx.createGain();
    metroGain.gain.value = 0.6;
    metroGain.connect(ctx.destination);
    drumKit = makeDrumKit(ctx.sampleRate);
    undoStack = []; redoStack = [];
    selClip = editClip = null;
    selTrack = project.tracks[0]?.id ?? null;
    playhead = 0;
    loop = { start: project.loop?.start ?? 0, end: project.loop?.end ?? 16 };
    loopOn = !!project.loop?.on;
    $("#st-loop").classList.toggle("on", loopOn);
    $("#st-loop").setAttribute("aria-pressed", String(loopOn));
    $("#st-name").value = project.name;
    $("#st-bpm").value = project.bpm;
    $("#st-saved").textContent = "";
    $("#st-scroll").scrollLeft = 0;
    syncNodes();
    renderTracks();
    $("#st-panel").classList.toggle("hidden", !trackById(selTrack) || trackById(selTrack).type === "audio");
    panelTab = "play";
    renderPanel();
    $("#st-undo").disabled = $("#st-redo").disabled = true;
    // Then the sounds, drawing each clip as it arrives.
    const files = new Set();
    project.tracks.forEach((t) => {
      t.clips.forEach((c) => c.file && files.add(c.file));
      if (t.sample?.file) files.add(t.sample.file);
      (t.pads || []).forEach((pd) => pd?.file && files.add(pd.file));
    });
    if (files.size) $("#st-saved").textContent = "Loading sounds…";
    const results = await Promise.allSettled([...files].map((f) => loadFile(f).then(() => {
      if (token === openToken) document.querySelectorAll(".st-clip").forEach(drawClip);
    })));
    if (token !== openToken) return;
    const failed = results.filter((r) => r.status === "rejected").length;
    $("#st-saved").textContent = failed ? `${failed} sound${failed > 1 ? "s" : ""} couldn't load` : "";
  }

  function closeProject() {
    if (!project) return;
    if (play.on) stopPlayback();
    if (sampling) { sampling = null; }
    releaseAll();
    if (saveTimer) saveNow(true);
    cancelAnimationFrame(rafId);
    closeMic();
    nodes.clear(); buffers.clear(); peaks.clear();
    ctx.close();
    ctx = null; project = null;
    $("#st-tracks").innerHTML = "";
    $("#st-panel").classList.add("hidden");
  }

  window.addEventListener("beforeunload", () => { if (project && saveTimer) saveNow(true); });
  window.addEventListener("resize", () => { if (project) { document.querySelectorAll(".st-clip").forEach(drawClip); if (editClip) drawRoll(); } });

  // Called by app.js on every route change; returns true when the page is the Studio's.
  window.studioRoute = (hash) => {
    const m = hash.match(/^#\/studio(?:\/([0-9a-f]{12}))?$/);
    if (!m) { openToken++; closeProject(); return false; }
    if (m[1]) {
      showView("#studio-view", "#/studio");
      if (project?.id !== m[1]) openProject(m[1]);
    } else {
      openToken++;
      closeProject();
      showView("#studio-list-view", "#/studio");
      renderProjects();
    }
    return true;
  };

  // Settings kept between visits.
  try {
    const s = localStorage.getItem("abraham.studioSnap");
    if (s != null && [...$("#st-snap").options].some((o) => o.value === s)) $("#st-snap").value = s;
    metronome = localStorage.getItem("abraham.studioMetronome") === "1";
    countIn = localStorage.getItem("abraham.studioCountIn") !== "0";
    const m = localStorage.getItem("abraham.studioMaster");
    if (m != null) $("#st-master").value = m;
  } catch {}
  $("#st-metro").classList.toggle("on", metronome);
  $("#st-metro").setAttribute("aria-pressed", String(metronome));
  $("#st-countin").classList.toggle("on", countIn);
  $("#st-countin").setAttribute("aria-pressed", String(countIn));
  setFill($("#st-master"));
})();
