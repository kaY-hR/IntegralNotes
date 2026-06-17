---
name: gradient-optimization
description: "Use when orchestrating LC gradient optimization in IntegralNotes with Shimadzu LC LabSolutions Sync results and optgrad Python blocks."
---

# Gradient Optimization

Use this skill to run an LC gradient optimization loop in IntegralNotes.

## Workflow

1. Insert and run `.packages/gradient-opt-pack/scripts/start_optimization.py:main` to create:
   - `trials.json`
   - `next_gradient.json`
   - an HTML summary
2. Read `next_gradient.json` with `resolveManagedDataById` followed by `readWorkspaceFile`.
3. Create a fresh visible `shimadzu-lc/run-sequence` block for the pending trial with `appendIntegralBlockToNote`:
   - input `method`
   - params copied from `shimadzu_params_patch`
   - keep a new output path for `raw-result`
4. Run the new Shimadzu LC block with `runAnalysisBlock`.
5. Inspect the generated `00_report.html` with `renderWorkspaceDocument`.
6. Insert and run `.packages/gradient-opt-pack/scripts/append_result_and_suggest.py:main` with:
   - previous `trials.json`
   - the Shimadzu LC `raw-result` dataset
7. Read the new `next_gradient.json`.
8. Repeat until `next_gradient.json` has `is_completed: true` or the user stops.

## Applying `next_gradient.json`

Copy `shimadzu_params_patch` from `next_gradient.json` into the new `shimadzu-lc/run-sequence` block params:

   - `params.time-prog`
   - `params.analysis-time`
   - `params.wash-concentration`

## Rules

- Keep the numeric suggestion logic in the Python blocks. Do not invent a replacement gradient manually unless the user explicitly asks.
- Use the latest `trials.json` as the state source of truth.
- Use Shimadzu LC result datasets with datatype `shimadzu-lc/run-result`.
- After any block execution returns `htmlReportPaths`, inspect the relevant HTML report with `renderWorkspaceDocument` before deciding the next step.
- Preserve every trial result. Do not overwrite old `trials.json`; write the next block output to a new path unless the user explicitly requests replacement.
- If the Shimadzu block result contains no peaks, continue through the Python suggestion block. The optimizer will raise gradient strength rather than relying on manual judgement.
- Do not copy package Python scripts into visible workspace paths. Use the package block path under `.packages/gradient-opt-pack/scripts/...`.
- Do not re-run executed blocks whose `out:` values are managed data IDs. Create a fresh block for each LC trial.
- Prefer `appendIntegralBlockToNote` over hand-writing `itg-notes` YAML, because it imports package Python blocks and assigns default output paths.
- If `runAnalysisBlock` returns `executionStatus: "error"`, stop and report the returned `errorStage`, `errorMessage`, and `logLines` instead of retrying the same block.

## Data Files

`next_gradient.json` contains:

- `trial_no`: pending trial number
- `gradient`: points in `{time, phi}` form
- `time_prog`: Shimadzu-compatible `{time, Conc}` points
- `analysis_time`: value to copy to Shimadzu `analysis-time`
- `shimadzu_params_patch`: params to apply to the LC block

`trials.json` contains all completed and pending trials, including `result.peaks`, source LC result path, optimizer phase, and best-trial summary.
