import { providerMark } from './provider-marks.mjs';
import { selectWindows } from './quota.mjs';
import { accountLabel, credentialLabel, humanDate, observationAge as age, windowLabel } from './presentation.mjs';
import { cyclePools, periodLabel, subscriptionLabel } from './cycle.mjs';

const BAND_COLORS = ['#0a84ff', '#30d158', '#ff9f0a', '#bf5af2', '#64d2ff', '#ff375f'];

const header = document.getElementById('header');
const content = document.getElementById('content');
const notice = document.getElementById('notice');

let view;
let detailKey = null;
let selectedProvider = 'codex';
let selectedCyclePeriod = null;
let pageMode = 'accounts'; // 'accounts' | 'detail' | 'forecast' | 'connections'
let renderedPageMode = 'accounts';
let focusAfterRender = null;
let returnScroll = 0;
let returnFocus = null;
let message = '';
let busy = false;
let detailsLoading = false;
let directNotice = null; // { tone: 'info' | 'success' | 'error', text: string } | null
let directDraft = null;
let confirmDeleteId = null;
const localIntents = new Map();
const localMutationErrors = new Map();
let restoreToggleFocusKey = null;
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

function svgIcon(paths, className = '') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [name, value] of Object.entries({
    viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.8', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    'aria-hidden': 'true', focusable: 'false',
  })) svg.setAttribute(name, value);
  if (className) svg.setAttribute('class', className);
  for (const d of paths) {
    const path = document.createElementNS(svg.namespaceURI, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

function toolbarIcon(kind) {
  const paths = {
    refresh: ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'],
    compact: ['M4 7h16', 'M4 12h16', 'M4 17h16'],
    detailed: ['M4 4h16v6H4z', 'M4 14h16v6H4z', 'M8 7h8', 'M8 17h8'],
    settings: [
      'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z',
      'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1Z',
    ],
    chevronRight: ['M9 6l6 6-6 6'],
    chevronLeft: ['M15 6l-6 6 6 6'],
    chart: ['M3 3v18h18', 'M7 15l4-4 3 3 5-6'],
  };
  return svgIcon(paths[kind] ?? []);
}

function iconButton(name, kind, action, options = {}) {
  const control = button('', action, { ...options, className: 'icon-button' });
  control.setAttribute('aria-label', name);
  control.title = name;
  control.append(toolbarIcon(kind));
  return control;
}

function reset(at) {
  const when = humanDate(at);
  if (!when) return null;
  return at <= Date.now() ? 'Reset passed · awaiting update' : `resets ${when.startsWith('in ') ? when : `on ${when}`}`;
}

function fresh() {
  const snapshot = view?.snapshot;
  return !!snapshot && !snapshot.error && !snapshot.rejected && Number.isFinite(snapshot.observedAt)
    && Date.now() >= snapshot.observedAt && Date.now() - snapshot.observedAt <= 120000;
}

function checkingAccounts() {
  const snapshot = view?.snapshot;
  return !!view?.selectedHost && !snapshot?.rejected && (busy || snapshot?.readState === 'loading' || (!snapshot?.error && snapshot?.observedAt == null && snapshot?.readState !== 'settled'));
}

function checkingUsage(account) {
  return detailsLoading || !!view?.snapshot?.loadingDetails?.includes(account.key);
}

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
  node.setAttribute('aria-valuemin', '0');
  node.setAttribute('aria-valuemax', '100');
  const elapsed = elapsedFraction(window);
  if (window?.usedPercent == null) {
    node.dataset.unknown = 'true';
    node.setAttribute('aria-valuetext', 'N/A');
  } else {
    const value = Math.max(0, Math.min(100, window.usedPercent));
    node.setAttribute('aria-valuenow', String(value));
    node.setAttribute('aria-valuetext', `${Math.round(value)}% used${elapsed === null ? '' : `; ${Math.round(elapsed * 100)}% of the window elapsed`}`);
    const fill = el('div', undefined, 'bar-fill');
    fill.style.width = `${value}%`;
    fill.dataset.level = value >= 80 ? 'high' : value >= 50 ? 'medium' : 'low';
    node.append(fill);
  }
  if (elapsed !== null) {
    const marker = el('span', undefined, 'pace-marker');
    marker.style.left = `${elapsed * 100}%`;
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
    detailKey = null; returnScroll = 0; returnFocus = null; message = ''; detailsLoading = false;
    localIntents.clear(); localMutationErrors.clear(); busy = false;
    if (pageMode === 'detail') pageMode = 'accounts';
  }
  view = next;
  initialLoading = false;
  for (const [key, item] of localMutationErrors) {
    const match = view.snapshot?.accounts.find(a => a.key === key);
    if (!match || match.identity?.name !== item.identity.name || match.identity?.authIndex !== item.identity.authIndex) {
      localMutationErrors.delete(key);
    }
  }
  if (detailKey && !view.snapshot?.accounts.some(a => a.key === detailKey)) {
    detailSerial++; detailsLoading = false; detailKey = null;
    if (pageMode === 'detail') pageMode = 'accounts';
  }
  render(true);
}

async function request(name, input = null, current = () => true, failed) {
  const generation = hostGeneration;
  try {
    const next = await window.orca.plugin.request(name, input, { timeoutMs: 120000 });
    if (generation !== hostGeneration || !current()) return false;
    adopt(next);
    return true;
  } catch (error) {
    if (generation !== hostGeneration || !current()) return false;
    const errorMessage = typeof error?.message === 'string' ? error.message : 'Request failed';
    if (failed) failed(errorMessage); else message = errorMessage;
    render();
    return false;
  }
}

async function refresh() {
  const generation = hostGeneration;
  busy = true; message = ''; localMutationErrors.clear(); render();
  await request('usage.refresh');
  if (generation === hostGeneration) { busy = false; render(); }
}

async function openAccount(account) {
  const generation = hostGeneration;
  const sequence = ++detailSerial;
  const current = () => sequence === detailSerial && detailKey === account.key;
  returnScroll = content.scrollTop;
  returnFocus = account.key;
  detailKey = account.key;
  pageMode = 'detail';
  message = '';
  detailsLoading = true;
  focusAfterRender = 'back';
  render();
  content.scrollTop = 0;
  await request('usage.details', target(account), current);
  if (generation === hostGeneration && current()) { detailsLoading = false; render(); }
}

function backToAccounts(focusKey) {
  detailSerial++;
  detailsLoading = false;
  detailKey = null;
  pageMode = 'accounts';
  message = '';
  if (focusKey) focusAfterRender = focusKey;
  render();
  if (!focusKey) {
    content.scrollTop = returnScroll;
    const row = [...content.querySelectorAll('[data-account]')].find(node => node.dataset.account === returnFocus);
    row?.focus({ preventScroll: true });
  }
}

function openConnections() {
  if (pageMode === 'connections') {
    pageMode = detailKey ? 'detail' : 'accounts';
  } else {
    pageMode = 'connections';
    confirmDeleteId = null;
    directNotice = null;
    const directProfiles = (view?.profiles ?? []).filter(p => p.transport === 'direct');
    const selected = directProfiles.find(p => p.id === view?.selectedHost) ?? directProfiles[0];
    if (!directDraft) {
      directDraft = selected
        ? { id: selected.id, label: selected.label, baseUrl: selected.baseUrl ?? '', apiKey: '' }
        : { id: crypto.randomUUID(), label: '', baseUrl: '', apiKey: '' };
    }
  }
  message = '';
  render();
}

function renderSubpageNav(title, backLabel, backTarget, trailingAction) {
  const nav = el('div', undefined, 'subpage-nav');
  const backBtn = button('', backTarget, { className: 'nav-back', focus: 'back' });
  backBtn.setAttribute('aria-label', backLabel);
  backBtn.append(toolbarIcon('chevronLeft'), el('span', backLabel));
  nav.append(backBtn, el('span', title, 'nav-title'));
  nav.append(trailingAction ?? el('span'));
  return nav;
}

function renderHeader() {
  if (document.activeElement?.id === 'host') return;
  header.replaceChildren();
  const titleRow = el('div', undefined, 'title-row');
  titleRow.append(el('h1', 'CLIProxy Usage'));
  header.append(titleRow);

  const toolbar = el('div', undefined, 'toolbar');
  const host = el('select');
  host.id = 'host';
  host.dataset.focus = 'host';
  host.setAttribute('aria-label', 'Host');
  host.title = 'Host';
  const empty = el('option', 'Select a host…');
  empty.value = '';
  host.append(empty);
  for (const profile of view?.profiles ?? []) {
    const option = el('option', profile.label);
    option.value = profile.id;
    host.append(option);
  }
  host.value = view?.selectedHost ?? '';
  host.addEventListener('change', async () => {
    if (!host.value) return;
    hostGeneration++; localIntents.clear();
    const selection = ++selectionSerial;
    detailSerial++; detailsLoading = false;
    detailKey = null; returnScroll = 0; message = ''; busy = true;
    if (pageMode === 'detail') pageMode = 'accounts';
    const id = host.value;
    render();
    await request('usage.selectHost', { id });
    if (selection === selectionSerial) { busy = false; render(); }
  });
  toolbar.append(host);

  const settingsBtn = iconButton('Connections', 'settings', openConnections, { focus: 'connections' });
  settingsBtn.setAttribute('aria-expanded', String(pageMode === 'connections'));
  toolbar.append(settingsBtn);

  if (pageMode === 'accounts') {
    const modes = el('div', undefined, 'segments');
    modes.setAttribute('role', 'group');
    modes.setAttribute('aria-label', 'Account list mode');
    for (const mode of ['compact', 'detailed']) {
      const control = iconButton(mode === 'compact' ? 'Compact' : 'Detailed', mode, () => request('usage.mode', { mode }), { focus: mode });
      control.setAttribute('aria-pressed', String((view?.preferences.mode ?? 'compact') === mode));
      modes.append(control);
    }
    toolbar.append(modes);
  }

  const reading = checkingAccounts() || detailsLoading || !!view?.snapshot?.loadingDetails?.length;
  const reload = iconButton('Refresh', 'refresh', refresh, { disabled: reading || !view?.selectedHost || view?.snapshot?.rejected, focus: 'refresh' });
  reload.setAttribute('aria-busy', String(reading));
  if (reading) reload.classList.add('reading');
  reload.title = reading ? 'Refreshing usage…' : view?.snapshot?.rejected ? 'Connection paused' : view?.snapshot?.error ? 'Refresh · could not update usage' : 'Refresh';
  const feedback = el('span', reading ? 'Refreshing usage…' : '', 'sr-only');
  feedback.setAttribute('role', 'status');
  reload.append(feedback);
  toolbar.append(reload);
  header.append(toolbar);
}

function renderNotice() {
  notice.replaceChildren();
  const actions = [];
  if (view?.configurationError) notice.append(el('p', view.configurationError, 'error small'));
  if (message) notice.append(el('p', message, 'error small'));
  if (!view && !initialLoading) actions.push(button('Retry loading', () => request('usage.state')));
  if (view?.snapshot?.error) {
    notice.append(el('p', view.snapshot.rejected ? 'Could not authenticate with this host. Check its connection settings.' : view.snapshot.error, 'error small'));
  } else if (view?.snapshot?.observedAt && !fresh() && !checkingAccounts()) {
    notice.append(el('p', 'Connection data is older than 2 minutes. Refresh for latest status.', 'quiet small'));
  }
  if (view?.snapshot?.rejected) {
    actions.push(button('Retry connection', () => request('usage.retryAuthentication', { revision: view.snapshot.revision })));
  }
  if (actions.length) {
    const row = el('div', undefined, 'notice-actions');
    row.append(...actions);
    notice.append(row);
  }
}

function stateBadge(account) {
  if (account.disabled === true) return { text: 'Disabled', tone: 'neutral' };
  if (account.disabled == null) return { text: 'Unknown', tone: 'neutral' };
  if (account.requiresSignIn) return { text: 'Sign-in required', tone: 'danger' };
  if (account.quotaBlocked) return { text: 'Limit reached', tone: 'danger' };
  if (account.cooldowns.some(c => c.scope !== 'model')) return { text: 'Cooling down', tone: 'warning' };
  if (!account.available) return { text: 'Unavailable', tone: 'warning' };
  if (account.cooldowns.length) return { text: 'Model limited', tone: 'warning' };
  return null;
}

function stateText(account) {
  return stateBadge(account)?.text ?? 'Available';
}

function quotaWindow(window) {
  const box = el('div', undefined, 'window');
  const line = el('div', undefined, 'row-line');
  line.append(el('span', windowLabel(window)), el('span', used(window), 'usage'));
  box.append(line, bar(window));
  const meta = el('div', undefined, 'split quiet small');
  const when = reset(window.resetAt);
  if (when) meta.append(el('span', when));
  if (window.usedPercent != null || window.resetAt != null) meta.append(el('span', age(window.observedAt) ?? 'Update time unknown'));
  box.append(meta);
  return box;
}

function countdown(at, now = Date.now()) {
  const milliseconds = Math.max(0, at - now);
  const minutes = Math.ceil(milliseconds / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}

function renderProviderTabs(accounts) {
  const providers = [...new Set(['codex', 'claude', ...accounts.map(account => account.provider)])];
  if (accounts.length && !accounts.some(account => account.provider === selectedProvider)) selectedProvider = accounts[0].provider;
  const tabs = el('div', undefined, 'provider-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Credential provider');
  for (const provider of providers) {
    const entries = accounts.filter(account => account.provider === provider);
    const title = provider === 'codex' ? 'Codex credentials' : provider === 'claude' ? 'Claude Code credentials' : `${provider} credentials`;
    const visibleName = provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude Code' : provider;
    const tab = button(`${visibleName} · ${entries.length}`, () => { selectedProvider = provider; render(); }, { className: 'provider-tab', focus: `provider:${provider}` });
    const mark = providerMark(provider);
    if (mark) tab.prepend(mark);
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-label', `${title} · ${entries.length}`);
    tab.title = title;
    tab.setAttribute('aria-selected', String(selectedProvider === provider));
    tab.tabIndex = selectedProvider === provider ? 0 : -1;
    tabs.append(tab);
  }
  return tabs;
}

function renderConnectionsPage() {
  const page = el('section', undefined, 'connections-page');
  const addBtn = button('+ New', () => {
    directDraft = { id: crypto.randomUUID(), label: '', baseUrl: '', apiKey: '' };
    directNotice = null;
    confirmDeleteId = null;
    render();
  }, { className: 'nav-action', focus: 'new-connection' });
  page.append(renderSubpageNav('Connections', 'Accounts', () => { pageMode = detailKey ? 'detail' : 'accounts'; render(); }, addBtn));

  const profiles = view?.profiles ?? [];
  if (profiles.length) {
    const list = el('div', undefined, 'profile-list');
    for (const profile of profiles) {
      const isDirect = profile.transport === 'direct';
      const active = isDirect && directDraft?.id === profile.id;
      const item = el(isDirect ? 'button' : 'div', undefined, 'profile-item');
      if (isDirect) {
        item.type = 'button';
        item.setAttribute('aria-current', String(active));
        item.addEventListener('click', () => {
          directDraft = { id: profile.id, label: profile.label, baseUrl: profile.baseUrl ?? '', apiKey: '' };
          directNotice = null;
          confirmDeleteId = null;
          render();
        });
      }
      const info = el('div', undefined, 'profile-item-info');
      info.append(el('span', profile.label, 'profile-item-title'));
      info.append(el('span', isDirect ? profile.baseUrl : 'Local CLIProxy (Orca Settings)', 'profile-item-sub'));
      item.append(info);
      if (isDirect) {
        item.append(toolbarIcon('chevronRight'));
        item.lastChild.setAttribute('class', 'chevron');
      } else {
        item.append(el('span', 'Local', 'badge'));
      }
      list.append(item);
    }
    page.append(list);
  }

  const card = el('div', undefined, 'connection-card');
  const directProfiles = profiles.filter(p => p.transport === 'direct');
  const editingExisting = directProfiles.some(p => p.id === directDraft?.id);
  card.append(el('h3', editingExisting ? 'Edit Direct CPA' : 'New Direct CPA'));
  card.append(el('p', 'CPA Management API v8 · Public URLs require HTTPS · Keys stay in Orca Secrets.', 'quiet small'));

  const form = el('form', undefined, 'connection-form');
  const draft = directDraft ??= { id: crypto.randomUUID(), label: '', baseUrl: '', apiKey: '' };

  const addField = (name, title, type, placeholder, value = '') => {
    const field = el('div', undefined, 'connection-field');
    const label = el('label', title, 'connection-label');
    label.htmlFor = `direct-${name}`;
    const input = el('input');
    input.id = `direct-${name}`;
    input.name = name;
    input.type = type;
    input.autocomplete = type === 'password' ? 'new-password' : 'off';
    input.placeholder = placeholder;
    input.value = value;
    input.addEventListener('input', () => { draft[name] = input.value; });
    field.append(label, input);
    form.append(field);
    return input;
  };

  const labelInput = addField('label', 'Display name', 'text', 'Optional (defaults to host)', draft.label);
  const urlInput = addField('baseUrl', 'Service URL', 'url', 'http://127.0.0.1:8317', draft.baseUrl);
  const keyInput = addField('apiKey', 'Management API key', 'password', editingExisting ? 'Leave blank to keep saved key' : 'Required management key', draft.apiKey);

  if (directNotice) {
    const cls = directNotice.tone === 'success' ? 'success small' : directNotice.tone === 'error' ? 'error small' : 'quiet small';
    form.append(el('p', directNotice.text, cls));
  }

  const actions = el('div', undefined, 'connection-actions');
  const save = button('Save & Test', () => {}, { className: 'btn-primary' });
  save.type = 'submit';
  actions.append(save);

  if (editingExisting) {
    const confirming = confirmDeleteId === draft.id;
    const remove = button(confirming ? 'Tap again to remove' : 'Remove', async () => {
      if (!confirming) {
        confirmDeleteId = draft.id;
        render();
        return;
      }
      remove.disabled = true;
      try {
        const next = await window.orca.plugin.request('usage.deleteDirect', { id: draft.id }, { timeoutMs: 25000 });
        directDraft = null;
        confirmDeleteId = null;
        directNotice = { tone: 'success', text: 'Direct profile removed.' };
        adopt(next);
      } catch (error) {
        directNotice = { tone: 'error', text: typeof error?.message === 'string' ? error.message : 'Could not remove Direct profile.' };
        render();
      }
    }, { className: 'btn-danger' });
    actions.append(remove);
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const input = { id: draft.id, label: String(labelInput.value), baseUrl: String(urlInput.value), apiKey: String(keyInput.value) };
    draft.label = input.label; draft.baseUrl = input.baseUrl; draft.apiKey = input.apiKey;
    save.disabled = true;
    directNotice = { tone: 'info', text: 'Testing CPA connection…' };
    render();
    try {
      const result = await window.orca.plugin.request('usage.configureDirect', input, { timeoutMs: 25000 });
      if (!result || typeof result !== 'object') throw new Error('Unexpected connection test response.');
      directNotice = {
        tone: result.connected === true ? 'success' : 'error',
        text: typeof result.message === 'string' ? result.message : 'Connection settings saved.',
      };
      if (typeof result.id === 'string') draft.id = result.id;
      if (typeof result.label === 'string') draft.label = result.label;
      await request('usage.state');
      if (result.connected === true) {
        const id = draft.id;
        directDraft = null;
        pageMode = 'accounts';
        await request('usage.selectHost', { id });
      }
    } catch (error) {
      directNotice = { tone: 'error', text: typeof error?.message === 'string' ? error.message : 'Could not save or test the CPA connection.' };
    } finally {
      render();
    }
  });

  form.append(actions);
  card.append(form);
  page.append(card);
  content.append(page);
}

function areaPath(points, segmentIndex, x, y) {
  const bounds = points.map(point => {
    const lower = point.segments.slice(0, segmentIndex).reduce((sum, segment) => sum + segment.contribution, 0);
    const upper = lower + point.segments[segmentIndex].contribution;
    return { x: x(point.at), lower: y(lower), upper: y(upper) };
  });
  let path = `M ${bounds[0].x} ${bounds[0].upper}`;
  for (const item of bounds.slice(1)) path += ` H ${item.x} V ${item.upper}`;
  const last = bounds.at(-1);
  path += ` L ${last.x} ${last.lower}`;
  for (let index = bounds.length - 1; index > 0; index--) path += ` H ${bounds[index - 1].x} V ${bounds[index - 1].lower}`;
  return `${path} Z`;
}

function renderQuotaForecast(accounts) {
  const pools = cyclePools(accounts, selectedProvider);
  const page = el('section', undefined, 'forecast-page');
  page.append(renderSubpageNav('Quota Forecast', 'Accounts', () => backToAccounts('forecast-open')));
  page.append(renderProviderTabs(accounts));

  const providerAccounts = accounts.filter(account => account.provider === selectedProvider);
  if (!providerAccounts.length) { page.append(el('p', 'No credentials for this provider.', 'empty')); content.append(page); return; }
  if (!pools.length) { page.append(el('p', 'No current quota windows are available for a forecast.', 'empty')); content.append(page); return; }

  const periodTabs = el('div', undefined, 'cycle-period-tabs');
  periodTabs.setAttribute('role', 'tablist');
  periodTabs.setAttribute('aria-label', 'Quota period');
  const selected = pools.find(pool => pool.period === selectedCyclePeriod) ?? pools[0];
  selectedCyclePeriod = selected.period;
  for (const pool of pools) {
    const label = periodLabel(pool.period);
    const tab = button(label, () => { selectedCyclePeriod = pool.period; render(); }, { className: 'cycle-period-tab', focus: `cycle-period:${pool.period}` });
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(pool === selected));
    tab.tabIndex = pool === selected ? 0 : -1;
    periodTabs.append(tab);
  }
  page.append(periodTabs);

  const pool = selected;
  if (!pool.points.length) {
    const card = el('div', undefined, 'forecast-card');
    card.append(el('p', pool.excluded ? `${pool.excluded} credentials have missing, stale, or incomplete quota observations.` : 'No upcoming reset is available in this cycle.', 'forecast-empty'));
    page.append(card);
    content.append(page);
    return;
  }

  const card = el('div', undefined, 'forecast-card');
  const nowValue = Math.round(pool.points[0].value);
  const hero = el('div', undefined, 'forecast-hero');
  const heroLeft = el('div');
  const valSpan = el('span', `${nowValue}%`, 'forecast-hero-value');
  const unitSpan = el('span', 'available now', 'forecast-hero-unit');
  heroLeft.append(valSpan, unitSpan);
  const nextReset = pool.events[0]?.at;
  hero.append(heroLeft, el('span', nextReset ? `Next reset in ${countdown(nextReset)}` : `${pool.points[0].segments.length} active`, 'quiet small'));
  card.append(hero);

  const latest = pool.points.at(-1).at;
  const maxValue = Math.max(0, ...pool.points.map(point => point.value));
  const magnitude = 10 ** Math.floor(Math.log10(maxValue || 1));
  const leading = maxValue / magnitude;
  const scaleMax = (leading <= 1 ? 1 : leading <= 2 ? 2 : leading <= 5 ? 5 : 10) * magnitude;
  const plotLeft = 36;
  const plotRight = 350;
  const plotTop = 14;
  const plotBottom = 142;
  const x = at => plotLeft + (at - pool.points[0].at) / (latest - pool.points[0].at || 1) * (plotRight - plotLeft);
  const y = value => plotBottom - Math.max(0, Math.min(scaleMax, value)) / scaleMax * (plotBottom - plotTop);

  const plot = el('div', undefined, 'forecast-plot');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('forecast-chart');
  svg.setAttribute('viewBox', '0 0 360 178');
  svg.setAttribute('role', 'group');
  svg.setAttribute('aria-label', `${periodLabel(pool.period)} total remaining capacity over time`);
  const svgTitle = document.createElementNS(svg.namespaceURI, 'title');
  svgTitle.textContent = `${periodLabel(pool.period)} remaining capacity; focus a band to inspect its credential`;
  svg.append(svgTitle);

  for (const value of [0, scaleMax / 2, scaleMax]) {
    const py = y(value);
    const line = document.createElementNS(svg.namespaceURI, 'line');
    line.setAttribute('x1', String(plotLeft));
    line.setAttribute('x2', String(plotRight));
    line.setAttribute('y1', String(py));
    line.setAttribute('y2', String(py));
    line.setAttribute('class', value === 0 ? 'forecast-baseline' : 'forecast-grid');
    svg.append(line);

    const axisText = document.createElementNS(svg.namespaceURI, 'text');
    axisText.setAttribute('x', String(plotLeft - 5));
    axisText.setAttribute('y', String(py + 3));
    axisText.setAttribute('text-anchor', 'end');
    axisText.setAttribute('class', 'forecast-axis-label');
    axisText.textContent = `${Math.round(value)}%`;
    svg.append(axisText);
  }

  const series = pool.points[0].segments;
  const paths = [];
  const legendItems = [];
  for (const [index, segment] of series.entries()) {
    const color = BAND_COLORS[index % BAND_COLORS.length];
    const area = document.createElementNS(svg.namespaceURI, 'path');
    area.setAttribute('d', areaPath(pool.points, index, x, y));
    area.setAttribute('class', 'forecast-band');
    area.style.setProperty('--band-color', color);
    area.dataset.account = segment.key;
    area.setAttribute('tabindex', '0');
    area.setAttribute('role', 'img');
    area.setAttribute('aria-label', `${segment.plan} · ${segment.label}`);
    paths.push(area);
    svg.append(area);
  }

  const guide = document.createElementNS(svg.namespaceURI, 'line');
  guide.setAttribute('y1', String(plotTop));
  guide.setAttribute('y2', String(plotBottom));
  guide.setAttribute('class', 'forecast-guide');
  guide.setAttribute('visibility', 'hidden');
  svg.append(guide);

  const tooltip = el('div', undefined, 'forecast-tooltip');
  tooltip.id = 'forecast-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;

  const setActiveBand = key => {
    for (const area of paths) area.dataset.active = String(area.dataset.account === key);
  };

  const showTooltip = (area, clientX, clientY) => {
    const bounds = svg.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (clientX - bounds.left) / bounds.width));
    const at = pool.points[0].at + fraction * (latest - pool.points[0].at);
    const point = [...pool.points].reverse().find(item => item.at <= at) ?? pool.points[0];
    const segment = point.segments.find(item => item.key === area.dataset.account);
    if (!segment) return;
    setActiveBand(segment.key);
    guide.setAttribute('x1', String(x(at)));
    guide.setAttribute('x2', String(x(at)));
    guide.setAttribute('visibility', 'visible');

    const whenLabel = at <= pool.points[0].at + 60000 ? 'Now' : `in ${countdown(at, pool.points[0].at)}`;
    tooltip.replaceChildren(
      el('div', `${segment.plan} · ${segment.label}`),
      el('div', `${Math.round(segment.remainingPercent)}% remaining · Pool ${Math.round(point.value)}% (${whenLabel})`, 'quiet'),
    );
    tooltip.hidden = false;
    const left = Math.max(4, Math.min(bounds.width - tooltip.offsetWidth - 4, clientX - bounds.left + 10));
    const top = Math.max(2, Math.min(bounds.height - tooltip.offsetHeight - 4, clientY - bounds.top - tooltip.offsetHeight - 8));
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  };

  const hideTooltip = () => {
    tooltip.hidden = true;
    guide.setAttribute('visibility', 'hidden');
    setActiveBand('');
  };

  for (const area of paths) {
    area.setAttribute('aria-describedby', tooltip.id);
    area.addEventListener('pointermove', event => showTooltip(area, event.clientX, event.clientY));
    area.addEventListener('pointerleave', hideTooltip);
    area.addEventListener('focus', () => {
      const bounds = svg.getBoundingClientRect();
      showTooltip(area, bounds.left + bounds.width * 0.5, bounds.top + 36);
    });
    area.addEventListener('blur', hideTooltip);
  }

  const axis = document.createElementNS(svg.namespaceURI, 'line');
  axis.setAttribute('x1', String(plotLeft));
  axis.setAttribute('x2', String(plotRight));
  axis.setAttribute('y1', '158');
  axis.setAttribute('y2', '158');
  axis.setAttribute('class', 'forecast-time-axis');
  svg.append(axis);

  const tickTimes = [...new Set([...pool.events.map(event => event.at), latest])].sort((a, b) => a - b);
  let lastLabelX = -Infinity;
  for (const at of tickTimes) {
    const position = x(at);
    const terminal = at === latest;
    const mark = document.createElementNS(svg.namespaceURI, 'line');
    mark.setAttribute('x1', String(position));
    mark.setAttribute('x2', String(position));
    mark.setAttribute('y1', '152');
    mark.setAttribute('y2', '162');
    mark.setAttribute('class', terminal ? 'forecast-time-tick forecast-terminal-tick' : 'forecast-time-tick forecast-event-tick');
    svg.append(mark);

    if (!terminal && (position - lastLabelX < 46 || plotRight - position < 38)) continue;
    lastLabelX = position;
    const text = document.createElementNS(svg.namespaceURI, 'text');
    text.setAttribute('x', String(position));
    text.setAttribute('y', '173');
    text.setAttribute('text-anchor', terminal ? 'end' : position < plotLeft + 24 ? 'start' : 'middle');
    text.setAttribute('class', 'forecast-time-label');
    text.textContent = terminal ? countdown(at) : `in ${countdown(at)}`;
    svg.append(text);
  }

  plot.append(svg, tooltip);
  card.append(plot);
  page.append(card);

  const legend = el('div', undefined, 'forecast-legend');
  for (const [index, segment] of series.entries()) {
    const color = BAND_COLORS[index % BAND_COLORS.length];
    const row = el('div', undefined, 'forecast-legend-item');
    row.style.setProperty('--band-color', color);
    const left = el('div', undefined, 'forecast-legend-left');
    left.append(el('span', undefined, 'forecast-swatch'), el('span', `${segment.label} · ${segment.plan}`, 'forecast-legend-label'));
    row.append(left, el('span', `${Math.round(segment.remainingPercent)}%`, 'forecast-legend-value'));
    row.addEventListener('pointerenter', () => setActiveBand(segment.key));
    row.addEventListener('pointerleave', () => setActiveBand(''));
    legendItems.push(row);
    legend.append(row);
  }
  page.append(legend);

  if (pool.excluded) page.append(el('p', `${pool.excluded} credentials omitted: quota data is missing, stale, or capacity is unknown.`, 'forecast-empty'));
  content.append(page);
}

