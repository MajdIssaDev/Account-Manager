// Hybrid Deformable 3DGS — browser demo entry point.

import { OrbitCamera, add, scale, type Vec3 } from "./camera";
import { decodeHalf, parseSplat, sceneBounds, syntheticScene, type Scene } from "./loader";
import { DEFAULT_PARAMS, Engine, Mode, type Collider } from "./gpu";

const canvas = document.getElementById("canvas") as HTMLCanvasElement;
const statsEl = document.getElementById("stats")!;
const fallbackEl = document.getElementById("fallback")!;
const hudEl = document.getElementById("hud")!;
const ballEl = document.getElementById("ball") as HTMLDivElement;

function showFallback(reason: string): void {
  console.warn("falling back:", reason);
  fallbackEl.style.display = "grid";
  hudEl.style.display = "none";
}

async function tryFetchSplat(url: string): Promise<Scene | null> {
  try {
    const resp = await fetch(url);
    // dev servers answer missing files with the SPA index.html — reject those
    if (!resp.ok || resp.headers.get("content-type")?.includes("text/html")) return null;
    const buf = await resp.arrayBuffer();
    if (buf.byteLength < 32 || buf.byteLength % 32 !== 0) return null;
    return parseSplat(buf);
  } catch {
    return null;
  }
}

async function loadSceneFromUrl(): Promise<{ scene: Scene; fromFile: boolean }> {
  const q = new URLSearchParams(location.search);
  const want = q.get("scene");
  const synthN = Number(q.get("n") ?? 40000) || 40000;
  if (want && want !== "synthetic") {
    const url = want.includes("/") || want.endsWith(".splat") ? want : `scenes/${want}.splat`;
    const scene = await tryFetchSplat(url);
    if (scene) return { scene, fromFile: true };
    console.warn(`scene ${url} not found/invalid, using synthetic`);
  } else if (!want) {
    // prefer a real scan when one has been downloaded into public/scenes
    const scene = await tryFetchSplat("scenes/plush.splat");
    if (scene) return { scene, fromFile: true };
  }
  return { scene: syntheticScene(synthN, 42), fromFile: false };
}

