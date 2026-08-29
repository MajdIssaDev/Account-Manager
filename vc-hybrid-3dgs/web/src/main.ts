// Hybrid Deformable 3DGS — browser demo entry point.
// UI: compact stats chip, collapsible control panel, guided tour, and a
// split-screen compare mode (physics-only vs physics+ML on one simulation).

import { OrbitCamera, add, scale, type Vec3 } from "./camera";
import { decodeHalf, parseSplat, sceneBounds, syntheticScene, type Scene } from "./loader";
import { DEFAULT_PARAMS, Engine, Mode, type Collider } from "./gpu";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const canvas = $<HTMLCanvasElement>("canvas");
const statsEl = $("stats");
const ballEl = $("ball");
const dividerEl = $("divider");
const labelLeft = $("label-left");
const labelRight = $("label-right");
const hintEl = $("hint");
const hintText = $("hint-text");
const arrowEl = $("arrow");
const introEl = $("intro");

function showFallback(reason: string): void {
  console.warn("falling back:", reason);
  $("fallback").style.display = "grid";
  $("chip").style.display = "none";
  $("panel").style.display = "none";
}

// ---------------------------------------------------------------- scenes ----
interface SceneEntry { id: string; label: string; }

async function probeScenes(): Promise<SceneEntry[]> {
  const known = [
    { id: "plush", label: "Plush reindeer (real scan, 281k)" },
    { id: "nike", label: "Sneaker (real scan)" },
    { id: "train", label: "Train (real scan)" },
    { id: "truck", label: "Truck (real scan)" },
  ];
  const found: SceneEntry[] = [];
  await Promise.all(known.map(async (k) => {
    try {
      const r = await fetch(`scenes/${k.id}.splat`, { method: "HEAD" });
      if (r.ok && !r.headers.get("content-type")?.includes("text/html")) found.push(k);
    } catch { /* not available */ }
  }));
  found.sort((a, b) => known.findIndex(k => k.id === a.id) - known.findIndex(k => k.id === b.id));
  found.push({ id: "synthetic", label: "Synthetic blob (training scene, 40k)" });
  return found;
}

async function fetchScene(id: string, synthN: number): Promise<{ scene: Scene; fromFile: boolean }> {
  if (id !== "synthetic") {
    try {
      const resp = await fetch(`scenes/${id}.splat`);
      if (resp.ok && !resp.headers.get("content-type")?.includes("text/html")) {
        const buf = await resp.arrayBuffer();
        if (buf.byteLength >= 32 && buf.byteLength % 32 === 0)
          return { scene: parseSplat(buf), fromFile: true };
      }
    } catch { /* fall through */ }
    console.warn(`scene ${id} unavailable, using synthetic`);
  }
  return { scene: syntheticScene(synthN, 42), fromFile: false };
}

