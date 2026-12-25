import { useEffect, useRef, useState } from "react";
import { startGame, stopGame } from "../game/boot";
import type { GameController } from "../game/Game";
import type { HudSnapshot } from "../game/types";
import { Hud } from "../ui/Hud";
import { TouchControls } from "../ui/TouchControls";
import {
  LoadingScreen, TitleScreen, PauseModal, SettingsModal, HowToPlayModal,
  MapModal, ShopModal, GameOverModal, VictoryModal, PortraitBanner,
} from "../ui/Modals";

export default function Home() {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [snap, setSnap] = useState<HudSnapshot | null>(null);
  const [controller, setController] = useState<GameController | null>(null);
  const [portraitDismissed, setPortraitDismissed] = useState(false);
  const autoTouchDone = useRef(false);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctrl = startGame(canvas, (s) => setSnap(s));
    setController(ctrl);
    return () => {
      stopGame();
      setController(null);
      document.body.classList.remove("touch-on");
    };
  }, []);

  useEffect(() => {
    if (!snap) return;
    document.body.classList.toggle("touch-on", snap.touchMode && snap.state === "playing");
    if (!portraitDismissed && snap.isPortrait === false) setPortraitDismissed(false);
  }, [snap?.touchMode, snap?.state, snap?.isPortrait]);

  // Auto-enable touch controls on real touch devices (coarse pointer) once loaded
  useEffect(() => {
    if (!snap || !snap.loaded || autoTouchDone.current || !controller) return;
    autoTouchDone.current = true;
    try {
      const coarse = window.matchMedia("(pointer: coarse)").matches || navigator.maxTouchPoints > 0;
      if (coarse && !snap.touchMode) controller.toggleTouchMode();
    } catch {
      // ignore media query issues
    }
  }, [snap?.loaded, controller]);

  return (
    <div className="game-root">
      <canvas id="game-canvas" ref={canvasRef} tabIndex={0} aria-label="Sunset County 3D game viewport" />
      {snap && (
        <>
          <LoadingScreen snap={snap} />
          <TitleScreen snap={snap} controller={controller} />
          <Hud snap={snap} controller={controller} />
          {snap.touchMode && snap.state === "playing" && !snap.overlay && (
            <TouchControls snap={snap} controller={controller} />
          )}
          <PauseModal snap={snap} controller={controller} />
          <SettingsModal snap={snap} controller={controller} />
          <HowToPlayModal snap={snap} controller={controller} />
          <MapModal snap={snap} controller={controller} />
          <ShopModal snap={snap} controller={controller} />
          <GameOverModal snap={snap} controller={controller} />
          <VictoryModal snap={snap} controller={controller} />
          <PortraitBanner snap={{ ...snap, isPortrait: snap.isPortrait && !portraitDismissed }} onDismiss={() => setPortraitDismissed(true)} />
        </>
      )}
    </div>
  );
}
