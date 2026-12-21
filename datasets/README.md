# Dataset setup

Get the Twiggy Genie ZIP from the Round 2 portal. Put it in `datasets/provided/`. Set `DATA_ARCHIVE` to its path. The path in `.env.example` uses the filename from the supplied workspace.

Use the ZIP for the full catalog seed and the official intent evaluation. Keep the original restaurant and dish IDs. Use the synthetic examples in [contracts](../contracts/README.md) for fixture tests.

Keep the supplied archive and extracted files in `datasets/provided/`. Git ignores this directory. Share the dataset only if the organizer gives permission. Follow the organizer's instructions for judge access.
