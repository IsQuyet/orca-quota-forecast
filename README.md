<div align="center">
  <img src="assets/hero.svg" alt="CLIProxy Usage for Orca — your accounts, your limits, one clear view" width="100%">
  <p>
    <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-86cbb0?style=flat-square"></a>
    <img alt="Orca 1.4.258 or newer" src="https://img.shields.io/badge/Orca-1.4.258%2B-96b6da?style=flat-square">
    <img alt="Windows, macOS and Linux" src="https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-b5bac8?style=flat-square">
  </p>
  <p><strong>Keep Codex and Claude usage close to your work.</strong><br>One themed Orca panel. Direct CPA and Local connections. Clear limits, without the dashboard detour.</p>
</div>

## A clear view of every account

Switch between a compact scan and detailed quota windows. Open an account for its plan, credits, reset information and Enabled control. Quota meters include an even-spend pace marker comparing usage with elapsed window time; it describes pacing and does not predict an exact exhaustion time. Two status items keep the current account usage and reset time within reach.

<table>
<tr><th>Compact</th><th>Detailed</th><th>Account details</th></tr>
<tr>
<td><img src="assets/compact.png" alt="Compact view with synthetic Codex and Claude accounts and quota meters" width="280"></td>
<td><img src="assets/detailed.png" alt="Detailed view with synthetic accounts and weekly quota windows" width="280"></td>
<td><img src="assets/account.png" alt="Synthetic account detail with a compact Enabled switch, weekly usage and credits" width="280"></td>
</tr>
</table>

*Screenshots use fictional accounts and simulated usage. No account credentials or real usage are included.*

- **Choose the host explicitly.** Each remote reads its own config and talks to its own proxy.
- **See useful detail.** Available/total credential counts, quota windows, plans, credits and resets when the proxy provides them.
- **Stay oriented.** Theme colors follow Orca; keyboard navigation, visible focus and Back preserve your place.
- **Keep working during refresh.** Prior data stays visible. Missing quota stays `N/A`; a measured zero is `0%`.
- **Change Enabled deliberately.** Confirmed state is read back; uncertain results are reconciled without repeating the write.

Status usage belongs to one automatically chosen account, not a provider-wide average. Available credentials are preferred; when none are available, one unavailable account is shown with its state. Fresh usable quota comes first, then older observations, then accounts without quota. The tooltip identifies the account. Selection does not change proxy routing.

## Install

Requires **Orca desktop 1.4.258+**. Direct profiles work on Windows, macOS and Linux without Python or SSH. They connect to a CLIProxy Management API v8 endpoint: loopback HTTP is allowed, while non-loopback services require HTTPS with normal certificate validation. Local profiles retain the Python 3.9+ collector and read **JSON-formatted configuration**, even if the filename ends in `.yaml`; general YAML is not supported.

This working tree contains unreleased fork changes. Package and install it using Orca's plugin development workflow after reviewing the source and requested capabilities; no public release or marketplace listing is implied. Open **CLIProxy: Open Usage** in the command palette, or click either status item. A Git install is named `shumkov.cliproxy-usage`; a folder install is named `local.cliproxy-usage`.

## Connect your hosts

For a Windows setup without Python or SSH, open the panel's **Direct HTTP/HTTPS** section and enter a profile ID, CPA Management API base URL, and management key. The connection test reads CPA v8 credentials. The URL is kept in the profile settings; the management key is stored in Orca's protected Secret Store and bound to that profile and URL. A changed URL needs its own key. If Orca reports secure secret storage unavailable, the plugin refuses to save the key.

Use a URL such as `http://127.0.0.1:8318` when CPA is mapped to the same machine, or `https://cpa.example.test` for a remote CPA endpoint with valid TLS. Public/non-loopback HTTP is rejected. Direct profiles read credential status from CPA and request Codex and Claude quota details through CPA's v8 API-call endpoint; only these supported provider quota requests are enabled.

Local profiles remain configurable through **Settings → Plugins → CLIProxy Usage → Connection profiles**, as a JSON array. Never put a key or token in these settings.

```json
[
  {
    "id": "local",
    "label": "Local",
    "transport": "local",
    "configPath": "~/.cli-proxy-api/config.yaml",
    "baseUrl": "http://127.0.0.1:8318"
  }
]
```

