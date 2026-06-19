from __future__ import annotations

import html
import json
import math
from pathlib import Path
from typing import Any


GRADOPT_DOCUMENT_VERSION = 1
DEFAULT_MIN_RESOLUTION = 1.5
DEFAULT_TARGET_ANALYSIS_TIME = 20.0


def make_conditions(params: dict[str, Any]) -> dict[str, Any]:
    analysis_time = _as_float(params.get("analysis_time"), DEFAULT_TARGET_ANALYSIS_TIME)
    target_analysis_time = _as_float(
        params.get("target_analysis_time"),
        analysis_time,
    )
    return {
        "analysis_time": analysis_time,
        "target_analysis_time": target_analysis_time,
        "min_resolution_constraint": _as_float(
            params.get("min_resolution_constraint"),
            DEFAULT_MIN_RESOLUTION,
        ),
        "wash_concentration": _as_float(params.get("wash_concentration"), 95.0),
    }


def create_initial_document(params: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    conditions = make_conditions(params)
    start_phi = _as_float(params.get("initial_phi"), 0.0)
    end_phi = _as_float(params.get("final_phi"), 100.0)
    initial_runtime = _as_float(
        params.get("initial_runtime"),
        conditions["target_analysis_time"] * 2.0,
    )
    initial_gradient = normalize_gradient(
        [
            {"time": 0.0, "phi": start_phi},
            {"time": initial_runtime, "phi": end_phi},
        ]
    )
    trials, _message, completed = _append_pending_trial(
        [],
        initial_gradient,
        phase="initialization",
        step="initial_gradient",
        rationale="Initial broad gradient recorded from start_optimization parameters.",
    )
    message = "Initial gradient recorded from start_optimization parameters. Review it, then run the LC trial."
    document = {
        "version": GRADOPT_DOCUMENT_VERSION,
        "conditions": conditions,
        "trials": trials,
        "message": message,
        "is_completed": completed,
        "best_trial": find_best_trial(trials, conditions["min_resolution_constraint"]),
    }
    return document, make_next_gradient_payload(document)


def load_trials_document(path: str | Path) -> dict[str, Any]:
    payload = json.loads(Path(path).read_text(encoding="utf-8"))
    if isinstance(payload, list):
        return {
            "version": GRADOPT_DOCUMENT_VERSION,
            "conditions": make_conditions({}),
            "trials": payload,
        }
    if not isinstance(payload, dict):
        raise ValueError("trials JSON must be an object or array.")
    payload.setdefault("version", GRADOPT_DOCUMENT_VERSION)
    payload.setdefault("conditions", make_conditions({}))
    payload.setdefault("trials", [])
    if not isinstance(payload["trials"], list):
        raise ValueError("trials must be an array.")
    return payload


def save_json(path: str | Path, payload: Any) -> None:
    Path(path).write_text(
        json.dumps(payload, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


def append_lc_result(document: dict[str, Any], lc_result_path: str | Path) -> dict[str, Any]:
    trials = [dict(trial) for trial in document.get("trials", [])]
    if not trials:
        raise ValueError("trials JSON has no pending trial. Run start_optimization first.")

    pending_index = None
    for index in range(len(trials) - 1, -1, -1):
        if trials[index].get("result") is None:
            pending_index = index
            break

    if pending_index is None:
        raise ValueError("No pending trial with result=null was found.")

    result_path = resolve_lc_result_json_path(Path(lc_result_path))
    raw_result = json.loads(result_path.read_text(encoding="utf-8"))
    trial = dict(trials[pending_index])
    conditions = document.get("conditions", {})
    trial_gradient = normalize_gradient(trial.get("grad", []))
    trial_analysis_time = max((point["time"] for point in trial_gradient), default=0.0)
    condition_analysis_time = _as_float(conditions.get("analysis_time"), 0.0)
    analysis_time = trial_analysis_time or condition_analysis_time or None
    peaks = normalize_peaks(raw_result.get("peaks", []), analysis_time=analysis_time)
    chromatogram = normalize_chromatogram(raw_result.get("chromatogram", {}))
    trial["result"] = {
        "peaks": peaks,
        "chromatogram": chromatogram,
        "source": {
            "result_json": str(result_path),
            "lc_result_input": str(lc_result_path),
        },
        "summary": summarize_peaks(peaks),
    }
    trials[pending_index] = trial

    next_document = dict(document)
    next_document["trials"] = trials
    next_document["best_trial"] = find_best_trial(
        trials,
        _as_float(conditions.get("min_resolution_constraint"), DEFAULT_MIN_RESOLUTION),
    )
    next_document["message"] = (
        f"LC result recorded for Trial {trial.get('no')}. "
        "No next gradient was generated; choose the next gradient with the skill and record it."
    )
    next_document["is_completed"] = False
    return next_document


def record_selected_gradient(
    document: dict[str, Any],
    gradient: list[dict[str, float]],
    *,
    rationale: str = "",
) -> dict[str, Any]:
    selected_gradient = normalize_gradient(gradient)
    if len(selected_gradient) < 2:
        raise ValueError("The selected gradient must contain at least two valid points.")

    trials = [dict(trial) for trial in document.get("trials", [])]
    pending_index = _find_pending_trial_index(trials)

    if pending_index is None:
        trials, message, _completed = _append_pending_trial(
            trials,
            selected_gradient,
            phase="llm_selected",
            step="selected_gradient",
            rationale=rationale,
        )
    else:
        pending_trial = _with_selected_gradient(
            trials[pending_index],
            selected_gradient,
            rationale=rationale,
            step="selected_gradient",
        )
        trials[pending_index] = pending_trial
        message = f"LLM-selected gradient recorded for Trial {pending_trial.get('no')}."

    next_document = dict(document)
    conditions = next_document.get("conditions", {})
    next_document["trials"] = trials
    next_document["is_completed"] = False
    next_document["message"] = message + (f" Rationale: {rationale}" if rationale else "")
    next_document["best_trial"] = find_best_trial(
        trials,
        _as_float(conditions.get("min_resolution_constraint"), DEFAULT_MIN_RESOLUTION),
    )
    return next_document


def make_next_gradient_payload(document: dict[str, Any]) -> dict[str, Any]:
    trials = document.get("trials", [])
    pending = next((trial for trial in reversed(trials) if trial.get("result") is None), None)
    if pending is None:
        return {
            "is_completed": bool(document.get("is_completed")),
            "message": document.get("message", "No pending trial."),
            "trial_no": None,
            "gradient": [],
            "time_prog": [],
            "analysis_time": None,
            "shimadzu_params_patch": {},
        }

    gradient = normalize_gradient(pending.get("grad", []))
    analysis_time = max((point["time"] for point in gradient), default=None)
    conditions = document.get("conditions", {})
    time_prog = [{"time": point["time"], "Conc": point["phi"]} for point in gradient]
    params_patch = {
        "time-prog": time_prog,
        "analysis-time": analysis_time,
        "wash-concentration": _as_float(conditions.get("wash_concentration"), 95.0),
    }
    return {
        "is_completed": bool(document.get("is_completed")),
        "message": document.get("message", ""),
        "trial_no": pending.get("no"),
        "phase": pending.get("opt_data", {}).get("phase"),
        "step": pending.get("opt_data", {}).get("step"),
        "gradient": gradient,
        "time_prog": time_prog,
        "analysis_time": analysis_time,
        "shimadzu_params_patch": params_patch,
    }


def write_summary_html(path: str | Path, document: dict[str, Any], next_gradient: dict[str, Any]) -> None:
    trials = document.get("trials", [])
    conditions = document.get("conditions", {})
    best = document.get("best_trial")
    latest_completed = next(
        (trial for trial in reversed(trials) if isinstance(trial.get("result"), dict)),
        None,
    )
    latest_result = latest_completed.get("result", {}) if isinstance(latest_completed, dict) else {}
    latest_summary = latest_result.get("summary", {}) if isinstance(latest_result, dict) else {}
    latest_peaks = latest_result.get("peaks", []) if isinstance(latest_result, dict) else []
    latest_chromatogram = latest_result.get("chromatogram", {}) if isinstance(latest_result, dict) else {}

    rows = []
    for trial in trials:
        result = trial.get("result")
        summary = result.get("summary", {}) if isinstance(result, dict) else {}
        opt_data = trial.get("opt_data", {})
        rows.append(
            "<tr>"
            f"<td>{html.escape(str(trial.get('no', '')))}</td>"
            f"<td>{html.escape(str(opt_data.get('phase', '')))}</td>"
            f"<td>{html.escape(str(opt_data.get('step', '')))}</td>"
            f"<td>{_format_float(summary.get('peak_count'))}</td>"
            f"<td>{_format_float(summary.get('total_area'))}</td>"
            f"<td>{_format_float(summary.get('min_resolution'))}</td>"
            f"<td>{'pending' if result is None else 'completed'}</td>"
            "</tr>"
        )

    peak_rows = []
    for peak in latest_peaks if isinstance(latest_peaks, list) else []:
        peak_rows.append(
            "<tr>"
            f"<td>{html.escape(str(peak.get('peak_id', '')))}</td>"
            f"<td>{_format_float(peak.get('retention_time'))}</td>"
            f"<td>{_format_float(peak.get('start_time'))}</td>"
            f"<td>{_format_float(peak.get('end_time'))}</td>"
            f"<td>{_format_float(peak.get('area'))}</td>"
            f"<td>{_format_float(peak.get('height'))}</td>"
            f"<td>{_format_float(peak.get('resolution'))}</td>"
            "</tr>"
        )

    gradient_rows = []
    for point in next_gradient.get("gradient", []):
        gradient_rows.append(
            "<tr>"
            f"<td>{_format_float(point.get('time'))}</td>"
            f"<td>{_format_float(point.get('phi'))}</td>"
            "</tr>"
        )
    if not gradient_rows:
        gradient_rows.append(
            '<tr><td colspan="2">No pending gradient. Choose the next gradient and record it before running LC.</td></tr>'
        )

    plot_section = "<p>No completed chromatogram has been recorded yet.</p>"
    if isinstance(latest_chromatogram, dict):
        time_values = latest_chromatogram.get("time", [])
        signal_values = latest_chromatogram.get("signal", [])
        if isinstance(time_values, list) and isinstance(signal_values, list) and time_values and signal_values:
            time_json = json.dumps(time_values, ensure_ascii=False)
            signal_json = json.dumps(signal_values, ensure_ascii=False)
            y_title = json.dumps(str(latest_chromatogram.get("intensity_units") or "Signal"))
            plot_section = f"""
  <div id="chromatogram" style="width:100%;height:360px;"></div>
  <script src="https://cdn.plot.ly/plotly-2.35.2.min.js"></script>
  <script>
    const trace = {{
      x: {time_json},
      y: {signal_json},
      type: "scatter",
      mode: "lines",
      line: {{ color: "#2563eb", width: 1 }}
    }};
    const layout = {{
      margin: {{ l: 56, r: 16, t: 10, b: 44 }},
      xaxis: {{ title: "Time min" }},
      yaxis: {{ title: {y_title} }}
    }};
    Plotly.newPlot("chromatogram", [trace], layout, {{ displayModeBar: false, responsive: true }});
  </script>
"""

    body = f"""<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Gradient Optimization</title>
  <style>
    body {{ font-family: system-ui, sans-serif; margin: 24px; color: #1f2933; }}
    h1 {{ font-size: 20px; margin: 0 0 16px; }}
    h2 {{ font-size: 15px; margin: 22px 0 8px; }}
    h3 {{ font-size: 13px; margin: 18px 0 8px; }}
    table {{ border-collapse: collapse; width: 100%; margin: 8px 0 16px; }}
    th, td {{ border: 1px solid #d8dee4; padding: 6px 8px; font-size: 13px; text-align: left; }}
    th {{ background: #f3f6f8; }}
    code {{ background: #f3f6f8; padding: 1px 4px; border-radius: 4px; }}
    .status {{ padding: 8px 10px; background: #f7fbff; border: 1px solid #c9dff4; }}
    .muted {{ color: #64748b; }}
  </style>
</head>
<body>
  <h1>Gradient Optimization Observation</h1>
  <div class="status">{html.escape(str(document.get("message", "")))}</div>
  <h2>Conditions</h2>
  <table>
    <tbody>
      <tr><th>analysis_time</th><td>{_format_float(conditions.get("analysis_time"))}</td></tr>
      <tr><th>target_analysis_time</th><td>{_format_float(conditions.get("target_analysis_time"))}</td></tr>
      <tr><th>min_resolution_constraint</th><td>{_format_float(conditions.get("min_resolution_constraint"))}</td></tr>
      <tr><th>wash_concentration</th><td>{_format_float(conditions.get("wash_concentration"))}</td></tr>
    </tbody>
  </table>
  <h2>Latest Observation</h2>
  <table>
    <tbody>
      <tr><th>trial_no</th><td>{html.escape(str(latest_completed.get("no", "") if isinstance(latest_completed, dict) else ""))}</td></tr>
      <tr><th>peak_count</th><td>{_format_float(latest_summary.get("peak_count"))}</td></tr>
      <tr><th>first_peak_time</th><td>{_format_float(latest_summary.get("first_peak_time"))}</td></tr>
      <tr><th>last_peak_time</th><td>{_format_float(latest_summary.get("last_peak_time"))}</td></tr>
      <tr><th>min_resolution</th><td>{_format_float(latest_summary.get("min_resolution"))}</td></tr>
      <tr><th>total_area</th><td>{_format_float(latest_summary.get("total_area"))}</td></tr>
    </tbody>
  </table>
  <h3>Chromatogram</h3>
{plot_section}
  <h3>Peaks</h3>
  <table>
    <thead><tr><th>ID</th><th>R.Time</th><th>Start</th><th>End</th><th>Area</th><th>Height</th><th>Rs</th></tr></thead>
    <tbody>{''.join(peak_rows) if peak_rows else '<tr><td colspan="7">No completed peaks recorded.</td></tr>'}</tbody>
  </table>
  <h2>Best Observed Trial</h2>
  <pre>{html.escape(json.dumps(best, ensure_ascii=False, indent=2))}</pre>
  <h2>Trials</h2>
  <table>
    <thead>
      <tr><th>No</th><th>Phase</th><th>Step</th><th>Peaks</th><th>Total Area</th><th>Min Rs</th><th>Status</th></tr>
    </thead>
    <tbody>{''.join(rows)}</tbody>
  </table>
  <h2>Pending Gradient</h2>
  <p>Trial <code>{html.escape(str(next_gradient.get("trial_no")))}</code>, analysis time <code>{_format_float(next_gradient.get("analysis_time"))}</code> min.</p>
  <table>
    <thead><tr><th>Time min</th><th>B Conc %</th></tr></thead>
    <tbody>{''.join(gradient_rows)}</tbody>
  </table>
</body>
</html>
"""
    Path(path).write_text(body, encoding="utf-8")


def resolve_lc_result_json_path(input_path: Path) -> Path:
    if input_path.is_dir():
        candidate = input_path / "result.json"
        if candidate.exists():
            return candidate
        raise FileNotFoundError(f"result.json was not found in {input_path}")

    if input_path.name.lower() == "result.json" and input_path.exists():
        return input_path

    if input_path.suffix.lower() != ".idts":
        raise FileNotFoundError(f"LC result input must be a .idts file, directory, or result.json: {input_path}")

    manifest = json.loads(input_path.read_text(encoding="utf-8"))
    sibling = input_path.parent / "result.json"
    if sibling.exists():
        return sibling

    data_path = manifest.get("dataPath")
    if isinstance(data_path, str) and data_path.strip():
        normalized = data_path.replace("\\", "/").strip("/")
        for parent in (input_path.parent, *input_path.parents):
            candidate = parent / normalized / "result.json"
            if candidate.exists():
                return candidate

    raise FileNotFoundError(f"Could not resolve result.json from dataset manifest: {input_path}")


def normalize_gradient(raw_gradient: Any) -> list[dict[str, float]]:
    if raw_gradient is None or isinstance(raw_gradient, (str, bytes)):
        return []
    points = []
    try:
        iterator = iter(raw_gradient)
    except TypeError:
        return []
    for item in iterator:
        if not isinstance(item, dict):
            continue
        time_value = _as_float(item.get("time"), math.nan)
        phi_value = _as_float(item.get("phi", item.get("Conc")), math.nan)
        if math.isnan(time_value) or math.isnan(phi_value):
            continue
        points.append(
            {
                "time": round(max(0.0, time_value), 4),
                "phi": round(min(100.0, max(0.0, phi_value)), 4),
            }
        )
    points.sort(key=lambda point: point["time"])
    deduped = []
    for point in points:
        if deduped and abs(deduped[-1]["time"] - point["time"]) < 1e-6:
            deduped[-1] = point
        else:
            deduped.append(point)
    return deduped


def normalize_peaks(raw_peaks: Any, *, analysis_time: float | None = None) -> list[dict[str, float | int | None]]:
    if not isinstance(raw_peaks, list):
        return []
    peaks = []
    for index, item in enumerate(raw_peaks, start=1):
        if not isinstance(item, dict):
            continue
        retention_time = _as_float(
            item.get("retention_time", item.get("retentionTime", item.get("R.Time"))),
            math.nan,
        )
        if math.isnan(retention_time):
            continue
        start_time = _as_float(item.get("start_time", item.get("startTime", item.get("I.Time"))), retention_time)
        if analysis_time is not None and start_time > analysis_time:
            continue
        peaks.append(
            {
                "peak_id": int(_as_float(item.get("peak_id", item.get("peakId", item.get("Peak#"))), index)),
                "retention_time": round(retention_time, 4),
                "start_time": round(start_time, 4),
                "end_time": round(_as_float(item.get("end_time", item.get("endTime", item.get("F.Time"))), retention_time), 4),
                "area": round(_as_float(item.get("area", item.get("Area")), 0.0), 4),
                "height": round(_as_float(item.get("height", item.get("Height")), 0.0), 4),
                "resolution": _nullable_float(item.get("resolution", item.get("Resolution"))),
            }
        )
    return sorted(peaks, key=lambda peak: float(peak["retention_time"]))


def normalize_chromatogram(raw_chromatogram: Any) -> dict[str, Any]:
    if not isinstance(raw_chromatogram, dict):
        return {"time": [], "signal": []}
    return {
        "time": raw_chromatogram.get("time", []),
        "signal": raw_chromatogram.get("signal", []),
        "start_time": raw_chromatogram.get("startTime", raw_chromatogram.get("start_time")),
        "end_time": raw_chromatogram.get("endTime", raw_chromatogram.get("end_time")),
        "wavelength": raw_chromatogram.get("wavelength"),
        "intensity_units": raw_chromatogram.get("intensityUnits", raw_chromatogram.get("intensity_units")),
    }


def summarize_peaks(peaks: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "peak_count": len(peaks),
        "total_area": get_total_area(peaks),
        "min_resolution": get_min_resolution(peaks),
        "first_peak_time": get_first_peak_time(peaks),
        "last_peak_time": get_last_peak_time(peaks),
    }


def get_total_area(peaks: list[dict[str, Any]]) -> float:
    if not peaks:
        return 0.0
    total = sum(_as_float(peak.get("area"), 0.0) for peak in peaks)
    return total if total > 0 else float(len(peaks))


def get_min_resolution(peaks: list[dict[str, Any]]) -> float:
    values = [_as_float(peak.get("resolution"), math.nan) for peak in peaks]
    values = [value for value in values if not math.isnan(value)]
    return min(values) if values else float("inf")


def get_first_peak_time(peaks: list[dict[str, Any]]) -> float | None:
    return min((_as_float(peak.get("retention_time"), math.nan) for peak in peaks), default=None)


def get_last_peak_time(peaks: list[dict[str, Any]]) -> float | None:
    return max((_as_float(peak.get("retention_time"), math.nan) for peak in peaks), default=None)


def score_trial(trial: dict[str, Any] | None, min_resolution_constraint: float) -> tuple[float, int, float, float]:
    if not trial or not isinstance(trial.get("result"), dict):
        return (0.0, 0, float("-inf"), 0.0)
    peaks = normalize_peaks(trial["result"].get("peaks", []))
    analysis_time = max((point["time"] for point in normalize_gradient(trial.get("grad", []))), default=0.0)
    min_resolution = get_min_resolution(peaks)
    return (
        get_total_area(peaks),
        1 if min_resolution >= min_resolution_constraint else 0,
        -analysis_time,
        min_resolution,
    )


def find_best_trial(trials: list[dict[str, Any]], min_resolution_constraint: float) -> dict[str, Any] | None:
    best_trial = None
    best_score = (0.0, 0, float("-inf"), 0.0)
    for trial in trials:
        score = score_trial(trial, min_resolution_constraint)
        if score > best_score:
            best_score = score
            best_trial = trial
    if best_trial is None:
        return None
    gradient = normalize_gradient(best_trial.get("grad", []))
    return {
        "trial_no": best_trial.get("no"),
        "total_area": best_score[0],
        "meets_constraint": best_score[1] == 1,
        "analysis_time": max((point["time"] for point in gradient), default=0.0),
        "min_resolution": best_score[3],
        "gradient": gradient,
    }


def _append_pending_trial(
    trials: list[dict[str, Any]],
    gradient: list[dict[str, float]],
    *,
    phase: str,
    step: str,
    rationale: str = "",
) -> tuple[list[dict[str, Any]], str, bool]:
    next_trial = _with_selected_gradient(
        {
            "no": len(trials) + 1,
            "grad": [],
            "result": None,
            "opt_data": {},
        },
        gradient,
        rationale=rationale,
        phase=phase,
        step=step,
    )
    updated_trials = [dict(trial) for trial in trials]
    updated_trials.append(next_trial)
    message = f"LLM-selected gradient recorded for Trial {next_trial.get('no')}."
    return updated_trials, message, False


def _with_selected_gradient(
    trial: dict[str, Any],
    gradient: list[dict[str, float]],
    *,
    rationale: str = "",
    phase: str | None = None,
    step: str,
) -> dict[str, Any]:
    selected_gradient = normalize_gradient(gradient)
    next_trial = dict(trial)
    opt_data = dict(next_trial.get("opt_data", {}))
    step_data = dict(opt_data.get("step_data", {}))
    step_data["llm_selected_gradient"] = selected_gradient
    if rationale:
        step_data["llm_rationale"] = rationale
    step_data.setdefault("iteration", next_trial.get("no"))
    opt_data["phase"] = phase or opt_data.get("phase") or "llm_selected"
    opt_data["step"] = step
    opt_data["step_data"] = step_data
    next_trial.update(
        {
            "grad": selected_gradient,
            "result": next_trial.get("result"),
            "opt_data": opt_data,
        }
    )
    return next_trial


def _find_pending_trial_index(trials: list[dict[str, Any]]) -> int | None:
    for index in range(len(trials) - 1, -1, -1):
        if trials[index].get("result") is None:
            return index

    return None


def _format_float(value: Any) -> str:
    number = _nullable_float(value)
    if number is None:
        return ""
    if math.isinf(number):
        return "inf"
    return f"{number:.4g}"


def _as_float(value: Any, default: float) -> float:
    try:
        result = float(value)
        if math.isnan(result):
            return default
        return result
    except (TypeError, ValueError):
        return default


def _nullable_float(value: Any) -> float | None:
    try:
        if value is None:
            return None
        result = float(value)
        return None if math.isnan(result) else result
    except (TypeError, ValueError):
        return None