function renderList() {
  if (!view) { content.append(el('div', initialLoading ? 'Loading usage…' : 'Could not load usage.', 'empty')); return; }
  if (!view.selectedHost) { content.append(el('div', 'Select a host to view usage.', 'empty')); return; }
  const accounts = view.snapshot?.accounts ?? [];
  content.append(renderProviderTabs(accounts));
  if (!accounts.length) {
    content.append(el('div', checkingAccounts() ? 'Checking accounts…' : view.snapshot?.rejected ? 'Connection paused.' : view.snapshot?.error ? 'Accounts could not be updated.' : fresh() ? 'No accounts on this host.' : 'No usage data. Refresh to try again.', 'empty'));
    return;
  }

  const entries = accounts
    .filter(account => account.provider === selectedProvider)
    .sort((a, b) => subscriptionLabel(a).localeCompare(subscriptionLabel(b)) || a.email.localeCompare(b.email) || a.key.localeCompare(b.key));
  if (!entries.length) {
    content.append(el('div', `No ${selectedProvider === 'codex' ? 'Codex' : 'Claude Code'} credentials on this host.`, 'empty'));
    return;
  }

  const pools = cyclePools(accounts, selectedProvider);
  const activePool = pools.find(p => p.points.length);
  const forecastBtn = button('', () => { pageMode = 'forecast'; focusAfterRender = 'back'; render(); }, { className: 'forecast-entry', focus: 'forecast-open' });
  const forecastMain = el('div', undefined, 'forecast-entry-main');
  const forecastIcon = el('span', undefined, 'forecast-entry-icon');
  forecastIcon.append(toolbarIcon('chart'));
  const forecastText = el('div', undefined, 'forecast-entry-text');
  forecastText.append(el('span', 'Quota Forecast', 'forecast-entry-title'));
  const forecastSub = activePool
    ? `${Math.round(activePool.points[0].value)}% ${periodLabel(activePool.period).toLowerCase()} capacity remaining`
    : 'View capacity & reset timeline';
  forecastText.append(el('span', forecastSub, 'forecast-entry-sub'));
  forecastMain.append(forecastIcon, forecastText);
  const chevron = toolbarIcon('chevronRight');
  chevron.setAttribute('class', 'chevron');
  forecastBtn.append(forecastMain, chevron);
  content.append(forecastBtn);

  const groups = new Map();
  for (const account of entries) {
    const plan = subscriptionLabel(account);
    if (!groups.has(plan)) groups.set(plan, []);
    groups.get(plan).push(account);
  }

  for (const [plan, members] of groups) {
    const section = el('section', undefined, 'provider');
    const title = el('div', undefined, 'provider-title');
    const name = el('div', undefined, 'provider-label');
    const mark = providerMark(selectedProvider);
    if (mark) name.append(mark);
    name.append(el('h2', plan));
    const counts = el('span', fresh() ? `${members.filter(account => account.available).length}/${members.length}` : `—/${members.length}`, 'count-pill');
    title.append(name, counts);
    section.append(title);

    const groupCard = el('div', undefined, 'ios-group');
    for (const account of members) {
      const displayEmail = credentialLabel(account);
      const row = button('', () => openAccount(account), { className: 'account', focus: `account:${account.key}` });
      row.dataset.account = account.key;
      row.setAttribute('aria-label', `Open ${accountLabel(account, members)}`);

      const top = el('div', undefined, 'row-line');
      top.append(el('span', displayEmail, 'email'));
      const exception = account.disabled || !account.available || account.cooldowns.length ? stateBadge(account) : null;
      if (exception) {
        const badge = el('span', exception.text, 'badge');
        badge.dataset.tone = exception.tone;
        top.append(badge);
      }
      const rowChevron = toolbarIcon('chevronRight');
      rowChevron.setAttribute('class', 'chevron');
      top.append(rowChevron);
      row.append(top);

      const quotaWindows = windows(account);
      const detailed = view.preferences.mode === 'detailed';
      if (!detailed || !quotaWindows.length) {
        const quota = quotaWindows[0];
        const line = el('div', undefined, 'row-line');
        if (quota) line.append(el('span', windowLabel(quota), 'compact-window-tag'));
        line.append(bar(quota), el('span', used(quota), 'usage'));
        row.append(line);
        const meta = [
          reset(quota?.resetAt),
          quota?.usedPercent != null && (quota.observedAt == null || quota.observedAt > Date.now() || Date.now() - quota.observedAt > 120000)
            ? age(quota.observedAt) ?? 'Update time unknown'
            : null,
        ].filter(Boolean).join(' · ');
        row.append(el('div', meta, 'compact-meta quiet small'));
      }
      if (detailed) for (const window of quotaWindows) row.append(quotaWindow(window));
      groupCard.append(row);
    }
    section.append(groupCard);
    content.append(section);
  }
}

