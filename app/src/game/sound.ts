import { readMuted, writeMuted } from "./storage";

export interface ContinuousAudio {
  rpm01: number;
  inCar: boolean;
  boat: boolean;
  drift01: number;
  nitro: boolean;
  sirenProximity: number; // 0..1 (1 = right on top of player)
  heliProximity: number; // 0..1
  intensity: number; // 0..1 music intensity (wanted / missions)
  playing: boolean;
}

const CHORDS: number[][] = [
  [174.61, 207.65, 261.63], // F minor
  [138.59, 174.61, 207.65], // Db major
  [207.65, 261.63, 311.13], // Ab major (voiced up)
  [155.56, 196.0, 233.08], // Eb major
];
const BASS_ROOTS = [87.31, 69.3, 103.83, 77.78];

export class SoundEngine {
  private ctx: AudioContext | null = null;
  private master: GainNode | null = null;
  private sfxBus: GainNode | null = null;
  private musicBus: GainNode | null = null;
  private delay: DelayNode | null = null;

  private engineOsc: OscillatorNode | null = null;
  private engineSub: OscillatorNode | null = null;
  private engineFilter: BiquadFilterNode | null = null;
  private engineGain: GainNode | null = null;

  private screechGain: GainNode | null = null;
  private sirenOsc: OscillatorNode | null = null;
  private sirenGain: GainNode | null = null;
  private heliGain: GainNode | null = null;
  private noiseBuffer: AudioBuffer | null = null;

  private timer: ReturnType<typeof setInterval> | null = null;
  private nextNoteTime = 0;
  private step = 0;
  private musicIntensity = 0;
  private dialogueDucked = false;
  private sirenClock = 0;
  private crashCd = 0;
  private hornCd = 0;
  private nitroCd = 0;
  muted = false;
  private disposed = false;

  constructor() {
    this.muted = readMuted();
  }

  private ensure(): AudioContext | null {
    if (this.disposed) return null;
    if (!this.ctx) {
      try {
        const Ctor = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        this.ctx = new Ctor();
        this.buildGraph(this.ctx);
      } catch {
        this.ctx = null;
        return null;
      }
    }
    if (this.ctx.state === "suspended") void this.ctx.resume();
    return this.ctx;
  }

  context(): AudioContext | null {
    return this.ensure();
  }

  unlock(): void {
    const ctx = this.ensure();
    if (ctx && !this.timer) {
      this.nextNoteTime = ctx.currentTime + 0.05;
      this.timer = setInterval(() => this.scheduleMusic(), 50);
    }
  }

  setMuted(m: boolean): void {
    this.muted = m;
    writeMuted(m);
    if (this.master && this.ctx) {
      this.master.gain.setTargetAtTime(m ? 0 : 0.62, this.ctx.currentTime, 0.03);
    }
  }

  setDialogueDucked(ducked: boolean): void {
    this.dialogueDucked = ducked;
  }

  toggleMute(): boolean {
    this.setMuted(!this.muted);
    return this.muted;
  }

