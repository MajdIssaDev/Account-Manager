import pathlib

import torch

from hybrid3dgs.export import export_weights, load_weights_blob
from hybrid3dgs.model import OUT_SCALE, ResidualMLP
from hybrid3dgs.params import MLP_IN, MLP_OUT, MLP_PARAM_COUNT


def test_param_count():
    model = ResidualMLP()
    assert model.flat_parameters().numel() == MLP_PARAM_COUNT == 22188


def test_zero_init_last_layer_gives_zero_residuals():
    model = ResidualMLP()
    feats = torch.randn(16, MLP_IN)
    assert torch.all(model.residuals(feats) == 0)


def test_flat_roundtrip():
    model = ResidualMLP()
    for layer in model.net:
        if isinstance(layer, torch.nn.Linear):
            torch.nn.init.normal_(layer.weight, std=0.2)
            torch.nn.init.normal_(layer.bias, std=0.1)
    flat = model.flat_parameters()
    clone = ResidualMLP()
    clone.load_flat_parameters(flat)
    feats = torch.randn(8, MLP_IN)
    assert torch.allclose(model(feats), clone(feats))


def test_export_blob_roundtrip(tmp_path: pathlib.Path):
    model = ResidualMLP()
    for layer in model.net:
        if isinstance(layer, torch.nn.Linear):
            torch.nn.init.uniform_(layer.weight, -0.3, 0.3)
            torch.nn.init.uniform_(layer.bias, -0.1, 0.1)
    export_weights(model, tmp_path)
    assert (tmp_path / "weights.bin").stat().st_size == MLP_PARAM_COUNT * 2
    assert (tmp_path / "meta.json").exists()

    clone = ResidualMLP()
    clone.load_flat_parameters(load_weights_blob(tmp_path / "weights.bin"))
    feats = torch.randn(32, MLP_IN)
    # f16 quantization error stays small for raw outputs
    assert torch.allclose(model(feats), clone(feats), atol=2e-2)
    assert clone(feats).shape == (32, MLP_OUT)


def test_residual_clamps():
    model = ResidualMLP()
    for layer in model.net:
        if isinstance(layer, torch.nn.Linear):
            torch.nn.init.normal_(layer.weight, std=3.0)  # saturate tanh
            torch.nn.init.normal_(layer.bias, std=3.0)
    res = model.residuals(torch.randn(64, MLP_IN))
    assert torch.all(res.abs() <= OUT_SCALE + 1e-6)
