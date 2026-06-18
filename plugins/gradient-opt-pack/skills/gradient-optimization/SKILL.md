---
name: gradient-optimization
description: "Use when orchestrating LC gradient optimization in IntegralNotes with Shimadzu LC LabSolutions Sync results and OptGrad package blocks."
---

# Gradient Optimization

Use this skill when running an LC gradient optimization loop in IntegralNotes.

The package scripts maintain state, normalize LC results, and create a candidate next gradient. They are not the final authority. Your job is to inspect the chromatogram, peak table, trial history, and candidate, then decide whether the candidate is chemically and operationally reasonable.

## Optimization Intent

Optimize in this priority order:

1. Preserve or increase detected peak signal/area/count.
2. Satisfy the minimum resolution constraint, normally `Rs >= 1.5`.
3. Shorten analysis time only after the first two goals are protected.
4. Prefer extra resolution only when it does not cost peak recovery or excessive time.

Do not optimize for a pretty gradient shape. Optimize for recoverable peaks, acceptable separation, and a method that can actually be run on the LC.

## Required Observations

Before proposing or running the next trial, inspect:

- The latest OptGrad summary HTML with `renderWorkspaceDocument`.
- The latest LC chromatogram/report HTML with `renderWorkspaceDocument`.
- The latest `trials.json` and `next_gradient.json` by resolving the managed data ID and reading the real workspace file with `readWorkspaceFile`.
- Peak count or total area, first and last peak retention times, minimum resolution, and whether peaks are in the useful analysis window rather than only in wash.

After inspection, state the decision in plain language: accept the package candidate, revise it, stop, or ask the user.

## Knowledge From NoPeakDetectionGradientOptTool

Use these rules as judgment, not as a blind script:

- If no peaks are detected in the non-wash region, the method is usually too weak or the useful window is misplaced. Move stronger: increase organic strength, widen the gradient window, or use a full-range sweep rather than adding local plateaus.
- If the first full-range sweep finds peaks, map the first and last peak times back onto the current gradient and narrow the next gradient around that solvent-strength window with a small time and `%B` margin.
- If peaks elute much earlier than the target window, reduce early organic strength or compress unused early time. Do not simply extend the run.
- If peaks elute late or are missing, raise the solvent strength or extend the gradient before trying fine separation tricks.
- If a specific peak pair has poor resolution, slow the local gradient around that pair. A plateau is appropriate when the problematic pair sits in a narrow solvent-strength band; keep the plateau local and limited.
- If a plateau or slope change reduces peak signal/area/count materially, roll back toward the previous best trial. Peak recovery outranks resolution.
- If `Rs` is already acceptable, try modest time compression. Preserve a margin after the last important peak and re-check that peak recovery and `Rs` survive.
- Treat `wash-concentration` around 95% B as cleanup, not as useful separation time.
- Keep changes small once useful peaks are found. Large jumps are appropriate only for no-peak or clearly misplaced-window cases.

## Package Blocks

Use package blocks through `.packages/gradient-opt-pack/scripts/...`; do not copy them into visible workspace scripts.

### Start

Insert a block with `appendIntegralBlockToNote` using:

- `pluginId`: `general-analysis`
- `blockType`: `.packages/gradient-opt-pack/scripts/start_optimization.py:main`

Then run it to create:

- `trials.json`
- `next_gradient.json`
- an HTML summary

The first candidate is intentionally broad. It is meant to discover where peaks elute.

### Review Candidate

Read `next_gradient.json`. Its `shimadzu_params_patch` can be copied into a fresh `shimadzu-lc/run-sequence` block, but first decide whether the candidate is reasonable using the observations and rules above.

If the package candidate is acceptable, use it as-is.

If you revise the candidate, first insert and run a block with:

- `pluginId`: `general-analysis`
- `blockType`: `.packages/gradient-opt-pack/scripts/revise_next_gradient.py:main`

Use these inputs and params:

- input `trials`: the latest trials JSON
- `params.gradient_json` or `params.time_prog_json`: the selected gradient points as JSON
- `params.rationale`: a concise reason for the LLM decision

Then use the revised block's `updated_trials` and `next_gradient` as the latest state. Never run an LC gradient that differs from the pending trial recorded in `trials.json`.

### Run LC Trial

Create a fresh visible `shimadzu-lc/run-sequence` block with `appendIntegralBlockToNote`:

- `method`: the selected method input
- params from the selected `next_gradient.json` `shimadzu_params_patch`
- a new output path for `raw-result`

Run it with `runAnalysisBlock`. Do not re-run executed blocks whose `out:` values are managed data IDs.

### Append Result

After the LC run, inspect the generated chromatogram/report HTML. Then insert and run a block with:

- `pluginId`: `general-analysis`
- `blockType`: `.packages/gradient-opt-pack/scripts/append_result_and_suggest.py:main`

Use these inputs:

- input `trials`: the latest trials JSON, including any LLM revision
- input `lc_result`: the Shimadzu LC `raw-result` dataset

This block records the result and creates the next candidate. Read the new `next_gradient.json`, inspect the summary, and repeat until `is_completed: true` or the user stops.

## Applying `next_gradient.json`

Copy `shimadzu_params_patch` into the new Shimadzu block params:

- `params.time-prog`
- `params.analysis-time`
- `params.wash-concentration`

## Operating Rules

- Preserve every trial result. Use new output paths unless the user explicitly requests replacement.
- Prefer `appendIntegralBlockToNote` over hand-writing `itg-notes` YAML.
- Use the latest `trials.json` as the state source of truth.
- Use Shimadzu LC result datasets with datatype `shimadzu-lc/run-result`.
- If `runAnalysisBlock` returns `executionStatus: "error"`, stop and report `errorStage`, `errorMessage`, and `logLines`.
- If you override a package candidate, record the override through `revise_next_gradient.py:main` before measuring.
- Do not pretend the optimizer made a decision you made. State LLM revisions and their rationale clearly.

## Data Files

`next_gradient.json` contains:

- `trial_no`: pending trial number
- `gradient`: points in `{time, phi}` form
- `time_prog`: Shimadzu-compatible `{time, Conc}` points
- `analysis_time`: value to copy to Shimadzu `analysis-time`
- `shimadzu_params_patch`: params to apply to the LC block

`trials.json` contains completed and pending trials, including `result.peaks`, LC result source, optimizer phase, best-trial summary, and any LLM revision rationale recorded in `opt_data.step_data.llm_rationale`.
