import React, { useState } from "react";
import type { GameController, ShopActionResult } from "../game/Game";
import type { HudSnapshot } from "../game/types";

const noFocus = (e: React.PointerEvent) => {
  if (e.pointerType === "mouse") e.preventDefault();
};

export function LoadingScreen({ snap }: { snap: HudSnapshot }) {
  if (snap.loaded) return null;
  return (
    <div className="screen-overlay" style={{ zIndex: 40 }} data-testid="loading-screen">
      <div className="loading-box">
        <div className="title-kicker">SUNSET COUNTY • 3D OPEN WORLD</div>
        <div className="title-logo" style={{ fontSize: "clamp(42px, 8vw, 74px)" }}>SUNSET COUNTY</div>
        <div className="title-tag-bn bn" lang="bn">ছোট শহর। বড় অভিশাপ।</div>
        <div className="loading-bar"><div style={{ width: `${Math.round(snap.loadProgress * 100)}%` }} /></div>
        <div style={{ marginTop: 10, fontSize: 13, color: "#cbd5e1" }}>{snap.loadLabel} ({Math.round(snap.loadProgress * 100)}%)</div>
      </div>
    </div>
  );
}

export function TitleScreen({ snap, controller }: { snap: HudSnapshot; controller: GameController | null }) {
  if (snap.state !== "title" || !snap.loaded) return null;
  return (
    <div className="screen-overlay" data-testid="title-screen" style={{ background: "linear-gradient(90deg, rgba(6,8,18,0.72) 0%, rgba(6,8,18,0.25) 55%, rgba(6,8,18,0.55) 100%)" }}>
      <div className="title-layout">
        <div className="title-hero">
          <div className="title-kicker">LEONIDA SHORT-MAP EDITION • JUJUTSU OPEN WORLD</div>
          <h1 className="title-logo">SUNSET<br />COUNTY</h1>
          <div className="title-tag-bn bn" lang="bn">ছোট শহর। বড় অভিশাপ। পুরো শহর তোমার।</div>
          <p className="title-desc">
            A dense coastal city with an Isekai cursed town across the river. Steal cars, walk into detailed interiors, take 8 Bangla-voiced story jobs — or expand Malevolent Shrine and slice skyscrapers clean in half.
          </p>
          <div className="title-badges">
            <span className="badge-chip cursed">7 Cursed Techniques + 2 Domains</span>
            <span className="badge-chip">All NPCs speak Bangla</span>
            <span className="badge-chip">Sever & collapse buildings</span>
            <span className="badge-chip">8 Bangla Story Jobs</span>
            <span className="badge-chip bn" lang="bn">বাংলা ডাবিং</span>
          </div>
        </div>

        <div className="title-panel">
          {snap.hasExistingSave ? (
            <button type="button" className="menu-btn primary" onClick={() => controller?.continueGame()} data-testid="btn-continue">
              <span>CONTINUE GAME</span><small>Story {Math.min(8, snap.save.storyIndex + 1)}/8</small>
            </button>
          ) : (
            <button type="button" className="menu-btn primary" onClick={() => controller?.startNewGame()} data-testid="btn-start">
              <span>START STORY</span><small>Space</small>
            </button>
          )}
          {snap.hasExistingSave && (
            <button type="button" className="menu-btn" onClick={() => controller?.startNewGame()} data-testid="btn-newgame">
              <span>NEW GAME</span><small>Fresh save</small>
            </button>
          )}
          <button type="button" className="menu-btn cursed" onClick={() => controller?.startFreeRoam()} data-testid="btn-freeroam">
            <span>FREE ROAM SANDBOX</span><small>$25k + all guns</small>
          </button>
          <button type="button" className="menu-btn" onClick={() => controller?.openOverlay("howto")}>
            <span>HOW TO PLAY</span><small>Powers &amp; Controls</small>
          </button>
          <button type="button" className="menu-btn" onClick={() => controller?.openOverlay("settings")}>
            <span>SETTINGS</span><small>Graphics &amp; Touch</small>
          </button>
          <div className="menu-hint">
            Press <kbd>SPACE</kbd> to jump right in • Tap <b>TOUCH</b> in-game for mobile UI<br />
            Saves &amp; settings stored in this browser only.
          </div>
        </div>
      </div>
    </div>
  );
}

