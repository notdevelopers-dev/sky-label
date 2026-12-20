import json
from pathlib import Path

import pytest

from sky_label.server import BadRequest, _parse_params

# Ті самі випадки проганяє frontend/tests/params.test.ts для двійника з статичної версії
CASES = json.loads((Path(__file__).parent / "params_cases.json").read_text(encoding="utf-8"))


@pytest.mark.parametrize("fields, expected", CASES["ok"])
def test_valid_fields(fields, expected):
    assert _parse_params(fields) == expected


@pytest.mark.parametrize("fields, message", CASES["error"])
def test_invalid_fields(fields, message):
    with pytest.raises(BadRequest, match=message):
        _parse_params(fields)
