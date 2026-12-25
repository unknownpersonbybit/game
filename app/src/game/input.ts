import { INPUT_CONFIG } from "./config";

const KEYMAP: Record<string, [axis: "moveX" | "moveZ", dir: 1 | -1]> = {
  KeyW: ["moveZ", 1],
  ArrowUp: ["moveZ", 1],
  KeyS: ["moveZ", -1],
  ArrowDown: ["moveZ", -1],
  KeyA: ["moveX", -1],
  ArrowLeft: ["moveX", -1],
  KeyD: ["moveX", 1],
  ArrowRight: ["moveX", 1],
};

const PREVENT_CODES = new Set(["Space", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export class Input {
  moveX = 0;
  moveZ = 0;
  yawDelta = 0;
  pitchDelta = 0;
  readonly actions = new Set<string>();
  sensitivity = 1;
  invertY = false;

  private held = new Set<string>();
  private virtualHeld = new Set<string>();
  private kbX = 0;
  private kbZ = 0;
  private touchX = 0;
  private touchZ = 0;
  private joyX = 0;
  private joyZ = 0;
  private touchMoveId: number | null = null;
  private touchAimId: number | null = null;
  private touchMoveOrigin = { x: 0, y: 0 };
  private touchAimOrigin = { x: 0, y: 0 };
  pointerLocked = false;
  enabled = true;
  private unsubscribe: Array<() => void> = [];
  private target: HTMLElement;

  constructor(target: HTMLElement = document.body) {
    this.target = target;
    const on = <T extends Event>(
      el: Window | Document | HTMLElement,
      type: string,
      fn: (e: T) => void,
      opts?: AddEventListenerOptions,
    ) => {
      const handler = fn as EventListener;
      el.addEventListener(type, handler, opts);
      this.unsubscribe.push(() => el.removeEventListener(type, handler, opts));
    };

    on<KeyboardEvent>(window, "keydown", (e) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA") return;
      if (PREVENT_CODES.has(e.code) && !(tag === "BUTTON" && e.code === "Space")) e.preventDefault();
      if (!this.enabled) return;
      if (!e.repeat) {
        this.actions.add(e.code);
        this.held.add(e.code);
      }
      this.recomputeAxes();
    });
    on<KeyboardEvent>(window, "keyup", (e) => {
      this.held.delete(e.code);
      this.recomputeAxes();
    });
    on(window, "blur", () => this.resetAll());
    on(document, "visibilitychange", () => { if (document.hidden) this.resetAll(); });
    on(document, "pointerlockchange", () => {
      this.pointerLocked = document.pointerLockElement === this.target;
    });
    on<MouseEvent>(window, "mousemove", (e) => {
      if (!this.enabled) return;
      if (this.pointerLocked || e.buttons > 0) {
        const sx = INPUT_CONFIG.MOUSE_SENS_X * this.sensitivity;
        const sy = INPUT_CONFIG.MOUSE_SENS_Y * this.sensitivity * (this.invertY ? -1 : 1);
        // Right-hand rule: moving mouse right decreases yaw so camera turns right.
        this.yawDelta -= e.movementX * sx;
        this.pitchDelta += -e.movementY * sy;
      }
    });
    on<MouseEvent>(target, "contextmenu", (e) => e.preventDefault());
    on<TouchEvent>(target, "touchstart", (e) => this.onTouch(e, true), { passive: true });
    on<TouchEvent>(target, "touchmove", (e) => this.onTouch(e, false), { passive: true });
    on<TouchEvent>(target, "touchend", (e) => this.onTouchEnd(e), { passive: true });
    on<TouchEvent>(target, "touchcancel", (e) => this.onTouchEnd(e), { passive: true });
  }

  isDown(code: string): boolean {
    return this.held.has(code) || this.virtualHeld.has(code);
  }

  anyDown(...codes: string[]): boolean {
    for (const c of codes) if (this.isDown(c)) return true;
    return false;
  }

  consumeAction(code: string): boolean {
    if (this.actions.has(code)) {
      this.actions.delete(code);
      return true;
    }
    return false;
  }

  trigger(code: string): void {
    this.actions.add(code);
  }

  setVirtualKey(code: string, down: boolean): void {
    if (down) {
      if (!this.virtualHeld.has(code)) this.actions.add(code);
      this.virtualHeld.add(code);
    } else {
      this.virtualHeld.delete(code);
    }
  }

  setVirtualJoystick(x: number, z: number): void {
    this.joyX = clamp(x, -1, 1);
    this.joyZ = clamp(z, -1, 1);
    this.recomputeAxes();
  }

  clearHeld(): void {
    this.held.clear();
    this.virtualHeld.clear();
    this.kbX = 0;
    this.kbZ = 0;
    this.touchX = 0;
    this.touchZ = 0;
    this.joyX = 0;
    this.joyZ = 0;
    this.actions.clear();
    this.yawDelta = 0;
    this.pitchDelta = 0;
    this.recomputeAxes();
  }

  releasePointerLock(): void {
    if (document.pointerLockElement) {
      try { document.exitPointerLock(); } catch { /* ignore */ }
    }
  }

  dispose(): void {
    this.releasePointerLock();
    for (const off of this.unsubscribe) off();
    this.unsubscribe = [];
    this.clearHeld();
  }

  private onTouch(e: TouchEvent, start: boolean): void {
    if (!this.enabled) return;
    for (const t of Array.from(e.changedTouches)) {
      if (start) {
        if (this.touchAimId === null) {
          this.touchAimId = t.identifier;
          this.touchAimOrigin = { x: t.clientX, y: t.clientY };
        }
      } else if (t.identifier === this.touchAimId) {
        this.yawDelta -= (t.clientX - this.touchAimOrigin.x) * INPUT_CONFIG.MOUSE_SENS_X * 1.05;
        this.pitchDelta += -(t.clientY - this.touchAimOrigin.y) * INPUT_CONFIG.MOUSE_SENS_Y * 1.05;
        this.touchAimOrigin = { x: t.clientX, y: t.clientY };
      }
    }
  }

  private onTouchEnd(e: TouchEvent): void {
    for (const t of Array.from(e.changedTouches)) {
      if (t.identifier === this.touchAimId) {
        this.touchAimId = null;
      }
    }
    this.recomputeAxes();
  }

  private resetAll(): void {
    this.clearHeld();
  }

  private recomputeAxes(): void {
    let x = 0;
    let z = 0;
    for (const code of this.held) {
      const m = KEYMAP[code];
      if (m) {
        if (m[0] === "moveX") x += m[1];
        else z += m[1];
      }
    }
    this.kbX = clamp(x, -1, 1);
    this.kbZ = clamp(z, -1, 1);
    this.moveX = clamp(this.kbX + this.touchX + this.joyX, -1, 1);
    this.moveZ = clamp(this.kbZ + this.touchZ + this.joyZ, -1, 1);
  }

  consumeLook(): { yaw: number; pitch: number } {
    const r = { yaw: this.yawDelta, pitch: this.pitchDelta };
    this.yawDelta = 0;
    this.pitchDelta = 0;
    return r;
  }
}
