// WebGPU engine: buffer management, pipelines, and per-frame encoding for
// physics -> gather -> MLP -> preprocess -> counting sort -> instanced render.

import simWgsl from "./shaders/sim.wgsl?raw";
import renderWgsl from "./shaders/render.wgsl?raw";
import sortWgsl from "./shaders/sort.wgsl?raw";
import splatWgsl from "./shaders/splat.wgsl?raw";
import type { Scene } from "./loader";
import type { OrbitCamera } from "./camera";

export const enum Mode { Static = 0, Physics = 1, Hybrid = 2 }

export interface SimParams {
  gravityY: number; kSpring: number; damping: number; restitution: number;
  friction: number; activateMargin: number; kStretch: number; stretchMax: number;
  kRelax: number; clampRel: number; scaleMin: number; scaleMax: number;
  interactionMult: number; dt: number; substeps: number;
}

export const DEFAULT_PARAMS: SimParams = {
  gravityY: -3.0, kSpring: 40.0, damping: 3.0, restitution: 0.2,
  friction: 0.15, activateMargin: 0.08, kStretch: 1.2, stretchMax: 0.8,
  kRelax: 4.0, clampRel: 0.7, scaleMin: 1e-4, scaleMax: 0.5,
  interactionMult: 3.0, dt: (1 / 60) / 2, substeps: 2,
};

export interface Collider { center: [number, number, number]; radius: number;
                            velocity: [number, number, number]; }

export interface FrameStats {
  visible: number; affected: number; near: number;
  gpuMs: { sim: number; ml: number; prep: number; render: number } | null;
}

const META_HEADER = 3;
const GRID_CELLS = 4096;

export class Engine {
  private device!: GPUDevice;
  private context!: GPUCanvasContext;
  private format!: GPUTextureFormat;
  private canvas!: HTMLCanvasElement;

  private scene!: Scene;
  private n = 0;
  private hasWeights = false;

  private bufStatic!: GPUBuffer;
  private bufDyn!: GPUBuffer;
  private bufState!: GPUBuffer;
  private bufRender!: GPUBuffer;
  private bufMeta!: GPUBuffer;
  private bufWeights!: GPUBuffer;
  private bufInstances!: GPUBuffer;
  private bufKeys!: GPUBuffer;
  private bufOrder!: GPUBuffer;
  private bufHist!: GPUBuffer;
  private bufBlockSums!: GPUBuffer;
  private bufSimU!: GPUBuffer;
  private bufCamU!: GPUBuffer;
  private bufIndirect!: GPUBuffer;
  private bufReadback!: GPUBuffer;

  private pPhysics!: GPUComputePipeline;
  private pBuildRender!: GPUComputePipeline;
  private pGather!: GPUComputePipeline;
  private pMlp!: GPUComputePipeline;
  private pPreprocess!: GPUComputePipeline;
  private pSort: Record<string, GPUComputePipeline> = {};
  private pSplat!: GPURenderPipeline;
  private simLayout!: GPUBindGroupLayout;
  private preLayout!: GPUBindGroupLayout;
  private sortLayout!: GPUBindGroupLayout;
  private splatLayout!: GPUBindGroupLayout;

  private bgSim!: GPUBindGroup;
  private bgPre!: GPUBindGroup;
  private bgSort!: GPUBindGroup;
  private bgSplat!: GPUBindGroup;

  // timestamp profiling (optional feature)
  private querySet: GPUQuerySet | null = null;
  private bufQuery!: GPUBuffer;
  private bufQueryRead!: GPUBuffer;
  private gpuMs = { sim: 0, ml: 0, prep: 0, render: 0 };

  private frame = 0;
  private readbackBusy = false;
  private stats: FrameStats = { visible: 0, affected: 0, near: 0, gpuMs: null };
  private ownedBuffers: GPUBuffer[] = [];

  // readback presentation (software-WebGPU fallback)
  private presentMode: "canvas" | "readback" = "canvas";
  private ctx2d: CanvasRenderingContext2D | null = null;
  private offTexture: GPUTexture | null = null;
  private offW = 0;
  private offH = 0;
  private bufPresent: GPUBuffer | null = null;
  private presentBusy = false;