function pair(list, label, value) {
  if (value != null && value !== '') list.append(el('dt', label), el('dd', value));
}

async function refreshQuota(account) {
  const generation = hostGeneration;
  const sequence = detailSerial;
  const current = () => generation === hostGeneration && sequence === detailSerial && detailKey === account.key;
  detailsLoading = true;
  render();
  await request('usage.details', { ...target(account), force: true }, current);
  if (current()) { detailsLoading = false; render(); }
}

function renderDetail(account) {
  const box = el('section', undefined, 'detail');
  box.append(renderSubpageNav('Account', 'Accounts', () => backToAccounts()));

  const identityCard = el('div', undefined, 'detail-card');
  const identityTop = el('div', undefined, 'detail-identity');
  const mark = providerMark(account.provider);
  if (mark) {
    const avatar = el('div', undefined, 'detail-avatar');
    avatar.append(mark);
    identityTop.append(avatar);
  }
  const identityText = el('div', undefined, 'detail-name');
  identityText.append(el('div', credentialLabel(account), 'detail-email'));
  const providerLabel = account.provider === 'codex' ? 'Codex' : account.provider === 'claude' ? 'Claude Code' : account.provider;
  identityText.append(el('p', [providerLabel, account.rich?.plan ?? account.plan].filter(Boolean).join(' · '), 'quiet small'));
  identityTop.append(identityText);
  identityCard.append(identityTop);

  const metadata = el('div', undefined, 'account-meta');
  const local = localIntents.get(account.key);
  const intent = local && local.identity.name === account.identity?.name && local.identity.authIndex === account.identity?.authIndex ? local : null;
  const pending = !!intent || !!account.mutation;
  const desired = intent?.disabled ?? account.mutationDisabled;
  const state = pending ? 'Saving…' : stateBadge(account)?.text ?? '';
  metadata.append(el('p', state, 'quiet small'));

  const row = el('div', undefined, 'switch-row');
  const label = el('label', 'Enabled');
  label.htmlFor = 'enabled';
  const toggle = el('input');
  toggle.type = 'checkbox';
  toggle.id = 'enabled';
  toggle.dataset.focus = 'enabled';
  toggle.setAttribute('role', 'switch');
  toggle.checked = pending && typeof desired === 'boolean' ? !desired : account.disabled === false;
  toggle.disabled = pending || account.disabled == null;
  toggle.setAttribute('aria-describedby', 'enabled-progress');

  toggle.addEventListener('change', async () => {
    const generation = hostGeneration;
    const action = { identity: { ...account.identity }, disabled: !toggle.checked, phase: 'saving' };
    restoreToggleFocusKey = document.activeElement === toggle && toggle.matches(':focus-visible') ? account.key : null;
    localIntents.set(account.key, action);
    localMutationErrors.delete(account.key);
    message = '';
    focusAfterRender = 'enabled';
    render();
    const currentIdentity = () => view?.snapshot?.accounts.some(
      value => value.key === account.key && value.identity?.name === action.identity.name && value.identity?.authIndex === action.identity.authIndex,
    );
    const ok = await request('usage.toggle', { ...target(account), disabled: action.disabled }, currentIdentity, error => {
      localMutationErrors.set(account.key, { identity: action.identity, message: error });
    });
    if (generation !== hostGeneration) return;
    if (ok) localMutationErrors.delete(account.key);
    if (localIntents.get(account.key) === action) localIntents.delete(account.key);
    if (restoreToggleFocusKey === account.key && pageMode === 'detail' && detailKey === account.key
      && (document.activeElement === document.body || document.activeElement?.id === 'enabled')) {
      focusAfterRender = 'enabled';
    }
    restoreToggleFocusKey = null;
    render();
  });

  const progress = el('span', undefined, 'mutation-progress');
  progress.id = 'enabled-progress';
  progress.setAttribute('role', 'status');
  progress.dataset.phase = pending ? 'saving' : 'idle';
  progress.append(el('span', pending ? 'Saving Enabled change…' : '', 'sr-only'));
  row.append(label, toggle, progress);
  metadata.append(row);
  identityCard.append(metadata);
  const localErr = localMutationErrors.get(account.key);
  const matchingLocalErr = localErr && localErr.identity.name === account.identity?.name && localErr.identity.authIndex === account.identity?.authIndex
    ? localErr.message : null;
  if (account.mutationError) identityCard.append(el('p', account.mutationError, 'account-state error small'));
  if (matchingLocalErr) identityCard.append(el('p', matchingLocalErr, 'account-state error small'));
  box.append(identityCard);

  const quotaCard = el('div', undefined, 'detail-card');
  const quotaHeader = el('div', undefined, 'section-header-row');
  quotaHeader.append(el('h3', 'Quota'));
  quotaHeader.append(button(checkingUsage(account) ? 'Refreshing…' : 'Refresh quota', () => refreshQuota(account), { disabled: checkingUsage(account) }));
  quotaCard.append(quotaHeader);
  if (account.rich?.observedAt) quotaCard.append(el('p', age(account.rich.observedAt) ?? 'Update time unknown', 'quiet small'));
  const accountWindows = windows(account);
  if (!accountWindows.length) {
    quotaCard.append(quotaWindow({ label: 'Usage', usedPercent: null, observedAt: null, resetAt: null }));
  } else {
    for (const window of accountWindows) quotaCard.append(quotaWindow(window));
  }
  if (account.rich?.error && !checkingUsage(account)) quotaCard.append(el('p', account.rich.error, 'error small'));
  box.append(quotaCard);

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
  if (details.childElementCount) {
    const metaCard = el('div', undefined, 'detail-card');
    metaCard.append(details);
    box.append(metaCard);
  }

  if (account.cooldowns.length) {
    const cooldownCard = el('div', undefined, 'detail-card');
    cooldownCard.append(el('h3', 'Restrictions'));
    for (const cooldown of account.cooldowns) {
      const when = humanDate(cooldown.retryAt);
      const retry = when ? cooldown.retryAt > Date.now() ? `Retry ${when.startsWith('in ') ? when : `on ${when}`}` : 'Retry time passed' : null;
      const scope = cooldown.model ?? (cooldown.scope === 'model' ? 'Model' : cooldown.scope === 'credential' ? 'Account' : 'Restriction');
      cooldownCard.append(el('p', [scope, cooldown.reason, retry].filter(Boolean).join(' · '), 'quiet small'));
    }
    box.append(cooldownCard);
  }

  if (account.modelWindows.length) {
    const modelCard = el('div', undefined, 'detail-card');
    modelCard.append(el('h3', 'Model usage'));
    for (const window of account.modelWindows) {
      modelCard.append(el('p', window.model, 'quiet small'), quotaWindow(window));
    }
    box.append(modelCard);
  }

  content.append(box);
}

