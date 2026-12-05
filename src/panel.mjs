import { providerMark } from './provider-marks.mjs';
import { selectWindows } from './quota.mjs';
import { assertJson } from './json.mjs';
import { accountLabel, humanDate, observationAge as age, windowLabel } from './presentation.mjs';
import { cyclePools, periodLabel, subscriptionLabel, subscriptionWeight } from './cycle.mjs';

const header = document.getElementById('header');
const content = document.getElementById('content');
const notice = document.getElementById('notice');
let view;
let detailKey = null;
let selectedProvider = 'codex';
let selectedCyclePeriod = null;
let returnScroll = 0;
let returnFocus = null;
let message = '';
let busy = false;
let detailsLoading = false;
let showConnectionSettings = false;
let directConnectionNotice = '';
let directDraft = null;
const localIntents = new Map();
let freshnessTimer;
let hostGeneration = 0;
let selectionSerial = 0;
let detailSerial = 0;
let initialLoading = true;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (className) node.className = className;
  return node;
}
function button(text, action, options = {}) {
  const node = el('button', text, options.className);
  node.type = 'button';
  node.disabled = options.disabled ?? false;
  if (options.focus) node.dataset.focus = options.focus;
  node.addEventListener('click', action);
  return node;
}
function reset(at) {
  const when = humanDate(at);
  if (!when) return null;
  return at <= Date.now() ? 'Reset passed · awaiting update' : `resets ${when.startsWith('in ') ? when : `on ${when}`}`;
}
function fresh() {
  const snapshot = view?.snapshot;
  return !!snapshot && !snapshot.error && !snapshot.rejected && Number.isFinite(snapshot.observedAt) && Date.now() >= snapshot.observedAt && Date.now() - snapshot.observedAt <= 120000;
}
function checkingAccounts() {
  const snapshot = view?.snapshot;
  return !!view?.selectedHost && !snapshot?.rejected && (busy || snapshot?.readState === 'loading' || (!snapshot?.error && snapshot?.observedAt == null && snapshot?.readState !== 'settled'));
}
function checkingUsage(account) { return detailsLoading || !!view?.snapshot?.loadingDetails?.includes(account.key); }
function windows(account) { return selectWindows(account); }
function used(window) { return window?.usedPercent == null ? 'N/A' : `${Math.round(window.usedPercent)}% used`; }
function elapsedFraction(window, now = Date.now()) {
  if (!Number.isFinite(window?.minutes) || window.minutes <= 0 || !Number.isFinite(window?.resetAt)) return null;
  const duration = window.minutes * 60000;
  const start = window.resetAt - duration;
  if (now < start || now > window.resetAt) return null;
  return Math.max(0, Math.min(1, (now - start) / duration));
}
function bar(window) {
  const node = el('div', undefined, 'bar');
  node.setAttribute('role', 'meter');
  node.setAttribute('aria-label', `${window?.label ?? 'Quota'} usage`);
  node.setAttribute('aria-valuemin', '0'); node.setAttribute('aria-valuemax', '100');
  const elapsed = elapsedFraction(window);
  if (window?.usedPercent == null) {
    node.dataset.unknown = 'true'; node.setAttribute('aria-valuetext', 'N/A');
  } else {
    const value = Math.max(0, Math.min(100, window.usedPercent));
    node.setAttribute('aria-valuenow', String(value));
    node.setAttribute('aria-valuetext', `${Math.round(value)}% used${elapsed === null ? '' : `; ${Math.round(elapsed * 100)}% of the window elapsed`}`);
    const fill = el('div', undefined, 'bar-fill'); fill.style.width = `${value}%`; fill.dataset.level = value >= 80 ? 'high' : value >= 50 ? 'medium' : 'low'; node.append(fill);
  }
  if (elapsed !== null) {
    const marker = el('span', undefined, 'pace-marker'); marker.style.left = `${elapsed * 100}%`;
    marker.title = `Window time elapsed: ${Math.round(elapsed * 100)}%`;
    node.append(marker);
  }
  return node;
}
function target(account) {
  return { profileId: view.snapshot.profileId, revision: view.snapshot.revision, snapshotId: view.snapshot.snapshotId, key: account.key };
}
function adopt(next) {
  if (!next || !Array.isArray(next.profiles)) return;
  if (view && next.version < view.version) return;
  if (view && (next.selectedHost !== view.selectedHost || next.snapshot?.revision !== view.snapshot?.revision)) {
    hostGeneration++; detailSerial++;
    detailKey = null; returnScroll = 0; returnFocus = null; message = ''; detailsLoading = false; localIntents.clear(); busy = false;
  }
  view = next; initialLoading = false;
  if (detailKey && !view.snapshot?.accounts.some(a => a.key === detailKey)) { detailSerial++; detailsLoading = false; detailKey = null; }
  render();
}
async function request(name, input = null, current = () => true, failed) {
  const generation = hostGeneration;
  try {
    assertJson(input);
    const next = await window.orca.plugin.request(name, input, { timeoutMs: 120000 });
    assertJson(next);
    if (generation !== hostGeneration || !current()) return false;
    adopt(next); return true;
  } catch (error) {
    if (generation !== hostGeneration || !current()) return false;
    const errorMessage = typeof error?.message === 'string' ? error.message : 'Request failed';
    if (failed) failed(errorMessage); else message = errorMessage;
    render(); return false;
  }
}
async function refresh() {
  const generation = hostGeneration;
  const verifying = [...localIntents];
  busy = true; message = ''; render();
  const updated = await request('usage.refresh');
  if (updated && generation === hostGeneration && fresh()) {
    for (const [key, intent] of verifying) if (intent.phase === 'uncertain' && localIntents.get(key) === intent) localIntents.delete(key);
  }
  if (generation === hostGeneration) { busy = false; render(); }
}
async function openAccount(account) {
  const generation = hostGeneration;
  const sequence = ++detailSerial;
  const current = () => sequence === detailSerial && detailKey === account.key;
  returnScroll = content.scrollTop;
  returnFocus = account.key;
  detailKey = account.key; message = ''; detailsLoading = true;
  render(); content.scrollTop = 0;
  document.querySelector('[data-focus="back"]')?.focus();
  if (fresh()) await request('usage.details', target(account), current);
  if (generation === hostGeneration && current()) { detailsLoading = false; render(); }
}
function back() {
  detailSerial++; detailsLoading = false; detailKey = null; message = ''; render(); content.scrollTop = returnScroll;
  const row = [...content.querySelectorAll('[data-account]')].find(node => node.dataset.account === returnFocus);
  row?.focus({ preventScroll: true });
}
function toolbarIcon(kind) {
  const paths = {
    refresh: ['M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16', 'M8 16H3v5'],
    compact: ['M4 6h16', 'M4 12h16', 'M4 18h16'],
    detailed: ['M4 4h16v6H4z', 'M4 14h16v6H4z', 'M8 7h8', 'M8 17h8'],
    settings: ['M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8', 'M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-1.7 2.94-.08-.02a1.7 1.7 0 0 0-1.77.36l-.06.05h-3.4l-.04-.07a1.7 1.7 0 0 0-1.47-.85h-.08l-2.94-1.7.02-.08a1.7 1.7 0 0 0-.36-1.77l-.05-.06v-3.4l.07-.04a1.7 1.7 0 0 0 .85-1.47v-.08l1.7-2.94.08.02a1.7 1.7 0 0 0 1.77-.36l.06-.05h3.4l.04.07a1.7 1.7 0 0 0 1.47.85h.08l2.94 1.7-.02.08a1.7 1.7 0 0 0 .36 1.77l.05.06v3.4'],
  };
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [name, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false' })) svg.setAttribute(name, value);
  for (const d of paths[kind]) { const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', d); svg.append(path); }
  return svg;
}
function iconButton(name, kind, action, options = {}) {
  const control = button('', action, { ...options, className: 'icon-button' });
  control.setAttribute('aria-label', name); control.title = name; control.append(toolbarIcon(kind));
  return control;
}
function renderHeader() {
  header.replaceChildren();
  const title = el('div', undefined, 'title-row'); title.append(el('h1', 'CLIProxy Usage')); header.append(title);
  const toolbar = el('div', undefined, 'toolbar');
  const host = el('select'); host.id = 'host'; host.dataset.focus = 'host'; host.setAttribute('aria-label', 'Host'); host.title = 'Host';
  const empty = el('option', 'Select a host…'); empty.value = ''; host.append(empty);
  for (const profile of view?.profiles ?? []) { const option = el('option', profile.label); option.value = profile.id; host.append(option); }
  host.value = view?.selectedHost ?? '';
  host.addEventListener('change', async () => {
    if (!host.value) return;
    hostGeneration++; localIntents.clear();
    const selection = ++selectionSerial;
    detailSerial++; detailsLoading = false;
    detailKey = null; returnScroll = 0; message = ''; busy = true;
    const id = host.value; render(); await request('usage.selectHost', { id });
    if (selection === selectionSerial) { busy = false; render(); }
  });
  toolbar.append(host);
  toolbar.append(iconButton('Direct CPA settings', 'settings', () => { showConnectionSettings = !showConnectionSettings; message = ''; render(); }));
  if (!detailKey) {
    const modes = el('div', undefined, 'segments'); modes.setAttribute('role', 'group'); modes.setAttribute('aria-label', 'Account list mode');
    for (const mode of ['compact', 'detailed']) {
      const control = iconButton(mode === 'compact' ? 'Compact' : 'Detailed', mode, () => request('usage.mode', { mode }), { focus: mode });
      control.setAttribute('aria-pressed', String((view?.preferences.mode ?? 'compact') === mode)); modes.append(control);
    }
    toolbar.append(modes);
  }
  const reading = checkingAccounts() || detailsLoading || !!view?.snapshot?.loadingDetails?.length;
  const reload = iconButton('Refresh', 'refresh', refresh, { disabled: reading || !view?.selectedHost || view?.snapshot?.rejected, focus: 'refresh' });
  reload.setAttribute('aria-busy', String(reading));
  if (reading) reload.classList.add('reading');
  reload.title = reading ? 'Refreshing usage…' : view?.snapshot?.rejected ? 'Connection paused' : view?.snapshot?.error ? 'Refresh · could not update usage' : 'Refresh';
  const feedback = el('span', reading ? 'Refreshing usage…' : '', 'sr-only'); feedback.setAttribute('role', 'status');
  reload.append(feedback); toolbar.append(reload); header.append(toolbar);
}
function renderConnectionSettings() {
  const section = el('section', undefined, 'connection-settings');
  section.append(el('h2', 'Direct HTTP/HTTPS'));
  section.append(el('p', 'Connect to CPA Management API v8. Non-loopback addresses require HTTPS. The key is stored in Orca secure secrets, not plugin settings.', 'quiet small'));
  const directProfiles = (view?.profiles ?? []).filter(profile => profile.transport === 'direct');
  const profileChoice = el('select'); profileChoice.setAttribute('aria-label', 'Direct CPA profile');
  const newProfileOption = el('option', 'Add a Direct profile'); newProfileOption.value = ''; profileChoice.append(newProfileOption);
  for (const profile of directProfiles) { const option = el('option', profile.label); option.value = profile.id; profileChoice.append(option); }
  section.append(profileChoice);
  const form = el('form', undefined, 'connection-form');
  const draft = directDraft ??= { id: crypto.randomUUID(), label: '', baseUrl: '', apiKey: '' };
  const addField = (name, title, type, placeholder, value = '', required = false) => {
    const label = el('label', title, 'connection-label'); label.htmlFor = `direct-${name}`;
    const input = el('input'); input.id = `direct-${name}`; input.name = name; input.type = type; input.autocomplete = type === 'password' ? 'new-password' : 'off'; input.placeholder = placeholder; input.required = required; input.value = value;
    input.addEventListener('input', () => { draft[name] = input.value; });
    form.append(label, input);
    return input;
  };
  const labelInput = addField('label', 'Display name', 'text', 'Leave blank to use the CPA address', draft.label);
  const urlInput = addField('baseUrl', 'CPA service URL', 'url', '', draft.baseUrl);
  const key = addField('apiKey', 'Management API key', 'password', '', draft.apiKey); key.autocomplete = 'new-password';
  profileChoice.value = draft.id;
  profileChoice.addEventListener('change', () => {
    const selected = directProfiles.find(profile => profile.id === profileChoice.value);
    directDraft = { id: selected?.id ?? '', label: selected?.label ?? '', baseUrl: selected?.baseUrl ?? '', apiKey: '' };
    directConnectionNotice = '';
    render();
  });
  form.append(el('p', 'Leave the address blank to use the local CPA service. The key is stored in Orca secure secrets and is required again when changing the service address.', 'quiet small'));
  const actions = el('div', undefined, 'connection-actions');
  const save = button('Save and test connection', () => {});
  save.type = 'submit'; actions.append(save);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const input = { id: draft.id, label: String(labelInput.value), baseUrl: String(urlInput.value), apiKey: String(key.value) };
    draft.label = input.label; draft.baseUrl = input.baseUrl; draft.apiKey = input.apiKey;
    save.disabled = true; directConnectionNotice = 'Saving the connection and testing CPA…'; renderNotice();
    try {
      const result = await window.orca.plugin.request('usage.configureDirect', input, { timeoutMs: 25000 });
      assertJson(result);
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('Unexpected connection test response.');
      directConnectionNotice = typeof result.message === 'string' ? result.message : 'Connection settings saved.';
      if (typeof result.id === 'string') draft.id = result.id;
      if (typeof result.label === 'string') draft.label = result.label;
      await request('usage.state');
      if (result.connected === true) {
        const id = draft.id;
        directDraft = null;
        showConnectionSettings = false;
        await request('usage.selectHost', { id });
      }
    } catch (error) {
      directConnectionNotice = typeof error?.message === 'string' ? error.message : 'Could not save or test the CPA connection.';
    } finally { render(); }
  });
  actions.append(button('Close', () => { showConnectionSettings = false; render(); }));
  form.append(actions);
  section.append(form);
  content.append(section);
}

