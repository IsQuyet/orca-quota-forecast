# How it works

An Orca trusted worker owns the selected host, refresh queue, credential snapshots and mutation journal. The HTML panel uses strict JSON requests and never handles management keys or provider tokens. Native Orca theme tokens style the panel, including live token updates.

Local profiles read managed Codex, Claude, and Antigravity accounts via `orca account list --json` on the Orca host; no external configuration file or Python runtime is required. Direct profiles use the worker's CPA Management API v8 adapter and keep the Management API key in Orca's protected Secret Store. Direct reads list CPA credentials, while Codex, Claude, and Antigravity quota reads use CPA's fixed API-call route so provider tokens stay inside CPA. The plugin never generates model completions; redeeming a Codex rate-limit reset credit requires explicit two-step confirmation in the credential detail view.

Account counts mean available credential entries / total credential entries, not unique people. Automatic status selection prefers available accounts with fresh usable quota, then available accounts with older usable quota, then available accounts without quota. Stable account keys break ties; unavailable accounts are a fallback only when none are available. Display selection never changes proxy routing. Missing quota is `N/A`; a real zero remains `0%`. Observation age and reset-passed labels preserve the limits of cached data.

Enabled changes require a recent authoritative credential snapshot, the same host profile/revision and account identity, plus queue-time revalidation. Rich quota reads do not change credential identity. A single per-host queue orders reads and writes. Mutation intent is journaled before sending; an ambiguous response is reconciled by readback, never by automatically repeating PATCH. A confirmed management authentication rejection pauses that profile until explicit retry. Provider relay failures are handled separately.

The panel retains observations during background reads, keeps pending switches at their requested value, and locks only the affected mutation. Host/profile changes cancel obsolete work and isolate old responses. Connection errors remain visible alongside retained data. Quota display recency does not relax credential mutation freshness or automatic ranking.

Runtime dependencies are Node built-ins and the Orca CLI supplied by Orca; no external packages or Python runtime are required. The TypeScript entry is loaded directly by Orca, and development dependencies are not required for installation.
