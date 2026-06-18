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
    append_lc_result,
    load_trials_document,
    make_next_gradient_payload,
    save_json,
    suggest_after_append,
    write_summary_html,
)


@integral_block(
    display_name="LC結果を反映して次候補を作成",
    description="Shimadzu LC の run-result dataset を pending trial に反映し、LLMレビュー用の次グラジエント候補を出力します。",
    inputs=[
        {
            "name": "trials",
            "extension": ".json",
            "datatype": "optgrad/trials",
        },
        {
            "name": "lc_result",
            "extension": ".idts",
            "datatype": "shimadzu-lc/run-result",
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
        "properties": {},
    },
)
def main(inputs: dict[str, str | None], outputs: dict[str, str], params: dict[str, Any]) -> None:
    del params
    trials_path = inputs.get("trials")
    lc_result_path = inputs.get("lc_result")

    if not trials_path:
        raise ValueError("input 'trials' is required.")
    if not lc_result_path:
        raise ValueError("input 'lc_result' is required.")

    document = load_trials_document(trials_path)
    document = append_lc_result(document, lc_result_path)
    document = suggest_after_append(document)
    next_gradient = make_next_gradient_payload(document)

    save_json(outputs["updated_trials"], document)
    save_json(outputs["next_gradient"], next_gradient)
    write_summary_html(outputs["summary"], document, next_gradient)
    print(document.get("message", "Gradient suggestion updated."))