function renderNotice() {
  notice.replaceChildren();
  if (directConnectionNotice) notice.append(el('p', directConnectionNotice, directConnectionNotice.includes('succeeded') ? 'quiet small' : 'error small'));
  if (view?.configurationError) notice.append(el('p', view.configurationError, 'error'));
  if (message) notice.append(el('p', message, 'error'));
  if (!view && !initialLoading) notice.append(button('Retry loading', () => request('usage.state')));
  if (view?.snapshot?.error) notice.append(el('p', view.snapshot.rejected ? 'Could not authenticate with this host. Check its connection settings.' : view.snapshot.error, 'error'));
  else if (view?.snapshot?.observedAt && !fresh()) notice.append(el('p', 'Connection is out of date. Showing previous usage.'));
  if (view?.snapshot?.rejected) {
    notice.append(el('p', 'Automatic refresh is paused.'));
    notice.append(button('Retry connection', () => request('usage.retryAuthentication', { revision: view.snapshot.revision })));
  }
  for (const pending of view?.unresolved ?? []) {
    notice.append(button(`Check ${pending.count} change(s) on ${pending.label}`, () => request('usage.reconcile', { revision: pending.revision })));
  }
}
function stateText(account) {
  if (account.disabled === true) return 'Disabled';
  if (account.disabled == null) return 'Enabled unknown';
  if (account.requiresSignIn) return 'Sign-in required';
  if (account.quotaBlocked) return 'Limit reached';
  if (account.cooldowns.some(c => c.scope !== 'model')) return 'Cooling down';
  if (!account.available) return 'Unavailable';
  return account.cooldowns.length ? 'Model restrictions' : 'Available';
}
function quotaWindow(window, compact = false) {
  const box = el('div', undefined, 'window');
  const line = el('div', undefined, 'row-line'); line.append(el('span', windowLabel(window)), el('span', used(window), 'usage'));
  box.append(line, bar(window));
  if (!compact) {
    const meta = el('div', undefined, 'split quiet small');
    const when = reset(window.resetAt);
    if (when) meta.append(el('span', when));
    if (window.usedPercent != null || window.resetAt != null) meta.append(el('span', age(window.observedAt) ?? 'Update time unknown'));
    box.append(meta);
  }
  return box;
}
function renderCycleCharts(accounts, provider) {
  const pools = cyclePools(accounts, provider);
  const section = el('section', undefined, 'cycle-forecasts');
  section.append(el('div', 'Quota by cycle', 'cycle-title'));
  const unweighted = accounts.filter(account => account.provider === provider && subscriptionWeight(provider, account.rich?.plan ?? account.plan) == null && windows(account).some(window => Number.isFinite(window.minutes) && window.minutes > 0));
  if (!pools.length) {
    section.append(el('p', 'Quota forecasts appear when subscription capacity and a current quota window are available.', 'cycle-message'));
    content.append(section);
    return;
  }
  if (unweighted.length) section.append(el('p', `${unweighted.length} credentials omitted: subscription capacity is unknown.`, 'cycle-note'));
  const periodTabs = el('div', undefined, 'cycle-period-tabs'); periodTabs.setAttribute('role', 'tablist'); periodTabs.setAttribute('aria-label', 'Quota period');
  const selected = pools.find(pool => pool.period === selectedCyclePeriod) ?? pools[0];
  selectedCyclePeriod = selected.period;
  for (const pool of pools) {
    const label = periodLabel(pool.period);
    const tab = button(label, () => { selectedCyclePeriod = pool.period; render(); }, { className: 'cycle-period-tab', focus: `cycle-period:${pool.period}` });
    tab.setAttribute('role', 'tab'); tab.setAttribute('aria-selected', String(pool === selected)); tab.tabIndex = pool === selected ? 0 : -1;
    periodTabs.append(tab);
  }
  section.append(periodTabs);
  const pool = selected;
  const label = periodLabel(pool.period);
  if (!pool.points.length) {
    section.append(el('p', pool.excluded ? `${pool.excluded} credentials have missing, stale, or incomplete quota observations.` : 'No upcoming reset is available in this cycle.', 'cycle-message'));
    content.append(section);
    return;
  }
  const start = pool.points[0].at; const end = pool.points.at(-1).at;
  const x = at => 28 + (at - start) / (end - start || 1) * 284;
  const y = value => 78 - Math.max(0, Math.min(100, value)) / 100 * 60;
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 320 96'); svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', `${label} capacity-weighted remaining quota forecast`);
  const title = document.createElementNS(svg.namespaceURI, 'title'); title.textContent = `${label} remaining quota`; svg.append(title);
  for (const value of [0, 50, 100]) {
    const grid = document.createElementNS(svg.namespaceURI, 'line'); grid.setAttribute('x1', '28'); grid.setAttribute('x2', '312'); grid.setAttribute('y1', String(y(value))); grid.setAttribute('y2', String(y(value))); grid.setAttribute('class', 'cycle-grid'); svg.append(grid);
    const tick = document.createElementNS(svg.namespaceURI, 'text'); tick.setAttribute('x', '0'); tick.setAttribute('y', String(y(value) + 4)); tick.setAttribute('class', 'cycle-axis'); tick.textContent = `${value}%`; svg.append(tick);
  }
  let pathData = `M ${x(pool.points[0].at)} ${y(pool.points[0].value)}`;
  for (const point of pool.points.slice(1)) pathData += ` H ${x(point.at)} V ${y(point.value)}`;
  const path = document.createElementNS(svg.namespaceURI, 'path'); path.setAttribute('d', pathData); path.setAttribute('class', 'cycle-line'); svg.append(path);
  const crosshair = document.createElementNS(svg.namespaceURI, 'line'); crosshair.setAttribute('y1', '10'); crosshair.setAttribute('y2', '80'); crosshair.setAttribute('class', 'cycle-crosshair'); crosshair.hidden = true; svg.append(crosshair);
  const tooltip = el('p', `${Math.round(pool.points[0].value)}% remaining now`, 'cycle-tooltip'); tooltip.setAttribute('role', 'status'); tooltip.setAttribute('aria-live', 'polite');
  const eventPoints = pool.events.map(event => ({ event, point: pool.points.find(item => item.at === event.at) })).filter(item => item.point);
  const showPoint = point => {
    const cx = x(point.at);
    crosshair.hidden = false; crosshair.setAttribute('x1', String(cx)); crosshair.setAttribute('x2', String(cx));
    tooltip.textContent = `${new Date(point.at).toLocaleString()} · ${Math.round(point.value)}% remaining`;
  };
  svg.addEventListener('pointermove', event => {
    const bounds = svg.getBoundingClientRect();
    const cursor = 28 + (event.clientX - bounds.left) / bounds.width * 284;
    const nearest = pool.points.reduce((best, point) => Math.abs(x(point.at) - cursor) < Math.abs(x(best.at) - cursor) ? point : best, pool.points[0]);
    showPoint(nearest);
  });
  svg.addEventListener('pointerleave', () => { crosshair.hidden = true; });
  for (const { event, point } of eventPoints) {
    const cx = x(event.at); const cy = y(point.value);
    const mark = document.createElementNS(svg.namespaceURI, 'circle'); mark.setAttribute('cx', String(cx)); mark.setAttribute('cy', String(cy)); mark.setAttribute('r', '5'); mark.setAttribute('class', 'cycle-event'); mark.setAttribute('tabindex', '0');
    const description = `${event.kind === 'reset' ? 'Quota reset' : 'Credential cooldown ends'} · ${event.plan} · ${event.account || 'account identity unavailable'} · ${event.change >= 0 ? '+' : ''}${event.change.toFixed(1)} percentage points`;
    mark.setAttribute('aria-label', `${new Date(event.at).toLocaleString()}: ${description}`);
    const markTitle = document.createElementNS(svg.namespaceURI, 'title'); markTitle.textContent = description; mark.append(markTitle);
    const show = () => { crosshair.hidden = false; crosshair.setAttribute('x1', String(cx)); crosshair.setAttribute('x2', String(cx)); tooltip.textContent = `${new Date(event.at).toLocaleString()} · ${Math.round(point.value)}% remaining · ${description}`; };
    mark.addEventListener('mouseenter', show); mark.addEventListener('focus', show); mark.addEventListener('mouseleave', () => { crosshair.hidden = true; }); mark.addEventListener('blur', () => { crosshair.hidden = true; });
    svg.append(mark);
  }
  const labels = el('div', undefined, 'cycle-axis-labels'); labels.append(el('span', 'Now'), el('span', new Date(end).toLocaleString()));
  section.append(svg, labels, tooltip, el('p', `${Math.round(pool.points[0].value)}% remaining · ${pool.totalWeight}x capacity`, 'cycle-summary'));
  if (pool.excluded) section.append(el('p', `${pool.excluded} credentials omitted: quota observations are missing or out of date.`, 'cycle-note'));
  const events = el('details', undefined, 'cycle-events');
  const eventSummary = el('summary', `Show quota events (${pool.events.length})`); events.append(eventSummary);
  const list = el('ul');
  for (const event of pool.events) {
    const item = el('li');
    item.append(el('span', new Date(event.at).toLocaleString(), 'cycle-event-time'), el('span', `${event.kind === 'reset' ? 'Reset' : 'Cooldown ends'} · ${event.plan} · ${event.account || 'Account identity unavailable'}`), el('strong', `${event.change >= 0 ? '+' : ''}${event.change.toFixed(1)} pp`));
    list.append(item);
  }
  events.append(list); section.append(events); content.append(section);
}

