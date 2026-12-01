# Codex LB Usage for OpenChamber

OpenChamber can use [codex-lb](https://github.com/Soju06/codex-lb) for model requests, but its built-in usage providers don't report codex-lb quotas. This extension adds a **Codex LB** card to **Settings → Usage** so you can check how much capacity is left without opening the proxy dashboard.

The card reads `GET /v1/usage` and shows the limits, reset times, pooled capacity, request and token totals, and estimated cost that codex-lb exposes for your key. It reuses the `codex-lb` API key stored in OpenCode.

## Install

1. Use OpenChamber 2.8.2 or later and configure an OpenCode provider with the ID `codex-lb` and a stored API key.
2. This extension sends requests to `http://127.0.0.1:2455/v1/usage` from the OpenChamber host. If your proxy uses a different address, clone the repository and update `usageUrl` in `service.js` before installing from that folder.
3. In **Settings → Extensions**, add `https://github.com/DaKheera47/codex-lb-usage` or the path to your local checkout. Approve the usage permission, then open **Settings → Usage**.
