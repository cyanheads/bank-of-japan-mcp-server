---
name: bank-of-japan-guide
description: Use boj_* tools when researching published Bank of Japan statistics, Tankan actuals and forecasts, or realized overnight call rates. Resolve catalog and survey identifiers, check coverage before reporting gaps, and retrieve complete observation windows for analysis.
license: Apache-2.0
metadata:
  author: "cyanheads"
  version: "1.3"
---

## Scope

Use this keyless server for BOJ Time-Series Data Search. For Japan’s CPI, GDP and national accounts, a Monetary Policy Meeting guideline or Japanese government bond yields, use the official sources linked by `boj_list_reference` under `coverage_gaps`.

## Identifiers

- Get database codes from `boj_list_reference` (`databases`) and series identifiers from `boj_search_series`. Copy `qualified_code` exactly, including its database prefix, apostrophe and any `@` in the code. A qualified code needs only its named database. Bare Tankan identifiers resolve in CO, and other bare identifiers need all 49 non-CO catalogs. Qualify an ambiguous identifier using the returned choices.
- For a branch, copy the returned `path` from a header in the same database's `layers` topic. Use the parent path to browse immediate child headers. A ready empty child page can still contain series. Pass that path and a native frequency to `boj_get_series_observations`. When starting from a series row’s five-position `layer`, drop trailing zeros first.
- Get Tankan selector codes from `tankan_codes`, filtering by dimension. On `invalid_tankan_dimension`, check the rejected `value` against `candidates`. Match the codebook group to your survey item before retrying with a code. `boj_get_tankan` checks the requested combinations against the CO catalog and returns each matched `qualified_code` and its decoded dimensions.

## Gates

- Before reporting an absent series, require `ready` for the relevant catalog. A scoped call can return `catalog_loading` after 20 seconds. The load continues, so retry with the same inputs. For `catalog_unavailable` or a `stale` entry, qualify any absence by the catalog's availability or vintage. An unscoped search excludes CO even when the omitted count is known. Search CO directly for Tankan and turn off `active_only` when looking for discontinued series.
- Before reporting an observation gap, distinguish a confirmed unknown code, an unprocessed or deferred code, a resolved empty date window, a dated null and a numeric zero. A `collecting` response gives progress only. Read `recorded_start` and `recorded_end` in the series’ native frequency. For example, a quarterly `end` of `202603` is `2026-Q3`. The catalog's recorded range can lag the export. Use completed window counts and exported observations for claims about the requested window.
- Before comparing Tankan series, verify the same measure and survey dimensions. If a combination is unavailable, choose a complete tuple from `availableCombinations`. Copy its aggregation, frequency and series type together. Check `discontinuedFrequencies` when researching historical coverage. An alternative type can measure something different, such as reporting-company counts instead of a yen level. An available series can still have an empty date window.

## Core chain

For known measures, start with a database-scoped search. Search words are literal and whitespace-separated. Each can match a code fragment or metadata, and all must match. English name words outrank partial matches. Check the measure before using the first hit, especially for `consumer price index`, which can match corporate goods prices. Try fewer terms or a short Japanese substring if a translation yields nothing. To browse the published classification, start at a database's root layers and walk into its child paths. Pass the chosen identifiers or branch to `boj_get_series_observations`. If a branch has no series at the selected frequency, check the returned `available_frequencies` before changing the path.

Keep date bounds and reported periods in context with each series' native frequency. ISO date bounds are inclusive dates for daily and weekly series. For monthly and coarser series, an ISO date maps to its containing period. For FY and FH, the year begins in April, so January 2025 belongs to FY 2024 and FH `2024-H2`. Use the reference frequency topic to distinguish calendar and fiscal labels and to check the weekday of a weekly series. `W` matches all weekly variants.

## Workflows

- **Tankan actuals and forecasts.** The default selection is business-conditions DIs for large manufacturers and nonmanufacturers, with actual and forecast horizons. Check the horizon, size and series type on each returned series before comparing across groups or periods. In the Annual Projections codebook group, horizons `2`, `3`, `4` and `5` identify December, September, June and March forecast rounds respectively. Horizon and detail labels depend on the item group.
- **Realized and basic rates.** In `boj_get_policy_rates`, keep the daily and monthly realized rates on their respective latest non-null dates. For a historical window, pass the rate's `qualified_code` to `boj_get_series_observations`. Report the basic discount and loan rate separately. For change history, use `changes` for effective changes and keep `baseline` as the first observed rate. The meeting guideline comes from policy statements.
- **Complete observation windows.** The series limit counts roster members and the observation limit counts values per series. Within a roster page, the latest slice comes first and dates within a slice ascend. Resume `collecting` with its `cursor`. After `ready`, `next_cursor` reads earlier observations for the current roster page and `next_selection_cursor` advances to other series. Use the originating tool and keep the original selection, window and paging options. An expired cursor requires a fresh request.
- **SQL.** Request staging for a full roster-page window. Take `staged.canvas_id` to `boj_dataframe_describe` for table names, columns, and recorded and staged ranges, then use `boj_dataframe_query` with a read-only DuckDB `SELECT`. To page a series manifest, use the cursor with the `table_name` that returned it. To stage further roster pages beside the first, pass the same canvas ID with `next_selection_cursor`. Tables expire with the canvas. Without a staging handle, use the inline continuation when available. Staged rows retain dated nulls even when the preview omits them.
- **SQL pages.** Give result columns distinct aliases and use a top-level `ORDER BY` with tie-breakers that make row order deterministic. When unordered results overflow, rerun with that ordering or narrow the query. For continuation, preserve the SQL and limit and finish paging before adding or dropping tables on the canvas. If the canvas expires, stage the originating window again.
