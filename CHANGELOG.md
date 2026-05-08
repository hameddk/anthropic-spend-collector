# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] — 2026-05-08

### Added
- Initial release.
- `runCollector({ apiKey, workspaceId?, from, to, fetch? })` factory.
- Calls Anthropic's `/v1/organizations/cost_report` for real USD spend.
- Calls Anthropic's `/v1/organizations/usage_report/messages` for token counts.
- Joins both endpoints by `(date, workspace_id)`; cost is distributed across
  models proportional to token volume within each workspace+day bucket.
  Documented as a heuristic in the README.
- Cursor-based pagination on both endpoints (`next_page` cursor).
- Errors: `AnthropicSpendError`, `AnthropicSpendConfigError`,
  `AnthropicSpendAuthError`, `AnthropicSpendRateLimitError`,
  `AnthropicSpendApiError`.
- Auth-error classification: any 401 from either endpoint surfaces as
  `errorType: 'auth'` with a hint that Admin API keys (`sk-ant-admin-…`)
  are required.
- Zero dependencies, ESM, Node ≥ 18.
