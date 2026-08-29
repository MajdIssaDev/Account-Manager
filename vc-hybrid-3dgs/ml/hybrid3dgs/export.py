"""Exports a trained run to the runtime weight blob (docs/design.md section 4):

  weights/weights.bin   little-endian f16, layer-major (W [out,in] row-major, b)
  weights/meta.json     format, layers, clamps, feature + physics constants

Both the CUDA and the WGSL runtimes consume these files unchanged.

Usage:
  python -m hybrid3dgs.export --run runs/mlp --out ../weights
"""

from __future__ import annotations

import argparse
import json
import pathlib

import numpy as np
import torch

from .model import ResidualMLP
from .params import (CLAMP_D_LOG_SCALE, CLAMP_D_MU, CLAMP_D_QUAT, CLAMP_D_SH_DC,
                     FEAT_POS_SCALE, FEAT_VEL_SCALE, MLP_LAYERS, MLP_PARAM_COUNT,
                     SimParams)


def export_weights(model: ResidualMLP, out_dir: pathlib.Path) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    flat = model.flat_parameters().to(torch.float16).numpy()
    assert flat.size == MLP_PARAM_COUNT, flat.size
    (out_dir / "weights.bin").write_bytes(flat.tobytes())
    meta = {
        "format": "h3d-mlp-1",
        "layers": [[i, o] for i, o in MLP_LAYERS],
        "activation": "relu",
        "dtype": "f16",
        "param_count": MLP_PARAM_COUNT,
        "out_clamp": {
            "d_mu": CLAMP_D_MU,
            "d_log_scale": CLAMP_D_LOG_SCALE,
            "d_quat": CLAMP_D_QUAT,
            "d_sh_dc": CLAMP_D_SH_DC,
        },
        "features": {"pos_scale": FEAT_POS_SCALE, "vel_scale": FEAT_VEL_SCALE},
        "physics": SimParams().to_dict(),
    }
    (out_dir / "meta.json").write_text(json.dumps(meta, indent=2))
    print(f"wrote {out_dir}/weights.bin ({flat.size} f16 params) and meta.json")


def load_weights_blob(path: pathlib.Path) -> torch.Tensor:
    """Dequantizes weights.bin back to a float32 flat tensor."""
    raw = np.frombuffer(path.read_bytes(), dtype=np.float16)
    assert raw.size == MLP_PARAM_COUNT, f"bad blob size {raw.size}"
    return torch.from_numpy(raw.astype(np.float32))


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--run", type=pathlib.Path, required=True)
    ap.add_argument("--out", type=pathlib.Path, required=True)
    ap.add_argument("--checkpoint", default="model.pt",
                    help="model.pt or model_image_ft.pt")
    args = ap.parse_args()

    model = ResidualMLP()
    model.load_state_dict(torch.load(args.run / args.checkpoint, map_location="cpu",
                                     weights_only=True))
    export_weights(model, args.out)


if __name__ == "__main__":
    main()