function renderList() {
  if (!view) { content.append(el('div', initialLoading ? 'Loading usage…' : 'Could not load usage.', 'empty')); return; }
  if (!view.selectedHost) { content.append(el('div', 'Select a host to view usage.', 'empty')); return; }
  const accounts = view.snapshot?.accounts ?? [];
  const providers = [...new Set(['codex', 'claude', ...accounts.map(account => account.provider)])];
  if (accounts.length && !accounts.some(account => account.provider === selectedProvider)) selectedProvider = accounts[0].provider;
  const tabs = el('div', undefined, 'provider-tabs'); tabs.setAttribute('role', 'tablist'); tabs.setAttribute('aria-label', 'Credential provider');
  for (const provider of providers) {
    const entries = accounts.filter(account => account.provider === provider);
    const title = provider === 'codex' ? 'Codex credentials' : provider === 'claude' ? 'Claude Code credentials' : `${provider} credentials`;
    const visibleName = provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude Code' : provider;
    const tab = button(`${visibleName} · ${entries.length}`, () => { selectedProvider = provider; render(); }, { className: 'provider-tab', focus: `provider:${provider}` });
    const mark = providerMark(provider); if (mark) tab.prepend(mark);
    tab.setAttribute('role', 'tab'); tab.setAttribute('aria-label', `${title} · ${entries.length}`); tab.title = title;
    tab.setAttribute('aria-selected', String(selectedProvider === provider)); tab.tabIndex = selectedProvider === provider ? 0 : -1;
    tabs.append(tab);
  }
  content.append(tabs);
  if (!accounts.length) { content.append(el('div', checkingAccounts() ? 'Checking accounts…' : view.snapshot?.rejected ? 'Connection paused.' : view.snapshot?.error ? 'Accounts could not be updated.' : fresh() ? 'No accounts on this host.' : 'No usage data. Refresh to try again.', 'empty')); return; }
  const entries = accounts.filter(account => account.provider === selectedProvider).sort((a, b) => subscriptionLabel(a).localeCompare(subscriptionLabel(b)) || a.email.localeCompare(b.email) || a.key.localeCompare(b.key));
  if (!entries.length) { content.append(el('div', `No ${selectedProvider === 'codex' ? 'Codex' : 'Claude Code'} credentials on this host.`, 'empty')); return; }
  renderCycleCharts(entries, selectedProvider);
  const groups = new Map();
  for (const account of entries) {
    const plan = subscriptionLabel(account);
    if (!groups.has(plan)) groups.set(plan, []);
    groups.get(plan).push(account);
  }
  for (const [plan, members] of groups) {
    const section = el('section', undefined, 'provider subscription-group');
    const title = el('div', undefined, 'provider-title');
    const name = el('div', undefined, 'provider-label');
    const mark = providerMark(selectedProvider);
    if (mark) name.append(mark);
    name.append(el('h2', plan));
    const counts = el('span', fresh() ? `${members.filter(account => account.available).length}/${members.length}` : `—/${members.length}`, 'quiet small');
    title.append(name, counts); section.append(title);
    for (const account of members) {
      const label = accountLabel(account, members);
      const row = button('', () => openAccount(account), { className: 'account', focus: `account:${account.key}` }); row.dataset.account = account.key;
      row.setAttribute('aria-label', `Open ${label}`);
      const top = el('div', undefined, 'row-line'); top.append(el('span', label, 'email'));
      const exception = account.disabled || !account.available || account.cooldowns.length ? stateText(account) : null;
      if (exception) top.append(el('span', exception, 'badge'));
      row.append(top);
      const quotaWindows = windows(account);
      const detailed = view.preferences.mode === 'detailed';
      if (!detailed || !quotaWindows.length) {
        const quota = quotaWindows[0];
        const line = el('div', undefined, 'row-line'); line.append(bar(quota), el('span', used(quota), 'usage quiet small'));
        row.append(line);
        const meta = [reset(quota?.resetAt), quota?.usedPercent != null && (quota.observedAt == null || quota.observedAt > Date.now() || Date.now() - quota.observedAt > 120000) ? age(quota.observedAt) ?? 'Update time unknown' : null].filter(Boolean).join(' · ');
        row.append(el('div', meta, 'compact-meta quiet small'));
      }
      if (detailed) for (const window of quotaWindows) row.append(quotaWindow(window));
      section.append(row);
    }
    content.append(section);
  }
}
function pair(list, label, value) { if (value != null && value !== '') list.append(el('dt', label), el('dd', value)); }
async function refreshQuota(account) {
  const generation = hostGeneration;
  const sequence = detailSerial;
  const current = () => generation === hostGeneration && sequence === detailSerial && detailKey === account.key;
  detailsLoading = true; render();
  await request('usage.details', { ...target(account), force: true }, current);
  if (current()) { detailsLoading = false; render(); }
}
function renderDetail(account) {
  const box = el('section', undefined, 'detail');
  box.append(button('← Back', back, { focus: 'back' }), el('div', accountLabel(account, view.snapshot.accounts), 'detail-email'));
  const metadata = el('div', undefined, 'account-meta');
  metadata.append(el('p', [account.provider === 'codex' ? 'Codex' : account.provider === 'claude' ? 'Claude' : account.provider, account.rich?.plan ?? account.plan].filter(Boolean).join(' · '), 'quiet'));
  const row = el('div', undefined, 'switch-row');
  const label = el('label', 'Enabled'); label.htmlFor = 'enabled';
  const toggle = el('input'); toggle.type = 'checkbox'; toggle.id = 'enabled'; toggle.dataset.focus = 'enabled'; toggle.setAttribute('role', 'switch');
  const local = localIntents.get(account.key);
  const intent = local && local.identity.name === account.identity?.name && local.identity.authIndex === account.identity?.authIndex ? local : null;
  const pending = !!intent || !!account.mutation;
  const desired = intent?.disabled ?? account.mutationDisabled;
  toggle.checked = pending && typeof desired === 'boolean' ? !desired : account.disabled === false;
  toggle.disabled = pending || !fresh() || account.disabled == null;
  toggle.setAttribute('aria-describedby', 'enabled-progress');
  toggle.addEventListener('change', async () => {
    const generation = hostGeneration;
    const restoreFocus = document.activeElement === toggle && toggle.matches(':focus-visible');
    const action = { identity: { ...account.identity }, disabled: !toggle.checked, phase: 'saving' };
    localIntents.set(account.key, action); message = ''; render();
    let moved = false;
    const movedFocus = event => { if (event.target !== document.body) moved = true; };
    document.addEventListener('focusin', movedFocus, true); document.addEventListener('pointerdown', movedFocus, true);
    const currentIdentity = () => view?.snapshot?.accounts.some(value => value.key === account.key && value.identity?.name === action.identity.name && value.identity?.authIndex === action.identity.authIndex);
    const updated = await request('usage.toggle', { ...target(account), disabled: action.disabled }, currentIdentity, error => { action.error = error; });
    document.removeEventListener('focusin', movedFocus, true); document.removeEventListener('pointerdown', movedFocus, true);
    if (generation !== hostGeneration) return;
    if (!currentIdentity()) { if (localIntents.get(account.key) === action) localIntents.delete(account.key); render(); return; }
    if (localIntents.get(account.key) === action) {
      if (updated) localIntents.delete(account.key); else action.phase = 'uncertain';
    }
    render();
    if (restoreFocus && !moved && detailKey === account.key && document.activeElement === document.body) document.getElementById('enabled')?.focus({ preventScroll: true });
  });
  const progress = el('span', undefined, 'mutation-progress'); progress.id = 'enabled-progress'; progress.setAttribute('role', 'status');
  const uncertain = intent?.phase === 'uncertain' || account.mutation === 'unconfirmed';
  progress.dataset.phase = uncertain ? 'uncertain' : pending ? 'saving' : 'idle';
  progress.append(el('span', uncertain ? 'Change not confirmed. Refresh to check.' : pending ? 'Saving Enabled change…' : '', 'sr-only'));
  row.append(label, toggle, progress); metadata.append(row); box.append(metadata);
  const state = pending ? '' : stateText(account);
  box.append(el('p', state === 'Available' ? '' : state, 'account-state quiet small'));
  if (account.mutationError) notice.append(el('p', account.mutationError, 'error small'));
  if (intent?.error) notice.append(el('p', intent.error, 'error small'));
  if (uncertain) notice.append(el('p', 'Change not confirmed. Refresh to check.', 'error small'));
  box.append(el('h3', 'Quota'));
  const refreshQuotaButton = button(checkingUsage(account) ? 'Refreshing quota…' : 'Refresh quota', () => refreshQuota(account), { disabled: checkingUsage(account) || !fresh() });
  box.append(refreshQuotaButton);
  if (account.rich?.observedAt) box.append(el('p', age(account.rich.observedAt) ?? 'Update time unknown', 'quiet small'));
  if (!windows(account).length) {
    box.append(quotaWindow({ label: 'Usage', usedPercent: null, observedAt: null, resetAt: null }));
  }
  for (const window of windows(account)) box.append(quotaWindow(window));
  if (account.rich?.error && !checkingUsage(account)) box.append(el('p', account.rich.error, 'error small'));
  const details = el('dl');
  const credits = account.rich?.credits ?? account.credits;
  if (credits?.unlimited) pair(details, 'Credits', 'Unlimited');
  else if (Number.isFinite(credits?.balance)) pair(details, 'Credits', new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(credits.balance));
  const until = account.rich?.subscriptionUntil;
  if (until != null) pair(details, until > Date.now() ? 'Subscription ends' : 'Subscription ended', humanDate(until));
  const entitlements = account.rich?.resetEntitlements;
  if (entitlements) {
    pair(details, 'Resets remaining', entitlements.available);
    const dates = (entitlements.expiresAt ?? []).filter(at => humanDate(at) !== null).sort((a, b) => a - b);
    const next = dates.find(at => at > Date.now());
    const expiry = next ?? dates.at(-1);
    if (expiry != null) pair(details, next != null ? 'Next expires' : 'Last expired', humanDate(expiry));
  }
  if (details.childElementCount) box.append(details);
  if (account.cooldowns.length) {
    box.append(el('h3', 'Restrictions'));
    for (const cooldown of account.cooldowns) {
      const when = humanDate(cooldown.retryAt);
      const retry = when ? cooldown.retryAt > Date.now() ? `Retry ${when.startsWith('in ') ? when : `on ${when}`}` : 'Retry time passed' : null;
      const scope = cooldown.model ?? (cooldown.scope === 'model' ? 'Model' : cooldown.scope === 'credential' ? 'Account' : 'Restriction');
      box.append(el('p', [scope, cooldown.reason, retry].filter(Boolean).join(' · '), 'quiet small'));
    }
  }
  if (account.modelWindows.length) {
    box.append(el('h3', 'Model usage'));
    for (const window of account.modelWindows) { box.append(el('p', window.model, 'quiet small'), quotaWindow(window)); }
  }
  content.append(box);
}
function render() {
  clearTimeout(freshnessTimer);
  if (view?.selectedHost) {
    const freshnessDeadline = fresh() ? view.snapshot.observedAt + 120001 - Date.now() : 30000;
    freshnessTimer = setTimeout(render, Math.max(1, Math.min(30000, freshnessDeadline)));
  }
  const scroll = content.scrollTop;
  const focus = document.activeElement?.dataset?.focus;
  renderHeader(); renderNotice(); content.replaceChildren();
  if (showConnectionSettings) renderConnectionSettings();
  const account = detailKey && view?.snapshot?.accounts.find(a => a.key === detailKey);
  if (account) renderDetail(account); else renderList();
  content.scrollTop = scroll;
  if (focus) [...document.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focus)?.focus({ preventScroll: true });
}

render();
window.orca.plugin.on('usage.changed', next => {
  assertJson(next);
  if (Array.isArray(next?.profiles)) adopt(next);
  else void request('usage.state');
});
await request('usage.state');
initialLoading = false; render();
