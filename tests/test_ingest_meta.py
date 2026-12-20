"""EXIF зі знаменником 0: значення немає (None), а не NaN, який зламав би result.json."""

import json

from PIL import Image
from PIL.ExifTags import IFD
from PIL.TiffImagePlugin import IFDRational as R

from sky_label import ingest


def _jpeg(path, exif: dict, gps: dict):
    ex = Image.Exif()
    for k, v in exif.items():
        ex.get_ifd(IFD.Exif)[k] = v
    for k, v in gps.items():
        ex.get_ifd(IFD.GPSInfo)[k] = v
    Image.new("RGB", (8, 8)).save(path, exif=ex)


def test_zero_denominator_gives_none(tmp_path):
    p = tmp_path / "zero.jpg"
    _jpeg(p, {0x9003: "2025:04:19 21:54:31", 0x9011: "+03:00", 0x829A: R(0, 0), 0x920A: R(5, 0)},
          {1: "N", 2: (R(49), R(50), R(0, 0)), 3: "E", 4: (R(24), R(1), R(48)), 6: R(0, 0)})
    m = ingest.read_meta(p).to_dict()
    assert m["exposure_s"] is None and m["focal_length_mm"] is None
    # Координата з частиною 0/0 не береться зовсім (а не лише одна з двох)
    assert m["gps_lat"] is None and m["gps_lon"] is None and m["gps_elevation_m"] is None
    json.dumps(m, allow_nan=False)


def test_zero_altitude_keeps_position(tmp_path):
    p = tmp_path / "alt.jpg"
    _jpeg(p, {}, {1: "N", 2: (R(49), R(50), R(23)), 3: "E", 4: (R(24), R(1), R(48)), 6: R(0, 0)})
    m = ingest.read_meta(p).to_dict()
    assert abs(m["gps_lat"] - 49.83972) < 1e-4 and abs(m["gps_lon"] - 24.03) < 1e-6
    assert m["gps_elevation_m"] is None
    json.dumps(m, allow_nan=False)
