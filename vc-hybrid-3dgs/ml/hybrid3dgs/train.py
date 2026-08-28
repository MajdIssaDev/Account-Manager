"""Trains the residual MLP on rollout data (state-space distillation).

Loss (docs/design.md section 5):
  L1(tanh(out)[:, :9], target_residual)          # normalized state residuals
  + lambda_resid * mean(|tanh(out)|)             # ML corrects, never replaces
  + lambda_temp * ||tanh(out_t) - tanh(out_t1)||^2  (same splat, consecutive frames)

Usage:
  python -m hybrid3dgs.train --data data/rollouts --out runs/mlp
  python -m hybrid3dgs.train ... --image-loss    # optional finetune, needs CUDA+gsplat
"""

from __future__ import annotations

import argparse
import json
import pathlib
import time

import torch

from .dataset import load_rollouts, split_trajectories
from .model import ResidualMLP


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--data", type=pathlib.Path, required=True)
    ap.add_argument("--out", type=pathlib.Path, required=True)
    ap.add_argument("--epochs", type=int, default=30)
    ap.add_argument("--batch", type=int, default=8192)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--lambda-resid", type=float, default=0.01)
    ap.add_argument("--lambda-temp", type=float, default=0.1)
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--image-loss", action="store_true",
                    help="experimental appearance finetune via gsplat (CUDA only)")
    args = ap.parse_args()

    torch.manual_seed(args.seed)
    device = "cuda" if torch.cuda.is_available() else "cpu"

    train_dirs, val_dirs = split_trajectories(args.data)
    train = load_rollouts(args.data, train_dirs)
    val = load_rollouts(args.data, val_dirs) if val_dirs else None
    print(f"train rows {len(train)} (temporal pairs {train.pair_a.numel()}), "
          f"val rows {len(val) if val else 0}, device {device}")

    model = ResidualMLP().to(device)
    opt = torch.optim.Adam(model.parameters(), lr=args.lr)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=args.epochs)

    feats = train.features.to(device)
    targets = train.targets.to(device)
    pair_a = train.pair_a.to(device)
    pair_b = train.pair_b.to(device)

    def eval_val() -> tuple[float, float]:
        if val is None:
            return float("nan"), float("nan")
        with torch.no_grad():
            out = model.normalized(val.features.to(device))
            l1 = torch.mean(torch.abs(out[:, :9] - val.targets.to(device))).item()
            baseline = torch.mean(torch.abs(val.targets)).item()  # physics-only
        return l1, baseline

    rows = len(train)
    t_start = time.time()
    best_val = float("inf")
    best_state = None
    for epoch in range(args.epochs):
        model.train()
        perm = torch.randperm(rows, device=device)
        epoch_loss, n_batches = 0.0, 0
        for start in range(0, rows, args.batch):
            sel = perm[start:start + args.batch]
            out = model.normalized(feats[sel])
            loss = torch.mean(torch.abs(out[:, :9] - targets[sel]))
            loss = loss + args.lambda_resid * torch.mean(torch.abs(out))
            if pair_a.numel():
                psel = torch.randint(0, pair_a.numel(), (min(args.batch, pair_a.numel()),),
                                     device=device)
                oa = model.normalized(feats[pair_a[psel]])
                ob = model.normalized(feats[pair_b[psel]])
                loss = loss + args.lambda_temp * torch.mean((oa - ob) ** 2)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            opt.step()
            epoch_loss += loss.item()
            n_batches += 1
        sched.step()
        val_l1, baseline = eval_val()
        marker = ""
        if val is None or val_l1 < best_val:
            best_val = val_l1
            best_state = {k: v.detach().clone() for k, v in model.state_dict().items()}
            marker = "  *best*"
        print(f"epoch {epoch + 1:3d}/{args.epochs}  train {epoch_loss / n_batches:.5f}  "
              f"val L1 {val_l1:.5f}  physics-only baseline {baseline:.5f}  "
              f"({time.time() - t_start:.0f}s){marker}")

    args.out.mkdir(parents=True, exist_ok=True)
    if best_state is not None:
        model.load_state_dict(best_state)
    torch.save(model.state_dict(), args.out / "model.pt")
    (args.out / "config.json").write_text(json.dumps(vars(args), indent=2, default=str))
    print(f"saved {args.out}/model.pt")

    if args.image_loss:
        from .train_image import finetune_appearance
        finetune_appearance(model, args.data, args.out, device)


if __name__ == "__main__":
    main()
