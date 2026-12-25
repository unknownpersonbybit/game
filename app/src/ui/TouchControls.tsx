import React, { useEffect, useRef } from "react";
import type { GameController } from "../game/Game";
import type { HudSnapshot } from "../game/types";

interface TouchControlsProps {
  controller: GameController | null;
  snap: HudSnapshot;
}

interface HoldBtnProps {
  code: string;
  label: string;
  sub?: string;
  className?: string;
  style: React.CSSProperties;
  controller: GameController | null;
}

function HoldButton({ code, label, sub, className = "", style, controller }: HoldBtnProps) {
  const ref = useRef<HTMLButtonElement>(null);
  const pidRef = useRef<number | null>(null);

  const release = (pid: number) => {
    if (pidRef.current !== pid) return;
    pidRef.current = null;
    controller?.setVirtualKey(code, false);
    ref.current?.classList.remove("pressed");
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onLost = (e: Event) => {
      const pe = e as PointerEvent;
      if (typeof pe.pointerId === "number") release(pe.pointerId);
      else {
        pidRef.current = null;
        controller?.setVirtualKey(code, false);
        el.classList.remove("pressed");
      }
    };
    el.addEventListener("lostpointercapture", onLost);
    return () => {
      el.removeEventListener("lostpointercapture", onLost);
      controller?.setVirtualKey(code, false);
    };
  }, [code, controller]);

  return (
    <button
      ref={ref}
      type="button"
      className={`t-btn ${className}`}
      style={style}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        if (pidRef.current !== null) return;
        pidRef.current = e.pointerId;
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* mouse without capture support */ }
        controller?.setVirtualKey(code, true);
        ref.current?.classList.add("pressed");
      }}
      onPointerUp={(e) => {
        e.stopPropagation();
        release(e.pointerId);
      }}
      onPointerCancel={(e) => release(e.pointerId)}
    >
      <span>{label}</span>
      {sub && <small>{sub}</small>}
    </button>
  );
}

interface TapBtnProps {
  label: string;
  sub?: string;
  className?: string;
  style: React.CSSProperties;
  onTap: () => void;
}

function TapButton({ label, sub, className = "", style, onTap }: TapBtnProps) {
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <button
      ref={ref}
      type="button"
      className={`t-btn ${className}`}
      style={style}
      onContextMenu={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
        try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        ref.current?.classList.add("pressed");
        onTap();
      }}
      onPointerUp={(e) => { e.stopPropagation(); ref.current?.classList.remove("pressed"); }}
      onPointerCancel={() => ref.current?.classList.remove("pressed")}
      onLostPointerCapture={() => ref.current?.classList.remove("pressed")}
    >
      <span>{label}</span>
      {sub && <small>{sub}</small>}
    </button>
  );
}