// ------------------------------------------------------------------ main ----
async function main(): Promise<void> {
  if (!navigator.gpu) return showFallback("navigator.gpu missing");

  const q = new URLSearchParams(location.search);
  const presentMode = q.get("present") === "readback" ? "readback" : "canvas";
  const synthN = Number(q.get("n") ?? 40000) || 40000;

  const engine = new Engine();
  try {
    await engine.init(canvas, presentMode);
  } catch (e) {
    return showFallback(String(e));
  }

  // weights
  try {
    const resp = await fetch("weights/weights.bin");
    if (resp.ok && !resp.headers.get("content-type")?.includes("text/html")) {
      const buf = await resp.arrayBuffer();
      if (buf.byteLength === 22188 * 2) engine.setWeights(decodeHalf(new Uint16Array(buf)));
    }
  } catch { /* hybrid disabled */ }

  // ---- state ----
  const camera = new OrbitCamera();
  const params = { ...DEFAULT_PARAMS };
  const collider: Collider = { center: [0, 0, 0], radius: 0.2, velocity: [0, 0, 0] };
  let colliderPrev: Vec3 = [0, 0, 0];
  let baseBallRadius = 0.2;
  let sceneName = "";
  let sceneSplats = 0;
  let mode: Mode = (Number(q.get("mode") ?? Mode.Hybrid) as Mode);
  let compare = false;
  let splitFrac = 0.5;
  let ballMode = false;
  let autoRotate = false;
  let ballTravel = 0;   // cumulative ball motion, drives the tour
  let orbited = false;
  let tourStep = -1;

  function frameScene(scene: Scene, fromFile: boolean, name: string): void {
    const { center, extent } = sceneBounds(scene);
    camera.target = center as Vec3;
    camera.distance = Math.max(0.5, extent * 0.9);
    camera.yaw = 0.6;
    camera.pitch = 0.3;
    baseBallRadius = Math.max(0.05, extent * 0.12);  // training distribution radius
    collider.radius = baseBallRadius * Number(($("ballsize") as HTMLInputElement).value);
    collider.center = [center[0], center[1], center[2] - extent * 0.3];
    colliderPrev = [...collider.center] as Vec3;
    // Real scans are COLMAP-style (y-down world); default to zero gravity there
    // so poked splats spring back exactly. Synthetic blob is y-up.
    params.gravityY = fromFile ? 0.0 : -3.0;
    ($("gravity") as HTMLInputElement).value = String(params.gravityY);
    $("gravity-val").textContent = params.gravityY.toFixed(1);
    sceneName = name;
    sceneSplats = scene.n;
  }

  let currentScene: Scene | null = null;
  let currentFromFile = false;

  async function loadScene(id: string): Promise<void> {
    const { scene, fromFile } = await fetchScene(id, synthN);
    engine.setScene(scene);
    currentScene = scene;
    currentFromFile = fromFile;
    frameScene(scene, fromFile, id);
  }

  /** Scene changes reload the page with a ?scene= param: a fresh GPU device and
   *  buffers are far more robust than in-place surgery across drivers. */
  function switchSceneViaReload(id: string): void {
    const url = new URL(location.href);
    url.searchParams.set("scene", id);
    location.href = url.toString();
  }

  // initial scene: URL param or first available
  const entries = await probeScenes();
  const select = $<HTMLSelectElement>("scene-select");
  for (const e of entries) {
    const opt = document.createElement("option");
    opt.value = e.id;
    opt.textContent = e.label;
    select.appendChild(opt);
  }
  const initial = q.get("scene") ?? entries[0].id;
  select.value = entries.some(e => e.id === initial) ? initial : entries[0].id;
  await loadScene(select.value);
  select.onchange = () => switchSceneViaReload(select.value);

  // ---- panel wiring ----
  const modeButtons = [...document.querySelectorAll<HTMLButtonElement>("#modes button")];
  const syncModeButtons = () =>
    modeButtons.forEach(b => b.classList.toggle("active", Number(b.dataset.mode) === mode));
  syncModeButtons();
  for (const b of modeButtons)
    b.onclick = () => { mode = Number(b.dataset.mode) as Mode; syncModeButtons(); };

  const compareBtn = $<HTMLButtonElement>("compare");
  const setCompare = (on: boolean) => {
    compare = on && engine.weightsLoaded;
    compareBtn.textContent = `Compare: ${compare ? "on" : "off"}`;
    compareBtn.classList.toggle("compare-on", compare);
    dividerEl.style.display = compare ? "block" : "none";
    labelLeft.style.display = compare ? "block" : "none";
    labelRight.style.display = compare ? "block" : "none";
    if (compare && tourStep === 3) setTourStep(4);
  };
  compareBtn.onclick = () => setCompare(!compare);
  if (q.get("compare") === "1") setCompare(true);

  const ballBtn = $<HTMLButtonElement>("ballmode");
  const setBallMode = (on: boolean) => {
    ballMode = on;
    ballBtn.textContent = `Move ball: ${on ? "on" : "off"}`;
    ballBtn.classList.toggle("active", on);
  };
  ballBtn.onclick = () => setBallMode(!ballMode);
  $("reset").onclick = () => engine.reset();

  const bindSlider = (id: string, out: string, fmt: (v: number) => string,
                      apply: (v: number) => void) => {
    const el = $<HTMLInputElement>(id);
    el.oninput = () => {
      const v = Number(el.value);
      $(out).textContent = fmt(v);
      apply(v);
    };
  };
  bindSlider("gravity", "gravity-val", v => v.toFixed(1), v => { params.gravityY = v; });
  bindSlider("spring", "spring-val", v => v.toFixed(0), v => { params.kSpring = v; });
  bindSlider("ballsize", "ballsize-val", v => `${v.toFixed(2)}x`,
             v => { collider.radius = baseBallRadius * v; });
  ($("spring") as HTMLInputElement).value = String(params.kSpring);

  $("recenter").onclick = () => {
    if (currentScene) frameScene(currentScene, currentFromFile, sceneName);
  };
  const rotBtn = $<HTMLButtonElement>("autorotate");
  rotBtn.onclick = () => {
    autoRotate = !autoRotate;
    rotBtn.textContent = `Auto-rotate: ${autoRotate ? "on" : "off"}`;
    rotBtn.classList.toggle("active", autoRotate);
  };
  $("toggle-panel").onclick = (e) => {
    e.stopPropagation();
    $("panel").classList.toggle("hidden");
  };

  // ---- guided tour ----
  const hints: Record<number, string> = {
    1: "Drag anywhere to orbit around the object. Right-drag pans, the wheel zooms.",
    2: "Now turn on “Move ball” (or hold Shift) and push the yellow ball through the object — the splats are simulated in real time.",
    3: "Enable “Compare”: the same simulation is drawn twice — LEFT is raw physics, RIGHT adds the learned ML refinement. Drag the gold divider.",
    4: "Look near the contact: the right side keeps splat shapes and colors crisp where raw physics goes mushy. That gap is the trained residual network.",
  };
  function setTourStep(step: number): void {
    tourStep = step;
    if (step < 1 || step > 4 || !(step in hints)) {
      hintEl.style.display = "none";
      arrowEl.style.display = "none";
      tourStep = -1;
      localStorage.setItem("h3d-tour-done", "1");
      return;
    }
    // Reveal the control panel once the tour needs its buttons (Move ball / Compare).
    if (step >= 2) $("panel").classList.remove("hidden");
    hintText.textContent = hints[step];
    hintEl.style.display = "flex";
    arrowEl.style.display = step === 2 || step === 3 ? "block" : "none";
    if (step === 4) setTimeout(() => { if (tourStep === 4) setTourStep(-1); }, 12000);
  }
  $("hint-next").onclick = () => setTourStep(tourStep + 1);
  $("hint-skip").onclick = () => setTourStep(-1);
  $("intro-start").onclick = () => { introEl.style.display = "none"; setTourStep(1); };
  $("intro-skip").onclick = () => { introEl.style.display = "none"; setTourStep(-1); };
  $("help").onclick = (e) => {
    e.stopPropagation();
    introEl.style.display = "grid";
  };
  introEl.addEventListener("click", (e) => {
    if (e.target === introEl) introEl.style.display = "none";
  });
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") introEl.style.display = "none";
  });
  if (!localStorage.getItem("h3d-tour-done")) introEl.style.display = "grid";

  // ---- input ----
  let button = -1;
  let lastX = 0, lastY = 0;
  canvas.addEventListener("pointerdown", (e) => {
    button = e.button;
    lastX = e.clientX;
    lastY = e.clientY;
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointerup", () => {
    if (button === 0 && orbited && tourStep === 1) setTourStep(2);
    button = -1;
  });
  canvas.addEventListener("pointermove", (e) => {
    if (button < 0) return;
    const dx = e.clientX - lastX, dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    const moveBall = button === 0 && (ballMode || e.shiftKey);
    const pan = button === 1 || button === 2;
    if (moveBall) {
      const { right, down } = camera.basis();
      const k = (2 * camera.distance * camera.tanFovY()) / canvas.clientHeight;
      collider.center = add(collider.center as Vec3,
        add(scale(right, dx * k), scale(down, dy * k))) as [number, number, number];
      ballTravel += Math.hypot(dx, dy) * k;
      if (ballTravel > baseBallRadius * 4 && tourStep === 2) setTourStep(3);
    } else if (pan) {
      const { right, down } = camera.basis();
      const k = (2 * camera.distance * camera.tanFovY()) / canvas.clientHeight;
      camera.target = add(camera.target,
        add(scale(right, -dx * k), scale(down, -dy * k))) as Vec3;
    } else if (button === 0) {
      camera.yaw -= dx * 0.005;
      camera.pitch = Math.min(1.5, Math.max(-1.5, camera.pitch + dy * 0.005));
      if (Math.abs(dx) + Math.abs(dy) > 3) orbited = true;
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
  canvas.addEventListener("dblclick", () => {
    if (currentScene) frameScene(currentScene, currentFromFile, sceneName);
  });
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  // divider drag
  let draggingDivider = false;
  dividerEl.addEventListener("pointerdown", (e) => {
    draggingDivider = true;
    dividerEl.setPointerCapture(e.pointerId);
  });
  dividerEl.addEventListener("pointerup", () => (draggingDivider = false));
  dividerEl.addEventListener("pointermove", (e) => {
    if (draggingDivider)
      splitFrac = Math.min(0.9, Math.max(0.1, e.clientX / window.innerWidth));
  });

  // ---- loop ----
  const modeNames = ["Static", "Physics", "Hybrid"];
  let frames = 0, fps = 0, fpsT = performance.now();
  let prevT = performance.now();
  const fmtK = (v: number) => v >= 1000 ? `${(v / 1000).toFixed(1)}k` : String(v);

  function frame(): void {
    const now = performance.now();
    const dt = Math.min(0.1, Math.max(1e-4, (now - prevT) / 1000));
    prevT = now;

    const dpr = presentMode === "readback" ? 0.75 : Math.min(devicePixelRatio, 2);
    const w = Math.floor(canvas.clientWidth * dpr), h = Math.floor(canvas.clientHeight * dpr);
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }

    if (autoRotate) camera.yaw += dt * 0.25;

    collider.velocity = [
      (collider.center[0] - colliderPrev[0]) / dt,
      (collider.center[1] - colliderPrev[1]) / dt,
      (collider.center[2] - colliderPrev[2]) / dt,
    ];
    colliderPrev = [...collider.center] as Vec3;

    const presented = engine.renderFrame(camera, collider, params, mode, compare, splitFrac);

    // ---- overlays (CSS pixels) ----
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    // collider ring + tour arrow
    {
      const aspect = cw / ch;
      const m = camera.viewProj(aspect);
      const [cx, cy, cz] = collider.center;
      const pw = m[3] * cx + m[7] * cy + m[11] * cz + m[15];
      const v = camera.view();
      const depth = v[2] * cx + v[6] * cy + v[10] * cz + v[14];
      if (pw > 1e-6 && depth > 0) {
        const nx = (m[0] * cx + m[4] * cy + m[8] * cz + m[12]) / pw;
        const ny = (m[1] * cx + m[5] * cy + m[9] * cz + m[13]) / pw;
        const px = (nx * 0.5 + 0.5) * cw;
        const py = (ny * 0.5 + 0.5) * ch;
        const pr = (collider.radius * (0.5 * ch / camera.tanFovY())) / depth;
        ballEl.style.display = "block";
        ballEl.style.left = `${px - pr}px`;
        ballEl.style.top = `${py - pr}px`;
        ballEl.style.width = `${2 * pr}px`;
        ballEl.style.height = `${2 * pr}px`;
        if (tourStep === 2) {
          arrowEl.style.left = `${px - pr - 44}px`;
          arrowEl.style.top = `${py - 22}px`;
        }
      } else {
        ballEl.style.display = "none";
      }
      if (tourStep === 3) {
        const r = $("compare").getBoundingClientRect();
        arrowEl.style.left = `${r.right + 10}px`;
        arrowEl.style.top = `${r.top - 6}px`;
        arrowEl.style.transform = "scaleX(-1)";
      } else {
        arrowEl.style.transform = "";
      }
    }
    // compare divider + labels
    if (compare) {
      const x = splitFrac * cw;
      dividerEl.style.left = `${x - 1.5}px`;
      labelLeft.style.left = `${Math.max(8, x / 2 - 50)}px`;
      labelRight.style.left = `${Math.min(cw - 180, x + (cw - x) / 2 - 80)}px`;
    }

    if (presented) frames++;
    if (now - fpsT > 500) {
      fps = (frames * 1000) / (now - fpsT);
      frames = 0;
      fpsT = now;
      const s = engine.frameStats;
      const timing = compare
        ? "timings paused in compare mode"
        : s.gpuMs
          ? `sim ${s.gpuMs.sim.toFixed(2)} · ml ${s.gpuMs.ml.toFixed(2)} · ` +
            `sort ${s.gpuMs.prep.toFixed(2)} · draw ${s.gpuMs.render.toFixed(2)} ms`
          : "per-stage timings: n/a (no timestamp-query)";
      const modeTxt = compare ? "Compare" : modeNames[mode];
      const ml = engine.weightsLoaded ? "" : "\nno weights loaded -> ML disabled";
      statsEl.textContent =
        `${sceneName} · ${fmtK(sceneSplats)} splats · ${modeTxt}\n` +
        `${fps.toFixed(0)} fps · ${fmtK(s.visible)} drawn\n` +
        `in contact ${fmtK(s.near)} · simulated ${fmtK(s.affected)} · g ${params.gravityY.toFixed(1)}\n` +
        `${timing}${ml}`;
    }
    requestAnimationFrame(frame);
  }
  requestAnimationFrame(frame);
}

main().catch((e) => showFallback(String(e)));
