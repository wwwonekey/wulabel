"""参考图提示：示例框坐标换算、对应格子、多个示例合并分数、置信度筛选和去重、推理服务的 refimg 命令。
不需要下载模型（模型部分用假的代替）。

运行：python -m unittest discover -s worker/tests
"""

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path

import torch

from xlabel_worker.assist import from_norm, merge_scores, pick_query, select, to_norm
from xlabel_worker.serve import Predictor


class CoordTest(unittest.TestCase):
    def test_to_norm_square_padded(self):
        # OWLv2：800x400 的图补成 800x800，横竖都除以 800
        self.assertEqual(to_norm([100, 50, 300, 250], 800, 400, True), [0.125, 0.0625, 0.375, 0.3125])
        # 竖图同理，按长边
        self.assertEqual(to_norm([100, 50, 300, 250], 400, 800, True), [0.125, 0.0625, 0.375, 0.3125])

    def test_to_norm_stretched(self):
        # OWL-ViT：直接拉伸成正方形，横竖各除各的
        self.assertEqual(to_norm([100, 50, 300, 250], 800, 400, False), [0.125, 0.125, 0.375, 0.625])

    def test_round_trip(self):
        for square in (True, False):
            b = [37.0, 12.0, 211.5, 199.0]
            n = torch.tensor([to_norm(b, 640, 360, square)])
            back = from_norm(n, 640, 360, square)[0].tolist()
            for x, y in zip(back, b):
                self.assertAlmostEqual(x, y, places=3)

    def test_from_norm_clamps_padding(self):
        # 800x400 补成正方形后，下面一半是补出来的：落在那里的框要裁回图片里
        out = from_norm(torch.tensor([[0.9, 0.4, 1.1, 0.8]]), 800, 400, True)[0].tolist()
        self.assertEqual(out, [720.0, 320.0, 800.0, 400.0])

    def test_from_norm_does_not_modify_input(self):
        n = torch.tensor([[0.1, 0.1, 0.2, 0.2]])
        before = n.clone()
        from_norm(n, 100, 100, True)
        self.assertTrue(torch.equal(n, before))


class PickQueryTest(unittest.TestCase):
    def test_best_iou(self):
        corners = torch.tensor([[0.0, 0.0, 0.5, 0.5], [0.1, 0.1, 0.32, 0.31], [0.6, 0.6, 0.9, 0.9]])
        self.assertEqual(pick_query(torch.tensor([[0.1, 0.1, 0.3, 0.3]]), corners), 1)

    def test_no_overlap_falls_back_to_nearest_center(self):
        corners = torch.tensor([[0.0, 0.0, 0.1, 0.1], [0.5, 0.5, 0.6, 0.6], [0.8, 0.8, 0.9, 0.9]])
        self.assertEqual(pick_query(torch.tensor([[0.62, 0.62, 0.7, 0.7]]), corners), 1)