  private buildGraph(ctx: AudioContext): void {
    this.master = ctx.createGain();
    this.master.gain.value = this.muted ? 0 : 0.62;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14;
    comp.ratio.value = 4;
    this.master.connect(comp).connect(ctx.destination);

    this.sfxBus = ctx.createGain();
    this.sfxBus.gain.value = 1;
    this.sfxBus.connect(this.master);

    this.musicBus = ctx.createGain();
    this.musicBus.gain.value = 0.55;
    this.musicBus.connect(this.master);
    this.delay = ctx.createDelay(1);
    this.delay.delayTime.value = 0.278;
    const fb = ctx.createGain();
    fb.gain.value = 0.3;
    const wet = ctx.createGain();
    wet.gain.value = 0.25;
    this.delay.connect(fb).connect(this.delay);
    this.delay.connect(wet).connect(this.musicBus);
    this.musicBus.connect(this.delay);

    // Reusable white noise buffer
    const len = ctx.sampleRate * 2;
    this.noiseBuffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = this.noiseBuffer.getChannelData(0);
    let seed = 1234567;
    for (let i = 0; i < len; i++) {
      seed = (seed * 16807) % 2147483647;
      data[i] = (seed / 2147483647) * 2 - 1;
    }

    // Engine loop
    this.engineOsc = ctx.createOscillator();
    this.engineOsc.type = "sawtooth";
    this.engineSub = ctx.createOscillator();
    this.engineSub.type = "triangle";
    this.engineFilter = ctx.createBiquadFilter();
    this.engineFilter.type = "lowpass";
    this.engineFilter.frequency.value = 400;
    this.engineGain = ctx.createGain();
    this.engineGain.gain.value = 0;
    this.engineOsc.connect(this.engineFilter);
    this.engineSub.connect(this.engineFilter);
    this.engineFilter.connect(this.engineGain).connect(this.sfxBus);
    this.engineOsc.start();
    this.engineSub.start();

    // Tire screech loop
    const screechSrc = ctx.createBufferSource();
    screechSrc.buffer = this.noiseBuffer;
    screechSrc.loop = true;
    const screechFilter = ctx.createBiquadFilter();
    screechFilter.type = "bandpass";
    screechFilter.frequency.value = 1550;
    screechFilter.Q.value = 6;
    this.screechGain = ctx.createGain();
    this.screechGain.gain.value = 0;
    screechSrc.connect(screechFilter).connect(this.screechGain).connect(this.sfxBus);
    screechSrc.start();

    // Police siren
    this.sirenOsc = ctx.createOscillator();
    this.sirenOsc.type = "triangle";
    this.sirenOsc.frequency.value = 700;
    this.sirenGain = ctx.createGain();
    this.sirenGain.gain.value = 0;
    this.sirenOsc.connect(this.sirenGain).connect(this.sfxBus);
    this.sirenOsc.start();

    // Helicopter rotor chop (AM-modulated noise)
    const heliSrc = ctx.createBufferSource();
    heliSrc.buffer = this.noiseBuffer;
    heliSrc.loop = true;
    const heliFilter = ctx.createBiquadFilter();
    heliFilter.type = "lowpass";
    heliFilter.frequency.value = 320;
    const heliAm = ctx.createGain();
    heliAm.gain.value = 0.5;
    const lfo = ctx.createOscillator();
    lfo.type = "sine";
    lfo.frequency.value = 13.5;
    const lfoDepth = ctx.createGain();
    lfoDepth.gain.value = 0.48;
    lfo.connect(lfoDepth).connect(heliAm.gain);
    this.heliGain = ctx.createGain();
    this.heliGain.gain.value = 0;
    heliSrc.connect(heliFilter).connect(heliAm).connect(this.heliGain).connect(this.sfxBus);
    heliSrc.start();
    lfo.start();
  }

  update(dt: number, s: ContinuousAudio): void {
    if (!this.ctx || this.disposed) return;
    const t = this.ctx.currentTime;
    const on = s.playing ? 1 : 0;
    if (this.engineGain && this.engineOsc && this.engineSub && this.engineFilter) {
      const rpm = Math.max(0, Math.min(1.3, s.rpm01));
      const baseFreq = s.boat ? 38 + rpm * 70 : 42 + rpm * 105;
      this.engineOsc.frequency.setTargetAtTime(baseFreq, t, 0.05);
      this.engineSub.frequency.setTargetAtTime(baseFreq * 0.5, t, 0.05);
      this.engineFilter.frequency.setTargetAtTime(220 + rpm * (s.nitro ? 1800 : 1050), t, 0.06);
      const eg = on && s.inCar ? (s.boat ? 0.055 : 0.075) + rpm * 0.055 + (s.nitro ? 0.04 : 0) : 0;
      this.engineGain.gain.setTargetAtTime(eg, t, 0.06);
    }
    if (this.screechGain) {
      this.screechGain.gain.setTargetAtTime(on && !s.boat ? s.drift01 * 0.13 : 0, t, 0.05);
    }
    this.sirenClock += dt;
    if (this.sirenOsc && this.sirenGain) {
      const wail = Math.sin(this.sirenClock * 3.6) > 0 ? 980 : 660;
      this.sirenOsc.frequency.setTargetAtTime(wail, t, 0.06);
      this.sirenGain.gain.setTargetAtTime(on ? s.sirenProximity * 0.065 : 0, t, 0.12);
    }
    if (this.heliGain) {
      this.heliGain.gain.setTargetAtTime(on ? s.heliProximity * 0.22 : 0, t, 0.15);
    }
    this.musicIntensity = s.playing ? s.intensity : 0.12;
    if (this.musicBus) {
      this.musicBus.gain.setTargetAtTime(this.dialogueDucked ? 0.14 : (s.playing ? 0.5 : 0.3), t, 0.2);
    }
  }