  async init(canvas: HTMLCanvasElement, presentMode: "canvas" | "readback" = "canvas"):
      Promise<void> {
    if (!navigator.gpu) throw new Error("WebGPU unavailable");
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!adapter) throw new Error("no WebGPU adapter");
    const features: GPUFeatureName[] = [];
    if (adapter.features.has("timestamp-query")) features.push("timestamp-query");
    this.device = await adapter.requestDevice({ requiredFeatures: features });
    this.device.addEventListener("uncapturederror", (e) =>
      console.error("WebGPU uncaptured error:", (e as GPUUncapturedErrorEvent).error.message));
    this.device.lost.then((info) =>
      console.error(`WebGPU DEVICE LOST at frame ${this.frame}: ${info.reason} ${info.message}`));
    this.canvas = canvas;
    this.presentMode = presentMode;
    if (presentMode === "canvas") {
      this.context = canvas.getContext("webgpu")!;
      this.format = navigator.gpu.getPreferredCanvasFormat();
      this.context.configure({ device: this.device, format: this.format, alphaMode: "opaque" });
    } else {
      // Software-WebGPU environments (e.g. SwiftShader on GPU-less machines) can
      // crash on canvas presentation; render offscreen and blit via 2D canvas.
      this.ctx2d = canvas.getContext("2d")!;
      this.format = "rgba8unorm";
    }

