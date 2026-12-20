"""Тексти ліцензій, що лежать у кількох місцях, не розходяться."""
import ast
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def _constant(path: Path, name: str) -> str:
    tree = ast.parse(path.read_text(encoding="utf-8"))
    for node in tree.body:
        if isinstance(node, ast.Assign) and any(getattr(t, "id", None) == name for t in node.targets):
            return ast.literal_eval(node.value)
    raise AssertionError(f"{name} не знайдено в {path}")


def test_d3_celestial_license_matches_page_notice():
    # prepare_data.py пише LICENSE-d3-celestial.txt поруч із даними, licenses.txt сторінки бере data.txt
    text = _constant(ROOT / "scripts" / "prepare_data.py", "D3C_LICENSE").strip()
    assert text in (ROOT / "frontend" / "licenses" / "data.txt").read_text(encoding="utf-8")
