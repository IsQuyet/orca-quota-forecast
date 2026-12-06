<div align="center">
  <img src="assets/hero.svg" alt="Quota Forecast for Orca — Capacity curves, reset planning, and CPA pool control" width="100%">
  <p>
    <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-86cbb0?style=flat-square"></a>
    <img alt="Orca 1.4.258+" src="https://img.shields.io/badge/Orca-1.4.258%2B-96b6da?style=flat-square">
    <img alt="Providers: Codex, Claude, Antigravity" src="https://img.shields.io/badge/providers-Codex%20%7C%20Claude%20%7C%20Antigravity-64d2ff?style=flat-square">
    <img alt="Windows, macOS, Linux" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-b5bac8?style=flat-square">
  </p>
  <p><strong>Pool-level capacity forecasting and credential control inside Orca.</strong><br>Track remaining Codex, Claude, and Antigravity quotas across Direct CPA v8 and Local Orca accounts, visualize future reset recovery, and redeem Codex reset credits with two-step confirmation.</p>
</div>

## Highlights

- **Forecast-first landing view**: Opens directly on multi-window capacity curves (`5-hour`, `Weekly`, and Antigravity model groups), weighting accounts by subscription tier (`Plus`, `Pro 100`, `Pro 200`, `Pro 500`, `Max`, `Team`, etc.) and modeling cycle-reset recovery.
- **Multi-provider parity**: First-class support for **Codex**, **Claude**, and **Antigravity** (preserving independent `Gemini Models` and `Claude & GPT` quota groups) across both sidebar panels and status bar indicators.
- **Direct CPA v8 + Local Orca overlay**: Connect to one or more remote or loopback CLIProxyAPI (`v8/management`) servers without Python, and optionally overlay local read-only Orca CLI accounts (`orca account list --json`).
- **Codex reset credit redemption**: View available Codex reset vouchers and expiry dates in Credential Detail, then redeem one via an explicit two-step **Use reset credit** → **Tap again to redeem** flow that also clears CPA cooldowns.
- **Tight quota freshness & race safety**: Shared 3-minute quota freshness (`OBSERVATION_FRESH_MS`) across status bar, list, and Forecast; targeted per-pool refresh; serialized per-host write queue with mutation journaling; zero desktop notification permissions required.

<table>
<tr><th>Forecast (Default)</th><th>Accounts &amp; Pacing</th><th>Credential Detail &amp; Reset</th></tr>
<tr>
<td><img src="assets/forecast.png" alt="Quota Forecast view showing 5-hour and Weekly capacity recovery curves" width="280"></td>
<td><img src="assets/accounts.png" alt="Accounts overview grouped by subscription plan with remaining quota meters and pace ticks" width="280"></td>
<td><img src="assets/detail.png" alt="Codex credential detail showing remaining quota, reset entitlements, and two-step Use reset credit control" width="280"></td>
</tr>
</table>

*All screenshots use synthetic demo data. No real credentials or usage logs are included.*

---

## Install & Setup

Requires **Orca desktop 1.4.258+**.

### From GitHub (recommended)

```bash
orca plugin install https://github.com/IsQuyet/orca-quota-forecast
```

### From local source

```bash
git clone https://github.com/IsQuyet/orca-quota-forecast.git
cd orca-quota-forecast
npm install
npm run package
orca plugin install ./.orca/package
```

> **Note**: This plugin declares `trusted-worker` execution with `storage:own`, `settings:own`, and `secrets:own` capabilities. Review the requested permissions when Orca prints the approval fingerprint. Notice `orca-plugin.json` keeps `"id": "cliproxy-usage"` so existing local configurations and secrets carry over without reconfiguration.

Open the panel from **Status Bar** items (`Codex`, `Claude`, `Antigravity`) or run **Quota Forecast: Open** in the Orca command palette (make sure a project workspace is open in Orca).

---

## Host Connections

1. Click the host pill in the top-left corner and choose **Manage Connections…**.
2. **Direct CPA hosts**:
   - Supports `https://...` (validated TLS) or loopback `http://127.0.0.1:<port>` / `http://localhost:<port>` / `http://[::1]:<port>`. Non-loopback plain HTTP is rejected.
   - Management API keys are stored only in Orca's encrypted Secret Store and bound to each profile ID, revision, and normalized origin.
   - Use **Test** to validate connectivity before saving, or **Save** directly.
3. **Local (Orca Accounts)**:
   - Reads your host's active & inactive accounts via `orca account list --json` cleanly as read-only entries.
   - Toggle **Include in Direct hosts** inside Local settings to overlay local accounts alongside Direct CPA credentials without mixing mutability or error states.

---

## Architecture & Security

- **Panel isolation**: `src/panel.mjs` communicates strictly over JSON requests (`usage.*`) and never receives management keys or provider OAuth tokens.
- **API-call quota reads**: Provider quota inspection routes through CPA `/v8/management/requests/api-call`, keeping provider tokens inside CPA.
- **Deterministic reset credit redemption**: `usage.redeemResetCredit` sends a deterministic UUIDv5 `redeem_request_id` (`rate-limit-reset-credits/consume`) for the earliest-expiring Codex reset credit and invokes CPA `/reset-quota` best-effort so routing cooldowns lift right away.
- **Serialized host queue**: Enabled toggles are journaled before dispatch, verified by readback, and never automatically re-sent on ambiguous transport failures.

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for implementation details.

---

## Development

```bash
npm run typecheck      # TypeScript check
orca plugin test .     # Run Node & worker unit/integration suites
npm run test:ui        # Run Playwright UI verification tests
npm run screenshots    # Regenerate showcase screenshots, cover, and icon
npm run package        # Build .orca/package/
orca plugin validate . # Validate plugin manifest
```

---

## License & Attribution

Released under the [MIT License](LICENSE).

Originally forked from Ivan Shumkov's `orca-cliproxy-usage`, then substantially expanded and rewritten into **Quota Forecast** (`IsQuyet/orca-quota-forecast`). Both copyright notices are retained in [LICENSE](LICENSE).
