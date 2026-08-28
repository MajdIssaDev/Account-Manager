// GPU counting sort over 16-bit depth keys (docs/design.md section 6):
//   histogram (atomics) -> hierarchical exclusive scan of 65536 bins
//   (256 blocks x 256 bins + top-level block scan) -> atomic scatter.
// 6 dispatches per frame, independent of splat count ordering.

@group(0) @binding(0) var<storage, read_write> hist : array<atomic<u32>>;      // [65536]
@group(0) @binding(1) var<storage, read_write> block_sums : array<atomic<u32>>; // [256]
@group(0) @binding(2) var<storage, read> keys : array<u32>;
@group(0) @binding(3) var<storage, read_write> order : array<u32>;
@group(0) @binding(4) var<storage, read_write> meta_u32 : array<atomic<u32>>;  // [1] = count

const NUM_BINS : u32 = 65536u;

@compute @workgroup_size(256)
fn clear_hist(@builtin(global_invocation_id) gid : vec3u) {
  if (gid.x < NUM_BINS) { atomicStore(&hist[gid.x], 0u); }
  if (gid.x < 256u) { atomicStore(&block_sums[gid.x], 0u); }
}

@compute @workgroup_size(256)
fn histogram(@builtin(global_invocation_id) gid : vec3u) {
  if (gid.x >= atomicLoad(&meta_u32[1])) { return; }
  atomicAdd(&hist[keys[gid.x]], 1u);
}

var<workgroup> scratch : array<u32, 256>;

// Exclusive scan of each 256-bin block; block totals go to block_sums.
@compute @workgroup_size(256)
fn scan_blocks(@builtin(workgroup_id) wg : vec3u, @builtin(local_invocation_id) lid : vec3u) {
  let idx = wg.x * 256u + lid.x;
  scratch[lid.x] = atomicLoad(&hist[idx]);
  workgroupBarrier();
  // Hillis-Steele inclusive scan
  for (var off = 1u; off < 256u; off = off << 1u) {
    var v = scratch[lid.x];
    if (lid.x >= off) { v = v + scratch[lid.x - off]; }
    workgroupBarrier();
    scratch[lid.x] = v;
    workgroupBarrier();
  }
  let inclusive = scratch[lid.x];
  let exclusive = inclusive - atomicLoad(&hist[idx]);
  atomicStore(&hist[idx], exclusive);
  if (lid.x == 255u) { atomicStore(&block_sums[wg.x], inclusive); }
}

// Exclusive scan of the 256 block sums (single workgroup).
@compute @workgroup_size(256)
fn scan_top(@builtin(local_invocation_id) lid : vec3u) {
  scratch[lid.x] = atomicLoad(&block_sums[lid.x]);
  workgroupBarrier();
  for (var off = 1u; off < 256u; off = off << 1u) {
    var v = scratch[lid.x];
    if (lid.x >= off) { v = v + scratch[lid.x - off]; }
    workgroupBarrier();
    scratch[lid.x] = v;
    workgroupBarrier();
  }
  let exclusive = scratch[lid.x] - atomicLoad(&block_sums[lid.x]);
  atomicStore(&block_sums[lid.x], exclusive);
}

@compute @workgroup_size(256)
fn add_offsets(@builtin(workgroup_id) wg : vec3u, @builtin(local_invocation_id) lid : vec3u) {
  let idx = wg.x * 256u + lid.x;
  let base = atomicLoad(&block_sums[wg.x]);
  atomicStore(&hist[idx], atomicLoad(&hist[idx]) + base);
}

// Scatter: hist now holds the running write cursor per bin.
@compute @workgroup_size(256)
fn scatter(@builtin(global_invocation_id) gid : vec3u) {
  if (gid.x >= atomicLoad(&meta_u32[1])) { return; }
  let slot = atomicAdd(&hist[keys[gid.x]], 1u);
  order[slot] = gid.x;
}
