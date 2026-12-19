"""半精度（AMP）训练：不适合的显卡直接用全精度；半精度出异常损失时改全精度接着训；
YOLOX 标签分配遇到 NaN 预测不报错（CUDA 上会变成整个进程都废掉的断言）。

运行：python -m unittest discover -s worker/tests
后两组要真的 torch / torchvision，CPU 上就能跑，第一次会下载 YOLOX-Nano 预训练权重。
"""

import contextlib
import tempfile
import types
import unittest
from contextlib import redirect_stdout
from io import StringIO
from pathlib import Path
from unittest import mock

from xlabel_worker import train


def real_torch() -> bool:
    try:
        import torch
    except ImportError:
        return False
    return isinstance(getattr(torch, "__version__", None), str)


CUDA = types.SimpleNamespace(type="cuda")
CPU = types.SimpleNamespace(type="cpu")


class AmpGpuTest(unittest.TestCase):
    def test_cards_without_amp(self):
        for name in (
            "NVIDIA GeForce GTX 1660",
            "NVIDIA GeForce GTX 1660 SUPER",
            "NVIDIA GeForce GTX 1660 Ti",
            "NVIDIA GeForce GTX 1650",
            "NVIDIA GeForce GTX 1650 Ti with Max-Q Design",
            "NVIDIA GeForce GTX 1630",
            "Quadro T1000",
            "Quadro T2000 with Max-Q Design",
            "NVIDIA T600",
            "NVIDIA T400 4GB",
            "NVIDIA T1200 Laptop GPU",
        ):
            self.assertFalse(train.amp_ok(name), name)

    def test_cards_with_amp(self):
        for name in (
            "NVIDIA GeForce RTX 3060",
            "NVIDIA GeForce RTX 2080 Ti",
            "NVIDIA GeForce RTX 4060 Ti",
            "NVIDIA GeForce RTX 5090",
            "Tesla T4",
            "Quadro RTX 4000",
            "NVIDIA RTX A2000 12GB",
            "NVIDIA RTX A4000",
            "NVIDIA A100-SXM4-80GB",
            "",
        ):
            self.assertTrue(train.amp_ok(name), name)

    def want(self, device, gpu="NVIDIA GeForce RTX 3060", cfg=None, state=None):
        logs = []
        with mock.patch.object(train, "device_name", lambda d: gpu), mock.patch.object(train, "log", logs.append):
            return train.want_amp(device, cfg or {}, state), logs

    def test_want_amp(self):
        self.assertEqual(self.want(CPU), (False, []))
        self.assertEqual(self.want(CUDA), (True, []))
        # 老断点没有 amp 字段：照常用半精度
        self.assertEqual(self.want(CUDA, state={"epoch": 1}), (True, []))
        self.assertEqual(self.want(CUDA, state={"amp": True}), (True, []))

    def test_gtx16_full_precision(self):
        use, logs = self.want(CUDA, gpu="NVIDIA GeForce GTX 1660")
        self.assertFalse(use)
        self.assertEqual(len(logs), 1)
        self.assertIn("GTX 1660", logs[0])

    def test_after_fallback(self):
        # 断点里记着已改全精度（继续训练），或者同一次训练里显存不够重训
        for cfg, state in (({}, {"amp": False}), ({"amp": False}, None)):
            use, logs = self.want(CUDA, cfg=cfg, state=state)
            self.assertFalse(use)
            self.assertEqual(len(logs), 1)


@unittest.skipUnless(real_torch(), "需要 torch")
class YoloxNanAssignTest(unittest.TestCase):
    """预测里有 NaN 时，标签分配不报错，损失是非有限值（训练循环会跳过这一批）"""

    def forward_with_nan(self, part: str):
        import torch

        from xlabel_worker.yolox_det import build_net

        torch.manual_seed(0)
        net = build_net("yolox_nano", 2)
        net.train()
        for conv in getattr(net.head, part):
            conv.bias.data.fill_(float("nan"))
        imgs = torch.rand(2, 3, 64, 64)
        targets = torch.zeros(2, 120, 5)
        targets[:, 0] = torch.tensor([0.0, 32.0, 32.0, 20.0, 20.0])
        targets[1, 1] = torch.tensor([1.0, 16.0, 40.0, 12.0, 18.0])
        return net(imgs, targets)["total_loss"]

    def test_nan_cls(self):
        import torch

        self.assertFalse(torch.isfinite(self.forward_with_nan("cls_preds")))

    def test_nan_obj(self):
        import torch

        self.assertFalse(torch.isfinite(self.forward_with_nan("obj_preds")))

    def test_nan_box(self):
        import torch

        self.assertFalse(torch.isfinite(self.forward_with_nan("reg_preds")))


@unittest.skipUnless(real_torch(), "需要 torch")
class AmpFallbackTest(unittest.TestCase):
    """半精度连续出异常损失：改全精度接着训，断点记下来，继续训练也用全精度"""

    def test_fallback_then_resume(self):
        import torch

        from test_yolox_smoke import CLASSES, make_dataset
        from xlabel_worker import models
        from xlabel_worker.yolox_det import YoloxTask

        real_want = train.want_amp
        real_loss = YoloxTask.loss
        calls = {"n": 0}

        def nan_first(self, *a, **kw):
            # 前 3 批算出 NaN，相当于半精度溢出
            calls["n"] += 1
            loss = real_loss(self, *a, **kw)
            return loss * float("nan") if calls["n"] <= train.AMP_BAD_LIMIT else loss

        @contextlib.contextmanager
        def patched(logs):
            # 假装是一张能用半精度的 NVIDIA 显卡；CPU 上不真的开 autocast
            with mock.patch.object(train, "want_amp", lambda d, c, s: real_want(CUDA, c, s)), mock.patch.object(
                train, "device_name", lambda d: "NVIDIA GeForce RTX 3060"
            ), mock.patch.object(train.torch, "autocast", lambda *a, **kw: contextlib.nullcontext()), mock.patch.object(
                YoloxTask, "loss", nan_first
            ), mock.patch.object(train, "log", logs.append), redirect_stdout(StringIO()):
                yield

        with tempfile.TemporaryDirectory() as tmp:
            tmp = Path(tmp)
            make_dataset(tmp / "ds", n_train=12, n_val=2)
            out = tmp / "run"
            cfg = {
                "dataset": str(tmp / "ds"), "out": str(out), "model": "yolox_nano", "classes": CLASSES,
                "epochs": 2, "img_size": 160, "batch": 4, "lr": 0.01, "device": "cpu", "workers": 0,
            }
            real_save = models.save

            def save_then_stop(path, *a, **kw):
                real_save(path, *a, **kw)
                if Path(path).name == "last.pt":
                    (out / "STOP").write_text("")

            logs = []
            with patched(logs), mock.patch.object(train.models, "save", save_then_stop):
                train.run(dict(cfg))
            fallback = train.tr("半精度训练连续 {n} 批出现异常损失，已改用全精度接着训练", n=train.AMP_BAD_LIMIT)
            self.assertIn(fallback, logs)
            state = torch.load(out / "resume.pt", map_location="cpu", weights_only=False)
            self.assertIs(state["amp"], False)
            (out / "STOP").unlink()

            logs = []
            with patched(logs):
                train.run({**cfg, "resume": True})
            self.assertIn(train.tr("之前半精度训练出现过异常损失，这次直接用全精度训练"), logs)
            self.assertNotIn(fallback, logs)
            self.assertTrue((out / "eval.json").exists())


if __name__ == "__main__":
    unittest.main()
