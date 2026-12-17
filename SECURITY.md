# Security Policy

## Supported Versions

| Version | Supported |
|---------|-----------|
| 2.x     | Yes       |
| < 2.0   | No        |

## Reporting a Vulnerability

Please report security vulnerabilities privately via [GitHub Security Advisories](https://github.com/mcp-tool-shop-org/repo-knowledge/security/advisories/new) or by email at **64996768+mcp-tool-shop@users.noreply.github.com**. Please do not file public issues for vulnerabilities.

**When reporting:**
- Describe the vulnerability and its potential impact
- Include steps to reproduce if possible
- Indicate the version affected
- Do NOT include secrets, credentials, or API keys in your report

### Response timeline

| Action | Target |
|--------|--------|
| Acknowledge report | 48 hours |
| Assess severity | 7 days |
| Release fix / coordinated disclosure | 90 days |

## Scope

This policy covers the `@mcptoolshop/repo-knowledge` npm package, including:
- The `rk` CLI
- The MCP server
- Database schema and migrations
- Bundled templates

## Security Considerations

- repo-knowledge stores data in a local SQLite database. The database may contain repository metadata, notes, and audit findings. Treat the database file with appropriate access controls.
- The MCP server runs locally over stdio. It does not expose network endpoints.
- GitHub sync uses the `gh` CLI and inherits its authentication. No credentials are stored by repo-knowledge.
- No telemetry or analytics are collected or sent.
