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