export function TouchControls({ controller, snap }: TouchControlsProps) {
  const baseRef = useRef<HTMLDivElement>(null);
  const knobRef = useRef<HTMLDivElement>(null);
  const stickPid = useRef<number | null>(null);
  const centerRef = useRef({ x: 0, y: 0, r: 46 });

  useEffect(() => {
    return () => {
      controller?.setJoystick(0, 0);
    };
  }, [controller]);

  // Reset stick when switching modes/state
  useEffect(() => {
    if (stickPid.current === null && knobRef.current) {
      knobRef.current.style.transform = "translate(0px, 0px)";
    }
  }, [snap.inCar, snap.inBoat, snap.state]);

  const updateStick = (clientX: number, clientY: number) => {
    const dx = clientX - centerRef.current.x;
    const dy = clientY - centerRef.current.y;
    const maxR = centerRef.current.r;
    const len = Math.hypot(dx, dy);
    const cl = len > maxR ? maxR / len : 1;
    const kx = dx * cl;
    const ky = dy * cl;
    if (knobRef.current) knobRef.current.style.transform = `translate(${kx.toFixed(1)}px, ${ky.toFixed(1)}px)`;
    controller?.setJoystick(kx / maxR, -ky / maxR);
  };

  const releaseStick = () => {
    stickPid.current = null;
    if (knobRef.current) knobRef.current.style.transform = "translate(0px, 0px)";
    controller?.setJoystick(0, 0);
    baseRef.current?.classList.remove("active");
  };

  return (
    <div className="touch-ui" data-testid="touch-ui">
      {/* Virtual joystick — left thumb */}
      <div
        ref={baseRef}
        className="joystick-base touch-stick"
        onContextMenu={(e) => e.preventDefault()}
        onPointerDown={(e) => {
          e.preventDefault();
          e.stopPropagation();
          if (stickPid.current !== null) return;
          stickPid.current = e.pointerId;
          try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* ignore */ }
          const rect = e.currentTarget.getBoundingClientRect();
          centerRef.current = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, r: rect.width * 0.37 };
          baseRef.current?.classList.add("active");
          updateStick(e.clientX, e.clientY);
        }}
        onPointerMove={(e) => {
          if (stickPid.current !== e.pointerId) return;
          e.stopPropagation();
          updateStick(e.clientX, e.clientY);
        }}
        onPointerUp={(e) => {
          e.stopPropagation();
          if (stickPid.current === e.pointerId) releaseStick();
        }}
        onPointerCancel={(e) => {
          if (stickPid.current === e.pointerId) releaseStick();
        }}
        onLostPointerCapture={() => {
          if (stickPid.current !== null) releaseStick();
        }}
      >
        <div ref={knobRef} className="joystick-knob" />
        <span className="joystick-ring-label">{snap.inCar ? "STEER" : "MOVE"}</span>
      </div>

      {/* Action cluster — right thumb */}
      <div className="touch-cluster touch-cluster-wrap">
        {snap.inCar || snap.inBoat ? (
          <>
            <HoldButton controller={controller} code="KeyW" label={snap.inBoat ? "FWD" : "GAS"} className="gas" style={{ right: 0, bottom: 0, width: 78, height: 82 }} />
            <HoldButton controller={controller} code="KeyS" label={snap.inBoat ? "REV" : "BRK"} className="brake" style={{ right: 86, bottom: 0, width: 68, height: 82 }} />
            <TapButton label="E" sub={snap.inBoat ? "BOAT" : "EXIT"} className="interact" style={{ left: 30, bottom: 8, width: 54, height: 54 }} onTap={() => controller?.triggerInteract()} />
            <HoldButton controller={controller} code="Space" label={snap.inBoat ? "BRK" : "DRFT"} style={{ left: 114, bottom: 90, width: 52, height: 52 }} />
            <HoldButton controller={controller} code="ShiftLeft" label="NITR" style={{ left: 54, bottom: 90, width: 52, height: 52 }} />
            <TapButton label="HRN" style={{ left: 0, bottom: 92, width: 46, height: 46 }} onTap={() => controller?.triggerHorn()} />
            <HoldButton controller={controller} code="KeyF" label="FIRE" className="fire" style={{ left: 168, bottom: 92, width: 48, height: 48 }} />
            <TapButton label="HEAL" className="heal" style={{ left: 10, bottom: 146, width: 42, height: 42 }} onTap={() => controller?.triggerHeal()} />
            <TapButton label="SWP" className="swap" style={{ left: 60, bottom: 146, width: 42, height: 42 }} onTap={() => controller?.triggerBoogie()} />
          </>
        ) : (
          <>
            <HoldButton controller={controller} code="KeyF" label="FIRE" sub="hold" className="fire" style={{ right: 0, bottom: 0, width: 78, height: 78 }} />
            <TapButton label="E" sub="USE" className="interact" style={{ left: 96, bottom: 8, width: 52, height: 52 }} onTap={() => controller?.triggerInteract()} />
            <TapButton label="MLT" sub="melee" style={{ left: 34, bottom: 8, width: 50, height: 50 }} onTap={() => controller?.triggerMelee()} />
            <HoldButton controller={controller} code="Space" label="JUMP" style={{ left: 106, bottom: 78, width: 52, height: 52 }} />
            <TapButton label="DSH" className="dash" style={{ left: 56, bottom: 70, width: 46, height: 46 }} onTap={() => controller?.triggerDash()} />
            <TapButton label="HEAL" className="heal" style={{ left: 6, bottom: 68, width: 44, height: 44 }} onTap={() => controller?.triggerHeal()} />
            <TapButton label="SWP" className="swap" style={{ left: 0, bottom: 132, width: 44, height: 44 }} onTap={() => controller?.triggerBoogie()} />
            <TapButton label="TLK" style={{ left: 50, bottom: 134, width: 44, height: 44 }} onTap={() => controller?.triggerTalk()} />
          </>
        )}
      </div>
    </div>
  );
}
