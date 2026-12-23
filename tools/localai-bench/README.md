# Local VLM trial (2026-11-18)

Ollama + `qwen3-vl:32b-instruct` on RTX 5090, scored against `server/fixtures/`.
Results and conclusions: docs/kitlog_mvp_plan.html §06 "로컬 AI 시험".

These scripts ran from the session scratchpad; image paths (`../hi`, `../r`, `tiles*`) point there.
Page images: WinRT PDF render (long edge 2000 for decal/assembly, 1000 for classification).

- `bench.mjs` — one call per page, or `TILED=1 TILEDIR=tiles3` with tiles from `tiles.ps1 -Cols 3 -Rows 3 -Overlap 0.2 -Scale 2`.
  `DP=prompt_decal3.txt V3=1` = raw "mark"/"label" items, resolved by code (`lib.mjs`).
- `pass2.mjs` — labels whose number was not read: zoomed crop (`crop.ps1`, ×4) + one-question prompt.
- `classify.mjs` — page kinds (assembly / decal / parts_list / other), multi-label.
- `lib.mjs` — `resolveItems` (marks + labels → count / opposite_of, part-number filter) and `scoreDecals`.

Lessons: `num_ctx` 8192 (32768 overflowed 32GB VRAM → 40× slower); `format` = JSON schema;
coordinates as `point_2d` on 0–1000; let the model report, let code apply the reading rules.
