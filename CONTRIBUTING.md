# Contributing to `@mcptoolshop/repo-knowledge`

Thank you for contributing to `@mcptoolshop/repo-knowledge`!

## Development Setup

1. Clone the repository and install dependencies using the committed lockfile (Node >= 20 required; CI runs on Node 20 and 22):

   ```bash
   npm ci
   ```

2. Run the verification suite (TypeScript typecheck, ESLint, Vitest unit/integration and `fast-check` property-based fuzz tests, and script selftests):

   ```bash
   npm run build
   npm run typecheck
   npm run lint
   npm test
   npm run test:scripts
   ```

   Or run the combined verification gate:

   ```bash
   npm run verify
   ```

3. Verify dependencies, architecture boundaries, and tarball packaging:

   ```bash
   npm audit --audit-level=high
   npx --yes @dogfood-lab/atlas@1.28.0 check
   npm pack --dry-run
   ```

## Pull Request Guidelines

- Keep changes focused and ensure `npm run verify` passes with zero errors or warnings.
- Add or update unit tests and `fast-check` property-based fuzz tests in `test/` for any new or modified behavior.
- If you add, remove, or reorganize modules across repository boundaries, update `atlas/boundaries.yaml` if needed and regenerate `atlas/` via `npx --yes @dogfood-lab/atlas@1.28.0 map`.
- Never commit secrets, tokens, credentials, local machine paths, or personal information.
- Do not open security vulnerability reports as public issues; see [SECURITY.md](SECURITY.md) for private reporting.
