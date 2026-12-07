# -*- coding: utf-8 -*-
"""
一键导出 JSR 类 DNG(vivo 手机 RAW 经 AI 处理后由 tifffile.py 写出):
  SubIFD = 8192x6144 16bit 线性 RGB,SOFS 无损 JPEG 分块,Photometric=34892 LinearRaw

输出(输出文件名 = 输入文件名 + 后缀,同目录):
  *_full.png    8-bit sRGB:白平衡 + sRGB gamma + 按 EXIF Orientation 转正(普通看图用)
  *_16bit.png   16-bit 线性:白平衡,未 gamma(导入 Photoshop/修图软件用)
  *_16bit.tif   16-bit 线性:内容同上(TIFF 容器)

用法: python dng_export.py [输入.dng]   (缺省 JSR.dng)

依赖: numpy tifffile imagecodecs opencv-python Pillow
(none 可 pip install imagecodecs opencv-python)
"""
import os
import sys

import numpy as np
import tifffile

ROT_K = {1: 0, 3: 2, 6: -1, 8: 1}  # Exif Orientation -> np.rot90 k


def srgb_encode(x):
    """线性 [0,1] -> sRGB 编码"""
    x = np.clip(x, 0.0, 1.0)
    return np.where(x <= 0.0031308, 12.92 * x, 1.055 * np.power(x, 1 / 2.4) - 0.055)


def main():
    src = sys.argv[1] if len(sys.argv) > 1 else "JSR.dng"
    if not os.path.isfile(src):
        sys.exit(f"找不到输入文件: {src}")
    stem = os.path.splitext(os.path.basename(src))[0]

    with tifffile.TiffFile(src) as t:
        tags = t.pages[0].tags
        try:  # DNG 白平衡系数(AsShotNeutral);没有就等于不做白平衡
            v = tags["AsShotNeutral"].value  # RATIONAL 解出为 (分子,分母) 扁平对
            neutral = (np.asarray(v[::2], np.float32) / np.asarray(v[1::2], np.float32))
            print(f"白平衡 AsShotNeutral = {neutral.round(4)}")
        except KeyError:
            neutral = np.ones(3, np.float32)
            print("无 AsShotNeutral,跳过白平衡")
        orientation = int(tags["Orientation"].value) if "Orientation" in tags else 1
        # 取最大的那个序列 = 主 RAW(IFD0 里只有 683x512 预览)
        ser = max(t.series, key=lambda s: int(np.prod(s.shape)))
        print(f"主数据: {ser.shape} {ser.dtype}")
        arr = ser.asarray()

    if arr.ndim != 3 or arr.shape[2] != 3 or arr.dtype != np.uint16:
        sys.exit(f"意外格式: {arr.shape} {arr.dtype},脚本按 16-bit RGB RAW 编写")

    x = arr.astype(np.float32) / 65535.0
    x /= neutral                      # 白平衡(乘性增益)
    x = np.clip(x, 0.0, 1.0)

    lin16 = (x * 65535.0 + 0.5).astype(np.uint16)
    u8 = (srgb_encode(x) * 255.0 + 0.5).astype(np.uint8)

    k = ROT_K.get(orientation, 0)
    if k:
        print(f"按 EXIF Orientation={orientation} 旋转")

    out_full = f"{stem}_full.png"
    out_16png = f"{stem}_16bit.png"
    out_16tif = f"{stem}_16bit.tif"

    # 1) 8-bit sRGB 全尺寸
    kfull = np.rot90(u8, k)
    from PIL import Image
    Image.fromarray(kfull).save(out_full)
    print(f"已写 {out_full}  ({os.path.getsize(out_full) / 1e6:.1f} MB)")

    # 2) 16-bit 线性 PNG(cv2 写 RGB 顺序需翻转通道)
    rot16 = np.rot90(lin16, k)
    try:
        import cv2
        ok = cv2.imwrite(out_16png, np.ascontiguousarray(rot16[..., ::-1]))
        if ok:
            print(f"已写 {out_16png}  ({os.path.getsize(out_16png) / 1e6:.1f} MB)")
        else:
            print(f"cv2 写 {out_16png} 失败,跳过")
    except ImportError:
        print("未装 opencv-python,跳过 16bit PNG")

    # 3) 16-bit 线性 TIFF
    try:
        tifffile.imwrite(out_16tif, rot16, photometric="rgb", compression="zlib")
    except Exception:
        tifffile.imwrite(out_16tif, rot16, photometric="rgb")  # 无 imagecodecs 时退回不压缩
    print(f"已写 {out_16tif}  ({os.path.getsize(out_16tif) / 1e6:.1f} MB)")

    print("完成。")


if __name__ == "__main__":
    main()
