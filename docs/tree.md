# bank-of-japan-mcp-server - Directory Structure

Generated on: 2026-12-27 18:15:23

```text
bank-of-japan-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   └── template.md
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── bank-of-japan-guide/
│       └── SKILL.md
├── src/
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── boj-dataframe-describe.tool.ts
│   │       │   ├── boj-dataframe-drop.tool.ts
│   │       │   ├── boj-dataframe-query.tool.ts
│   │       │   ├── boj-get-jgb-yields.tool.ts
│   │       │   ├── boj-get-policy-rates.tool.ts
│   │       │   ├── boj-get-series-observations.tool.ts
│   │       │   ├── boj-get-tankan.tool.ts
│   │       │   ├── boj-list-reference.tool.ts
│   │       │   └── boj-search-series.tool.ts
│   │       ├── boj-empty-selection.ts
│   │       ├── boj-observation-schemas.ts
│   │       └── boj-schemas.ts
│   ├── services/
│   │   ├── boj-canvas-cursor.ts
│   │   ├── boj-canvas-sql.ts
│   │   ├── boj-canvas.ts
│   │   ├── boj-catalog-flat.ts
│   │   ├── boj-catalog-model.ts
│   │   ├── boj-catalog-search.ts
│   │   ├── boj-catalog-sqlite.ts
│   │   ├── boj-catalog.ts
│   │   ├── boj-client.ts
│   │   ├── boj-current-policy.ts
│   │   ├── boj-databases.ts
│   │   ├── boj-meetings.ts
│   │   ├── boj-observations-plan.ts
│   │   ├── boj-observations-spool.ts
│   │   ├── boj-observations.ts
│   │   ├── boj-pagination.ts
│   │   ├── boj-period.ts
│   │   ├── boj-policy-pages.ts
│   │   ├── boj-policy-rates.ts
│   │   ├── boj-runtime.ts
│   │   ├── boj-tankan-codebook.ts
│   │   ├── boj-tankan-selector.ts
│   │   └── jgb-yields.ts
│   ├── catalog-cli.ts
│   └── index.ts
├── tests/
│   ├── fuzz/
│   ├── helpers/
│   │   └── boj-fixtures.ts
│   ├── integration/
│   │   ├── boj-catalog-loading.test.ts
│   │   ├── boj-catalog-sqlite.test.ts
│   │   ├── boj-dataframe.test.ts
│   │   ├── boj-discovery-tankan.test.ts
│   │   ├── boj-discovery.test.ts
│   │   ├── boj-jgb-yields.test.ts
│   │   ├── boj-observations.test.ts
│   │   ├── boj-staging.test.ts
│   │   └── usage-reporting.test.ts
│   ├── prompts/
│   ├── resources/
│   ├── services/
│   │   ├── boj-client.test.ts
│   │   └── boj-period.test.ts
│   ├── smoke/
│   └── tools/
│       ├── boj-get-policy-rates.tool.test.ts
│       └── boj-policy-meetings.tool.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