  private noiseShot(dest: AudioNode, time: number, dur: number, filterType: BiquadFilterType, f0: number, f1: number, gain: number, q = 1): void {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noiseBuffer;
    src.playbackRate.value = 0.85 + ((time * 977) % 1) * 0.3;
    const filter = ctx.createBiquadFilter();
    filter.type = filterType;
    filter.Q.value = q;
    filter.frequency.setValueAtTime(f0, time);
    filter.frequency.exponentialRampToValueAtTime(Math.max(20, f1), time + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, time);
    g.gain.exponentialRampToValueAtTime(0.0008, time + dur);
    src.connect(filter).connect(g).connect(dest);
    src.start(time, (time * 0.37) % 1.2);
    src.stop(time + dur + 0.02);
  }

  private tone(dest: AudioNode, time: number, type: OscillatorType, f0: number, f1: number, dur: number, gain: number, filterFreq?: number): void {
    const ctx = this.ctx!;
    const osc = ctx.createOscillator();
    osc.type = type;
    osc.frequency.setValueAtTime(Math.max(10, f0), time);
    if (f1 !== f0) osc.frequency.exponentialRampToValueAtTime(Math.max(10, f1), time + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, time);
    g.gain.linearRampToValueAtTime(gain, time + Math.min(0.012, dur * 0.2));
    g.gain.exponentialRampToValueAtTime(0.0008, time + dur);
    if (filterFreq) {
      const f = ctx.createBiquadFilter();
      f.type = "lowpass";
      f.frequency.value = filterFreq;
      osc.connect(f).connect(g);
    } else {
      osc.connect(g);
    }
    g.connect(dest);
    osc.start(time);
    osc.stop(time + dur + 0.03);
  }

  shoot(kind: "pistol" | "smg" | "shotgun"): void {
    const ctx = this.ensure();
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    if (kind === "pistol") {
      this.noiseShot(this.sfxBus, t, 0.12, "bandpass", 1800, 500, 0.32, 1.2);
      this.tone(this.sfxBus, t, "square", 280, 65, 0.09, 0.14);
    } else if (kind === "smg") {
      this.noiseShot(this.sfxBus, t, 0.075, "bandpass", 2200, 700, 0.22, 1.4);
      this.tone(this.sfxBus, t, "square", 240, 80, 0.055, 0.1);
    } else {
      this.noiseShot(this.sfxBus, t, 0.26, "lowpass", 2600, 220, 0.48);
      this.tone(this.sfxBus, t, "sawtooth", 150, 38, 0.2, 0.22, 600);
    }
  }

  explosion(big = false): void {
    const ctx = this.ensure();
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    this.noiseShot(this.sfxBus, t, big ? 1.5 : 1.0, "lowpass", 1400, 60, big ? 0.85 : 0.65);
    this.tone(this.sfxBus, t, "sine", 105, 24, big ? 1.2 : 0.8, 0.55);
    this.noiseShot(this.sfxBus, t + 0.04, 0.45, "bandpass", 600, 200, 0.3, 1.5);
  }

