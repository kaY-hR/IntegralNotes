from __future__ import annotations

import json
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
    load_trials_document,
    make_next_gradient_payload,
    normalize_gradient,
    record_selected_gradient,
    save_json,
    write_summary_html,
)


@integral_block(
    display_name="LLM選定グラジエントを記録",
    description="LLMが観察結果から選定した次グラジエントを新しい pending trial として記録します。既存 pending trial がある場合は更新します。",
    inputs=[
        {
            "name": "trials",
            "extension": ".json",
            "datatype": "optgrad/trials",
        },
    ],
    outputs=[
        {
            "name": "updated_trials",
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
            "gradient_json": {
                "type": "string",
                "title": "採用グラジエント JSON",
                "description": "例: [{\"time\":0,\"phi\":5},{\"time\":20,\"phi\":95}]。time_prog_json とどちらか一方を指定。",
                "default": "",
            },
            "time_prog_json": {
                "type": "string",
                "title": "Shimadzu time-prog JSON",
                "description": "例: [{\"time\":0,\"Conc\":5},{\"time\":20,\"Conc\":95}]。gradient_json とどちらか一方を指定。",
                "default": "",
            },
            "rationale": {
                "type": "string",
                "title": "採用理由",
                "description": "観察結果からこのグラジエントを選んだ理由。後でtrial履歴から判断を追えるように短く書く。",
                "default": "",
            },
        },
    },
)
def main(inputs: dict[str, str | None], outputs: dict[str, str], params: dict[str, Any]) -> None:
    trials_path = inputs.get("trials")

    if not trials_path:
        raise ValueError("input 'trials' is required.")

    document = load_trials_document(trials_path)
    gradient = _read_gradient(params)
    rationale = str(params.get("rationale") or "").strip()
    next_document = record_selected_gradient(document, gradient, rationale=rationale)
    next_gradient = make_next_gradient_payload(next_document)

    save_json(outputs["updated_trials"], next_document)
    save_json(outputs["next_gradient"], next_gradient)
    write_summary_html(outputs["summary"], next_document, next_gradient)
    print(next_document["message"])


def _read_gradient(params: dict[str, Any]) -> list[dict[str, float]]:
    gradient_json = str(params.get("gradient_json") or "").strip()
    time_prog_json = str(params.get("time_prog_json") or "").strip()
    raw_points = _parse_points_json(gradient_json or time_prog_json)
    gradient = normalize_gradient(raw_points)

    if len(gradient) < 2:
        raise ValueError("The selected gradient must contain at least two valid points.")

    return gradient


def _parse_points_json(value: str) -> Any:
    if not value:
        raise ValueError("gradient_json or time_prog_json is required.")

    try:
        return json.loads(value)
    except json.JSONDecodeError as error:
        raise ValueError(f"Gradient points must be valid JSON: {error}") from error
