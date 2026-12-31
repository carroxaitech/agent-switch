# Contributing to Agent Switch

Thank you for your interest in contributing!

## Development Requirements

- [Bun](https://bun.sh/) 1.5.0 or newer
- TypeScript 5.8+

## Workflow

```bash
bun install
bun run typecheck
bun test
bun run audit
```

## Guidelines

1. Never commit real API keys, tokens, personal domains, local absolute paths, or private configuration files.
2. Keep all runtime user data strictly under `data/` and preserve zero-silent-fallback behavior.
3. Add automated tests for any new isolation rule, CLI command, or updater change.
