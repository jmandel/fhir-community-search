# Resumable collection

[Initialize and populate the collection](../exports/README.md) first. Run `bun run archive` to collect Confluence history and Jira filter dependencies from a signed-in Chromium session on 127.0.0.1 port 9222. A challenge or expired session pauses that worker. Resolve the browser prompt and repeat the command to resume.

To collect attachments, supply a request directory as the argument to `node archive/collect.cjs`. Stoke generates this directory with `scripts/workspace.sh archive`. It contains an ordered subset of the page inventory, the attachment size policy and two lists of versioned file IDs. Each request must match the owning page, version, media type, byte count and same-origin path in the collection. The file worker prioritizes the requested format samples, then inline images and remaining downloads.

Workers share the private SQLite database. The local `.archive/` directory holds locks, the generated work list and optional downstream review policy. Each successful download commits its original SHA-256 digest, storage codec, bytes and transfer record together. Resuming verifies stored bytes before reuse.
