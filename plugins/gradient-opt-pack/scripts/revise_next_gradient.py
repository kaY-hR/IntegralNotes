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
    find_best_trial,
    load_trials_document,
    make_next_gradient_payload,
    normalize_gradient,
    save_json,
    write_summary_html,
)


@integral_block(
    display_name="LLM選定グラジエントを記録",
    description="LLMがレビューして採用・微修正した次グラジエントを pending trial に反映します。",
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
                "description": "候補を採用または修正した理由。後でtrial履歴から判断を追えるように短く書く。",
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
    trials = [dict(trial) for trial in document.get("trials", [])]
    pending_index = _find_pending_trial_index(trials)

    if pending_index is None:
        raise ValueError("No pending trial with result=null was found.")

    gradient = _read_gradient(params)
    pending_trial = dict(trials[pending_index])
    opt_data = dict(pending_trial.get("opt_data", {}))
    step_data = dict(opt_data.get("step_data", {}))
    rationale = str(params.get("rationale") or "").strip()

    step_data["llm_rationale"] = rationale
    step_data["llm_selected_gradient"] = gradient
    opt_data["phase"] = opt_data.get("phase") or "llm_reviewed"
    opt_data["step"] = "llm_selected"
    opt_data["step_data"] = step_data
    pending_trial["grad"] = gradient
    pending_trial["opt_data"] = opt_data
    trials[pending_index] = pending_trial

    next_document = dict(document)
    next_document["trials"] = trials
    next_document["is_completed"] = False
    next_document["message"] = (
        "LLM-reviewed gradient recorded."
        + (f" Rationale: {rationale}" if rationale else "")
    )
    next_document["best_trial"] = find_best_trial(
        trials,
        float(next_document.get("conditions", {}).get("min_resolution_constraint", 1.5)),
    )
    next_gradient = make_next_gradient_payload(next_document)

    save_json(outputs["updated_trials"], next_document)
    save_json(outputs["next_gradient"], next_gradient)
    write_summary_html(outputs["summary"], next_document, next_gradient)
    print(next_document["message"])


def _find_pending_trial_index(trials: list[dict[str, Any]]) -> int | None:
    for index in range(len(trials) - 1, -1, -1):
        if trials[index].get("result") is None:
            return index

    return None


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