    if (features.includes("timestamp-query")) {
      this.querySet = this.device.createQuerySet({ type: "timestamp", count: 8 });
      this.bufQuery = this.device.createBuffer({
        size: 8 * 8, usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC });
      this.bufQueryRead = this.device.createBuffer({
        size: 8 * 8, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    }

    // Scene-independent buffers, created once. Recreating these on scene switch
    // would destroy buffers with in-flight mapAsync and poison later submits.
    const dev = this.device;
    this.bufHist = dev.createBuffer({
      size: 65536 * 4, usage: GPUBufferUsage.STORAGE, label: "hist" });
    this.bufBlockSums = dev.createBuffer({
      size: 256 * 4, usage: GPUBufferUsage.STORAGE, label: "blockSums" });
    this.bufSimU = dev.createBuffer({
      size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: "simU" });
    this.bufCamU = dev.createBuffer({
      size: 256, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, label: "camU" });
    this.bufIndirect = dev.createBuffer({
      size: 16, usage: GPUBufferUsage.INDIRECT | GPUBufferUsage.COPY_DST, label: "indirect" });
    dev.queue.writeBuffer(this.bufIndirect, 0, new Uint32Array([4, 0, 0, 0]));
    this.bufReadback = dev.createBuffer({
      size: 12, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ, label: "readback" });
    this.bufWeights = dev.createBuffer({
      size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: "weights-placeholder" });

    this.createPipelines();
  }

  setScene(scene: Scene): void {
    // release buffers from a previously loaded scene (scene switcher)
    for (const b of this.ownedBuffers) b.destroy();
    this.ownedBuffers = [];

    this.scene = scene;
    this.n = scene.n;
    const n = this.n;
    const dev = this.device;
    const S = GPUBufferUsage.STORAGE;

    const mk = (size: number, usage: number, label: string) => {
      const b = dev.createBuffer({ size: Math.max(size, 16), usage, label });
      this.ownedBuffers.push(b);
      return b;
    };

    // static: pos0 | ls0 | rot0 | opacity | color0  (14n f32)
    const staticData = new Float32Array(14 * n);
    staticData.set(scene.pos, 0);
    staticData.set(scene.logScale, 3 * n);
    staticData.set(scene.rot, 6 * n);
    staticData.set(scene.opacity, 10 * n);
    staticData.set(scene.color, 11 * n);
    this.bufStatic = mk(staticData.byteLength, S | GPUBufferUsage.COPY_DST, "static");
    dev.queue.writeBuffer(this.bufStatic, 0, staticData);

    this.bufDyn = mk(9 * n * 4, S | GPUBufferUsage.COPY_DST, "dyn");
    this.bufState = mk(n * 4, S | GPUBufferUsage.COPY_DST, "state");
    this.bufRender = mk(14 * n * 4, S, "render");
    this.bufMeta = mk((META_HEADER + GRID_CELLS + n) * 4,
                      S | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC, "meta");
    this.bufInstances = mk(12 * n * 4, S, "instances");
    this.bufKeys = mk(n * 4, S, "keys");
    this.bufOrder = mk(n * 4, S, "order");

    this.reset();
    this.createBindGroups();
  }

  setWeights(flat: Float32Array<ArrayBuffer>): void {
    this.bufWeights = this.device.createBuffer({
      size: flat.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      label: "weights" });
    this.device.queue.writeBuffer(this.bufWeights, 0, flat);
    this.hasWeights = true;
    if (this.scene) this.createBindGroups();  // rebind the new weights buffer
  }

  get weightsLoaded(): boolean { return this.hasWeights; }
  get splatCount(): number { return this.n; }
  get frameStats(): FrameStats { return this.stats; }

  reset(): void {
    const n = this.n;
    const dyn = new Float32Array(9 * n);
    dyn.set(this.scene.pos, 0);                      // pos
    dyn.set(this.scene.logScale, 6 * n);             // log_scale (vel stays 0)
    this.device.queue.writeBuffer(this.bufDyn, 0, dyn);
    this.device.queue.writeBuffer(this.bufState, 0, new Uint32Array(n));
  }

  /** Shader modules, layouts and pipelines are scene-independent — built once.
   *  (Rebuilding them per scene forces a full shader recompile, which stalls
   *  the queue for seconds on software WebGPU implementations.) */
  private createPipelines(): void {
    const dev = this.device;
    const mkModule = (code: string, label: string) => dev.createShaderModule({ code, label });
    const sim = mkModule(simWgsl, "sim");
    const render = mkModule(renderWgsl, "render");
    const sort = mkModule(sortWgsl, "sort");
    const splat = mkModule(splatWgsl, "splat");

    // Explicit shared layouts so one bind group serves several entry points.
    const C = GPUShaderStage.COMPUTE;
    const bgl = (entries: [number, GPUBufferBindingType | "uniform", number][]) =>
      dev.createBindGroupLayout({
        entries: entries.map(([binding, type, visibility]) => ({
          binding, visibility,
          buffer: { type: type as GPUBufferBindingType },
        })),
      });
    this.simLayout = bgl([
      [0, "uniform", C], [1, "read-only-storage", C], [2, "storage", C],
      [3, "storage", C], [4, "storage", C], [5, "storage", C],
      [6, "read-only-storage", C],
    ]);
    this.preLayout = bgl([
      [0, "uniform", C], [1, "read-only-storage", C], [2, "storage", C],
      [3, "storage", C], [4, "storage", C],
    ]);
    this.sortLayout = bgl([
      [0, "storage", C], [1, "storage", C], [2, "read-only-storage", C],
      [3, "storage", C], [4, "storage", C],
    ]);
    const V = GPUShaderStage.VERTEX;
    this.splatLayout = bgl([
      [0, "uniform", V], [1, "read-only-storage", V], [2, "read-only-storage", V],
    ]);

    const cp = (module: GPUShaderModule, entryPoint: string, layout: GPUBindGroupLayout) =>
      dev.createComputePipeline({
        layout: dev.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module, entryPoint },
      });

    this.pPhysics = cp(sim, "physics_step", this.simLayout);
    this.pBuildRender = cp(sim, "build_render", this.simLayout);
    this.pGather = cp(sim, "gather", this.simLayout);
    this.pMlp = cp(sim, "mlp_apply", this.simLayout);
    this.pPreprocess = cp(render, "preprocess", this.preLayout);
    for (const e of ["clear_hist", "histogram", "scan_blocks", "scan_top", "add_offsets",
                     "scatter"]) this.pSort[e] = cp(sort, e, this.sortLayout);

    this.pSplat = dev.createRenderPipeline({
      layout: dev.createPipelineLayout({ bindGroupLayouts: [this.splatLayout] }),
      vertex: { module: splat, entryPoint: "vs" },
      fragment: {
        module: splat, entryPoint: "fs",
        targets: [{
          format: this.format,
          blend: {
            color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
            alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
          },
        }],
      },
      primitive: { topology: "triangle-strip" },
    });
  }

