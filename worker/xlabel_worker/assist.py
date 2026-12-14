"""标注辅助模型（第一次用到时才加载，需要 transformers）：

- SAM 交互分割：点 / 框提示 → 目标掩膜 → 多边形
  有 NVIDIA 显卡用 facebook/sam-vit-base（Apache-2.0），否则用小得多的 Zigeng/SlimSAM-uniform-77（Apache-2.0）
- 开放词汇检测（文本提示）：英文类别名 → 目标框
  有 NVIDIA 显卡用 google/owlv2-base-patch16-ensemble，否则用更快的 google/owlvit-base-patch32（都是 Apache-2.0）
- 参考图提示：在图上框几个示例 → 找同类目标。和文本提示用同一个模型，
  示例框在它所在的图里取出对应位置的特征当查询（不用文字），再到每张图里比对

模型从 Hugging Face 下载（桌面端会按下载源设置 HF_ENDPOINT 国内镜像），缓存在训练环境目录。
"""

from __future__ import annotations

from pathlib import Path

import numpy as np
import torch

from .data import load_image
from .download import hf_model
from .i18n import tr
from .protocol import log


def _transformers():
    try:
        import transformers  # noqa: F401
    except ImportError as e:
        raise RuntimeError(tr("缺少 transformers 组件，请重试（软件会自动安装）")) from e
    import transformers

    return transformers


