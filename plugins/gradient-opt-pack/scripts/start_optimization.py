from __future__ import annotations

import sys
from pathlib import Path
from typing import Any


def _find_sdk(start: Path) -> Path | None:
    for parent in (start.parent, *start.parents):
        candidate = parent / ".integral-sdk" / "python"
        if candidate.exists():
            return candidate
    return None


def _find_package_shared(start: Path) -> Path | None:
    for parent in (start.parent, *start.parents):
        candidate = parent / "shared"
        if (parent / "integral-package.json").exists() and candidate.exists():
            return candidate
    return None


_sdk = _find_sdk(Path(__file__).resolve())
if _sdk:
    sys.path.insert(0, str(_sdk))

_package_shared = _find_package_shared(Path(__file__).resolve())
if _package_shared:
    sys.path.insert(0, str(_package_shared))

from integral import integral_block
from gradopt_core import (
    create_initial_document,
    save_json,
    write_summary_html,
)


@integral_block(
    display_name="グラジエント最適化を開始",
    description="OptGrad の初回 trials.json と最初の LC グラジエント候補を作成します。",
    inputs=[],
    outputs=[
        {
            "name": "trials",
            "extension": ".json",
            "datatype": "optgrad/trials",
        },
        {
            "name": "next_gradient",
            "extension": ".json",
            "datatype": "optgrad/next-gradient",
        },
        {
            "name": "summary",
            "extension": ".html",
            "datatype": "optgrad/summary",
            "auto_insert_to_work_note": True,
        },
    ],
    params={
        "type": "object",
        "properties": {
            "analysis_time": {
                "type": "number",
                "title": "探索時の分析時間 min",
                "default": 20.0,
                "minimum": 1.0,
            },
            "target_analysis_time": {
                "type": "number",
                "title": "目標分析時間 min",
                "default": 20.0,
                "minimum": 1.0,
            },
            "initial_runtime": {
                "type": "number",
                "title": "初回フルレンジ時間 min",
                "default": 40.0,
                "minimum": 1.0,
            },
            "initial_phi": {
                "type": "number",
                "title": "初期B濃度 %",
                "default": 0.0,
                "minimum": 0.0,
                "maximum": 100.0,
            },
            "final_phi": {
                "type": "number",
                "title": "最終B濃度 %",
                "default": 100.0,
                "minimum": 0.0,
                "maximum": 100.0,
            },
            "min_resolution_constraint": {
                "type": "number",
                "title": "最低分離度",
                "default": 1.5,
                "minimum": 0.0,
            },
            "plateau_count": {
                "type": "integer",
                "title": "同時に扱う plateau 数",
                "default": 2,
                "minimum": 1,
            },
            "wash_concentration": {
                "type": "number",
                "title": "洗浄B濃度 %",
                "default": 95.0,
                "minimum": 0.0,
                "maximum": 100.0,
            },
            "max_iterations": {
                "type": "integer",
                "title": "最大試行回数",
                "default": 12,
                "minimum": 1,
            },
        },
    },
)
def main(inputs: dict[str, str | None], outputs: dict[str, str], params: dict[str, Any]) -> None:
    del inputs
    document, next_gradient = create_initial_document(params or {})
    save_json(outputs["trials"], document)
    save_json(outputs["next_gradient"], next_gradient)
    write_summary_html(outputs["summary"], document, next_gradient)
    print(document.get("message", "Gradient optimization started."))
