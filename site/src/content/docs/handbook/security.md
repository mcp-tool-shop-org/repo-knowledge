---
title: Security
description: Security model, data handling, and threat model for repo-knowledge.
sidebar:
  order: 7
---

## Data handling

**Data touched:**
- Local SQLite database (created and managed by repo-knowledge)
- GitHub API metadata via `gh` CLI: repo names, descriptions, topics, stars, primary language (`primaryLanguage`), license info — not a language-bytes map
- Local filesystem: reads READMEs, CHANGELOGs, package manifests for indexing (enforcing repository-root symlink containment)
- Opt-in sync endpoints (only when running `rk versions --refresh`, `rk health --refresh`, or `rk sync-dogfood` without `--local`): public read-only requests to `registry.npmjs.org`, `pypi.org`, `raw.githubusercontent.com`, GitHub Releases, and local `npm audit --json`

**Data NOT touched:**
- No source code is read from GitHub (only metadata)
- No credentials are stored in the database
- No telemetry, analytics, or background phone-home calls are made

## Permissions

- Requires `gh` CLI authenticated for GitHub sync
- All data stays local — no phone-home, no analytics, no telemetry
- The MCP server communicates over stdio only (no network listeners)

## Threat model

| Threat | Mitigation |
|--------|------------|
| Database tampering | WAL mode with integrity checks; backup and re-sync if corrupt |
| Credential leakage | No credentials stored; `gh` CLI handles auth separately |
| Network exposure | MCP server uses stdio only; no HTTP/TCP listeners |
| Supply chain | Dependencies audited in CI; `npm audit` runs on every build |
| Data exfiltration | Core indexing is local + `gh` CLI only; opt-in sync commands perform read-only public registry/GitHub lookups and never upload catalog data |

## Reporting vulnerabilities

See [SECURITY.md](https://github.com/mcp-tool-shop-org/repo-knowledge/blob/main/SECURITY.md) for the full security policy and reporting instructions.
