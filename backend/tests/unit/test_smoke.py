import importlib

from hypothesis import given
from hypothesis import strategies as st

PACKAGES = ["handlers", "services", "repositories", "agents", "tools", "models", "shared"]


def test_packages_import():
    for name in PACKAGES:
        importlib.import_module(name)


@given(st.text())
def test_hypothesis_runs(s):
    assert len(s) >= 0
