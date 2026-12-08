# Coding Standards

## General Style

- Language rules live next to the code: TypeScript rules in `src/AGENTS.md`. Read the rules for the code you touch.
- Preserve touched files' line endings; use CRLF for new files unless the location dictates otherwise (Prettier writes LF for formatted TypeScript and config files).
- Separate constructors, properties, methods, and type declarations with one blank line. Keep related fields together and match surrounding brace conventions.
- Within methods, separate guard clauses and logical steps with blank lines. Expand compressed control flow and long expressions. Wrap parameter and argument lists consistently.
- Declare one variable per line.
- Write obvious, self-documenting code. Comments should explain *why*, not *what*.
- Replace magic numbers with named constants, except trivial uses of `0`, `1`, and `-1`.

## Control Flow and Error Handling

- Always use braces for control-flow bodies, even single statements.
- Handle all `switch` cases explicitly or with an appropriate default.
- Throw exceptions only for exceptional conditions, never expected control flow.
- Prefer return values, tuples, or result objects over mutable output parameters.

## Architecture

- Follow established layers where applicable:
  - `src/types.ts` — domain contracts and discriminated unions.
  - `src/bridge/` — infrastructure (atomic file IPC, platform checks, process liveness).
  - `src/pjsr-helpers/` — PJSR code builders and FITS/XISF header scanners.
  - `src/tools/` — MCP application tool handlers and batch pipeline orchestration.
  - `pjsr/` — PixInsight V8 watcher runtime script.
- Prefer dependency injection over global state or service locators (e.g., pass `BridgeClient` into tool registrars and `createPixInsightServer`).
- Preserve existing architecture and conventions. Avoid unnecessary abstractions.

## Quality and Delivery

- Avoid new compiler warnings and analyzer findings. Explain intentional deferrals.
- Review new and touched code for formatting and readability, even when automatic formatters preserve compact code.
- Run `npm run lint`, `npm run format:check`, `npm run build`, and `npm test` before finishing changes.
- Write clear, descriptive commit messages in English.