function render(fromBackground = false) {
  clearTimeout(freshnessTimer);
  if (view?.selectedHost) {
    const freshnessDeadline = fresh() ? view.snapshot.observedAt + 120001 - Date.now() : 30000;
    freshnessTimer = setTimeout(() => render(true), Math.max(1, Math.min(30000, freshnessDeadline)));
  }

  const editingConnections = fromBackground && pageMode === 'connections' && renderedPageMode === 'connections'
    && document.activeElement?.matches?.('.connection-form input');

  const pageChanged = renderedPageMode !== pageMode;
  const scroll = pageChanged ? 0 : content.scrollTop;
  const focus = focusAfterRender ?? document.activeElement?.dataset?.focus;
  focusAfterRender = null;

  renderHeader();
  renderNotice();
  if (editingConnections) return;

  content.replaceChildren();
  const account = pageMode === 'detail' && detailKey ? view?.snapshot?.accounts.find(a => a.key === detailKey) : null;
  if (pageMode === 'connections') renderConnectionsPage();
  else if (account) renderDetail(account);
  else if (pageMode === 'forecast') renderQuotaForecast(view?.snapshot?.accounts ?? []);
  else renderList();

  renderedPageMode = pageMode;
  content.scrollTop = scroll;
  if (focus) [...document.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focus)?.focus({ preventScroll: true });
}

render();
window.orca.plugin.on('usage.changed', next => {
  if (Array.isArray(next?.profiles)) adopt(next);
  else void request('usage.state');
});
await request('usage.state');
initialLoading = false;
render();