class MergeAndSelectTest(unittest.TestCase):
    def test_merge_takes_best_query_per_cell(self):
        # 3 个格子、3 个示例：前两个示例是类别 0，第三个是类别 1
        scores = torch.tensor([[0.2, 0.9, 0.1], [0.3, 0.1, 0.7], [0.05, 0.02, 0.01]])
        best, labels = merge_scores(scores, [0, 0, 1])
        self.assertEqual([round(v, 2) for v in best.tolist()], [0.9, 0.7, 0.05])
        self.assertEqual(labels.tolist(), [0, 1, 0])

    def test_threshold(self):
        boxes = torch.tensor([[0, 0, 50, 50], [100, 100, 150, 150.0]])
        r = select(boxes, torch.tensor([0.8, 0.4]), torch.tensor([0, 0]), 0.5)
        self.assertEqual(len(r), 1)
        self.assertEqual(r[0][1:], (0, r[0][2]))
        self.assertAlmostEqual(r[0][2], 0.8, places=5)

    def test_same_class_overlap_removed_other_class_kept(self):
        boxes = torch.tensor([[0, 0, 100, 100], [5, 5, 100, 100], [0, 0, 100, 100.0], [300, 300, 340, 340.0]])
        scores = torch.tensor([0.9, 0.85, 0.7, 0.6])
        labels = torch.tensor([0, 0, 1, 0])
        r = select(boxes, scores, labels, 0.5)
        got = sorted((lbl, round(s, 2)) for _, lbl, s in r)
        # 第二个和第一个同类且几乎重合，去掉；第三个虽然重合但是另一类，保留
        self.assertEqual(got, [(0, 0.6), (0, 0.9), (1, 0.7)])
        # 分数从高到低
        self.assertEqual([round(s, 2) for _, _, s in r], [0.9, 0.7, 0.6])

    def test_part_inside_higher_box_dropped(self):
        # 帽檐那一小块落在整顶帽子的框里：去掉；另一类的同位置框、没被包住的框保留
        boxes = torch.tensor([[0, 0, 100, 60], [60, 30, 100, 60], [60, 30, 100, 60], [90, 50, 160, 90.0]])
        scores = torch.tensor([0.95, 0.7, 0.6, 0.65])
        labels = torch.tensor([0, 0, 1, 0])
        r = select(boxes, scores, labels, 0.5)
        self.assertEqual(sorted((b, lbl) for b, lbl, _ in r), [((0.0, 0.0, 100.0, 60.0), 0), ((60.0, 30.0, 100.0, 60.0), 1), ((90.0, 50.0, 160.0, 90.0), 0)])

    def test_tiny_boxes_dropped(self):
        boxes = torch.tensor([[10, 10, 11, 40], [10, 10, 40, 40.0]])
        r = select(boxes, torch.tensor([0.9, 0.6]), torch.tensor([0, 0]), 0.5)
        self.assertEqual(len(r), 1)
        self.assertEqual(r[0][0], (10.0, 10.0, 40.0, 40.0))

    def test_nothing_passes(self):
        self.assertEqual(select(torch.zeros((0, 4)), torch.zeros(0), torch.zeros(0, dtype=torch.long), 0.5), [])
        boxes = torch.tensor([[0, 0, 50, 50.0]])
        self.assertEqual(select(boxes, torch.tensor([0.1]), torch.tensor([0]), 0.5), [])


class FakeOwl:
    """代替 OWL 模型：查询向量就是示例框本身，检测结果按查询个数造"""

    def __init__(self):
        self.query_cache = {}
        self.embedded = []

    def query_embed(self, path, box):
        self.embedded.append((path, tuple(box)))
        return torch.tensor(box, dtype=torch.float32)

    def detect_by_queries(self, path, queries, q_cls, conf):
        self.last = (queries.shape, list(q_cls), conf)
        return [((10.0, 20.0, 60.0, 90.0), q_cls[-1], 0.876543)]


def run(p: Predictor, req: dict) -> list:
    buf = io.StringIO()
    with redirect_stdout(buf):
        p.refimg(req)
    return [json.loads(x) for x in buf.getvalue().splitlines()]


class ServeRefimgTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.img = Path(self.tmp.name) / "示例.jpg"
        self.img.write_bytes(b"x")
        self.p = Predictor()
        self.owl = FakeOwl()
        self.p._owl = lambda: self.owl

    def tearDown(self):
        self.tmp.cleanup()

    def req(self, **kw):
        r = {
            "refs": [{"path": str(self.img), "box": [1, 2, 30, 40], "cls": 0}, {"path": str(self.img), "box": [50, 50, 80, 90], "cls": 2}],
            "conf": 0.4,
            "seg": False,
            "images": [{"id": 7, "path": str(self.img)}, {"id": 8, "path": str(self.img)}],
        }
        r.update(kw)
        return r

    def test_pred_lines(self):
        out = run(self.p, self.req())
        self.assertEqual([o["type"] for o in out], ["pred", "pred", "done"])
        self.assertEqual(out[0]["id"], 7)
        # 框换成 [x, y, w, h, 类别序号, 分数]
        self.assertEqual(out[0]["boxes"], [[10.0, 20.0, 50.0, 70.0, 2, 0.8765]])
        self.assertEqual(out[0]["polys"], [])
        self.assertEqual(out[2]["count"], 2)
        self.assertEqual(self.owl.last, (torch.Size([2, 4]), [0, 2], 0.4))

    def test_query_cached_between_batches(self):
        run(self.p, self.req())
        run(self.p, self.req())
        # 两个示例各只算一次（批量预标注每批都会带上同样的示例）
        self.assertEqual(len(self.owl.embedded), 2)

    def test_no_refs(self):
        with self.assertRaises(ValueError):
            run(self.p, self.req(refs=[]))

    def test_error_per_image(self):
        def boom(*a):
            raise RuntimeError("坏图")

        self.owl.detect_by_queries = boom
        out = run(self.p, self.req())
        self.assertEqual(out[0]["error"], "坏图")
        self.assertEqual(out[-1]["type"], "done")


if __name__ == "__main__":
    unittest.main()