  crash(strength01: number): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    if (ctx.currentTime < this.crashCd) return;
    this.crashCd = ctx.currentTime + 0.09;
    const s = Math.max(0.1, Math.min(1, strength01));
    this.noiseShot(this.sfxBus, ctx.currentTime, 0.12 + s * 0.2, "bandpass", 900, 180, 0.15 + s * 0.35, 1.1);
    this.tone(this.sfxBus, ctx.currentTime, "triangle", 180, 55, 0.14, 0.1 + s * 0.14);
  }

  hit(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    this.tone(this.sfxBus, ctx.currentTime, "triangle", 160, 70, 0.08, 0.16);
  }

  pickup(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    this.tone(this.sfxBus, t, "sine", 659, 659, 0.09, 0.2);
    this.tone(this.sfxBus, t + 0.08, "sine", 988, 988, 0.16, 0.2);
  }

  cash(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    this.tone(this.sfxBus, t, "triangle", 1046, 1046, 0.08, 0.18);
    this.tone(this.sfxBus, t + 0.07, "triangle", 1318, 1318, 0.08, 0.18);
    this.tone(this.sfxBus, t + 0.14, "triangle", 1568, 1568, 0.24, 0.22);
  }

  ui(): void {
    const ctx = this.ensure();
    if (!ctx || this.muted || !this.sfxBus) return;
    this.tone(this.sfxBus, ctx.currentTime, "sine", 520, 700, 0.06, 0.12);
  }

  horn(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    if (ctx.currentTime < this.hornCd) return;
    this.hornCd = ctx.currentTime + 0.32;
    this.tone(this.sfxBus, ctx.currentTime, "sawtooth", 370, 370, 0.26, 0.13, 1400);
    this.tone(this.sfxBus, ctx.currentTime, "sawtooth", 466, 466, 0.26, 0.13, 1400);
  }

  nitroWhoosh(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    if (ctx.currentTime < this.nitroCd) return;
    this.nitroCd = ctx.currentTime + 0.45;
    this.noiseShot(this.sfxBus, ctx.currentTime, 0.4, "bandpass", 400, 2400, 0.2, 1.8);
  }

  splash(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    this.noiseShot(this.sfxBus, ctx.currentTime, 0.5, "lowpass", 900, 200, 0.3);
  }

  slash(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    this.noiseShot(this.sfxBus, t, 0.13, "highpass", 5200, 1300, 0.24);
    this.tone(this.sfxBus, t, "sawtooth", 2600, 520, 0.12, 0.11, 3800);
  }

  castPower(kind: "red" | "blue" | "purple" | "domainShrine" | "domainVoid" | "blackflash" | "heal" | "clap" | "thunder"): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    const bus = this.sfxBus;
    switch (kind) {
      case "red":
        this.tone(bus, t, "sine", 180, 32, 0.65, 0.65);
        this.tone(bus, t, "sawtooth", 520, 90, 0.35, 0.2, 1800);
        this.noiseShot(bus, t, 0.45, "bandpass", 1800, 200, 0.45, 1.2);
        break;
      case "blue":
        this.tone(bus, t, "sine", 55, 140, 1.2, 0.5);
        this.tone(bus, t, "triangle", 220, 440, 1.0, 0.14);
        this.noiseShot(bus, t, 1.2, "bandpass", 300, 1400, 0.22, 3);
        break;
      case "purple":
        this.tone(bus, t, "sawtooth", 110, 38, 1.8, 0.28, 650);
        this.tone(bus, t, "sawtooth", 112, 39, 1.8, 0.28, 650);
        this.tone(bus, t, "sine", 55, 24, 1.6, 0.5);
        this.noiseShot(bus, t, 1.4, "lowpass", 1800, 120, 0.38);
        break;
      case "domainShrine": {
        // Taiko drum hits + ominous temple bell
        for (let i = 0; i < 3; i++) {
          this.tone(bus, t + i * 0.12, "sine", 95, 32, 0.45, 0.6);
          this.noiseShot(bus, t + i * 0.12, 0.14, "lowpass", 700, 120, 0.35);
        }
        this.tone(bus, t + 0.35, "sine", 523.25, 521, 2.4, 0.22);
        this.tone(bus, t + 0.35, "sine", 1046.5, 1044, 2.0, 0.09);
        this.tone(bus, t + 0.35, "sawtooth", 65, 42, 2.5, 0.22, 340);
        break;
      }
      case "domainVoid":
        [261.63, 392, 523.25, 783.99, 1046.5].forEach((f, i) => {
          this.tone(bus, t + i * 0.05, "triangle", f, f * 1.02, 2.6, 0.12);
        });
        this.tone(bus, t, "sine", 120, 30, 2.2, 0.5);
        this.noiseShot(bus, t, 2.0, "highpass", 3000, 6000, 0.08);
        break;
      case "blackflash":
        this.noiseShot(bus, t, 0.22, "bandpass", 3200, 300, 0.6, 1.1);
        this.tone(bus, t, "sine", 115, 24, 0.55, 0.75);
        this.tone(bus, t, "sawtooth", 95, 60, 0.3, 0.25, 900);
        break;
      case "heal":
        [440, 554.37, 659.25, 880].forEach((f, i) => this.tone(bus, t + i * 0.07, "sine", f, f, 0.5, 0.14));
        break;
      case "clap":
        this.noiseShot(bus, t, 0.035, "bandpass", 1900, 1400, 0.5, 1.5);
        this.noiseShot(bus, t + 0.018, 0.05, "bandpass", 1600, 900, 0.4, 1.4);
        this.tone(bus, t, "triangle", 340, 160, 0.06, 0.2);
        break;
      case "thunder":
        this.noiseShot(bus, t, 0.15, "highpass", 2500, 900, 0.5);
        this.noiseShot(bus, t, 2.2, "lowpass", 900, 60, 0.75);
        this.tone(bus, t, "sine", 90, 25, 1.8, 0.55);
        break;
    }
  }

  glassBreak(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    this.noiseShot(this.sfxBus, t, 0.22, "highpass", 4200, 2200, 0.2);
    this.tone(this.sfxBus, t + 0.02, "sine", 3200, 2100, 0.1, 0.06);
    this.tone(this.sfxBus, t + 0.06, "sine", 2600, 1700, 0.12, 0.05);
  }

  jump(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    this.tone(this.sfxBus, ctx.currentTime, "sine", 200, 420, 0.12, 0.12);
  }

  land(strength = 0.5): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    this.tone(this.sfxBus, ctx.currentTime, "sine", 120, 40, 0.16, 0.2 * strength);
    this.noiseShot(this.sfxBus, ctx.currentTime, 0.14, "lowpass", 600, 150, 0.14 * strength);
  }

  missionPass(): void {
    const ctx = this.ensure();
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    const notes = [523.25, 659.25, 783.99, 1046.5];
    notes.forEach((n, i) => this.tone(this.sfxBus!, t + i * 0.11, "sawtooth", n, n, i === 3 ? 0.65 : 0.18, 0.16, 2600));
  }

  failSting(): void {
    const ctx = this.ctx;
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    this.tone(this.sfxBus, t, "sawtooth", 311, 290, 0.35, 0.16, 1200);
    this.tone(this.sfxBus, t + 0.32, "sawtooth", 233, 196, 0.75, 0.18, 1000);
  }

  wasted(): void {
    const ctx = this.ensure();
    if (!ctx || this.muted || !this.sfxBus) return;
    const t = ctx.currentTime;
    this.tone(this.sfxBus, t, "sawtooth", 220, 55, 1.4, 0.24, 800);
    this.tone(this.sfxBus, t + 0.05, "sawtooth", 226, 58, 1.4, 0.2, 800);
  }

  private scheduleMusic(): void {
    const ctx = this.ctx;
    if (!ctx || !this.musicBus || this.disposed) return;
    const stepDur = 60 / 110 / 4; // 110 BPM sixteenths
    if (this.nextNoteTime < ctx.currentTime - 0.1) this.nextNoteTime = ctx.currentTime + 0.02;
    while (this.nextNoteTime < ctx.currentTime + 0.16) {
      this.playStep(this.step, this.nextNoteTime, stepDur);
      this.nextNoteTime += stepDur;
      this.step = (this.step + 1) % 64;
    }
  }

  private playStep(step: number, t: number, stepDur: number): void {
    if (!this.musicBus || this.muted || !this.ctx || this.ctx.state !== "running") return;
    const bus = this.musicBus;
    const bar = Math.floor(step / 16) % 4;
    const s16 = step % 16;
    const inten = this.musicIntensity;

    // Kick (4 on the floor)
    if (s16 % 4 === 0) {
      this.tone(bus, t, "sine", 135, 38, 0.17, 0.3);
    }
    // Snare on 2 and 4 when energy rises
    if ((s16 === 4 || s16 === 12) && inten > 0.2) {
      this.noiseShot(bus, t, 0.13, "bandpass", 2000, 1200, 0.12 + inten * 0.06, 0.9);
      this.tone(bus, t, "triangle", 210, 120, 0.08, 0.06);
    }
    // Hats
    if (s16 % 2 === 1) {
      this.noiseShot(bus, t, 0.03, "highpass", 7800, 7000, 0.025 + inten * 0.035);
    }
    // Synth bass on 8ths with octave bounce
    if (s16 % 2 === 0) {
      const root = BASS_ROOTS[bar];
      const freq = s16 % 4 === 2 ? root * 2 : root;
      this.tone(bus, t, "sawtooth", freq, freq, stepDur * 1.7, 0.12, 520 + inten * 900);
    }
    // Warm pad on bar start
    if (s16 === 0) {
      const chord = CHORDS[bar];
      for (const f of chord) {
        this.tone(bus, t, "triangle", f, f * 1.003, stepDur * 15, 0.045, 1100);
        this.tone(bus, t, "sawtooth", f * 0.5, f * 0.5, stepDur * 15, 0.022, 700);
      }
    }
    // Arp layer in chases / missions
    if (inten > 0.45) {
      const chord = CHORDS[bar];
      const arpPattern = [0, 1, 2, 1, 0, 2, 1, 2];
      if (inten > 0.75 || s16 % 2 === 0) {
        const note = chord[arpPattern[(s16 >> (inten > 0.75 ? 0 : 1)) % arpPattern.length]] * 2;
        this.tone(bus, t, "square", note, note, stepDur * 0.85, 0.035 + inten * 0.02, 2200 + inten * 2000);
        if (this.delay && s16 % 2 === 0) {
          // Send a touch of arp to delay by creating quiet echo note on delay input bus
        }
      }
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx && ctx.state !== "closed") void ctx.close();
  }
}
