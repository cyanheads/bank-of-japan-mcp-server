<div align="center">
  <h1>@cyanheads/bank-of-japan-mcp-server</h1>
  <p><b>Search Bank of Japan statistics and retrieve time series, Tankan surveys, and policy rates via MCP. STDIO or Streamable HTTP.</b>
  <div>7 Tools (+1 opt-in) · 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.3.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/bank-of-japan-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.5.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/bank-of-japan-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/bank-of-japan-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.4.4-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/bank-of-japan-mcp-server/releases/latest/download/bank-of-japan-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22bank-of-japan-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fbank-of-japan-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://bank-of-japan.caseyjhand.com/mcp](https://bank-of-japan.caseyjhand.com/mcp)

</div>

---

## Overview

Statistics from the Bank of Japan's Time-Series Data Search, across all 50 of its databases. Search series metadata in English or Japanese, pull observations at each series' published frequency, select Tankan survey series by industry and firm size, and read realized overnight call rates alongside the basic discount and loan rate. Large observation windows can be staged as DuckDB tables and queried with SQL. Runs as a stdio process, a local Streamable HTTP server, or the public hosted endpoint above, with no API key.

### Tools

| Tool | Description |
|:---|:---|
| `boj_search_series` | Find series by code or English and Japanese keywords, filtered by database and frequency |
| `boj_get_series_observations` | Fetch observations by series code or database branch, at each series' native frequency |
| `boj_get_tankan` | Retrieve Tankan survey observations by item, industry, firm size, and horizon |
| `boj_get_policy_rates` | Get realized overnight call rates and the basic discount and loan rate with its change history |
| `boj_list_reference` | Browse databases, layer paths, period formats, Tankan codes, policy-rate series, coverage gaps, and attribution |
| `boj_dataframe_describe` | List staged tables, their columns, and each series' recorded and staged ranges |
| `boj_dataframe_query` | Run one read-only SQL `SELECT` over staged tables |
| `boj_dataframe_drop` | Remove a staged table. Opt-in via `BOJ_DATAFRAME_DROP_ENABLED=true` |

## Capability reference

The [Bank of Japan guide](./skills/bank-of-japan-guide/SKILL.md) covers catalog discovery, Tankan selections, and SQL across staged series. MCP clients can read it at `skill://bank-of-japan-guide/SKILL.md`.

### `boj_search_series` <sub>tool</sub>

- Each word in `query` can match part of a series code or its English or Japanese metadata. Exact codes rank first. Next come whole words in the English name (including a plural `s`), then word starts in the English name or category, then other substring matches. Within each tier, results follow database code and BOJ row order. Filter with `db`, `frequency` (a native code such as `M` or a BOJ label such as `MONTHLY`), and `active_only` (default `true`, which drops discontinued series). Up to 100 series per page (default 25), continued with `next_cursor`
- Pass a returned `qualified_code`, such as `FM08'FXERD01`, directly to `boj_get_series_observations`. Both tools accept the typographic separators `’` and `＇` in qualified codes.
- Unscoped searches leave out the Tankan database (`CO`) and report its matches in `excluded_co_matches`; set `db: "CO"` to search it, or use `boj_get_tankan`
- Cold searches scoped by `db` or a qualified code wait up to 20 seconds for that database. Unscoped searches report missing catalogs immediately. Retry `catalog_loading` with the same inputs while the downloads continue. `stale` lists databases served from an older generation.

---

### `boj_get_series_observations` <sub>tool</sub>

- Exactly one of `codes` (bare or qualified `DB'CODE` identifiers; the first 250 unique are resolved and the rest returned in `unprocessed_codes`) or `branch` (`db`, `layer` path, and `frequency` from `boj_list_reference`). Codes the catalog lacks land in `not_found`; a bare code shared by several databases fails as `ambiguous_code` with its qualified candidates
- A bare 20-character Tankan code resolves in CO. Other bare codes resolve across the 49 non-CO databases. A qualified code needs only its named database.
- `start_date` / `end_date` take `YYYY`, `YYYY-Hn`, `YYYY-Qn`, `YYYY-MM`, or `YYYY-MM-DD`, including lowercase `q` and `h`. Returned periods use each series' native frequency and calendar convention. `series_limit` sets series per roster page (default 1, cap 250) and `limit` the newest observations returned per series (default 25, cap 1,000)
- A long collection returns `status: "collecting"` and a `cursor` to resend with the same inputs. DuckDB automatically stages a finished roster page when it overflows the inline preview. Set `stage: true` to stage a smaller window for SQL. Pass the returned `staged.canvas_id` to add another table to that canvas.
- Without DuckDB, use `next_cursor` to read earlier observations inline. Use `next_selection_cursor` to move to the next roster page.

---

### `boj_get_tankan` <sub>tool</sub>