def mask_to_poly(mask, thresh: float = 0.5):
    """一个实例的概率掩膜（或 0/1 掩膜）转成多边形点 [x1, y1, x2, y2, ...]；失败返回 None。需要 opencv。"""
    try:
        import cv2
    except Exception:
        return None
    m = (np.asarray(mask) > thresh).astype("uint8")
    if int(m.sum()) < 10:
        return None
    cnts, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)
    if not cnts:
        return None
    c = max(cnts, key=cv2.contourArea)
    if cv2.contourArea(c) < 10:
        return None
    eps = 0.004 * cv2.arcLength(c, True)
    approx = cv2.approxPolyDP(c, eps, True).reshape(-1, 2)
    if len(approx) < 3:
        pts = c.reshape(-1, 2)
        approx = pts[:: max(1, len(pts) // 24)]
        if len(approx) < 3:
            return None
    out = []
    for x, y in approx:
        out.append(round(float(x), 1))
        out.append(round(float(y), 1))
    return out


def _mask_box(mask) -> list[float]:
    ys, xs = np.nonzero(np.asarray(mask) > 0.5)
    if len(xs) == 0:
        return [0.0, 0.0, 0.0, 0.0]
    x0, x1, y0, y1 = float(xs.min()), float(xs.max() + 1), float(ys.min()), float(ys.max() + 1)
    return [round(x0, 1), round(y0, 1), round(x1 - x0, 1), round(y1 - y0, 1)]


class Sam:
    def __init__(self, device: torch.device):
        tf = _transformers()
        name = "facebook/sam-vit-base" if device.type == "cuda" else "Zigeng/SlimSAM-uniform-77"
        log(tr("加载 SAM 模型 {name}（第一次会下载）…", name=name))
        src = hf_model(name)
        self.processor = tf.SamProcessor.from_pretrained(src)
        self.model = tf.SamModel.from_pretrained(src).to(device).eval()
        self.device = device
        self.key = None
        log(tr("SAM 已就绪"))

    @torch.no_grad()
    def _embed(self, path: str):
        """同一张图只算一次图像特征，后面每次点击只跑很快的解码部分"""
        p = Path(path)
        key = (str(p), p.stat().st_mtime)
        if key == self.key:
            return
        img = load_image(p)
        inputs = self.processor(images=img, return_tensors="pt")
        self.orig = inputs["original_sizes"]
        self.reshaped = inputs["reshaped_input_sizes"]
        self.emb = self.model.get_image_embeddings(inputs["pixel_values"].to(self.device))
        # 提示坐标要按图片缩放比例换算到模型输入尺寸
        self.scale = float(self.reshaped[0][0]) / float(self.orig[0][0])
        self.key = key

    def _masks(self, out, multimask: bool):
        masks = self.processor.image_processor.post_process_masks(out.pred_masks.cpu(), self.orig, self.reshaped)[0]
        return masks.numpy(), out.iou_scores.cpu().numpy()[0]

    @torch.no_grad()
    def segment(self, path: str, points: list, box: list | None) -> dict:
        """points: [[x, y, 1 包含 / 0 排除], ...]，box: [x0, y0, x1, y1]，原图像素坐标"""
        self._embed(path)
        s = self.scale
        kw = {}
        if points:
            kw["input_points"] = torch.tensor([[[[p[0] * s, p[1] * s] for p in points]]], dtype=torch.float32, device=self.device)
            kw["input_labels"] = torch.tensor([[[int(p[2]) for p in points]]], dtype=torch.long, device=self.device)
        if box:
            kw["input_boxes"] = torch.tensor([[[v * s for v in box]]], dtype=torch.float32, device=self.device)
        # 只有一个点时有歧义（点在衣服上：要衣服还是整个人？），出 3 个候选取最好的
        multi = len(points) <= 1 and not box
        out = self.model(image_embeddings=self.emb, multimask_output=multi, **kw)
        masks, scores = self._masks(out, multi)  # masks [1, k, H, W]，scores [1, k]
        k = int(np.argmax(scores[0]))
        m = masks[0, k]
        poly = mask_to_poly(m.astype(np.float32)) or []
        return {"points": poly, "box": _mask_box(m), "score": round(float(scores[0, k]), 4)}

    @torch.no_grad()
    def segment_boxes(self, path: str, boxes: list) -> list:
        """多个框各出一个轮廓（文本提示 / 巡瞳 AI 的框转成分割轮廓用）。boxes: [[x0, y0, x1, y1], ...]"""
        if not boxes:
            return []
        self._embed(path)
        s = self.scale
        res = []
        # 分批，避免框太多时显存不够
        for i in range(0, len(boxes), 16):
            chunk = boxes[i : i + 16]
            ib = torch.tensor([[[v * s for v in b] for b in chunk]], dtype=torch.float32, device=self.device)
            out = self.model(image_embeddings=self.emb, input_boxes=ib, multimask_output=False)
            masks, scores = self._masks(out, False)  # [n, 1, H, W]
            for j in range(len(chunk)):
                poly = mask_to_poly(masks[j, 0].astype(np.float32)) or []
                res.append({"points": poly, "score": round(float(scores[j, 0]), 4)})
        return res


class Owl:
    def __init__(self, device: torch.device):
        tf = _transformers()
        self.v2 = device.type == "cuda"
        if self.v2:
            name = "google/owlv2-base-patch16-ensemble"
            src = hf_model(name)
            self.processor = tf.Owlv2Processor.from_pretrained(src)
            model = tf.Owlv2ForObjectDetection.from_pretrained(src)
        else:
            name = "google/owlvit-base-patch32"
            src = hf_model(name)
            self.processor = tf.OwlViTProcessor.from_pretrained(src)
            model = tf.OwlViTForObjectDetection.from_pretrained(src)
        log(tr("已加载文本检测模型 {name}", name=name))
        self.model = model.to(device).eval()
        self.device = device
        self.feat_cache: dict = {}
        self.query_cache: dict = {}

    @torch.no_grad()
    def detect(self, path: str, queries: list[str], conf: float) -> list:
        """返回 [(x0, y0, x1, y1), 查询序号, 分数]，原图像素坐标，已做 NMS"""
        from torchvision.ops import batched_nms

        img = load_image(Path(path))
        w, h = img.size
        inputs = self.processor(text=[queries], images=img, return_tensors="pt").to(self.device)
        out = self.model(**inputs)
        # OWLv2 会把图片补成正方形，换算坐标要用补齐后的边长
        side = max(w, h)
        target = torch.tensor([[side, side]] if self.v2 else [[h, w]], device=self.device)
        r = self.processor.post_process_object_detection(outputs=out, threshold=conf, target_sizes=target)[0]
        boxes, scores, labels = r["boxes"].float(), r["scores"].float(), r["labels"]
        if len(boxes) == 0:
            return []
        boxes[:, 0::2] = boxes[:, 0::2].clamp(0, w)
        boxes[:, 1::2] = boxes[:, 1::2].clamp(0, h)
        keep = batched_nms(boxes, scores, labels, 0.5)
        res = []
        for i in keep.tolist():
            x0, y0, x1, y1 = boxes[i].tolist()
            if x1 - x0 >= 2 and y1 - y0 >= 2:
                res.append(((x0, y0, x1, y1), int(labels[i]), float(scores[i])))
        return res

    # ---------- 参考图提示 ----------

    @torch.no_grad()
    def _features(self, path: str):
        """一张图的格子特征、每个格子预测的框（归一化 x0, y0, x1, y1）和图片尺寸。最近用过的几张缓存起来：
        示例所在的图在「标注本图」时往往就是要找的图，批量时示例图每批都要用"""
        p = Path(path)
        key = (str(p), p.stat().st_mtime)
        cache = self.feat_cache
        if key in cache:
            cache[key] = cache.pop(key)  # 挪到最后，表示最近用过
            return cache[key]
        img = load_image(p)
        pv = self.processor(images=img, return_tensors="pt")["pixel_values"].to(self.device)
        fmap = self.model.image_embedder(pixel_values=pv)[0]  # [1, 格子行, 格子列, 维度]
        b, gh, gw, d = fmap.shape
        feats = fmap.reshape(b, gh * gw, d)
        pred = self.model.box_predictor(feats, fmap)[0]  # [格子数, 4] 中心点 + 宽高，0~1
        cx, cy, bw, bh = pred.unbind(-1)
        corners = torch.stack([cx - bw / 2, cy - bh / 2, cx + bw / 2, cy + bh / 2], dim=-1)
        f = (feats, corners, img.size)
        cache[key] = f
        while len(cache) > 4:
            cache.pop(next(iter(cache)))
        return f

    @torch.no_grad()
    def query_embed(self, path: str, box: list) -> torch.Tensor:
        """示例框（原图像素 x0, y0, x1, y1）→ 查询向量：在示例所在的图里找和示例框最重合的那个格子，取它的类别特征"""
        feats, corners, (w, h) = self._features(path)
        nb = torch.tensor([to_norm(box, w, h, self.v2)], dtype=corners.dtype, device=corners.device)
        k = pick_query(nb, corners)
        _, cls_embeds = self.model.class_predictor(feats)
        return cls_embeds[0, k].detach()

    @torch.no_grad()
    def detect_by_queries(self, path: str, queries: torch.Tensor, q_cls: list[int], conf: float) -> list:
        """用示例的查询向量在一张图里找同类。queries：[查询数, 维度]，q_cls：每个查询的类别序号。
        返回 [(x0, y0, x1, y1), 类别序号, 分数]，原图像素坐标，已做 NMS"""
        feats, corners, (w, h) = self._features(path)
        logits, _ = self.model.class_predictor(feats, queries[None].to(feats.dtype))
        # 以图搜图时 OWLv2 的分数整体偏高（真目标 8~12、背景和误报一般不到 6.5，直接 sigmoid 全挤在 1 附近），
        # 减掉一个固定值再算，和 OWL-ViT 一样能用 0.5 左右的置信度
        shift = REF_SHIFT_V2 if self.v2 else 0.0
        scores = torch.sigmoid(logits[0] - shift).float().cpu()  # [格子数, 查询数]
        best, labels = merge_scores(scores, q_cls)
        boxes = from_norm(corners.float().cpu(), w, h, self.v2)
        return select(boxes, best, labels, conf)


# ---------- 参考图提示用到的计算（单独拿出来，方便测试） ----------

# OWLv2 以图搜图分数的偏移量（实测：安全帽、反光衣示例，同类 8~12，其他 ≤6.5）
REF_SHIFT_V2 = 7.0


def to_norm(box, w: int, h: int, square: bool) -> list[float]:
    """原图像素框 → 模型输入里的归一化框。OWLv2 先把图补成正方形（右边、下边补），两个方向都除以长边；
    OWL-ViT 直接拉伸到正方形，横竖各除各的"""
    x0, y0, x1, y1 = [float(v) for v in box]
    if square:
        s = float(max(w, h))
        return [x0 / s, y0 / s, x1 / s, y1 / s]
    return [x0 / w, y0 / h, x1 / w, y1 / h]


def from_norm(boxes: torch.Tensor, w: int, h: int, square: bool) -> torch.Tensor:
    """模型的归一化框 [n, 4] → 原图像素坐标，并裁到图片范围内（OWLv2 补出来的那块不算）"""
    out = boxes.clone()
    if square:
        s = float(max(w, h))
        out *= s
    else:
        out[:, 0::2] *= w
        out[:, 1::2] *= h
    out[:, 0::2] = out[:, 0::2].clamp(0, w)
    out[:, 1::2] = out[:, 1::2].clamp(0, h)
    return out


def pick_query(norm_box: torch.Tensor, corners: torch.Tensor) -> int:
    """示例框对应哪个格子：和示例框重合度（IoU）最高的预测框；都不重合时取中心离得最近的"""
    from torchvision.ops import box_iou

    ious = box_iou(norm_box, corners)[0]
    if float(ious.max()) > 0:
        return int(torch.argmax(ious))
    c = (norm_box[0, :2] + norm_box[0, 2:]) / 2
    cc = (corners[:, :2] + corners[:, 2:]) / 2
    return int(torch.argmin(((cc - c) ** 2).sum(-1)))


def merge_scores(scores: torch.Tensor, q_cls: list[int]) -> tuple[torch.Tensor, torch.Tensor]:
    """每个格子对各个查询的分数 [格子数, 查询数] → 每个格子的最高分和对应类别。同一类有多个示例时取最像的那个"""
    best, qi = scores.max(dim=1)
    labels = torch.tensor(q_cls, dtype=torch.long)[qi]
    return best, labels


def select(boxes: torch.Tensor, scores: torch.Tensor, labels: torch.Tensor, conf: float, nms_iou: float = 0.3, inside: float = 0.8) -> list:
    """按置信度筛、同类之间去重（NMS），太小的框不要；同类里大半落在一个分数更高的框里面的小框
    （模型常把目标的一部分也找出来，比如安全帽的帽檐）也不要。返回 [(x0, y0, x1, y1), 类别序号, 分数]，分数从高到低"""
    from torchvision.ops import batched_nms

    m = scores >= conf
    boxes, scores, labels = boxes[m], scores[m], labels[m]
    ok = ((boxes[:, 2] - boxes[:, 0]) >= 2) & ((boxes[:, 3] - boxes[:, 1]) >= 2)
    boxes, scores, labels = boxes[ok], scores[ok], labels[ok]
    if len(boxes) == 0:
        return []
    res = []
    for i in batched_nms(boxes, scores, labels, nms_iou).tolist():
        b = boxes[i]
        area = float((b[2] - b[0]) * (b[3] - b[1]))
        part = False
        for kb, kl, _ in res:
            if kl != int(labels[i]):
                continue
            iw = min(float(b[2]), kb[2]) - max(float(b[0]), kb[0])
            ih = min(float(b[3]), kb[3]) - max(float(b[1]), kb[1])
            if iw > 0 and ih > 0 and iw * ih >= inside * area:
                part = True
                break
        if not part:
            res.append((tuple(b.tolist()), int(labels[i]), float(scores[i])))
    return res
