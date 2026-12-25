import React from "react";
import type { GameController } from "../game/Game";
import type { HudSnapshot } from "../game/types";
import type { TechniqueId } from "../game/config";

const SHORT_TECH: Record<TechniqueId, string> = {
  pistol: "Pistol",
  smg: "SMG",
  shotgun: "Shotgun",
  dismantle: "Dismantle",
  red: "Red",
  blue: "Blue",
  purple: "Purple",
  blackflash: "BlkFlash",
  domainShrine: "Shrine",
  domainVoid: "Void",
};

function fmtTime(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  const tenths = Math.floor((s - Math.floor(s)) * 10);
  return `${m}:${String(r).padStart(2, "0")}.${tenths}`;
}

interface HudProps {
  snap: HudSnapshot;
  controller: GameController | null;
}

export function Hud({ snap, controller }: HudProps) {
  if (snap.state !== "playing") return null;

  const radarRef = React.useCallback((el: HTMLCanvasElement | null) => {
    controller?.setRadarCanvas(el);
  }, [controller]);

  const noFocus = (e: React.PointerEvent) => {
    if (e.pointerType === "mouse") e.preventDefault();
  };

  const hpPct = Math.max(0, Math.min(100, (snap.health / snap.maxHealth) * 100));
  const hasDomain = snap.domainKind !== null;
  const showLetterbox = snap.cutIn !== null && (snap.cutIn.kind === "domain" || snap.cutIn.kind === "story" || snap.cutIn.kind === "power");

  return (
    <div className="hud-layer" data-testid="hud">
      {/* Damage & domain vignettes */}
      {snap.damageFlash > 0.02 && <div className="vignette damage" style={{ opacity: snap.damageFlash }} />}
      {hasDomain && <div className={`vignette domain-${snap.domainKind}`} style={{ opacity: 0.75 + Math.sin(Date.now() / 180) * 0.15 }} />}

      {/* Top bar */}
      <div className="top-bar">
        <div className="top-left">
          <div className="glass-pill cash-pill">
            ${snap.cash.toLocaleString()}
            <small>{snap.clockText}</small>
          </div>
          <div className="glass-pill district-pill">
            <div className="d-name">{snap.insideBuildingName ? snap.insideBuildingName : snap.district}</div>
            <div className="d-street">
              {snap.insideBuildingName ? <span className="inside-tag">INSIDE • INTERIOR</span> : snap.street}
            </div>
          </div>
        </div>

        <div className="top-center">
          <div className="glass-pill bars-cluster">
            <div className="bar-row">
              <span className="bar-lbl">HP</span>
              <div className="bar-track"><div className={`bar-fill hp ${hpPct < 30 ? "low" : ""}`} style={{ width: `${hpPct}%` }} /></div>
            </div>
            <div className="bar-row">
              <span className="bar-lbl">AR</span>
              <div className="bar-track"><div className="bar-fill armor" style={{ width: `${snap.armor}%` }} /></div>
            </div>
            <div className="bar-row">
              <span className="bar-lbl">CE</span>
              <div className="bar-track"><div className="bar-fill ce" style={{ width: `${Math.min(100, (snap.ce / snap.maxCe) * 100)}%` }} /></div>
            </div>
            {snap.inCar && (
              <div className="bar-row">
                <span className="bar-lbl">N2</span>
                <div className="bar-track"><div className="bar-fill nitro" style={{ width: `${snap.nitro}%` }} /></div>
              </div>
            )}
          </div>
        </div>

        <div className="top-right">
          <div className={`glass-pill stars-box ${snap.evading ? "evading" : ""}`} title="Wanted level">
            <div className="wanted-stars">
              {[1, 2, 3, 4, 5].map((n) => <span key={n} className={n <= snap.wantedStars ? "on" : ""}>★</span>)}
            </div>
            {snap.wantedStars > 0 && (
              <div className="evade-track"><div className="evade-fill" style={{ width: `${(snap.evading ? snap.evadeProgress : 0) * 100}%` }} /></div>
            )}
          </div>
          <button type="button" className="icon-btn" onPointerDown={noFocus} onClick={() => controller?.toggleMap()} title="Map (M)" aria-label="Open map (M)">MAP</button>
          <button type="button" className="icon-btn" onPointerDown={noFocus} onClick={() => controller?.cycleCamera()} title="Camera view (C)" aria-label="Change camera view (C)">CAM</button>
          <button
            type="button"
            className={`icon-btn ${snap.touchMode ? "active" : ""}`}
            onPointerDown={noFocus}
            onClick={() => controller?.toggleTouchMode()}
            title="Toggle mobile touch controls"
            aria-label={snap.touchMode ? "Disable touch controls" : "Enable touch controls"}
            data-testid="touch-toggle"
          >
            <span className="wide-label">{snap.touchMode ? "TOUCH ON" : "TOUCH"}</span><span className="narrow-label">TCH</span>
          </button>
          <button type="button" className={`icon-btn ${snap.muted ? "active" : ""}`} onPointerDown={noFocus} onClick={() => controller?.toggleMute()} title="Mute (Bangla voice + music)" aria-label={snap.muted ? "Turn sound on" : "Turn sound off"}>
            {snap.muted ? "MUTE" : "SND"}
          </button>
          <button type="button" className="icon-btn" onPointerDown={noFocus} onClick={() => controller?.pause()} title="Pause (Esc)" aria-label="Pause game (Esc)" data-testid="pause-btn">❚❚</button>
        </div>
      </div>

      {/* Objective card */}
      <div className="glass-pill objective-card">
        <div className="obj-kicker">
          <span>{snap.missionRunning ? `STORY ${snap.storyIndex}/${snap.storyTotal}` : snap.taxiActive ? "TAXI SERVICE" : snap.raceActive ? "STREET RACE" : "OBJECTIVE"}</span>
          {snap.waypointsSet && <span>{snap.objectiveDist}m</span>}
        </div>
        <div className="obj-title">{snap.objectiveTitle}</div>
        {snap.objectiveBn && <div className="obj-bn bn" lang="bn">{snap.objectiveBn}</div>}
        {snap.objectiveText && <div className="obj-sub">{snap.objectiveText}</div>}
        {snap.timer > 0.3 && (
          <span className="timer-pill">⏱ {snap.raceActive || snap.timer >= 30 ? fmtTime(snap.timer) : `${Math.ceil(snap.timer)}s`}</span>
        )}
        {snap.raceActive && (
          <span className="race-pill">POS {snap.racePos}/{snap.raceTotal} • CP {Math.min(snap.raceCheckpoint + 1, snap.raceCheckpoints)}/{snap.raceCheckpoints}</span>
        )}
        {snap.vipActive && (
          <div className="vip-bar-wrap">
            <div style={{ fontSize: 10, color: "#fda4af" }}>VIP SAFETY {Math.ceil(snap.vipHealth)}%</div>
            <div className="vip-bar"><div style={{ width: `${snap.vipHealth}%` }} /></div>
          </div>
        )}
        {!snap.missionRunning && !snap.raceActive && snap.save.storyIndex < 8 && (
          <button type="button" className="story-chip-btn" onPointerDown={noFocus} onClick={() => controller?.startStoryJobByIndex(snap.save.storyIndex)}>
            ▶ Start Story Job {snap.save.storyIndex + 1}/8
          </button>
        )}
      </div>

      {/* Tutorial hint */}
      {snap.tutorialHint && <div className="tutorial-hint">{snap.tutorialHint}</div>}

      {/* Domain status */}
      {hasDomain && (
        <div className="domain-hud">
          {snap.domainKind === "shrine" ? "領域 • MALEVOLENT SHRINE" : "領域 • UNLIMITED VOID"} — {snap.domainTimer.toFixed(1)}s
          {snap.domainKind === "shrine" ? ` • ${snap.domainCuts} CUTS` : " • STUNNING ALL"}
        </div>
      )}

      {/* Busted proximity warning */}
      {snap.bustedProgress > 0.12 && (
        <div className="busted-warn">
          BUSTED WARNING — MOVE!
          <div className="bw-track"><div className="bw-fill" style={{ width: `${snap.bustedProgress * 100}%` }} /></div>
        </div>
      )}

      {/* Radar */}
      <div className="radar-wrap">
        <canvas ref={radarRef} width={240} height={240} />
        <div className="radar-district-label">{snap.district.toUpperCase()}</div>
      </div>

      {/* Perf info */}
      <div className="perf-pill">{snap.fps} FPS • {snap.qualityTier} • {snap.drawCalls} dc</div>

      {/* Technique bar */}
      <div className="technique-bar" role="toolbar" aria-label="Techniques and weapons">
        {snap.techniques.map((t) => {
          const selected = t.id === snap.technique;
          const onCd = t.cd > 0.02;
          const canAfford = t.kind === "gun" || snap.ce >= t.ce;
          return (
            <button
              key={t.id}
              type="button"
              className={`tech-card ${t.kind === "gun" ? "gun" : ""} ${selected ? "selected" : ""} ${!t.owned ? "unowned" : ""} ${!canAfford ? "cant-afford" : ""}`}
              style={{ "--tc": t.color } as React.CSSProperties}
              onPointerDown={noFocus}
              onClick={() => controller?.selectTechnique(t.id)}
              title={`${t.name} (${t.key}) — ${t.owned ? (t.kind === "gun" ? "Gun" : `${t.ce} CE`) : "Buy at Surplus"}`}
              aria-label={`${t.name}, key ${t.key}${t.owned ? "" : ", locked"}`}
            >
              <span className="t-key">{t.key}</span>
              <span className="t-name" style={{ color: selected ? t.color : undefined }}>{SHORT_TECH[t.id]}</span>
              <span className="t-cost">{t.kind === "gun" ? (t.owned ? "GUN" : "LOCK") : `${t.ce}CE`}</span>
              {onCd && <div className="tech-cd-overlay" style={{ height: `${Math.min(100, (t.cd / Math.max(0.01, t.cdMax)) * 100)}%` }} />}
              {onCd && t.cd > 0.5 && <div className="tech-cd-text">{t.cd.toFixed(0)}</div>}
            </button>
          );
        })}
      </div>

      {/* Speedometer */}
      {(snap.inCar || snap.inBoat) && (
        <div className="glass-pill speedo">
          <div className="s-kmh">{snap.speedKmh}</div>
          <div className="s-unit">KM/H {snap.inBoat ? "• BOAT" : `• GEAR ${snap.gear}`}</div>
          {snap.inCar && <div className="s-gear">CAR {snap.carHealth}%</div>}
        </div>
      )}

      {/* Crosshair & lock indicator */}
      {!snap.inBoat && (
        <div className="crosshair"><div className="crosshair-dot" /></div>
      )}
      {snap.lockTargetScreen && (
        <div className="lock-box" style={{ left: `${snap.lockTargetScreen.x * 100}%`, top: `${snap.lockTargetScreen.y * 100}%` }} />
      )}

      {/* Off-screen target arrow */}
      {snap.targetScreen && !snap.targetScreen.onScreen && (() => {
        const w = window.innerWidth, h = window.innerHeight;
        const R = Math.min(w, h) * 0.36;
        const x = Math.max(40, Math.min(w - 40, w / 2 + Math.sin(snap.targetScreen.angle) * R));
        const y = Math.max(80, Math.min(h - 185, h / 2 - Math.cos(snap.targetScreen.angle) * R));
        return (
          <div className="target-arrow" style={{ left: x - 21, top: y - 21 }}>
            <div className="arrow-tri" style={{ transform: `rotate(${snap.targetScreen.angle}rad)`, transformOrigin: "6px 16px" }} />
            <div className="arrow-dist">{snap.targetScreen.dist}m</div>
          </div>
        );
      })()}

      {/* Contextual prompt (clickable on touch & mouse) */}
      {snap.prompt && (
        <button
          type="button"
          className={`prompt-btn ${snap.subtitle ? "above-sub" : ""}`}
          onPointerDown={noFocus}
          onClick={() => controller?.triggerInteract()}
        >
          {snap.prompt}
        </button>
      )}

      {/* Subtitles: Bangla + optional English */}
      {snap.subtitle && (
        <div className="subtitle-box" data-testid="subtitle-box">
          <div className={`sub-speaker ${snap.subtitle.speaker === "Police Radio" ? "radio-tag" : ""}`}>
            {snap.subtitle.speaker === "Police Radio" ? "📻 POLICE RADIO" : snap.subtitle.speaker}
          </div>
          <div className="sub-bn bn" lang="bn">{snap.subtitle.bn}</div>
          {snap.save.settings.enSubtitles && snap.subtitle.en && <div className="sub-en">{snap.subtitle.en}</div>}
        </div>
      )}

      {/* Toasts */}
      <div className="toast-stack">
        {snap.toasts.slice(-3).map((t) => (
          <div key={t.id} className="toast-item" style={{ color: t.color }}>{t.text}</div>
        ))}
      </div>

      {/* District banner */}
      {snap.banner && !snap.missionBanner && (
        <div className="district-banner">
          <div className="b-title">{snap.banner.title}</div>
          <div className="b-bn bn" lang="bn">{snap.banner.bn}</div>
          <div className="b-sub">{snap.banner.sub}</div>
        </div>
      )}

      {/* Mission passed / failed banner */}
      {snap.missionBanner && (
        <div className={`mission-banner ${snap.missionBanner.kind}`} data-testid="mission-banner">
          <div className="mb-title">{snap.missionBanner.kind === "passed" ? "MISSION PASSED" : "MISSION FAILED"}</div>
          <div className="mb-bn bn" lang="bn">{snap.missionBanner.bn}</div>
          <div style={{ fontSize: 14, color: "#fff", marginTop: 3, fontWeight: 700 }}>{snap.missionBanner.title}</div>
          <div className="mb-detail">{snap.missionBanner.detail}</div>
          {snap.missionBanner.kind === "failed" && (
            <div className="mb-actions">
              <button type="button" className="btn primary" onPointerDown={noFocus} onClick={() => controller?.retryMission()}>Retry Mission</button>
              <button type="button" className="btn ghost" onPointerDown={noFocus} onClick={() => controller?.abandonMission()}>Free Roam</button>
            </div>
          )}
          {snap.missionBanner.kind === "passed" && snap.save.storyIndex < snap.storyTotal && (
            <div className="mb-actions">
              <button type="button" className="btn primary" onPointerDown={noFocus} onClick={() => controller?.startStoryJobByIndex(snap.save.storyIndex)}>Start Next Job {snap.save.storyIndex + 1}</button>
            </div>
          )}
        </div>
      )}

      {/* Letterbox & Anime cut-in card */}
      <div className={`letterbox top ${showLetterbox ? "show" : ""}`} />
      <div className={`letterbox bottom ${showLetterbox ? "show" : ""}`} />
      {snap.cutIn && (
        <div
          key={snap.cutIn.id}
          className={`cutin-card ${snap.cutIn.kind}`}
          style={{ "--cut": snap.cutIn.color } as React.CSSProperties}
          data-testid="cutin-card"
        >
          <div className="cutin-kicker">{snap.cutIn.kind === "domain" ? "DOMAIN EXPANSION" : snap.cutIn.kind === "story" ? "SUNSET COUNTY STORY" : snap.cutIn.kind === "blackflash" ? "SPECIAL GRADE IMPACT" : "CURSED TECHNIQUE"}</div>
          <div className="cutin-title">{snap.cutIn.title}</div>
          <div className="cutin-bn bn" lang="bn">{snap.cutIn.bn}</div>
          <div className="cutin-sub">{snap.cutIn.sub}</div>
        </div>
      )}
    </div>
  );
}