export function PauseModal({ snap, controller }: { snap: HudSnapshot; controller: GameController | null }) {
  if (snap.state !== "paused" || snap.overlay !== "") return null;
  return (
    <div className="screen-overlay" data-testid="pause-modal">
      <div className="modal-box narrow" style={{ textAlign: "left" }}>
        <div className="modal-head">
          <h2 className="modal-title">Paused</h2>
          <div style={{ fontFamily: "MonoFont", color: "#7ef29a" }}>${snap.cash.toLocaleString()}</div>
        </div>
        <p className="modal-sub-bn bn" lang="bn">গেম বিরতি — বিরতি নিয়ে আবার শুরু করো</p>
        <button type="button" className="menu-btn primary" onClick={() => controller?.resume()} data-testid="btn-resume"><span>RESUME</span><small>Esc</small></button>
        {snap.canRetryMission && (
          <button type="button" className="menu-btn" onClick={() => controller?.retryMission()}><span>RETRY MISSION</span><small>Restart job</small></button>
        )}
        {snap.save.storyIndex < 8 && (
          <button type="button" className="menu-btn" onClick={() => { if (controller) { controller.resume(); controller.startStoryJobByIndex(snap.save.storyIndex); } }}><span>START STORY JOB {snap.save.storyIndex + 1}</span><small>{snap.storyIndex < 8 ? "Story" : ""}</small></button>
        )}
        <button type="button" className="menu-btn" onClick={() => controller?.toggleMap()}><span>MAP &amp; WAYPOINT</span><small>M</small></button>
        <button type="button" className="menu-btn" onClick={() => controller?.openOverlay("settings")}><span>SETTINGS</span><small>Graphics / Touch / FPS</small></button>
        <button type="button" className="menu-btn" onClick={() => controller?.openOverlay("howto")}><span>HOW TO PLAY</span><small>Controls &amp; JJK guide</small></button>
        <button type="button" className="menu-btn" onClick={() => controller?.shopAction("save")}><span>SAVE PROGRESS</span><small>Browser save</small></button>
        {snap.missionRunning && (
          <button type="button" className="menu-btn" onClick={() => { controller?.abandonMission(); }}><span>ABANDON MISSION</span><small>Free roam</small></button>
        )}
        <button type="button" className="menu-btn" onClick={() => controller?.backToTitle()}><span>QUIT TO TITLE</span><small>Autosaves</small></button>
      </div>
    </div>
  );
}

