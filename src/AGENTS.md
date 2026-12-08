# TypeScript Coding Standards

- Follow the ESLint and Prettier configuration (`.eslintrc.json`, `prettier.config.js`) for formatting and linting; Prettier writes LF line endings.
- Enable strict type checking. Avoid `any`, unsafe casts, and non-null assertions (`!`) unless justified.
- Prefer type inference when the type is apparent; explicitly type public interfaces, function boundaries, and complex structures.
- Prefer `interface` for object contracts and `type` for unions, intersections, and utility types.
- Use discriminated unions for mutually exclusive states and exhaustive checking where appropriate.
- Prefer `const` over `let`; never use `var`.
- Use `async`/`await` for asynchronous operations. Handle failures and rejected promises explicitly.
- Validate external data at runtime (e.g., with `zod`) rather than relying solely on TypeScript types.
- Always use braces for control-flow bodies, even single statements.
- Replace magic numbers with named constants (except trivial `0`, `1`, and `-1`).
