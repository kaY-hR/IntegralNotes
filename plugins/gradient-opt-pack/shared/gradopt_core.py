from __future__ import annotations

import html
import json
import math
from dataclasses import dataclass
from pathlib import Path
from typing import Any


GRADOPT_DOCUMENT_VERSION = 1
DEFAULT_MIN_RESOLUTION = 1.5
DEFAULT_TARGET_ANALYSIS_TIME = 20.0
DEFAULT_MAX_ITERATIONS = 12


@dataclass(frozen=True)
class OptimizationConfig:
    analysis_time: float
    target_analysis_time: float
    min_resolution_constraint: float
    plateau_count: int
    wash_concentration: float
    max_iterations: int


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
        "plateau_count": int(_as_float(params.get("plateau_count"), 2)),
        "wash_concentration": _as_float(params.get("wash_concentration"), 95.0),
        "max_iterations": int(_as_float(params.get("max_iterations"), DEFAULT_MAX_ITERATIONS)),
        "time_margin": _as_float(params.get("time_margin"), 0.5),
        "phi_margin": _as_float(params.get("phi_margin"), 5.0),
    }


def create_initial_document(params: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    conditions = make_conditions(params)
    start_phi = _as_float(params.get("initial_phi"), 0.0)
    end_phi = _as_float(params.get("final_phi"), 100.0)
    initial_runtime = _as_float(
        params.get("initial_runtime"),
        conditions["target_analysis_time"] * 2.0,
    )
    current_gradient = normalize_gradient(
        [
            {"time": 0.0, "phi": start_phi},
            {"time": initial_runtime, "phi": end_phi},
        ]
    )
    trials, message, completed = suggest_next(
        {
            "version": GRADOPT_DOCUMENT_VERSION,
            "conditions": conditions,
            "trials": [],
        },
        current_gradient=current_gradient,
    )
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
    analysis_time = _as_float(
        conditions.get("analysis_time"),
        max((point.get("time", 0.0) for point in trial.get("grad", [])), default=0.0),
    )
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
    return next_document


def suggest_next(
    document: dict[str, Any],
    *,
    current_gradient: list[dict[str, float]] | None = None,
) -> tuple[list[dict[str, Any]], str, bool]:
    conditions = document.get("conditions", {})
    config = _make_config(conditions)
    trials = [dict(trial) for trial in document.get("trials", [])]

    if trials and trials[-1].get("result") is None:
        return trials, f"Trial {trials[-1].get('no')} is already pending.", False

    completed_trials = [trial for trial in trials if trial.get("result") is not None]
    if len(trials) >= config.max_iterations and completed_trials:
        return _mark_completed(trials), "Maximum iterations reached.", True

    if not trials:
        gradient = normalize_gradient(
            current_gradient
            or [
                {"time": 0.0, "phi": 0.0},
                {"time": config.target_analysis_time * 2.0, "phi": 100.0},
            ]
        )
        return _append_trial(
            trials,
            gradient,
            phase="linear_sweep",
            step="sweep",
            message=(
                f"Initial full-range linear sweep "
                f"({gradient[0]['phi']:.1f}->{gradient[-1]['phi']:.1f}%, "
                f"{gradient[-1]['time']:.1f} min)."
            ),
        )

    latest = completed_trials[-1]
    latest_gradient = normalize_gradient(latest.get("grad", []))
    latest_peaks = normalize_peaks(latest.get("result", {}).get("peaks", []))
    best = find_best_trial(trials, config.min_resolution_constraint)
    latest_score = score_trial(latest, config.min_resolution_constraint)
    best_score = score_trial_by_best(best)

    if not latest_peaks:
        gradient = shift_gradient_stronger(
            latest_gradient,
            phi_shift=10.0,
            max_phi=100.0,
        )
        return _append_trial(
            trials,
            gradient,
            phase="adaptive_gradient",
            step="raise_strength",
            message="No peaks were found. Raising the gradient strength by 10% B.",
            best_trial=best,
        )

    min_resolution = get_min_resolution(latest_peaks)
    if min_resolution >= config.min_resolution_constraint:
        compressed = compress_gradient_time(
            latest_gradient,
            factor=0.9,
            min_end_time=max(config.target_analysis_time * 0.6, get_last_peak_time(latest_peaks) + 1.0),
        )
        if gradient_signature(compressed) != gradient_signature(latest_gradient):
            return _append_trial(
                trials,
                compressed,
                phase="time_compress",
                step="compress",
                message=(
                    f"Resolution constraint is satisfied (min Rs={min_resolution:.2f}). "
                    "Trying a 10% shorter gradient."
                ),
                best_trial=best,
            )
        return (
            _mark_completed(trials),
            "Resolution constraint is satisfied and no more time compression is available.",
            True,
        )

    if len(completed_trials) == 1:
        gradient = build_narrow_gradient_from_peaks(latest_gradient, latest_peaks, config, conditions)
        return _append_trial(
            trials,
            gradient,
            phase="adaptive_gradient",
            step="narrow_window",
            message=(
                "Initial sweep completed. Narrowing the gradient window around observed peaks "
                f"(min Rs={min_resolution:.2f})."
            ),
            best_trial=best,
        )

    plateau_gradient = add_plateaus_for_poor_resolution(
        latest_gradient,
        latest_peaks,
        config,
        plateau_width=_next_plateau_width(latest),
    )

    if gradient_signature(plateau_gradient) != gradient_signature(latest_gradient):
        return _append_trial(
            trials,
            plateau_gradient,
            phase="adaptive_gradient",
            step="add_plateau",
            message=(
                f"Minimum Rs={min_resolution:.2f} is below {config.min_resolution_constraint:.2f}. "
                "Adding or widening plateau regions around poorly separated peaks."
            ),
            best_trial=best,
        )

    adjusted = adjust_gradient_from_score(
        latest_gradient,
        improve=latest_score > best_score,
    )
    return _append_trial(
        trials,
        adjusted,
        phase="adaptive_gradient",
        step="adjust_slope",
        message=(
            f"Minimum Rs={min_resolution:.2f} is below target. "
            "Adjusting gradient slope for another trial."
        ),
        best_trial=best,
    )


def suggest_after_append(document: dict[str, Any]) -> dict[str, Any]:
    trials, message, completed = suggest_next(document)
    next_document = dict(document)
    next_document["trials"] = trials
    next_document["message"] = message
    next_document["is_completed"] = completed
    next_document["best_trial"] = find_best_trial(
        trials,
        _as_float(
            next_document.get("conditions", {}).get("min_resolution_constraint"),
            DEFAULT_MIN_RESOLUTION,
        ),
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

    gradient_rows = []
    for point in next_gradient.get("gradient", []):
        gradient_rows.append(
            "<tr>"
            f"<td>{_format_float(point.get('time'))}</td>"
            f"<td>{_format_float(point.get('phi'))}</td>"
            "</tr>"
        )

    body = f"""<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Gradient Optimization</title>
  <style>
    body {{ font-family: system-ui, sans-serif; margin: 24px; color: #1f2933; }}
    h1 {{ font-size: 20px; margin: 0 0 16px; }}
    h2 {{ font-size: 15px; margin: 22px 0 8px; }}
    table {{ border-collapse: collapse; width: 100%; margin: 8px 0 16px; }}
    th, td {{ border: 1px solid #d8dee4; padding: 6px 8px; font-size: 13px; text-align: left; }}
    th {{ background: #f3f6f8; }}
    code {{ background: #f3f6f8; padding: 1px 4px; border-radius: 4px; }}
    .status {{ padding: 8px 10px; background: #f7fbff; border: 1px solid #c9dff4; }}
  </style>
</head>
<body>
  <h1>Gradient Optimization</h1>
  <div class="status">{html.escape(str(document.get("message", "")))}</div>
  <h2>Conditions</h2>
  <table>
    <tbody>
      <tr><th>analysis_time</th><td>{_format_float(conditions.get("analysis_time"))}</td></tr>
      <tr><th>target_analysis_time</th><td>{_format_float(conditions.get("target_analysis_time"))}</td></tr>
      <tr><th>min_resolution_constraint</th><td>{_format_float(conditions.get("min_resolution_constraint"))}</td></tr>
      <tr><th>max_iterations</th><td>{html.escape(str(conditions.get("max_iterations", "")))}</td></tr>
    </tbody>
  </table>
  <h2>Best Trial</h2>
  <pre>{html.escape(json.dumps(best, ensure_ascii=False, indent=2))}</pre>
  <h2>Trials</h2>
  <table>
    <thead>
      <tr><th>No</th><th>Phase</th><th>Step</th><th>Peaks</th><th>Total Area</th><th>Min Rs</th><th>Status</th></tr>
    </thead>
    <tbody>{''.join(rows)}</tbody>
  </table>
  <h2>Next Gradient</h2>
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


def score_trial_by_best(best: dict[str, Any] | None) -> tuple[float, int, float, float]:
    if not best:
        return (0.0, 0, float("-inf"), 0.0)
    return (
        _as_float(best.get("total_area"), 0.0),
        1 if best.get("meets_constraint") else 0,
        -_as_float(best.get("analysis_time"), 0.0),
        _as_float(best.get("min_resolution"), 0.0),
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


def build_narrow_gradient_from_peaks(
    gradient: list[dict[str, float]],
    peaks: list[dict[str, Any]],
    config: OptimizationConfig,
    conditions: dict[str, Any],
) -> list[dict[str, float]]:
    first = get_first_peak_time(peaks)
    last = get_last_peak_time(peaks)
    if first is None or last is None:
        return gradient

    time_margin = _as_float(conditions.get("time_margin"), 0.5)
    phi_margin = _as_float(conditions.get("phi_margin"), 5.0)
    start_phi = phi_at_time(gradient, max(0.0, first - time_margin)) - phi_margin
    end_phi = phi_at_time(gradient, last + time_margin) + phi_margin
    if end_phi <= start_phi + 1.0:
        end_phi = start_phi + 5.0
    return normalize_gradient(
        [
            {"time": 0.0, "phi": start_phi},
            {"time": config.target_analysis_time, "phi": min(100.0, end_phi)},
        ]
    )


def add_plateaus_for_poor_resolution(
    gradient: list[dict[str, float]],
    peaks: list[dict[str, Any]],
    config: OptimizationConfig,
    *,
    plateau_width: float,
) -> list[dict[str, float]]:
    poor = [peak for peak in peaks if _nullable_float(peak.get("resolution")) is not None and float(peak["resolution"]) < config.min_resolution_constraint]
    if not poor:
        return gradient

    selected = poor[: max(config.plateau_count, 1)]
    points = [dict(point) for point in gradient]
    end_time = max((point["time"] for point in gradient), default=config.target_analysis_time)
    for peak in selected:
        rt = _as_float(peak.get("retention_time"), math.nan)
        if math.isnan(rt) or rt <= 0 or rt >= end_time:
            continue
        phi = phi_at_time(gradient, rt)
        start = max(0.0, rt - plateau_width / 2.0)
        end = min(end_time, rt + plateau_width / 2.0)
        points.extend(
            [
                {"time": start, "phi": phi},
                {"time": end, "phi": phi},
            ]
        )
    return normalize_gradient(points)


def compress_gradient_time(
    gradient: list[dict[str, float]],
    *,
    factor: float,
    min_end_time: float,
) -> list[dict[str, float]]:
    if not gradient:
        return gradient
    end_time = max(point["time"] for point in gradient)
    next_end = max(min_end_time, end_time * factor)
    if next_end >= end_time - 0.05:
        return gradient
    scale = next_end / end_time if end_time > 0 else 1.0
    return normalize_gradient(
        {"time": point["time"] * scale, "phi": point["phi"]}
        for point in gradient
    )


def shift_gradient_stronger(
    gradient: list[dict[str, float]],
    *,
    phi_shift: float,
    max_phi: float,
) -> list[dict[str, float]]:
    return normalize_gradient(
        {"time": point["time"], "phi": min(max_phi, point["phi"] + phi_shift)}
        for point in gradient
    )


def adjust_gradient_from_score(gradient: list[dict[str, float]], *, improve: bool) -> list[dict[str, float]]:
    if not gradient:
        return gradient
    factor = 1.1 if improve else 1.2
    end_time = max(point["time"] for point in gradient)
    return normalize_gradient(
        {"time": point["time"] * factor if point["time"] > 0 else 0.0, "phi": point["phi"]}
        for point in gradient
        if point["time"] * factor <= end_time * 1.5
    )


def phi_at_time(gradient: list[dict[str, float]], time_value: float) -> float:
    if not gradient:
        return 0.0
    if time_value <= gradient[0]["time"]:
        return gradient[0]["phi"]
    if time_value >= gradient[-1]["time"]:
        return gradient[-1]["phi"]
    for left, right in zip(gradient, gradient[1:]):
        if left["time"] <= time_value <= right["time"]:
            span = right["time"] - left["time"]
            if abs(span) < 1e-9:
                return right["phi"]
            ratio = (time_value - left["time"]) / span
            return left["phi"] + ratio * (right["phi"] - left["phi"])
    return gradient[-1]["phi"]


def gradient_signature(gradient: list[dict[str, float]]) -> tuple[tuple[float, float], ...]:
    return tuple((round(point["time"], 3), round(point["phi"], 3)) for point in normalize_gradient(gradient))


def _append_trial(
    trials: list[dict[str, Any]],
    gradient: list[dict[str, float]],
    *,
    phase: str,
    step: str,
    message: str,
    best_trial: dict[str, Any] | None = None,
) -> tuple[list[dict[str, Any]], str, bool]:
    next_trial = {
        "no": len(trials) + 1,
        "grad": normalize_gradient(gradient),
        "result": None,
        "opt_data": {
            "phase": phase,
            "step": step,
            "step_data": {
                "iteration": len(trials) + 1,
                "plateau_width": _next_plateau_width(trials[-1]) if trials else 0.5,
            },
            "history": {},
            "config": {},
            "best_trial": best_trial,
        },
    }
    updated_trials = [dict(trial) for trial in trials]
    updated_trials.append(next_trial)
    return updated_trials, message, False


def _mark_completed(trials: list[dict[str, Any]]) -> list[dict[str, Any]]:
    if not trials:
        return trials
    updated = [dict(trial) for trial in trials]
    latest = dict(updated[-1])
    latest["opt_data"] = {
        **latest.get("opt_data", {}),
        "phase": "completed",
        "step": "done",
    }
    updated[-1] = latest
    return updated


def _next_plateau_width(latest_trial: dict[str, Any] | None) -> float:
    if not latest_trial:
        return 0.5
    opt_data = latest_trial.get("opt_data", {})
    step_data = opt_data.get("step_data", {}) if isinstance(opt_data, dict) else {}
    current = _as_float(step_data.get("plateau_width"), 0.5)
    return min(2.0, current + 0.25)


def _make_config(conditions: dict[str, Any]) -> OptimizationConfig:
    return OptimizationConfig(
        analysis_time=_as_float(conditions.get("analysis_time"), DEFAULT_TARGET_ANALYSIS_TIME),
        target_analysis_time=_as_float(
            conditions.get("target_analysis_time"),
            _as_float(conditions.get("analysis_time"), DEFAULT_TARGET_ANALYSIS_TIME),
        ),
        min_resolution_constraint=_as_float(
            conditions.get("min_resolution_constraint"),
            DEFAULT_MIN_RESOLUTION,
        ),
        plateau_count=int(_as_float(conditions.get("plateau_count"), 2)),
        wash_concentration=_as_float(conditions.get("wash_concentration"), 95.0),
        max_iterations=int(_as_float(conditions.get("max_iterations"), DEFAULT_MAX_ITERATIONS)),
    )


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