export function SettingsModal({ snap, controller }: { snap: HudSnapshot; controller: GameController | null }) {
  if (snap.overlay !== "settings") return null;
  const s = snap.save.settings;
  return (
    <div className="screen-overlay" style={{ zIndex: 35 }} data-testid="settings-modal">
      <div className="modal-box" style={{ maxWidth: 600 }}>
        <div className="modal-head">
          <h2 className="modal-title">Settings</h2>
          <button type="button" className="btn ghost" onPointerDown={noFocus} onClick={() => controller?.closeOverlay()}>✕ Close</button>
        </div>
        <div className="settings-row">
          <span>Graphics Quality</span>
          <select value={s.quality} onChange={(e) => controller?.updateSettings({ quality: e.target.value as typeof s.quality })}>
            <option value="auto">Auto (Adaptive FPS governor)</option>
            <option value="high">High (Shadows + Bloom + Full draw distance)</option>
            <option value="medium">Medium (Balanced)</option>
            <option value="low">Low (Fastest)</option>
          </select>
        </div>
        <div className="settings-row">
          <span>Target Frame Rate (adaptive resolution)</span>
          <select value={s.fpsTarget} onChange={(e) => controller?.updateSettings({ fpsTarget: Number(e.target.value) })}>
            <option value={120}>120 FPS (ProMotion / 120Hz gaming)</option>
            <option value={90}>90 FPS</option>
            <option value={60}>60 FPS</option>
          </select>
        </div>
        <div className="settings-row">
          <span>Camera Sensitivity ({s.sensitivity.toFixed(2)})</span>
          <input type="range" min={0.3} max={2.5} step={0.05} value={s.sensitivity} onChange={(e) => controller?.updateSettings({ sensitivity: Number(e.target.value) })} />
        </div>
        <div className="settings-row">
          <span>Invert Vertical Look</span>
          <button type="button" className={`btn toggle-btn ${s.invertY ? "green" : "ghost"}`} onClick={() => controller?.updateSettings({ invertY: !s.invertY })}>{s.invertY ? "ON" : "OFF"}</button>
        </div>
        <div className="settings-row">
          <span>Show Mobile Touch UI (works with touch &amp; mouse)</span>
          <button type="button" className={`btn toggle-btn ${s.touchControls ? "green" : "ghost"}`} onClick={() => controller?.toggleTouchMode()}>{s.touchControls ? "ON" : "OFF"}</button>
        </div>
        <div className="settings-row">
          <span>English Subtitles (Bangla text &amp; voice always on)</span>
          <button type="button" className={`btn toggle-btn ${s.enSubtitles ? "green" : "ghost"}`} onClick={() => controller?.updateSettings({ enSubtitles: !s.enSubtitles })}>{s.enSubtitles ? "ON" : "OFF"}</button>
        </div>
        <div className="settings-row">
          <span>Time of Day (Sunset → Neon Night → Day)</span>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" className="btn ghost" onClick={() => controller?.shopAction("setSunset")}>Sunset</button>
            <button type="button" className="btn ghost" onClick={() => controller?.shopAction("setNight")}>Night</button>
            <button type="button" className="btn ghost" onClick={() => controller?.shopAction("setDay")}>Day</button>
          </div>
        </div>
        <div style={{ marginTop: 12, fontSize: 12, color: "#9aa7bd", lineHeight: 1.5 }}>
          Renderer: {snap.gpuRenderer}<br />
          Live: {snap.fps} FPS ({snap.frameMs} ms) • {snap.drawCalls} draw calls • {Math.round(snap.triangles / 1000)}k triangles • Tier: {snap.qualityTier}
          <br />Note: actual FPS depends on your device GPU &amp; screen refresh rate. Physics runs at fixed 60 Hz with interpolated rendering for high-refresh displays.
        </div>
      </div>
    </div>
  );
}

