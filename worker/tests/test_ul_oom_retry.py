"""Ultralytics 训练时显存或内存不够：自动批大小按实际用的减半；从断点继续时调小批大小接着训，不从头重训。

用假的 YOLO 代替真正的训练，不需要装 ultralytics。
运行：python -m unittest discover -s worker/tests
"""

import sys
import tempfile
import types
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import torch  # noqa: F401  先导入：mock.patch.dict 退出时会删掉测试里新导入的模块

from xlabel_worker import train, ul_train  # noqa: F401

try:
    import ultralytics  # noqa: F401

    HAS_ULTRA = True
except Exception:
    HAS_ULTRA = False

CPU_OOM = RuntimeError(
    "[enforce fail at alloc_cpu.cpp:121] data. DefaultCPUAllocator: not enough memory: you tried to allocate 471859200 bytes."
)


class _Finish(Exception):
    """假训练最后一次调用抛出，让 run() 停在训练之后（不导出、不评估）"""


class FakeYOLO:
    script: list = []  # 每次 train() 的表现：{"used": 实际批大小, "err": 抛出的异常}
    calls: list = []  # (权重, train() 的参数)

    def __init__(self, weights, task=None):
        self.weights = weights
        self.task = task
        self.cbs = {}

    def add_callback(self, name, fn):
        self.cbs.setdefault(name, []).append(fn)

    def train(self, **kw):
        FakeYOLO.calls.append((self.weights, kw))
        step = FakeYOLO.script.pop(0)
        trainer = SimpleNamespace(batch_size=step.get("used", 0), epoch=0, train_loader=[0, 0], tloss=None)
        for name in ("on_pretrain_routine_end", "on_train_epoch_start"):
            for fn in self.cbs.get(name, []):
                fn(trainer)
        raise step.get("err") or _Finish()


class UlOomRetryTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.out = Path(self.tmp.name) / "run"
        self.last = self.out / "native" / "weights" / "last.pt"

    def tearDown(self):
        self.tmp.cleanup()

    def run_with(self, script, batch=0, resume=False, takes_batch=True):
        FakeYOLO.script = list(script)
        FakeYOLO.calls = []
        events = []
        fake = types.ModuleType("ultralytics")
        fake.YOLO = FakeYOLO
        cfg = {"out": str(self.out), "dataset": str(self.out), "task": "segment", "model": "yolo11s-seg.pt",
               "classes": ["a"], "epochs": 3, "img_size": 960, "batch": batch, "device": "cpu", "resume": resume}
        with mock.patch.dict(sys.modules, {"ultralytics": fake}), \
                mock.patch.object(ul_train, "_prepare_data", lambda *a: "data.yaml"), \
                mock.patch.object(ul_train, "_forward_logs", lambda: None), \
                mock.patch.object(ul_train, "resolve_model", lambda m: m), \
                mock.patch.object(ul_train, "_resume_takes_batch", lambda: takes_batch), \
                mock.patch.object(ul_train, "emit", lambda kind, **f: events.append((kind, f))), \
                mock.patch.object(ul_train, "log", lambda m: None):
            with self.assertRaises(_Finish):
                ul_train.run(cfg)
        return FakeYOLO.calls, [f for k, f in events if k == "batch"]

    def make_last(self):
        self.last.parent.mkdir(parents=True, exist_ok=True)
        self.last.write_bytes(b"ckpt")

    def test_auto_batch_halves_actual(self):
        # 自动批大小（0）在 CPU 上实际用 16，内存不够要调到 8，不能因为设的是 0 就不调
        calls, ev = self.run_with([{"used": 16, "err": CPU_OOM}, {"used": 8}])
        self.assertEqual([kw["batch"] for _, kw in calls], [-1, 8])
        self.assertEqual(ev, [{"batch": 8, "was": 16}])

    def test_auto_batch_unknown_falls_back_to_16(self):
        # 还没开始训就爆了、没记到实际批大小：按 Ultralytics 的默认 16 算
        calls, ev = self.run_with([{"used": 0, "err": CPU_OOM}, {}])
        self.assertEqual([kw["batch"] for _, kw in calls], [-1, 8])

    def test_resume_keeps_progress(self):
        # 中断后继续训练爆内存：带上调小的批大小接着从断点训，断点不删
        self.make_last()
        calls, ev = self.run_with([{"used": 16, "err": CPU_OOM}, {"used": 8, "err": CPU_OOM}, {"used": 4}], resume=True)
        self.assertEqual([w for w, _ in calls], [str(self.last)] * 3)
        self.assertEqual([kw for _, kw in calls], [{"resume": True}, {"resume": True, "batch": 8}, {"resume": True, "batch": 4}])
        self.assertEqual(ev, [{"batch": 8, "was": 16, "resumed": True}, {"batch": 4, "was": 8, "resumed": True}])
        self.assertTrue(self.last.exists())

    def test_resume_passes_set_batch(self):
        self.make_last()
        calls, _ = self.run_with([{"used": 6}], batch=6, resume=True)
        self.assertEqual(calls[0][1], {"resume": True, "batch": 6})

    def test_resume_old_ultralytics_restarts(self):
        # 老版本 Ultralytics 从断点继续时改不了批大小：只能调小后从头重训
        self.make_last()
        calls, ev = self.run_with([{"used": 16, "err": CPU_OOM}, {"used": 8}], resume=True, takes_batch=False)
        self.assertEqual(calls[0], (str(self.last), {"resume": True}))
        self.assertEqual(calls[1][0], "yolo11s-seg.pt")
        self.assertEqual(calls[1][1]["batch"], 8)
        self.assertNotIn("resume", calls[1][1])
        self.assertEqual(ev, [{"batch": 8, "was": 16}])
        self.assertFalse(self.last.exists())

    def test_batch_one_not_retried(self):
        with self.assertRaises(RuntimeError):
            self.run_with([{"used": 1, "err": CPU_OOM}], batch=1)

    def test_other_errors_not_retried(self):
        with self.assertRaises(RuntimeError):
            self.run_with([{"used": 16, "err": RuntimeError("训练集是空的")}])

    def test_resume_args(self):
        with mock.patch.object(ul_train, "_resume_takes_batch", lambda: True):
            self.assertEqual(ul_train._resume_args(0), {"resume": True})
            self.assertEqual(ul_train._resume_args(8), {"resume": True, "batch": 8})
        with mock.patch.object(ul_train, "_resume_takes_batch", lambda: False):
            self.assertEqual(ul_train._resume_args(8), {"resume": True})

    @unittest.skipUnless(HAS_ULTRA, "没有安装 ultralytics")
    def test_installed_ultralytics_takes_batch_on_resume(self):
        self.assertTrue(ul_train._resume_takes_batch())


if __name__ == "__main__":
    unittest.main()