- `{}` returns the business conditions DI (item `601`) for large manufacturers and nonmanufacturers, actual and forecast. `item`, `industries`, `sizes`, `horizons`, `series_type`, `frequency`, `aggregation`, and `detail_item` take BOJ codes or the published labels from `boj_list_reference` topic `tankan_codes`
- On `invalid_tankan_dimension`, check `value` and `candidates`. Up to five matching labels include their codes and any codebook group. Use `total_candidates` to tell when to browse the full dimension.
- Same date window, cursors, and staging as `boj_get_series_observations`, with `series_limit` defaulting to 4 (cap 25); each series carries its decoded `dimensions`
- For an unavailable selection, use a complete `aggregation`, `frequency`, and `series_type` tuple from `availableCombinations`. `availableAggregations` lists choices when changing aggregation alone resolves the selection. Check `discontinuedFrequencies` for historical coverage and `availableSeriesTypes` for alternatives at the requested frequency. For example, the predicted USD/JPY survey rate uses series type `D` (Average). Set `include_discontinued: true` to include discontinued series.

---

### `boj_get_policy_rates` <sub>tool</sub>

- The latest daily uncollateralized overnight call rate (average, high, low), the latest monthly average, and the latest basic discount and loan rate, each with its own latest date and `qualified_code` for observation lookup
- Basic-rate changes newest first, with the first observed rate as `baseline`; up to 100 per page (default 25), continued with `next_cursor`. Reads BOJ directly, so it answers before the catalog has loaded

---

### `boj_list_reference` <sub>tool</sub>

- `topic`: `databases` (codes, names, categories, and per-database catalog status and counts), `layers` (requires `db`; the bilingual hierarchy headers a `branch` is built from), `frequencies`, `tankan_codes` (optional `dimension`), `policy_rates`, `coverage_gaps`, or `attribution`
- Each header includes BOJ's five `layer` coordinates and a trimmed `path`. Pass `path` as `layer` to browse its immediate children or as `branch.layer` to retrieve observations. For example, `{"topic":"layers","db":"PR01","layer":[1,1]}` lists the children of `[1,1]`. Omit `layer` to page all headers in source order.
- Up to 100 entries per page (default 25), continued with `next_cursor`; `db` applies only to `layers` and `dimension` only to `tankan_codes`

---

### `boj_dataframe_describe` <sub>tool</sub>

- `canvas_id` from a `staged` result, optionally narrowed to one `table_name`
- Columns, row and series counts, expiry, and a manifest with each series' `qualified_code` and recorded and staged ranges. Manifests page at up to 100 entries (default 25), continued with the table's `next_cursor` and its `table_name`.

---

### `boj_dataframe_query` <sub>tool</sub>

- `canvas_id` and one read-only `SELECT` (CTEs allowed), up to 65,536 UTF-16 code units, under a 30-second deadline that includes waiting for the canvas
- Up to 1,000 rows per page (default 25). Paging needs a top-level `ORDER BY` with unique tie-breakers; an unordered result that overflows comes back `truncated` with a `hint` in place of `next_cursor`

---

### `boj_dataframe_drop` <sub>tool</sub>

- `canvas_id` and `table_name`; returns `removed`
- Not registered unless `BOJ_DATAFRAME_DROP_ENABLED=true`, and needs DuckDB

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

BOJ-specific:

