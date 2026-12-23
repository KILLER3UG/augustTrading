"""Where the migrated quant stack reads research data and writes live state.

Research parquet (2020-2024 discovery + sealed 2025+ OOS) is large and stays
read-only in the training repo; the location is overridable with
``AUGUST_QUANT_DATA``. Live, append-only paper-desk state lives in
``quant/state`` inside this repo (git-ignored).
"""
from __future__ import annotations

import os
from pathlib import Path

QUANT_DIR = Path(__file__).resolve().parent
REPO_ROOT = QUANT_DIR.parent
DATA_DIR = Path(os.environ.get("AUGUST_QUANT_DATA") or (REPO_ROOT.parent / "Agentic-Trading" / "data"))
STATE_DIR = Path(os.environ.get("AUGUST_QUANT_STATE") or (QUANT_DIR / "state"))
LEDGER_PATH = QUANT_DIR / "research_ledger.jsonl"


def fetched_path(name: str) -> Path:
    """Where a file this repo downloads for itself is written: always ``STATE_DIR``."""
    return STATE_DIR / "external" / name


def research_path(name: str) -> Path:
    """Where to read an ``external`` file: our own download when there is one, else the read-only data repo."""
    own = fetched_path(name)
    return own if own.exists() else DATA_DIR / "external" / name
