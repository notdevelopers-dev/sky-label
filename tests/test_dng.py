"""Лінійні DNG на сервері (ingest._load_linear_dng): усі стиснення, повороти, обрізання, рівні.

Файли пише scripts/make_dng.py — той самий, що й еталони TS-рушія (frontend/tests/fixtures/dng).
"""

import sys
from pathlib import Path

import numpy as np
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))
import make_dng  # noqa: E402
from sky_label import ingest  # noqa: E402


def frame(h=29, w=37, c=3):
    rng = np.random.default_rng(5)
    return rng.integers(100, 4000, (h, w, c)).astype(np.uint16)


def expected(img, black, white, neutral=None, crop=None, orientation=1):
    """Те, що має вийти, у float32 — як рахує numpy на сервері."""
    a = (img.astype(np.float32) - np.float32(np.mean(black))) / np.float32(max(white - np.mean(black), 1.0))
    if crop:
        (ox, oy), (sx, sy) = crop
        a = a[oy:oy + sy, ox:ox + sx]
    if neutral:
        a = a / np.array(neutral, np.float32)
    if a.shape[2] == 1:
        a = np.repeat(a, 3, axis=2)
    return ingest._apply_orientation(a, orientation)


@pytest.mark.parametrize("compression", ["none", "deflate", "ljpeg", "ljpeg3", "jxl"])
@pytest.mark.parametrize("tile", [None, 16])
def test_linear_dng_compressions(tmp_path, compression, tile):
    img = frame()
    path = tmp_path / "f.dng"
    make_dng.write_linear_dng(path, img, bits=12, compression=compression, tile=tile, black=[60, 64, 68], white=4095,
                              neutral=[0.5, 1.0, 0.7], crop=((2, 1), (33, 26)), orientation=6)
    a = ingest._load_linear_dng(path)
    np.testing.assert_array_equal(a, expected(img, [60, 64, 68], 4095, [0.5, 1.0, 0.7], ((2, 1), (33, 26)), 6))


@pytest.mark.parametrize("orientation", range(1, 9))
def test_linear_dng_orientation(tmp_path, orientation):
    img = frame()
    path = tmp_path / "f.dng"
    make_dng.write_linear_dng(path, img, bits=12, compression="none", tile=16, black=[0], white=4095,
                              orientation=orientation, big_endian=orientation % 2 == 0)
    np.testing.assert_array_equal(ingest._load_linear_dng(path), expected(img, [0], 4095, orientation=orientation))


def test_linear_dng_single_channel_and_no_levels(tmp_path):
    img = frame(c=1)
    path = tmp_path / "f.dng"
    make_dng.write_linear_dng(path, img, bits=12, compression="jxl", tile=None)
    # Без WhiteLevel білий — найбільший відлік кадру
    np.testing.assert_array_equal(ingest._load_linear_dng(path), expected(img, [0], float(img.max())))


@pytest.mark.parametrize("main_in_ifd0", [False, True], ids=["ProRAW: кадр у SubIFD", "Samsung: кадр в IFD0"])
def test_load_image_linear_dng(tmp_path, main_in_ifd0):
    path = tmp_path / "f.dng"
    make_dng.write_linear_dng(path, frame(), bits=12, compression="jxl", tile=None, strip_rows=1000, black=[64], white=4095,
                              main_in_ifd0=main_in_ifd0,
                              exif=dict(time_local="2025:04:19 23:00:00", offset="+02:00", gps=None, focal35=24))
    im = ingest.load_image(path)
    assert im.kind == "raw-linear"
    assert im.gray.dtype == np.float32 and im.gray.shape == (29, 37)
    assert im.preview.dtype == np.uint8 and im.preview.shape == (29, 37, 3)
    assert im.meta.make == "TestCam" and im.meta.focal_length_35mm == 24
    assert im.meta.time_utc.isoformat() == "2025-04-19T21:00:00+00:00"


def test_cfa_dng_is_not_linear(tmp_path):
    path = tmp_path / "pixel.dng"
    make_dng.write_cfa_dng(path)
    assert ingest._load_linear_dng(path) is None  # далі — LibRaw


def test_linear_dng_too_large(tmp_path):
    path = tmp_path / "f.dng"
    make_dng.write_linear_dng(path, frame(), bits=12, compression="none", tile=16)
    with pytest.raises(ingest.UnsupportedImage):
        ingest._load_linear_dng(path, max_megapixels=0.0005)