- SQLite or a portable flat-file cache stores each database on first use. A scoped request can load its database alongside a background load. Allow room for two decompressed metadata exports alongside the published catalog.
- One queue paces every BOJ request, catalog downloads included, at least 2 seconds apart, so loading the whole catalog cold takes a while
- BOJ republishes its catalog at 09:00 JST (00:00 UTC). The HTTP server refreshes the local copy daily at 00:01 UTC, and a result answered from a copy older than the current BOJ day names those databases in `stale`
- Native installs (npm, Docker) stage observation windows in DuckDB for SQL; the Claude Desktop `.mcpb` bundle runs with the canvas off and continues observations inline
- BOJ's API carries no Japanese Government Bond yields and no announced policy target. `boj_list_reference` topic `coverage_gaps` points to the [Ministry of Finance JGB yield series](https://www.mof.go.jp/english/policy/jgbs/reference/interest_rate/index.htm) and the [BOJ Monetary Policy Meetings archive](https://www.boj.or.jp/en/mopo/mpmsche_minu/index.htm)
- For Japan’s CPI and GDP, `coverage_gaps` links to the [Statistics Bureau of Japan](https://www.stat.go.jp/english/data/cpi/index.html) and the [Cabinet Office’s national accounts](https://www.esri.cao.go.jp/en/sna/menu.html). A search for `consumer price index` can match rows in BOJ’s Corporate Goods Price Index.

Agent-friendly output:

- Provenance: every result carries BOJ's required `attribution`; series rows add their `lastUpdate` revision and catalog `publication` stamp, and observation results the `export_dates` of the BOJ exports they read
- Series rows include `recorded_start` and `recorded_end` in native period labels. For quarterly Tankan data, BOJ’s compact `end` value `202603` means `2026-Q3`. An unavailable bound is `null`.
- Exact counts and explicit gaps: `window_count`, `null_count`, and `returned_count` per series and per page; dated nulls stay in staged tables and come back inline with `include_nulls`; `not_found` holds only codes the catalog confirms absent
- Disclosed caps: observation and dataframe results report requested and applied limits, and search, reference, and policy results add a notice when a page size is capped
- Typed states: `status` (`ready`, `collecting`, `catalog_loading`, `catalog_unavailable`), with the collection `cursor`, inline `next_cursor`, and roster `next_selection_cursor` kept separate

## Getting started

Connect to the hosted instance, no install:

```sh
claude mcp add --transport http bank-of-japan-mcp-server https://bank-of-japan.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add bank-of-japan-mcp-server -- npx -y @cyanheads/bank-of-japan-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "bank-of-japan-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/bank-of-japan-mcp-server"]
    }
  }
}
```

No API key is needed; the package runs on Node.js 24 or later. Setting `BOJ_DATAFRAME_DROP_ENABLED=true` (`-e BOJ_DATAFRAME_DROP_ENABLED=true`, or an `env` entry) adds `boj_dataframe_drop`. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `BOJ_CATALOG_DIR` | Writable directory for the persisted series catalog. Use the same one for the server and `boj-catalog`. | `$XDG_CACHE_HOME/bank-of-japan-mcp-server`, else `~/.cache/bank-of-japan-mcp-server` |
| `BOJ_DATAFRAME_DROP_ENABLED` | Set `true` to register `boj_dataframe_drop`. | `false` |
| `CANVAS_PROVIDER_TYPE` | SQL staging engine. `none` turns staging off; observations then continue inline and the dataframe tools report `canvas_unavailable`. | `duckdb` (`none` in the `.mcpb` bundle) |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. | `auto` (`stateless` in the Docker image) |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<app-root>/logs` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | Set to `true` to send the server's author a daily summary of tool-call counts, failure types, and latency. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for every server setting and the common framework overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Set `MCP_USAGE_REPORTING=true` to opt in. Set `DO_NOT_TRACK=1` to disable reports even when opted in. Any nonblank `DO_NOT_TRACK` value other than `0`, `false`, `no`, or `off` disables reporting, regardless of case.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.4.4](https://bun.sh/) or higher (or Node.js v24+).

- **Clone and install**:

  ```sh
  git clone https://github.com/cyanheads/bank-of-japan-mcp-server.git
  cd bank-of-japan-mcp-server && bun install
  ```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  ```

### Catalog

Each database's catalog downloads from BOJ the first time a call needs it. To load or check all 50 ahead of time, run the package's `boj-catalog` command with the same `BOJ_CATALOG_DIR` as the server:

```sh
npx -y -p @cyanheads/bank-of-japan-mcp-server boj-catalog init     # load missing or out-of-date databases
npx -y -p @cyanheads/bank-of-japan-mcp-server boj-catalog refresh  # reload every database
npx -y -p @cyanheads/bank-of-japan-mcp-server boj-catalog verify   # exit non-zero if any database is missing
```

From a source build, `bun run mirror:init`, `bun run mirror:refresh`, and `bun run mirror:verify` do the same.

### Docker

```sh
docker run --rm -p 127.0.0.1:3010:3010 -v boj-catalog:/usr/src/app/.mirror ghcr.io/cyanheads/bank-of-japan-mcp-server:latest
```

The image defaults to HTTP transport and stateless session mode, logs to `/var/log/bank-of-japan-mcp-server`, and keeps its catalog in `/usr/src/app/.mirror`, which the volume above persists across restarts. To run it over stdio from an MCP client, use `"command": "docker"` with `"args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "-v", "boj-catalog:/usr/src/app/.mirror", "ghcr.io/cyanheads/bank-of-japan-mcp-server:latest"]`. To build locally, `docker build -t bank-of-japan-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point: tool registration, canvas setup, the daily HTTP catalog refresh, and shutdown. |
| `src/catalog-cli.ts` | The `boj-catalog` command: `init`, `refresh`, and `verify`. |
| `src/mcp-server/tools` | Tool definitions (`definitions/*.tool.ts`) and the catalog and observation schemas they share. |
| `src/services` | Paced BOJ client, SQLite and flat-file catalogs, observation collection, Tankan codebook, policy-rate history, and DuckDB staging. |
| `tests/` | Unit and fixture-backed integration tests. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules, and [`docs/design.md`](./docs/design.md) for the design notes. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools in the `createApp()` `tools` array in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.

The Bank of Japan's terms govern reuse of its data. Its site notice requires source credit when copying data, and prior permission for commercial reproduction, designated materials, and images. See the [Time-Series Data Search site notice](https://www.stat-search.boj.or.jp/info/notice_en.html), [API notice](https://www.stat-search.boj.or.jp/info/api_notice_en.pdf), [API manual](https://www.stat-search.boj.or.jp/info/api_manual_en.pdf), and [Tankan codebook](https://www.stat-search.boj.or.jp/info/tankan_code_en.html).

> This service uses the API provided by the "Bank of Japan Time-Series Data Search." The Bank of Japan does not guarantee the content of the service.
