import type { QualitySetting } from "./config";

const PREFIX = "sunsetCounty.";
const SAVE_KEY = "save.v1";
const SETTINGS_KEY = "settings.v1";
const MUTE_KEY = "muted";

export interface SaveData {
  version: 1;
  cash: number;
  totalEarned: number;
  storyIndex: number; // next story job index (0..8; 8 = story complete)
  stashes: number[];
  weapons: { smg: boolean; shotgun: boolean };
  bestRaceTime: number; // 0 = none
  stats: {
    stunts: number;
    jobs: number;
    busts: number;
    wasted: number;
    maxSpeedKmh: number;
    playSeconds: number;
  };
  settings: {
    quality: QualitySetting;
    sensitivity: number;
    invertY: boolean;
    touchControls: boolean;
    enSubtitles: boolean;
    fpsTarget: number;
  };
}

export function defaultSave(): SaveData {
  return {
    version: 1,
    cash: 500,
    totalEarned: 0,
    storyIndex: 0,
    stashes: [],
    weapons: { smg: false, shotgun: false },
    bestRaceTime: 0,
    stats: { stunts: 0, jobs: 0, busts: 0, wasted: 0, maxSpeedKmh: 0, playSeconds: 0 },
    settings: { quality: "auto", sensitivity: 1, invertY: false, touchControls: false, enSubtitles: true, fpsTarget: 120 },
  };
}

export function hasSave(): boolean {
  try {
    return localStorage.getItem(PREFIX + SAVE_KEY) !== null;
  } catch {
    return false;
  }
}

export function loadSave(): SaveData {
  const base = defaultSave();
  try {
    const raw = localStorage.getItem(PREFIX + SAVE_KEY);
    const settingsOverride = readSettingsOverride();
    if (!raw) {
      if (settingsOverride) base.settings = { ...base.settings, ...settingsOverride };
      return base;
    }
    const p = JSON.parse(raw) as Partial<SaveData>;
    if (!p || p.version !== 1) return base;
    return {
      version: 1,
      cash: clampNum(p.cash, 0, 99999999, base.cash),
      totalEarned: clampNum(p.totalEarned, 0, 99999999, 0),
      storyIndex: Math.round(clampNum(p.storyIndex, 0, 8, 0)),
      stashes: Array.isArray(p.stashes) ? Array.from(new Set(p.stashes.filter((n): n is number => typeof n === "number" && n >= 0 && n < 20))).slice(0, 20) : [],
      weapons: { smg: !!p.weapons?.smg, shotgun: !!p.weapons?.shotgun },
      bestRaceTime: clampNum(p.bestRaceTime, 0, 9999, 0),
      stats: {
        stunts: clampNum(p.stats?.stunts, 0, 99999, 0),
        jobs: clampNum(p.stats?.jobs, 0, 99999, 0),
        busts: clampNum(p.stats?.busts, 0, 99999, 0),
        wasted: clampNum(p.stats?.wasted, 0, 99999, 0),
        maxSpeedKmh: clampNum(p.stats?.maxSpeedKmh, 0, 9999, 0),
        playSeconds: clampNum(p.stats?.playSeconds, 0, 1e8, 0),
      },
      settings: {
        quality: p.settings?.quality === "low" || p.settings?.quality === "medium" || p.settings?.quality === "high" ? p.settings.quality : "auto",
        sensitivity: clampNum(p.settings?.sensitivity, 0.3, 3, 1),
        invertY: !!p.settings?.invertY,
        touchControls: !!p.settings?.touchControls,
        enSubtitles: p.settings?.enSubtitles !== false,
        fpsTarget: p.settings?.fpsTarget === 60 || p.settings?.fpsTarget === 90 ? p.settings.fpsTarget : 120,
        ...settingsOverride,
      },
    };
  } catch {
    return base;
  }
}

function clampNum(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : fallback;
}

export function writeSave(data: SaveData): void {
  try {
    localStorage.setItem(PREFIX + SAVE_KEY, JSON.stringify(data));
  } catch {
    // storage unavailable: game still runs in memory
  }
}

export function clearSave(): void {
  try {
    localStorage.removeItem(PREFIX + SAVE_KEY);
  } catch {
    // ignore
  }
}

export function readMuted(): boolean {
  try {
    return localStorage.getItem(PREFIX + MUTE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeMuted(m: boolean): void {
  try {
    localStorage.setItem(PREFIX + MUTE_KEY, m ? "1" : "0");
  } catch {
    // ignore
  }
}

export function writeSettings(settings: SaveData["settings"]): void {
  try {
    localStorage.setItem(PREFIX + SETTINGS_KEY, JSON.stringify(settings));
    // If a progress save exists, keep its settings in sync too (without marking a new game as played)
    const raw = localStorage.getItem(PREFIX + SAVE_KEY);
    if (raw) {
      const p = JSON.parse(raw) as SaveData;
      p.settings = { ...p.settings, ...settings };
      localStorage.setItem(PREFIX + SAVE_KEY, JSON.stringify(p));
    }
  } catch { /* ignore */ }
}

function readSettingsOverride(): Partial<SaveData["settings"]> | null {
  try {
    const raw = localStorage.getItem(PREFIX + SETTINGS_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as Partial<SaveData["settings"]>;
    return p && typeof p === "object" ? p : null;
  } catch { return null; }
}
