import type { SoundEngine } from "./sound";
import type { SubtitleData } from "./types";

export interface BanglaLine {
  id: string;
  file: string;
  dur: number;
  speaker: string;
  bn: string;
  en: string;
}

interface QueueItem {
  line: BanglaLine;
  priority: number;
}

function assetUrl(rel: string): string {
  return new URL(rel, document.baseURI).href;
}

export class DialogueSystem {
  private lines = new Map<string, BanglaLine>();
  private byBn = new Map<string, BanglaLine>();
  private queue: QueueItem[] = [];
  private current: BanglaLine | null = null;
  private currentPriority = 0;
  private currentEndMs = 0;
  private token = 0;
  private source: AudioBufferSourceNode | null = null;
  private sourceGain: GainNode | null = null;
  private normalBus: GainNode | null = null;
  private radioBus: GainNode | null = null;
  private masterVoice: GainNode | null = null;
  private buffers = new Map<string, AudioBuffer>();
  private loading = new Map<string, Promise<AudioBuffer | null>>();
  private lastIdTime = new Map<string, number>();
  private ambientMuteUntil = 0;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private muted = false;
  private loadedManifest = false;
  subtitle: SubtitleData | null = null;

  constructor(private sound: SoundEngine) {}

  async load(): Promise<void> {
    if (this.loadedManifest) return;
    try {
      const res = await fetch(assetUrl("audio/bn/manifest.json"));
      if (res.ok) {
        const arr = (await res.json()) as BanglaLine[];
        for (const l of arr) {
          this.lines.set(l.id, l);
          this.byBn.set(l.bn, l);
        }
        this.loadedManifest = true;
      }
    } catch {
      // Subtitles still work if user-supplied text is passed directly
    }
  }

  setMuted(m: boolean): void {
    this.muted = m;
    this.sound.setDialogueDucked(!m && this.current !== null);
    if (this.masterVoice && this.sound.context()) {
      this.masterVoice.gain.setTargetAtTime(m ? 0 : 0.95, this.sound.context()!.currentTime, 0.03);
    }
  }

  private ensureGraph(): boolean {
    const ctx = this.sound.context();
    if (!ctx) return false;
    if (!this.masterVoice) {
      this.masterVoice = ctx.createGain();
      this.masterVoice.gain.value = this.muted ? 0 : 0.95;
      this.masterVoice.connect(ctx.destination);

      this.normalBus = ctx.createGain();
      this.normalBus.gain.value = 1;
      const voiceHighpass = ctx.createBiquadFilter();
      voiceHighpass.type = "highpass";
      voiceHighpass.frequency.value = 100;
      voiceHighpass.Q.value = 0.7;
      const voicePresence = ctx.createBiquadFilter();
      voicePresence.type = "peaking";
      voicePresence.frequency.value = 2600;
      voicePresence.Q.value = 0.9;
      voicePresence.gain.value = 2;
      const voiceComp = ctx.createDynamicsCompressor();
      voiceComp.threshold.value = -20;
      voiceComp.ratio.value = 3;
      voiceComp.attack.value = 0.006;
      voiceComp.release.value = 0.16;
      this.normalBus.connect(voiceHighpass).connect(voicePresence).connect(voiceComp).connect(this.masterVoice);

      // Keep radio dialogue intelligible while retaining a lightly filtered radio tone.
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = 240;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = 4800;
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -20;
      comp.ratio.value = 4;
      this.radioBus = ctx.createGain();
      this.radioBus.gain.value = 1.1;
      this.radioBus.connect(hp).connect(lp).connect(comp).connect(this.masterVoice);
    }
    return true;
  }

  preloadCommon(): void {
    if (!this.ensureGraph()) return;
    const common = [
      "greet_1", "greet_2", "greet_3", "greet_4", "fear_1", "fear_2", "fear_3", "fear_4",
      "jack_1", "jack_2", "bump_1", "bump_2", "pol_1", "pol_2", "pol_4", "pol_5",
      "jk_dismantle", "jk_red", "jk_blue", "jk_blackflash", "jk_boogie", "jk_rct", "jk_ce_empty",
    ];
    for (const id of common) void this.getBuffer(id);
  }

  private getBuffer(id: string): Promise<AudioBuffer | null> {
    const cached = this.buffers.get(id);
    if (cached) return Promise.resolve(cached);
    const inflight = this.loading.get(id);
    if (inflight) return inflight;
    const line = this.lines.get(id);
    if (!line || !this.ensureGraph()) return Promise.resolve(null);
    const ctx = this.sound.context()!;
    const p = fetch(assetUrl("audio/bn/" + line.file))
      .then((r) => (r.ok ? r.arrayBuffer() : Promise.reject(new Error("audio " + r.status))))
      .then((buf) => ctx.decodeAudioData(buf))
      .then((decoded) => {
        if (this.buffers.size > 40) {
          const firstKey = this.buffers.keys().next().value;
          if (firstKey) this.buffers.delete(firstKey);
        }
        this.buffers.set(id, decoded);
        return decoded;
      })
      .catch(() => null)
      .finally(() => {
        this.loading.delete(id);
      });
    this.loading.set(id, p);
    return p;
  }

  /** Stop current voice immediately (fade 40 ms). */
  stopCurrent(): void {
    this.token++;
    if (this.sourceGain && this.sound.context()) {
      const t = this.sound.context()!.currentTime;
      try {
        this.sourceGain.gain.cancelScheduledValues(t);
        this.sourceGain.gain.setValueAtTime(this.sourceGain.gain.value, t);
        this.sourceGain.gain.linearRampToValueAtTime(0, t + 0.04);
      } catch { /* ignore */ }
      const src = this.source;
      setTimeout(() => { try { src?.stop(); } catch { /* already stopped */ } }, 60);
    }
    this.source = null;
    this.current = null;
    this.currentEndMs = 0;
  }

