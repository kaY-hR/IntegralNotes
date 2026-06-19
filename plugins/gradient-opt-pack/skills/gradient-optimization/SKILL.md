---
name: gradient-optimization
description: "Use when orchestrating LC gradient optimization in IntegralNotes with Shimadzu LC LabSolutions Sync results and OptGrad package blocks."
---

# Gradient Optimization

Use this skill when running an LC gradient optimization loop in IntegralNotes.

The package scripts are execution helpers only. They start and update the trial log, normalize LC results, compute objective metrics, render chromatogram/peak summaries, and record the gradient selected by the LLM. They do not decide the next gradient. Your job is to inspect the observations, reason from chromatographic principles, propose the next gradient in plain language, and then record that selected gradient through the package block.

## Optimization Intent

Optimize in this priority order:

1. Preserve or increase detected peak signal, area, and count.
2. Satisfy the minimum resolution constraint, normally `Rs >= 1.5`.
3. Shorten analysis time only after peak recovery and separation are protected.
4. Prefer extra resolution only when it does not cost peak recovery or excessive time.

Do not optimize for a pretty gradient shape. Optimize for recoverable peaks, acceptable separation, and a method that can actually be run on the LC.

## Required Observations

Before proposing or running the next trial, inspect:

- The latest OptGrad summary HTML with `renderWorkspaceDocument`.
- The latest LC chromatogram/report HTML with `renderWorkspaceDocument`.
- The latest `trials.json` by resolving the managed data ID and reading the real workspace file with `readWorkspaceFile`.
- Peak count, total area, first and last peak retention times, minimum resolution, and whether peaks are in the useful analysis window rather than only in wash.
- Whether the latest trial lost peaks or area compared with the previous best observed trial.

After inspection, state the decision in plain language before writing a block: run the pending gradient, record a new gradient, stop, or ask the user.

## Knowledge From NoPeakDetectionGradientOptTool

Use these rules as judgment, not as a script:

- If no peaks are detected in the non-wash region, the method is usually too weak or the useful window is misplaced. Move stronger: increase organic strength, widen the gradient window, or use a full-range sweep rather than adding local plateaus.
- If the first full-range sweep finds peaks, map the first and last peak times back onto the current gradient and narrow the next gradient around that solvent-strength window with a small time and `%B` margin.
- If peaks elute much earlier than the target window, reduce early organic strength or compress unused early time. Do not simply extend the run.
- If peaks elute late or are missing, raise the solvent strength or extend the gradient before trying fine separation changes.
- If a specific peak pair has poor resolution, slow the local gradient around that pair. A plateau is appropriate when the problematic pair sits in a narrow solvent-strength band; keep the plateau local and limited.
- If a plateau or slope change reduces peak signal, area, or count materially, roll back toward the previous best trial. Peak recovery outranks resolution.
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

The start block records the initial gradient from its params. It is not an optimizer recommendation. If the initial gradient is not suitable, immediately run the Record Selected Gradient block with the corrected gradient before running LC.

### Run Pending LC Trial

Read `next_gradient.json`. If it contains a pending gradient, copy `shimadzu_params_patch` into a fresh visible `shimadzu-lc/run-sequence` block:

- `method`: the selected method input
- `params.time-prog`
- `params.analysis-time`
- `params.wash-concentration`
- a new output path for `raw-result`

Run it with `runAnalysisBlock` when the user explicitly asks you to execute the LC trial or clearly approves execution. Do not say that the agent cannot run `shimadzu-lc/run-sequence`; it uses the same execution pipeline as the UI. Because this can operate real LC hardware through LabSolutions Sync, confirm the trial number, method, gradient, analysis time, and output path before running unless the user already did so.

Do not re-run executed blocks whose `out:` values are managed data IDs.

### Append Result

After the LC run, inspect the generated chromatogram/report HTML. Then insert and run a block with:

- `pluginId`: `general-analysis`
- `blockType`: `.packages/gradient-opt-pack/scripts/append_lc_result.py:main`

Use these inputs:

- input `trials`: the latest trials JSON
- input `lc_result`: the Shimadzu LC `raw-result` dataset

This block records the result and outputs an observation summary. It does not create the next gradient. After it runs, inspect the new summary and updated `trials.json`, then decide the next gradient yourself.

### Record Selected Gradient

When you have chosen the next gradient, insert and run a block with:

- `pluginId`: `general-analysis`
- `blockType`: `.packages/gradient-opt-pack/scripts/record_selected_gradient.py:main`

Use these inputs and params:

- input `trials`: the latest trials JSON
- `params.gradient_json` or `params.time_prog_json`: the selected gradient points as JSON
- `params.rationale`: a concise reason for the LLM decision

If there is no pending trial, this block appends a new pending trial. If a pending trial already exists, it updates that trial. Use the block's `updated_trials` and `next_gradient` as the latest state. Never run an LC gradient that differs from the pending trial recorded in `trials.json`.

## Applying `next_gradient.json`

Copy `shimadzu_params_patch` into the new Shimadzu block params:

- `params.time-prog`
- `params.analysis-time`
- `params.wash-concentration`

If `next_gradient.json` has an empty `gradient`, no next gradient has been recorded yet. Choose a gradient and run the Record Selected Gradient block first.

## Operating Rules

- Preserve every trial result. Use new output paths unless the user explicitly requests replacement.
- Prefer `appendIntegralBlockToNote` over hand-writing `itg-notes` YAML.
- Use the latest `trials.json` as the state source of truth.
- Use Shimadzu LC result datasets with datatype `shimadzu-lc/run-result`.
- The agent can execute `shimadzu-lc/run-sequence` via `runAnalysisBlock` after explicit user approval; do not hand it back as user-only work.
- If `runAnalysisBlock` returns `executionStatus: "error"`, stop and report `errorStage`, `errorMessage`, and `logLines`.
- State your gradient decision and rationale clearly before recording it.
- Do not describe the package as having proposed the next gradient. The LLM owns the proposal.

## Data Files

`next_gradient.json` contains the currently recorded pending trial, if one exists:

- `trial_no`: pending trial number
- `gradient`: points in `{time, phi}` form
- `time_prog`: Shimadzu-compatible `{time, Conc}` points
- `analysis_time`: value to copy to Shimadzu `analysis-time`
- `shimadzu_params_patch`: params to apply to the LC block

`trials.json` contains completed and pending trials, including `result.peaks`, LC result source, objective summaries, best observed trial, and any LLM decision rationale recorded in `opt_data.step_data.llm_rationale`.
