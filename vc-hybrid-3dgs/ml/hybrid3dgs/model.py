"""Residual MLP (docs/design.md section 4): 24 -> 96 -> 96 -> 96 -> 12, ReLU,
linear head, zero-initialized last layer so training starts from "no residual".
"""

from __future__ import annotations

import torch
from torch import nn

from .params import (CLAMP_D_LOG_SCALE, CLAMP_D_MU, CLAMP_D_QUAT, CLAMP_D_SH_DC,
                     MLP_HIDDEN, MLP_IN, MLP_OUT)

OUT_SCALE = torch.tensor(
    [CLAMP_D_MU] * 3 + [CLAMP_D_LOG_SCALE] * 3 + [CLAMP_D_QUAT] * 3 + [CLAMP_D_SH_DC] * 3,
    dtype=torch.float32,
)


class ResidualMLP(nn.Module):
    def __init__(self) -> None:
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(MLP_IN, MLP_HIDDEN), nn.ReLU(),
            nn.Linear(MLP_HIDDEN, MLP_HIDDEN), nn.ReLU(),
            nn.Linear(MLP_HIDDEN, MLP_HIDDEN), nn.ReLU(),
            nn.Linear(MLP_HIDDEN, MLP_OUT),
        )
        last = self.net[-1]
        nn.init.zeros_(last.weight)
        nn.init.zeros_(last.bias)

    def forward(self, feats: torch.Tensor) -> torch.Tensor:
        """Raw (pre-tanh) outputs, [B, 12]."""
        return self.net(feats)

    def normalized(self, feats: torch.Tensor) -> torch.Tensor:
        """tanh-squashed outputs in [-1, 1] — the quantity supervised against the
        pre-normalized golden residuals."""
        return torch.tanh(self.forward(feats))

    def residuals(self, feats: torch.Tensor) -> torch.Tensor:
        """Physical residuals (d_mu, d_log_scale, d_quat, d_sh_dc), [B, 12]."""
        return self.normalized(feats) * OUT_SCALE.to(feats.device)

    def flat_parameters(self) -> torch.Tensor:
        """Layer-major flat parameter vector matching weights.bin layout
        (W [out,in] row-major then bias, per layer)."""
        chunks = []
        for layer in self.net:
            if isinstance(layer, nn.Linear):
                chunks.append(layer.weight.detach().reshape(-1))
                chunks.append(layer.bias.detach().reshape(-1))
        return torch.cat(chunks)

    def load_flat_parameters(self, flat: torch.Tensor) -> None:
        off = 0
        for layer in self.net:
            if isinstance(layer, nn.Linear):
                w_n = layer.weight.numel()
                layer.weight.data.copy_(flat[off:off + w_n].reshape(layer.weight.shape))
                off += w_n
                b_n = layer.bias.numel()
                layer.bias.data.copy_(flat[off:off + b_n])
                off += b_n
        assert off == flat.numel(), "flat parameter count mismatch"