  /** Bind groups reference scene-sized buffers — rebuilt on every scene switch. */
  private createBindGroups(): void {
    const dev = this.device;
    this.bgSim = dev.createBindGroup({
      layout: this.simLayout,
      entries: [
        { binding: 0, resource: { buffer: this.bufSimU } },
        { binding: 1, resource: { buffer: this.bufStatic } },
        { binding: 2, resource: { buffer: this.bufDyn } },
        { binding: 3, resource: { buffer: this.bufState } },
        { binding: 4, resource: { buffer: this.bufRender } },
        { binding: 5, resource: { buffer: this.bufMeta } },
        { binding: 6, resource: { buffer: this.bufWeights } },
      ],
    });
    this.bgPre = dev.createBindGroup({
      layout: this.preLayout,
      entries: [
        { binding: 0, resource: { buffer: this.bufCamU } },
        { binding: 1, resource: { buffer: this.bufRender } },
        { binding: 2, resource: { buffer: this.bufInstances } },
        { binding: 3, resource: { buffer: this.bufKeys } },
        { binding: 4, resource: { buffer: this.bufMeta } },
      ],
    });
    this.bgSort = dev.createBindGroup({
      layout: this.sortLayout,
      entries: [
        { binding: 0, resource: { buffer: this.bufHist } },
        { binding: 1, resource: { buffer: this.bufBlockSums } },
        { binding: 2, resource: { buffer: this.bufKeys } },
        { binding: 3, resource: { buffer: this.bufOrder } },
        { binding: 4, resource: { buffer: this.bufMeta } },
      ],
    });
    this.bgSplat = dev.createBindGroup({
      layout: this.splatLayout,
      entries: [
        { binding: 0, resource: { buffer: this.bufCamU } },
        { binding: 1, resource: { buffer: this.bufInstances } },
        { binding: 2, resource: { buffer: this.bufOrder } },
      ],
    });
  }

  private writeSimUniforms(collider: Collider, params: SimParams, mode: Mode): void {
    const f = new Float32Array(24);
    const u = new Uint32Array(f.buffer);
    f.set(collider.center, 0);
    f[3] = collider.radius;
    f.set(collider.velocity, 4);
    u[7] = this.frame;
    f[8] = params.gravityY; f[9] = params.kSpring; f[10] = params.damping;
    f[11] = params.restitution; f[12] = params.friction; f[13] = params.activateMargin;
    f[14] = params.kStretch; f[15] = params.stretchMax; f[16] = params.kRelax;
    f[17] = params.clampRel; f[18] = params.scaleMin; f[19] = params.scaleMax;
    f[20] = params.interactionMult; f[21] = params.dt;
    u[22] = this.n;
    u[23] = mode === Mode.Hybrid && this.hasWeights ? 1 : 0;
    this.device.queue.writeBuffer(this.bufSimU, 0, f);
  }

  private writeCamUniforms(camera: OrbitCamera): void {
    const w = this.canvas.width, h = this.canvas.height;
    const aspect = w / h;
    const view = camera.view();
    const vp = camera.viewProj(aspect);
    const tanY = camera.tanFovY();
    const tanX = tanY * aspect;
    const buf = new Float32Array(44);
    buf.set(view, 0);
    buf.set(vp, 16);
    buf[32] = w; buf[33] = h;
    buf[34] = 0.5 * h / tanY; buf[35] = 0.5 * h / tanY;   // focal px (fx = fy)
    buf[36] = 0.02; buf[37] = camera.distance * 4.0;      // depth key range
    buf[38] = tanX; buf[39] = tanY;
    new Uint32Array(buf.buffer)[40] = this.n;
    this.device.queue.writeBuffer(this.bufCamU, 0, buf);
  }

  /** Encodes preprocess + counting sort + indirect-args copy for the current
   *  render buffers. Must run after any pass that mutates them. */
  private encodePrepSort(enc: GPUCommandEncoder,
                         timestampWrites?: GPUComputePassTimestampWrites): void {
    const wg = Math.ceil(this.n / 256);
    const pass = enc.beginComputePass({ timestampWrites, label: "prep+sort" });
    pass.setBindGroup(0, this.bgPre);
    pass.setPipeline(this.pPreprocess);
    pass.dispatchWorkgroups(wg);
    pass.setBindGroup(0, this.bgSort);
    pass.setPipeline(this.pSort["clear_hist"]);
    pass.dispatchWorkgroups(256);
    pass.setPipeline(this.pSort["histogram"]);
    pass.dispatchWorkgroups(wg);
    pass.setPipeline(this.pSort["scan_blocks"]);
    pass.dispatchWorkgroups(256);
    pass.setPipeline(this.pSort["scan_top"]);
    pass.dispatchWorkgroups(1);
    pass.setPipeline(this.pSort["add_offsets"]);
    pass.dispatchWorkgroups(256);
    pass.setPipeline(this.pSort["scatter"]);
    pass.dispatchWorkgroups(wg);
    pass.end();
    enc.copyBufferToBuffer(this.bufMeta, 4, this.bufIndirect, 4, 4);
  }

