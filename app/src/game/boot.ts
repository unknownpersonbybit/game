import { Game, type GameController } from "./Game";
import type { HudSnapshot } from "./types";

declare global {
  interface Window {
    __gameProbe?: () => { x: number; y: number; z: number };
    __GAME_READY__?: boolean;
  }
}

let session: Game | null = null;

export function startGame(canvas: HTMLCanvasElement, onHud: (snap: HudSnapshot) => void): GameController {
  stopGame();
  window.__GAME_READY__ = false;
  window.__gameProbe = () => ({ x: 0, y: 0, z: 0 });
  const g = new Game(canvas, onHud, () => { window.__GAME_READY__ = true; });
  session = g;
  return g;
}

export function stopGame(): void {
  if (session) {
    session.dispose();
    session = null;
  }
}

export function getGameController(): GameController | null {
  return session;
}