async function main(): Promise<void> {
  if (!navigator.gpu) return showFallback("navigator.gpu missing");

  const presentMode =
    new URLSearchParams(location.search).get("present") === "readback" ? "readback" : "canvas";
  const engine = new Engine();
  try {
    await engine.init(canvas, presentMode);
  } catch (e) {
    return showFallback(String(e));
  }

  const { scene, fromFile } = await loadSceneFromUrl();
  engine.setScene(scene);

  try {
    const resp = await fetch("weights/weights.bin");
    if (resp.ok && !resp.headers.get("content-type")?.includes("text/html")) {
      const buf = await resp.arrayBuffer();
      if (buf.byteLength === 22188 * 2) {
        const raw = new Uint16Array(buf);
        engine.setWeights(decodeHalf(raw));
        console.log(`loaded MLP weights (${raw.length} params)`);
      } else {
        console.warn(`weights.bin has unexpected size ${buf.byteLength}`);
      }
    }
  } catch { /* hybrid disabled */ }

  const { center, extent } = sceneBounds(scene);
  const camera = new OrbitCamera();
  camera.target = center as Vec3;
  camera.distance = Math.max(0.5, extent * 0.9);

  const params = { ...DEFAULT_PARAMS };
  // COLMAP-trained scans are y-down, so world "down" is +y there; the synthetic
  // blob is y-up. The HUD button flips it if a scene disagrees.
  if (fromFile) params.gravityY = -params.gravityY;
  // radius matches the training distribution (ml/hybrid3dgs/datagen.py)
  const collider: Collider = {
    center: [center[0], center[1], center[2] - extent * 0.3],
    radius: Math.max(0.05, extent * 0.12),
    velocity: [0, 0, 0],
  };
  let colliderPrev: Vec3 = [...collider.center];
  const modeParam = new URLSearchParams(location.search).get("mode");
  let mode: Mode = modeParam !== null ? (Number(modeParam) as Mode) : Mode.Hybrid;
  let ballMode = false;

  // ---- UI ----
  const modeButtons = [...document.querySelectorAll<HTMLButtonElement>("#modes button")];
  for (const b of modeButtons)
    b.onclick = () => {
      mode = Number(b.dataset.mode) as Mode;
      modeButtons.forEach((x) => x.classList.toggle("active", x === b));
    };
  const ballBtn = document.getElementById("ballmode") as HTMLButtonElement;
  ballBtn.onclick = () => {
    ballMode = !ballMode;
    ballBtn.textContent = `Move ball: ${ballMode ? "on" : "off"}`;
    ballBtn.classList.toggle("active", ballMode);
  };
  (document.getElementById("reset") as HTMLButtonElement).onclick = () => engine.reset();
  (document.getElementById("gravity") as HTMLButtonElement).onclick = () => {
    params.gravityY = -params.gravityY;
  };

  // ---- input ----
  let dragging = false;
  let lastX = 0, lastY = 0;
  canvas.addEventListener("pointerdown", (e) => {
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointerup", () => (dragging = false));
  canvas.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    const moveBall = ballMode || e.shiftKey || e.buttons === 2;
    if (moveBall) {
      const { right, down } = camera.basis();
      const k = (2 * camera.distance * camera.tanFovY()) / canvas.clientHeight;
      collider.center = add(collider.center as Vec3,
        add(scale(right, dx * k), scale(down, dy * k))) as [number, number, number];
    } else {
      camera.yaw -= dx * 0.005;
      camera.pitch = Math.min(1.5, Math.max(-1.5, camera.pitch + dy * 0.005));
    }
  });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    if (ballMode) {
      const { forward } = camera.basis();
      collider.center = add(collider.center as Vec3,
        scale(forward, -0.001 * e.deltaY * camera.distance)) as [number, number, number];
    } else {
      camera.distance = Math.min(100, Math.max(0.05, camera.distance * (1 + 0.001 * e.deltaY)));
    }
  }, { passive: false });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  // ---- loop ----
  const modeNames = ["Static", "Physics", "Hybrid"];
  let frames = 0, fps = 0, fpsT = performance.now();
  let prevT = performance.now();

  function frame(): void {
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(1e-4, (now - prevT) / 1000));
    prevT = now;

    const dpr = presentMode === "readback" ? 0.75 : Math.min(devicePixelRatio, 2);
    const w = Math.floor(canvas.clientWidth * dpr), h = Math.floor(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }

    collider.velocity = [
      (collider.center[0] - colliderPrev[0]) / dt,
      (collider.center[1] - colliderPrev[1]) / dt,
      (collider.center[2] - colliderPrev[2]) / dt,
    ];
    colliderPrev = [...collider.center];

    engine.renderFrame(camera, collider, params, mode);

    // collider ring overlay (CSS pixels, same projection as the splats)
    {
      const aspect = canvas.clientWidth / canvas.clientHeight;
      const m = camera.viewProj(aspect);
      const [cx, cy, cz] = collider.center;
      const pw = m[3] * cx + m[7] * cy + m[11] * cz + m[15];
      const v = camera.view();
      const depth = v[2] * cx + v[6] * cy + v[10] * cz + v[14];
      if (pw > 1e-6 && depth > 0) {
        const nx = (m[0] * cx + m[4] * cy + m[8] * cz + m[12]) / pw;
        const ny = (m[1] * cx + m[5] * cy + m[9] * cz + m[13]) / pw;
        const px = (nx * 0.5 + 0.5) * canvas.clientWidth;
        const py = (ny * 0.5 + 0.5) * canvas.clientHeight;
        const pr = (collider.radius * (0.5 * canvas.clientHeight / camera.tanFovY())) / depth;
        ballEl.style.display = "block";
        ballEl.style.left = `${px - pr}px`;
        ballEl.style.top = `${py - pr}px`;
        ballEl.style.width = `${2 * pr}px`;
        ballEl.style.height = `${2 * pr}px`;
      } else {
        ballEl.style.display = "none";
      }
    }

    frames++;
    if (now - fpsT > 500) {
      fps = (frames * 1000) / (now - fpsT);
      frames = 0;
      fpsT = now;
      const s = engine.frameStats;
      const gpu = s.gpuMs
        ? `sim ${s.gpuMs.sim.toFixed(2)}  ml ${s.gpuMs.ml.toFixed(2)}\n` +
          `prep+sort ${s.gpuMs.prep.toFixed(2)}  raster ${s.gpuMs.render.toFixed(2)}`
        : "(no timestamp-query)";
      const ml = engine.weightsLoaded ? "" : "\nno weights -> Hybrid = physics";
      statsEl.textContent =
        `${fps.toFixed(0)} fps  ${modeNames[mode]}\n` +
        `splats ${engine.splatCount}  visible ${s.visible}\n` +
        `affected ${s.affected}\n${gpu}${ml}`;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

main().catch((e) => showFallback(String(e)));