  private encodeDraw(enc: GPUCommandEncoder, view: GPUTextureView, clear: boolean,
                     scissor: [number, number, number, number] | null,
                     timestampWrites?: GPURenderPassTimestampWrites): void {
    const pass = enc.beginRenderPass({
      colorAttachments: [{
        view, loadOp: clear ? "clear" : "load", storeOp: "store",
        clearValue: { r: 0.043, g: 0.055, b: 0.075, a: 1 },
      }],
      timestampWrites,
    });
    if (scissor) pass.setScissorRect(...scissor);
    pass.setPipeline(this.pSplat);
    pass.setBindGroup(0, this.bgSplat);
    pass.drawIndirect(this.bufIndirect, 0);
    pass.end();
  }

  private acquireTargetView(): GPUTextureView {
    if (this.presentMode === "canvas") return this.context.getCurrentTexture().createView();
    const w = this.canvas.width, h = this.canvas.height;
    if (!this.offTexture || this.offW !== w || this.offH !== h) {
      this.offTexture?.destroy();
      this.offTexture = this.device.createTexture({
        size: [w, h], format: this.format,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      this.bufPresent?.destroy();
      const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
      this.bufPresent = this.device.createBuffer({
        size: bytesPerRow * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      this.offW = w;
      this.offH = h;
    }
    return this.offTexture.createView();
  }

  /**
   * Renders one frame. With `compare` set, the same simulation state is drawn
   * twice into one frame: physics-only left of `splitFrac`, physics+ML right
   * of it (the ML pass composes residuals onto the render buffers in between).
   */
  renderFrame(camera: OrbitCamera, collider: Collider, params: SimParams, mode: Mode,
              compare = false, splitFrac = 0.5): boolean {
    // Backpressure for the readback path: without it we would submit frames far
    // faster than a software GPU completes them and the queue grows unboundedly
    // (canvas presentation has this pacing built in).
    if (this.presentMode === "readback" && this.presentBusy) return false;

    const dev = this.device;
    const n = this.n;
    const wg = Math.ceil(n / 256);
    if (compare && !this.hasWeights) compare = false;

    this.writeSimUniforms(collider, params, compare ? Mode.Hybrid : mode);
    this.writeCamUniforms(camera);

    const enc = dev.createCommandEncoder();
    enc.clearBuffer(this.bufMeta, 0, (META_HEADER + GRID_CELLS) * 4);

    const ts = (i: number): GPUComputePassTimestampWrites | undefined =>
      this.querySet && !compare
        ? { querySet: this.querySet, beginningOfPassWriteIndex: i * 2,
            endOfPassWriteIndex: i * 2 + 1 }
        : undefined;

    const dynamic = compare || mode !== Mode.Static;
    {
      const pass = enc.beginComputePass({ timestampWrites: ts(0), label: "sim" });
      pass.setBindGroup(0, this.bgSim);
      if (dynamic) {
        pass.setPipeline(this.pPhysics);
        for (let s = 0; s < params.substeps; s++) pass.dispatchWorkgroups(wg);
      }
      pass.setPipeline(this.pBuildRender);
      pass.dispatchWorkgroups(wg);
      if (dynamic) {
        pass.setPipeline(this.pGather);
        pass.dispatchWorkgroups(wg);
      }
      pass.end();
    }

    let doPresentReadback = false;
    const finishTarget = () => {
      if (this.presentMode === "readback" && !this.presentBusy && this.offTexture) {
        const bytesPerRow = Math.ceil((this.offW * 4) / 256) * 256;
        enc.copyTextureToBuffer({ texture: this.offTexture },
          { buffer: this.bufPresent!, bytesPerRow }, [this.offW, this.offH]);
        doPresentReadback = true;
      }
    };

    if (compare) {
      // A: physics-only state (render buffers hold the raw physics state)
      const view = this.acquireTargetView();
      const w = this.canvas.width, h = this.canvas.height;
      const splitX = Math.min(w - 1, Math.max(1, Math.floor(w * splitFrac)));
      this.encodePrepSort(enc);
      this.encodeDraw(enc, view, true, [0, 0, splitX, h]);
      // B: compose ML residuals onto the same state, re-emit instances, draw right
      enc.clearBuffer(this.bufMeta, 4, 4);  // reset visible counter
      {
        const pass = enc.beginComputePass({ label: "ml" });
        pass.setBindGroup(0, this.bgSim);
        pass.setPipeline(this.pMlp);
        pass.dispatchWorkgroups(Math.ceil(n / 64));
        pass.end();
      }
      this.encodePrepSort(enc);
      this.encodeDraw(enc, view, false, [splitX, 0, w - splitX, h]);
      finishTarget();
    } else {
      {
        const pass = enc.beginComputePass({ timestampWrites: ts(1), label: "ml" });
        if (mode === Mode.Hybrid && this.hasWeights) {
          pass.setBindGroup(0, this.bgSim);
          pass.setPipeline(this.pMlp);
          pass.dispatchWorkgroups(Math.ceil(n / 64));
        }
        pass.end();
      }
      this.encodePrepSort(enc, ts(2));
      const view = this.acquireTargetView();
      this.encodeDraw(enc, view, true, null,
        this.querySet && !compare
          ? { querySet: this.querySet, beginningOfPassWriteIndex: 6, endOfPassWriteIndex: 7 }
          : undefined);
      finishTarget();
    }

    const wantTimings = this.querySet && !compare && !this.readbackBusy && this.frame % 10 === 0;
    if (wantTimings) {
      enc.resolveQuerySet(this.querySet!, 0, 8, this.bufQuery, 0);
      enc.copyBufferToBuffer(this.bufQuery, 0, this.bufQueryRead, 0, 64);
    }
    const wantStats = !this.readbackBusy && this.frame % 10 === 0;
    if (wantStats) enc.copyBufferToBuffer(this.bufMeta, 0, this.bufReadback, 0, 12);

    dev.queue.submit([enc.finish()]);

    if (doPresentReadback) {
      this.presentBusy = true;
      const w = this.offW, h = this.offH;
      const bytesPerRow = Math.ceil((w * 4) / 256) * 256;
      this.bufPresent!.mapAsync(GPUMapMode.READ).then(() => {
        const src = new Uint8Array(this.bufPresent!.getMappedRange());
        const img = this.ctx2d!.createImageData(w, h);
        for (let row = 0; row < h; row++)
          img.data.set(src.subarray(row * bytesPerRow, row * bytesPerRow + w * 4), row * w * 4);
        this.bufPresent!.unmap();
        // rgba8unorm with premultiplied dark background; alpha to opaque for 2D blit
        for (let i = 3; i < img.data.length; i += 4) img.data[i] = 255;
        this.ctx2d!.putImageData(img, 0, 0);
        this.presentBusy = false;
      }).catch(() => { this.presentBusy = false; });
    }

    if (wantStats) {
      this.readbackBusy = true;
      const done: Promise<void>[] = [this.bufReadback.mapAsync(GPUMapMode.READ)];
      if (wantTimings) done.push(this.bufQueryRead.mapAsync(GPUMapMode.READ));
      Promise.all(done).then(() => {
        const counts = new Uint32Array(this.bufReadback.getMappedRange().slice(0));
        this.bufReadback.unmap();
        this.stats.affected = counts[0];
        this.stats.visible = counts[1];
        this.stats.near = counts[2];
        if (wantTimings) {
          const q = new BigUint64Array(this.bufQueryRead.getMappedRange().slice(0));
          this.bufQueryRead.unmap();
          const ms = (a: number, b: number) => Number(q[b] - q[a]) / 1e6;
          const ema = (prev: number, v: number) => prev === 0 ? v : prev * 0.9 + v * 0.1;
          this.gpuMs.sim = ema(this.gpuMs.sim, ms(0, 1));
          this.gpuMs.ml = ema(this.gpuMs.ml, ms(2, 3));
          this.gpuMs.prep = ema(this.gpuMs.prep, ms(4, 5));
          this.gpuMs.render = ema(this.gpuMs.render, ms(6, 7));
          this.stats.gpuMs = this.gpuMs;
        }
        this.readbackBusy = false;
      }).catch(() => { this.readbackBusy = false; });
    }
    this.frame++;
    return true;
  }
}
