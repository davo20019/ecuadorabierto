# Contributing

Thank you for helping make Ecuador's public data easier to understand.

New modules follow the layout in the README: a page under `public/<module>/`, REST under `/api/<module>/`, and MCP tools prefixed `<module>_`. Ecuador Abierto keeps no data: every module calls its source live (clients in `src/live.ts`), with at most a short edge cache. Don't add build steps, snapshots or databases. Open an issue to discuss the source and its license before building one; prefer sources with an API to find or query the data, and validate responses so a format change shows an error instead of wrong numbers.

1. Open an issue describing a bug or proposed improvement. For data discrepancies, include the public SERCOP process link and dataset period.
2. Fork the repository and create a branch for your change.
3. Follow the README to install dependencies and run the site locally.
4. Run `npm run typecheck` and `npx wrangler deploy --dry-run`. For API or MCP changes, start Wrangler locally and run `npm run test:mcp -- http://localhost:8787`.
5. For UI changes, check both narrow and wide layouts, keyboard navigation, search, and entity details.
6. Open a pull request explaining the behavior change and how you verified it. Screenshots help for visual changes.

Keep interface copy in Spanish. Keep source attribution and interpretation limits visible. Describe signals neutrally; avoid implying wrongdoing from a pattern alone. Do not add supplier identifiers, credentials, or downloaded data to Git.

Changes to aggregation should explain their effect on totals and cite relevant source fields. Source files can be revised upstream, so do not rely on a fixed historical entity count in tests.

Contributions to project code are provided under the repository's MIT license. Source data retains its separate license.