Local paths and loopback addresses are interpreted on the Orca host. The Local collector reads `remote-management.secret-key` from the host's JSON config. If that value is a stored hash rather than the plaintext management key, add `"secretPath": "~/.config/cliproxy/management-key"` to the profile. The file must contain only the plaintext key; restrict its permissions to its owner. The plugin never changes proxy configuration.

When upgrading, obsolete SSH profile entries are removed from the saved profile list; existing Local and Direct entries are retained.

## What the numbers mean

**2/3** means two available credential entries out of three, as reported by proxy state. Duplicate authorizations count separately. Disabled, sign-in requirements, limits and cooldowns can affect availability independently of the displayed usage percentage.

**N/A** means that a usable quota value has not been returned. It does not mean zero, exhaustion or a connection failure. Older observations keep their update age; a passed reset says it is awaiting an update. Failed refreshes retain the last data and show a connection notice.

The plugin reads quota and entitlement information when supported. It does not purchase credits, consume resets, generate completions, select proxy routing, add authorizations or delete them.

## Security and access

This is a **trusted-worker plugin**, not a sandboxed data theme. Approval allows its worker to run Node processes, read local configuration files, and use network access with your user privileges. Its declared Orca API grants are `storage:own`, `settings:own`, and `secrets:own`; those grants do not sandbox the trusted worker. Install only source you trust.

Direct management keys are stored in Orca's protected Secret Store, never in plugin settings, panel state, logs or errors. Secret slots are bound to the profile and normalized service URL, so changing the address does not send an old key to a new service. Direct requests require HTTPS except for loopback, validate TLS normally, refuse redirects, and use bounded response sizes and timeouts. Provider tokens remain inside CPA's API-call handling. The Local collector reads its configuration and optional secret file from the Orca host; it uses fixed process arguments, bounded output and timeouts. A rejected CPA management key pauses automatic requests; correct the key and explicitly retry authentication.

An Enabled change is sent once, then verified. If its response is lost, the switch stays uncertain until authoritative readback resolves it. Do not interpret an unconfirmed change as success or repeatedly click to resend it. See [architecture and safety](docs/ARCHITECTURE.md).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `N/A` | The management API may not expose quota for that account. Open it to request supported Codex/Claude detail; missing data remains `N/A`. |
| Checking accounts | The first account read is pending. If it fails, the panel shows an error rather than an empty account list. |
| Connection unavailable | For Direct, check the CPA URL, management key, HTTPS certificate or local port mapping. For Local, check Python and the configured proxy endpoint. |
| Authentication failed | For Direct, verify the CPA Management API key, then choose Retry authentication. A provider quota request failure is scoped to that account and does not invalidate the CPA key. For Local, verify the key in the local config or secret file. |
| Enabled unavailable | Wait for an authoritative credential read, or resolve the displayed authentication/identity/uncertain-write notice. Quota refresh alone does not lock the switch. |
| Panel does not open | Run the command above for the installed key. If identical local and Git installations coexist, remove the unused copy; ambiguous identities are refused. |

Provider marks are shown in the panel. Orca's current status API accepts a fixed icon set, so status items retain provider names rather than custom logos. Some management responses omit plan/credit/reset fields; empty optional fields are hidden. The plugin does not download OAuth credential files, consume CPA Usage Queue entries, or change proxy routing. Antigravity provider quota refresh and authorization add/remove are not supported. Connection failures can still occur; the plugin preserves cached observations and reports failures without claiming a cause it cannot establish.

## Development

Use Node.js 24+ for the TypeScript scripts/tests and install Chromium for headless UI checks.

```fish
npm ci
npx playwright install chromium
orca plugin types . --json
npm run typecheck
npm test
npm run test:ui
orca plugin test . --json
orca plugin validate . --json
npm run package
orca plugin inspect .orca/package --json
```

Tests use local fake management servers and a strict mock frame bridge, including persisted Enabled state, held responses and an applied PATCH with a lost response. They do not require real provider accounts. `orca plugin check .` validates the package and statically checks contributions; HTML interaction/rendering is tested separately with headless Chromium. No CI status is claimed by the badges above.

A clean repository checkout is installable directly (before adding development dependencies); `.orca/package` is a smaller runtime package. Neither requires `node_modules` to run. `npm run screenshots` regenerates the synthetic README images using the same headless frame fixture as the UI tests.

## License and credits

Owned code and original artwork are [MIT licensed](LICENSE). Bundled provider marks retain [upstream MIT attribution and trademark notices](docs/PROVIDER_MARKS_NOTICE.md). OpenAI and Anthropic do not endorse this plugin.