export function HowToPlayModal({ snap, controller }: { snap: HudSnapshot; controller: GameController | null }) {
  if (snap.overlay !== "howto") return null;
  return (
    <div className="screen-overlay" style={{ zIndex: 35 }} data-testid="howto-modal">
      <div className="modal-box wide">
        <div className="modal-head">
          <h2 className="modal-title">How to Play</h2>
          <button type="button" className="btn ghost" onPointerDown={noFocus} onClick={() => controller?.closeOverlay()}>✕ Close</button>
        </div>
        <div className="help-grid">
          <div className="help-card">
            <h4>On Foot &amp; Camera</h4>
            <div><kbd>W</kbd><kbd>A</kbd><kbd>S</kbd><kbd>D</kbd> Move • <kbd>Shift</kbd> Sprint</div>
            <div><kbd>Space</kbd> Jump / double-jump • <kbd>Ctrl</kbd> or <kbd>Z</kbd> Crouch</div>
            <div><kbd>V</kbd> Brutal melee combo (punch / kick)</div>
            <div>Mouse drag or click-to-lock cursor to look • <kbd>C</kbd> camera distance</div>
            <div><kbd>E</kbd> Enter/exit cars &amp; boats, open shops, talk in Bangla</div>
            <div><kbd>G</kbd> Talk to nearby NPC in Bangla</div>
          </div>
          <div className="help-card">
            <h4>Cursed Techniques &amp; Guns</h4>
            <div><kbd>1</kbd> Pistol • <kbd>2</kbd> SMG • <kbd>3</kbd> Shotgun</div>
            <div><kbd>4</kbd> <b>Dismantle</b>: slashes that <b>slice buildings &amp; trees in half</b></div>
            <div><kbd>5</kbd> <b>Cursed Red</b> repulsion blast • <kbd>6</kbd> <b>Cursed Blue</b> attraction singularity</div>
            <div><kbd>7</kbd> <b>Hollow Purple</b> obliteration sphere (erases buildings!)</div>
            <div><kbd>8</kbd> <b>Black Flash</b> crimson-lightning lunge (0 CE, chains combos, restores CE!)</div>
            <div><kbd>9</kbd> <b>Domain: Malevolent Shrine</b> • <kbd>0</kbd> <b>Domain: Unlimited Void</b> (need 100 CE)</div>
            <div><kbd>F</kbd> or Left Click to fire/cast • Scroll to cycle techniques</div>
          </div>
          <div className="help-card">
            <h4>Special Moves</h4>
            <div><kbd>B</kbd> <b>Boogie Woogie</b> clap — swap places with marked target or blink forward</div>
            <div><kbd>R</kbd> <b>Reverse Cursed Technique</b> — spend 25 CE to heal 40 HP + armor</div>
            <div><kbd>Q</kbd> <b>Cursed Dash</b> — fast dodge with invulnerability frames</div>
            <div>Exorcise purple cursed spirits in <b>Cursed Quarter</b> for CE + bounty</div>
          </div>
          <div className="help-card">
            <h4>Driving, Police &amp; Shops</h4>
            <div><kbd>W</kbd>/<kbd>S</kbd> Gas / reverse • <kbd>A</kbd>/<kbd>D</kbd> Steer • <kbd>Space</kbd> Handbrake</div>
            <div><kbd>Shift</kbd> Nitro • <kbd>H</kbd> Horn • <kbd>E</kbd> Exit car</div>
            <div>Wanted 1–5★: police cars, foot officers, roadblocks (4★), helicopters (3★). Helicopters are shootable!</div>
            <div>Escape by breaking line of sight (alleys, interiors, roofs) or <b>Pay 'n' Spray Customs</b> respray</div>
            <div>Customs also repairs cars &amp; <b>Rebuilds the whole city</b> after domain rampages!</div>
          </div>
          <div className="help-card">
            <h4>Activities &amp; Bangla Voice</h4>
            <div>8 Bangla-voiced story jobs (start at yellow markers or <kbd>J</kbd> / HUD button)</div>
            <div><kbd>T</kbd> in any car toggles <b>Taxi mode</b> (fares + tips + Bangla passengers)</div>
            <div>3 side races at checkered flags • <b>20 hidden green stashes</b></div>
            <div>Jujutsu Guild Hall in Cursed Quarter has exorcism contracts &amp; CE blessings</div>
            <div><kbd>Y</kbd> Cycle Sunset / Night / Day • <kbd>M</kbd> Map (click to set GPS waypoint)</div>
          </div>
          <div className="help-card">
            <h4>Mobile Landscape Controls</h4>
            <div>Tap <b>TOUCH</b> at top-right (works on phones AND with mouse on desktop!).</div>
            <div><b>Left joystick</b>: move / steer. <b>Swipe anywhere on screen</b>: rotate camera &amp; aim.</div>
            <div><b>FIRE</b> hold to shoot/cast • <b>E</b> use/enter car • <b>MLT</b> melee • <b>JUMP</b></div>
            <div><b>SWP</b> Boogie Woogie • <b>HEAL</b> RCT • <b>DSH</b> Dash • <b>TLK</b> talk in Bangla</div>
            <div>In cars: <b>GAS</b>, <b>BRK</b> pedals + joystick steering, <b>DRFT</b>, <b>NITR</b></div>
            <div>Rotate your phone to <b>landscape</b> for the best layout.</div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function MapModal({ snap, controller }: { snap: HudSnapshot; controller: GameController | null }) {
  const canvasRef = React.useRef<HTMLCanvasElement>(null);

  React.useEffect(() => {
    const c = canvasRef.current;
    controller?.setFullMapCanvas(c);
    if (c) controller?.drawFullMapTo(c);
    return () => controller?.setFullMapCanvas(null);
  }, [controller]);

  if (snap.overlay !== "map") return null;

  const goWaypoint = (x: number, z: number) => {
    controller?.setWaypoint(x, z);
    controller?.closeOverlay();
  };

  return (
    <div className="screen-overlay" style={{ zIndex: 35 }} data-testid="map-modal">
      <div className="modal-box wide" style={{ height: "min(640px, calc(100dvh - 20px))", display: "flex", flexDirection: "column" }}>
        <div className="modal-head" style={{ marginBottom: 8 }}>
          <h2 className="modal-title">Sunset County Map</h2>
          <div style={{ display: "flex", gap: 6 }}>
            <button type="button" className="btn ghost" onPointerDown={noFocus} onClick={() => controller?.clearWaypoint()}>Clear Waypoint</button>
            <button type="button" className="btn primary" onPointerDown={noFocus} onClick={() => controller?.closeOverlay()}>Close (M)</button>
          </div>
        </div>
        <div className="map-modal-body" style={{ flex: 1, minHeight: 0 }}>
          <div className="map-canvas-wrap">
            <canvas
              ref={canvasRef}
              width={1100}
              height={820}
              onClick={(e) => {
                const p = controller?.screenToWorldOn(e.currentTarget, e.clientX, e.clientY);
                if (p) controller?.setWaypoint(p.x, p.z);
              }}
              onContextMenu={(e) => { e.preventDefault(); controller?.clearWaypoint(); }}
            />
          </div>
          <div className="map-side">
            <div style={{ fontWeight: 700, color: "#ffd166" }}>Click map to set GPS waypoint</div>
            <div className="legend-row"><span className="legend-dot" style={{ background: "#4ade80" }} /> Customs (repair/respray/rebuild)</div>
            <div className="legend-row"><span className="legend-dot" style={{ background: "#fb923c" }} /> Ammu-Surplus (SMG, Shotgun, Armor)</div>
            <div className="legend-row"><span className="legend-dot" style={{ background: "#f472b6" }} /> Food / Tavern (heal)</div>
            <div className="legend-row"><span className="legend-dot" style={{ background: "#60a5fa" }} /> Safehouse Motel (save/rest)</div>
            <div className="legend-row"><span className="legend-dot" style={{ background: "#c084fc" }} /> Jujutsu Guild / Mage (CE upgrades)</div>
            <div style={{ borderTop: "1px solid rgba(255,255,255,0.12)", marginTop: 4, paddingTop: 6, fontWeight: 700 }}>Quick GPS Routes</div>
            <button type="button" className="btn ghost" style={{ fontSize: 11, minHeight: 30 }} onClick={() => goWaypoint(-168, 178)}>→ West Customs</button>
            <button type="button" className="btn ghost" style={{ fontSize: 11, minHeight: 30 }} onClick={() => goWaypoint(74, -42)}>→ Surplus (Neon)</button>
            <button type="button" className="btn ghost" style={{ fontSize: 11, minHeight: 30 }} onClick={() => goWaypoint(-188.6, -90)}>→ Ocean Drive Race Flag</button>
            <button type="button" className="btn ghost" style={{ fontSize: 11, minHeight: 30 }} onClick={() => goWaypoint(0, -150)}>→ Cross-Realm GP Flag</button>
            <button type="button" className="btn ghost" style={{ fontSize: 11, minHeight: 30 }} onClick={() => goWaypoint(20, -292)}>→ Cursed Quarter Guild</button>
            {snap.save.storyIndex < 8 && (
              <button type="button" className="btn primary" style={{ fontSize: 12, minHeight: 34, marginTop: 4 }} onClick={() => { controller?.startStoryJobByIndex(snap.save.storyIndex); }}>▶ Start Story Job {snap.save.storyIndex + 1}</button>
            )}
            <div style={{ fontSize: 10, color: "#9aa7bd", marginTop: 4 }}>Stashes found: {snap.stashesFound}/{snap.stashesTotal} • Story complete: {Math.min(8, snap.save.storyIndex)}/8</div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ShopModal({ snap, controller }: { snap: HudSnapshot; controller: GameController | null }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const overlay = snap.overlay;
  const valid = overlay === "customs" || overlay === "surplus" || overlay === "food" || overlay === "safehouse" || overlay === "mage";
  React.useEffect(() => { setMsg(null); }, [overlay]);
  if (!valid) return null;

  const run = (action: string) => {
    if (!controller) return;
    const res: ShopActionResult = controller.shopAction(action);
    setMsg({ ok: res.ok, text: res.message });
  };

  const meta: Record<string, { title: string; bn: string; items: { action: string; title: string; desc: string; price: string }[] }> = {
    customs: {
      title: "Pay 'n' Spray Customs",
      bn: "গাড়ি মেরামত, রঙ পরিবর্তন ও পুলিশ এড়ানো",
      items: [
        { action: "repair", title: "Full Vehicle Repair", desc: "Restores your current (or nearby) car to showroom condition.", price: "$150" },
        { action: "respray", title: "Respray & Clear Heat", desc: "New paint color + wipes ALL wanted stars instantly. Works on foot too (mechanic bribe).", price: "$200" },
        { action: "rebuildCity", title: "Rebuild Sunset County", desc: "Restores every sliced, collapsed building and every knocked-down tree & lamp.", price: "$1,000" },
      ],
    },
    surplus: {
      title: "Ammu-Surplus Weapons",
      bn: "আগ্নেয়াস্ত্র, বডি আর্মার ও কার্সড এনার্জি",
      items: [
        { action: "smg", title: snap.save.weapons.smg ? "SMG (Owned)" : "Buy SMG — Slot 2", desc: "Rapid-fire automatic weapon. Hold F / FIRE to spray.", price: "$500" },
        { action: "shotgun", title: snap.save.weapons.shotgun ? "Shotgun (Owned)" : "Buy Combat Shotgun — Slot 3", desc: "8-pellet close-range blast. Shreds cars and groups.", price: "$900" },
        { action: "armor", title: "Body Armor Vest", desc: "Full 100 armor absorbs incoming bullets before health.", price: "$150" },
        { action: "medkit", title: "Trauma Medkit", desc: "Restores health to 100.", price: "$100" },
        { action: "ce", title: "Cursed Energy Cartridge", desc: "Instantly fills Cursed Energy to maximum for domains.", price: "$200" },
      ],
    },
    food: {
      title: "Marisol's Kitchen & Tavern",
      bn: "গরম খাবার খেয়ে স্বাস্থ্য ফিরিয়ে নাও",
      items: [
        { action: "meal", title: "Hot Beach Special", desc: "Restores +50 health.", price: "$15" },
        { action: "feast", title: "Full Feast + Tonic", desc: "Full health + 30 armor.", price: "$40" },
      ],
    },
    safehouse: {
      title: "Sunset Palms Motel — Safehouse",
      bn: "বাড়ি — সেভ, বিশ্রাম ও সময় পরিবর্তন",
      items: [
        { action: "save", title: "Save Game", desc: "Saves cash, story progress, weapons & stashes to this browser.", price: "FREE" },
        { action: "rest", title: "Rest & Recover (+6h)", desc: "Full health & CE, clears police heat, advances time 6 hours, autosaves.", price: "FREE" },
        { action: "setSunset", title: "Golden Sunset", desc: "Set time to golden sunset glow.", price: "FREE" },
        { action: "setNight", title: "Neon Midnight", desc: "Set time to neon-lit night.", price: "FREE" },
        { action: "setDay", title: "Bright Day", desc: "Set time to midday.", price: "FREE" },
      ],
    },
    mage: {
      title: "Jujutsu Guild & Cursed Hall",
      bn: "জুজুৎসু গিল্ড — কার্সড এনার্জি আর ডোমেইন",
      items: [
        { action: "blessing", title: "Cursed Energy Blessing", desc: "+20 Max Cursed Energy permanently (up to 240) and full refill.", price: "$500" },
        { action: "domainCharge", title: "Domain Cooldown Reset", desc: "Clears Malevolent Shrine & Unlimited Void cooldowns and fills 100 CE NOW.", price: "$800" },
        { action: "ceTraining", title: "Cursed Flow Training", desc: "+3 CE regeneration per second permanently (faster domains).", price: "$600" },
        { action: "rebuildCity", title: "Reconstruction Ritual", desc: "Rebuild all destroyed buildings and restore all trees.", price: "$1,000" },
      ],
    },
  };
  const m = meta[overlay];

  return (
    <div className="screen-overlay" style={{ zIndex: 35 }} data-testid={`shop-${overlay}`}>
      <div className="modal-box" style={{ maxWidth: 760 }}>
        <div className="modal-head">
          <h2 className="modal-title">{m.title}</h2>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <span style={{ fontFamily: "MonoFont", color: "#7ef29a", fontSize: 18 }}>${snap.cash.toLocaleString()}</span>
            <button type="button" className="btn ghost" onPointerDown={noFocus} onClick={() => controller?.closeOverlay()} data-testid="shop-close">✕ Leave</button>
          </div>
        </div>
        <p className="modal-sub-bn bn" lang="bn">{m.bn}</p>
        {msg && (
          <div style={{ marginBottom: 10, padding: "7px 11px", borderRadius: 8, background: msg.ok ? "rgba(16,185,129,0.16)" : "rgba(239,68,68,0.16)", color: msg.ok ? "#6ee7b7" : "#fca5a5", fontSize: 13, fontWeight: 700 }}>
            {msg.text}
          </div>
        )}
        <div className="shop-grid">
          {m.items.map((it) => (
            <div key={it.action} className="shop-item">
              <div>
                <h4>{it.title}</h4>
                <p>{it.desc}</p>
              </div>
              <button type="button" className="btn green" onPointerDown={noFocus} onClick={() => run(it.action)}>{it.price} — Buy / Use</button>
            </div>
          ))}
        </div>
        {overlay === "mage" && (
          <div style={{ marginTop: 12, padding: 10, borderRadius: 10, background: "rgba(124, 58, 237, 0.16)", border: "1px solid rgba(168, 85, 247, 0.4)", display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, flexWrap: "wrap" }}>
            <div>
              <div style={{ fontFamily: "DisplayFont", fontSize: 16, color: "#e9d5ff" }}>Cursed Exorcism Contract</div>
              <div style={{ fontSize: 12, color: "#cbd5e1" }}>Spawn &amp; exorcise 5 Cursed Spirits for $1,200 + full Cursed Energy.</div>
            </div>
            <button type="button" className="btn purple" onClick={() => { controller?.startExorcism(); controller?.closeOverlay(); }}>⛩ Accept Contract</button>
          </div>
        )}
      </div>
    </div>
  );
}

export function GameOverModal({ snap, controller }: { snap: HudSnapshot; controller: GameController | null }) {
  if (snap.state !== "gameover") return null;
  const busted = snap.gameOverKind === "busted";
  const fee = Math.min(snap.cash, busted ? 300 : 500);
  return (
    <div className="screen-overlay" style={{ background: busted ? "radial-gradient(circle, rgba(12,30,70,0.35), rgba(4,10,26,0.82))" : "radial-gradient(circle, rgba(90,8,18,0.35), rgba(14,4,8,0.86))" }} data-testid="gameover-modal">
      <div className="modal-box narrow" style={{ background: "rgba(8,10,20,0.78)" }}>
        <h2 className={`gameover-word ${busted ? "busted" : "wasted"}`}>{busted ? "BUSTED" : "WASTED"}</h2>
        <div className="gameover-bn bn" lang="bn">{snap.gameOverBn || (busted ? "ধরা পড়েছো!" : "মারা গেছো!")}</div>
        <div style={{ marginTop: 10, color: "#cbd5e1", fontSize: 13 }}>
          {busted ? `Bail posted from Sunset PD — $${fee} fine.` : `Emergency surgery at Sunset Clinic — $${fee} bill.`}
        </div>
        <div style={{ marginTop: 18, display: "flex", flexDirection: "column", gap: 8 }}>
          {(snap.canRetryMission || snap.save.storyIndex < 8) && (
            <button type="button" className="menu-btn primary" onClick={() => controller?.retryMission()} data-testid="btn-retry-mission">
              <span>RETRY MISSION</span><small>Restart current job</small>
            </button>
          )}
          <button type="button" className={`menu-btn ${(snap.canRetryMission || snap.save.storyIndex < 8) ? "" : "primary"}`} onClick={() => controller?.respawn()} data-testid="btn-respawn">
            <span>{busted ? "PAY BAIL & CONTINUE" : "RESPAWN AT CLINIC"}</span><small>-$${fee}</small>
          </button>
          <button type="button" className="menu-btn cursed" onClick={() => { controller?.respawn(); }}><span>FREE ROAM NOW</span><small>Clear heat</small></button>
          <button type="button" className="menu-btn" onClick={() => controller?.backToTitle()}><span>BACK TO TITLE</span></button>
        </div>
      </div>
    </div>
  );
}

export function VictoryModal({ snap, controller }: { snap: HudSnapshot; controller: GameController | null }) {
  if (snap.state !== "victory") return null;
  const st = snap.save.stats;
  return (
    <div className="screen-overlay" style={{ background: "linear-gradient(180deg, rgba(10,8,24,0.2), rgba(10,8,24,0.55))" }} data-testid="victory-modal">
      <div className="modal-box" style={{ maxWidth: 640, textAlign: "center", background: "rgba(12, 10, 28, 0.88)", borderColor: "rgba(255, 209, 102, 0.5)" }}>
        <div className="title-kicker" style={{ color: "#ffd166", borderColor: "rgba(255,209,102,0.4)" }}>ALL 8 STORY JOBS COMPLETE</div>
        <h2 className="gameover-word" style={{ color: "#ffd166", fontSize: "clamp(34px, 6vw, 62px)", textShadow: "0 0 34px rgba(255,209,102,0.55)", marginTop: 10 }}>KING OF THE COUNTY</h2>
        <div className="gameover-bn bn" lang="bn" style={{ color: "#ffe4ef" }}>সানসেট কাউন্টি এখন তোমার রাজত্ব!</div>
        <div className="stats-grid">
          <div className="stat-tile"><div className="st-v">${snap.save.totalEarned.toLocaleString()}</div><div className="st-l">Total Earned</div></div>
          <div className="stat-tile"><div className="st-v">{st.jobs}</div><div className="st-l">Jobs Done</div></div>
          <div className="stat-tile"><div className="st-v">{st.stunts}</div><div className="st-l">Stunts</div></div>
          <div className="stat-tile"><div className="st-v">{snap.save.bestRaceTime > 0 ? `${snap.save.bestRaceTime.toFixed(1)}s` : "—"}</div><div className="st-l">Best Race</div></div>
          <div className="stat-tile"><div className="st-v">{Math.round(st.maxSpeedKmh)}</div><div className="st-l">Max KM/H</div></div>
        </div>
        <div style={{ fontSize: 13, color: "#cbd5e1", marginBottom: 8 }}>Fireworks over Sunset Pier! Keep causing chaos, exorcising cursed spirits, racing and expanding domains in free roam.</div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8, justifyContent: "center" }}>
          <button type="button" className="btn primary" onClick={() => controller?.continueFreeRoam()} data-testid="btn-victory-continue">Continue Free Roam</button>
          <button type="button" className="btn purple" onClick={() => controller?.startFreeRoam()}>Free Roam Sandbox (+$25k)</button>
          <button type="button" className="btn ghost" onClick={() => controller?.startNewGame()}>New Game</button>
          <button type="button" className="btn ghost" onClick={() => controller?.backToTitle()}>Title Screen</button>
        </div>
      </div>
    </div>
  );
}

export function PortraitBanner({ snap, onDismiss }: { snap: HudSnapshot; onDismiss: () => void }) {
  if (!snap.isPortrait || snap.state !== "playing") return null;
  return (
    <div className="portrait-banner">
      <div style={{ fontSize: 22 }}>↻</div>
      <div style={{ flex: 1 }}>
        <b>Landscape recommended</b>
        <div className="bn" lang="bn" style={{ fontSize: 11, color: "#a5f3fc" }}>ফোনটি আড়াআড়ি ঘুরিয়ে দেখো — আরও ভালো লাগবে!</div>
      </div>
      <button type="button" className="btn ghost" style={{ minHeight: 30, padding: "4px 10px" }} onClick={onDismiss}>OK</button>
    </div>
  );
}
