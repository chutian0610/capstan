# capstan
## Development

pnpm workspace monorepo. Node >= 22.

```sh
pnpm install
pnpm test        # all packages
```

Run the daemon (dev): `node packages/daemon/src/cli.ts serve --port 7777`
Probe it: `node packages/daemon/src/cli.ts status --port 7777`

See `GLOSSARY.md` for domain language, `docs/adr/` for decisions, and
`docs/superpowers/specs/2026-12-05-workbench-design.md` for the reviewed design.