  speakById(id: string, opts?: { priority?: number; force?: boolean; cooldownMs?: number }): boolean {
    const line = this.lines.get(id);
    if (!line) return false;
    const now = performance.now();
    const priority = opts?.priority ?? this.defaultPriority(line, id);
    const cd = opts?.cooldownMs ?? (priority <= 1 ? 12000 : priority === 2 ? 5500 : 1500);
    const last = this.lastIdTime.get(id) || 0;
    if (!opts?.force && now - last < cd) return false;

    // Ambient lines don't talk over active dialogue or domain sequences
    if (priority <= 1) {
      if (now < this.ambientMuteUntil) return false;
      if (this.current && this.currentPriority >= 2) return false;
    }

    this.lastIdTime.set(id, now);
    if (this.current && this.currentEndMs > now) {
      if (opts?.force || priority > this.currentPriority) {
        this.stopCurrent();
      } else {
        // Queue short burst of higher-priority lines, drop overflow
        if (this.queue.length >= 2) {
          const minQ = this.queue.reduce((a, b) => (b.priority < a.priority ? b : a));
          if (priority > minQ.priority) this.queue.splice(this.queue.indexOf(minQ), 1);
          else return false;
        }
        this.queue.push({ line, priority });
        return true;
      }
    }
    this.playNow(line, priority);
    return true;
  }

  /** Queue multiple lines in sequence (NPC-to-NPC conversations or scripted briefings). */
  sequence(ids: string[], gapMs = 350): void {
    let delay = 0;
    for (const id of ids) {
      const line = this.lines.get(id);
      if (!line) continue;
      const lid = id;
      const h = setTimeout(() => {
        this.speakById(lid, { priority: 3, force: false, cooldownMs: 0 });
      }, delay);
      this.timers.push(h);
      delay += line.dur * 1000 + gapMs;
    }
  }

  speakText(bn: string, en: string, speaker: string, durationSec?: number): void {
    const known = this.byBn.get(bn);
    if (known) {
      this.speakById(known.id, { priority: 3, cooldownMs: 0 });
      return;
    }
    const now = performance.now();
    const dur = (durationSec || Math.max(2.2, bn.length * 0.085)) * 1000;
    if (this.current && this.currentEndMs > now) return;
    this.subtitle = { speaker, bn, en, until: now + dur, voice: false };
    this.currentEndMs = now + dur;
  }

  suppressAmbient(ms: number): void {
    this.ambientMuteUntil = Math.max(this.ambientMuteUntil, performance.now() + ms);
  }

  private defaultPriority(line: BanglaLine, id: string): number {
    if (id.startsWith("jk_domain")) return 5;
    if (line.speaker === "Police Radio") return 4;
    if (id.startsWith("s") && id.includes("_")) return 4; // s1_start etc story
    if (id.startsWith("jk_") || id.startsWith("race")) return 3;
    if (line.speaker === "Arif") return 2;
    return 1;
  }

  private playNow(line: BanglaLine, priority: number): void {
    this.stopCurrent(); // increments token
    const myToken = this.token;
    this.current = line;
    this.sound.setDialogueDucked(!this.muted);
    this.currentPriority = priority;
    const now = performance.now();
    const ms = Math.max(1200, line.dur * 1000);
    this.currentEndMs = now + ms + 220;
    this.subtitle = { speaker: line.speaker, bn: line.bn, en: line.en, until: now + ms + 850, voice: true };
    if (priority >= 3) this.ambientMuteUntil = now + ms + 1500;

    if (!this.ensureGraph()) return;
    const ctx = this.sound.context()!;
    void this.getBuffer(line.id).then((buf) => {
      if (!buf || myToken !== this.token || this.muted || !this.normalBus || !this.radioBus) return;
      if (ctx.state === "suspended") void ctx.resume();
      const src = ctx.createBufferSource();
      src.buffer = buf;
      const g = ctx.createGain();
      g.gain.value = 1;
      src.connect(g);
      const isRadio = line.speaker === "Police Radio";
      g.connect(isRadio ? this.radioBus! : this.normalBus!);
      src.start();
      this.source = src;
      this.sourceGain = g;
      src.onended = () => {
        if (this.source === src) {
          this.source = null;
          this.sourceGain = null;
        }
      };
    });
  }

  update(): void {
    const now = performance.now();
    if (this.subtitle && this.subtitle.until < now) this.subtitle = null;
    if (this.current && this.currentEndMs > 0 && now >= this.currentEndMs) {
      this.current = null;
      this.currentEndMs = 0;
      this.currentPriority = 0;
    }
    if (!this.current && this.queue.length > 0) {
      // Pop highest priority
      let bestIdx = 0;
      for (let i = 1; i < this.queue.length; i++) if (this.queue[i].priority > this.queue[bestIdx].priority) bestIdx = i;
      const next = this.queue.splice(bestIdx, 1)[0];
      this.playNow(next.line, next.priority);
    } else {
      this.sound.setDialogueDucked(!this.muted && this.current !== null);
    }
  }

  clearQueue(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.length = 0;
    this.queue.length = 0;
    this.stopCurrent();
    this.subtitle = null;
    this.sound.setDialogueDucked(false);
  }

  dispose(): void {
    this.clearQueue();
    if (this.sourceGain) {
      try { this.sourceGain.disconnect(); } catch { /* ignore */ }
    }
    if (this.masterVoice) {
      try { this.masterVoice.disconnect(); } catch { /* ignore */ }
    }
    this.buffers.clear();
    this.loading.clear();
  }
}
