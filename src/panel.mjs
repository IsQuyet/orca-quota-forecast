import { providerMark } from './provider-marks.mjs';
import { OBSERVATION_FRESH_MS, selectWindows } from './quota.mjs';
import { accountLabel, credentialLabel, humanDate, observationAge as age, windowLabel } from './presentation.mjs';
import { cyclePools, periodLabel, subscriptionLabel } from './cycle.mjs';

const BAND_COLORS = ['#0a84ff', '#30d158', '#ff9f0a', '#bf5af2', '#64d2ff', '#ff375f'];

const header = document.getElementById('header');
const subnav = document.getElementById('subnav');
const scrollShell = document.getElementById('scroll-shell');
const content = document.getElementById('content');
const overlayScrollbar = document.getElementById('overlay-scrollbar');
const overlayThumb = document.getElementById('overlay-thumb');
const notice = document.getElementById('notice');
const tabbar = document.getElementById('tabbar');
let scrollActivityTimer;
let draggingScrollbar = null;

let view;
let detailKey = null;
let selectedProvider = 'codex';
let userSelectedProvider = false;
let selectedPlan = null;
let pageMode = 'forecast'; // 'accounts' | 'forecast' | 'detail' | 'connections'
let returnTab = 'forecast';
let renderedPageMode = 'forecast';
let focusAfterRender = null;
let returnScroll = 0;
let returnFocus = null;
let hostMenuOpen = false;
let message = '';
let busy = false;
let detailsLoading = false;
let directNotice = null;
let directDraft = null;
let confirmDeleteId = null;
let confirmRedeemKey = null;
let redeemingKey = null;
let redeemNotice = null;
let editingLocal = false;
const localIntents = new Map();
const localMutationErrors = new Map();
const collapsedPlans = new Set();
const refreshingPools = new Set();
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
    'stroke-width': '1.9', 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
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

function icon(kind, className = '') {
  const paths = {
    refresh: ['M21 12a9 9 0 1 1-2.64-6.36', 'M21 3v6h-6'],
    chevronRight: ['M9 6l6 6-6 6'],
    chevronLeft: ['M15 6l-6 6 6 6'],
    chevronDown: ['M6 9l6 6 6-6'],
    check: ['M5 12l5 5L20 7'],
    sliders: ['M4 21v-7', 'M4 10V3', 'M12 21v-9', 'M12 8V3', 'M20 21v-5', 'M20 12V3', 'M2 14h4', 'M10 8h4', 'M18 16h4'],
    accounts: ['M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2', 'M9 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8', 'M22 21v-2a4 4 0 0 0-3-3.87', 'M16 3.13a4 4 0 0 1 0 7.75'],
    forecast: ['M3 3v18h18', 'M7 15l4-4 3 3 5-6'],
  };
  return svgIcon(paths[kind] ?? [], className);
}

function iconButton(name, kind, action, options = {}) {
  const control = button('', action, { ...options, className: 'icon-button' });
  control.setAttribute('aria-label', name);
  control.title = name;
  control.append(icon(kind));
  return control;
}

function shortCountdown(at, now = Date.now()) {
  const milliseconds = Math.max(0, at - now);
  const minutes = Math.ceil(milliseconds / 60000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h${minutes % 60 ? ` ${minutes % 60}m` : ''}`;
  const days = Math.floor(hours / 24);
  return `${days}d${hours % 24 ? ` ${hours % 24}h` : ''}`;
}

function resetInline(at, now = Date.now()) {
  if (!Number.isFinite(at) || !Number.isFinite(new Date(at).getTime())) return null;
  if (at <= now) return 'reset passed';
  return `resets in ${shortCountdown(at, now)}`;
}

function periodAxisLabel(minutes) {
  if (minutes === 300) return '5h';
  if (minutes === 10080) return '7d';
  if (minutes === 43200) return '30d';
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  if (minutes % 60 === 0) return `${minutes / 60}h`;
  return `${minutes}m`;
}

function formatClockAt(at, base = Date.now()) {
  const date = new Date(at);
  const sameDay = new Date(base).toDateString() === date.toDateString();
  const time = new Intl.DateTimeFormat('en-US', { hour: '2-digit', minute: '2-digit', hour12: false }).format(date);
  if (sameDay) return time;
  const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(date);
  return `${day}, ${time}`;
}

function resetDetail(at) {
  const when = humanDate(at);
  if (!when) return null;
  return at <= Date.now() ? 'Reset passed · awaiting update' : `resets ${when.startsWith('in ') ? when : `on ${when}`}`;
}

function fresh() {
  const snapshot = view?.snapshot;
  return !!snapshot && !snapshot.error && !snapshot.rejected && Number.isFinite(snapshot.observedAt)
    && Date.now() >= snapshot.observedAt && Date.now() - snapshot.observedAt <= OBSERVATION_FRESH_MS;
}

function checkingAccounts() {
  const snapshot = view?.snapshot;
  return !!view?.selectedHost && !snapshot?.rejected && (busy || snapshot?.readState === 'loading' || (!snapshot?.error && snapshot?.observedAt == null && snapshot?.readState !== 'settled'));
}

function checkingUsage(account) {
  return detailsLoading || !!view?.snapshot?.loadingDetails?.includes(account.key);
}

function windows(account) { return selectWindows(account); }

function remainingPercent(window) {
  if (window?.usedPercent == null || !Number.isFinite(window.usedPercent)) return null;
  return Math.max(0, Math.min(100, 100 - window.usedPercent));
}

function remainingText(window) {
  const value = remainingPercent(window);
  return value === null ? 'N/A' : `${Math.round(value)}% left`;
}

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
  node.setAttribute('aria-label', `${window?.label ?? 'Quota'} remaining`);
  node.setAttribute('aria-valuemin', '0');
  node.setAttribute('aria-valuemax', '100');
  const elapsed = elapsedFraction(window);
  const remainingTime = elapsed === null ? null : 1 - elapsed;
  const value = remainingPercent(window);
  if (value === null) {
    node.dataset.unknown = 'true';
    node.setAttribute('aria-valuetext', 'N/A');
  } else {
    node.setAttribute('aria-valuenow', String(value));
    node.setAttribute('aria-valuetext', `${Math.round(value)}% remaining${remainingTime === null ? '' : `; ${Math.round(remainingTime * 100)}% of window time left`}`);
    const fill = el('div', undefined, 'bar-fill');
    fill.style.width = `${value}%`;
    fill.dataset.level = value <= 20 ? 'low' : value <= 50 ? 'medium' : 'high';
    node.append(fill);
  }
  if (remainingTime !== null) {
    const marker = el('span', undefined, 'pace-marker');
    marker.style.left = `${remainingTime * 100}%`;
    marker.title = `Time left in window: ${Math.round(remainingTime * 100)}%`;
    node.append(marker);
  }
  return node;
}

function statusLabel(account) {
  if (account.disabled === true) return 'Disabled';
  if (account.disabled == null) return 'Unknown';
  if (account.requiresSignIn) return 'Sign-in required';
  const nonModelCooldowns = (account.cooldowns ?? []).filter(c => c.scope !== 'model');
  if (account.quotaBlocked || nonModelCooldowns.length) {
    const futureRetries = nonModelCooldowns.map(c => c.retryAt).filter(at => Number.isFinite(at) && at > Date.now());
    const nearest = futureRetries.length ? Math.min(...futureRetries) : null;
    return nearest ? `Limited · ${shortCountdown(nearest)}` : 'Limited';
  }
  if (!account.available) return 'Unavailable';
  if (account.cooldowns.length) return 'Model limited';
  return null;
}

function target(account) {
  return { profileId: view.snapshot.profileId, revision: view.snapshot.revision, snapshotId: view.snapshot.snapshotId, key: account.key };
}

function applyTargetProvider(provider) {
  if (provider !== 'codex' && provider !== 'claude' && provider !== 'antigravity') return;
  selectedProvider = provider;
  userSelectedProvider = true;
  selectedPlan = null;
  detailKey = null;
  if (pageMode === 'detail' || pageMode === 'connections') pageMode = returnTab === 'forecast' ? 'forecast' : 'accounts';
}

function adopt(next) {
  if (!next || !Array.isArray(next.profiles)) return;
  if (view && next.version < view.version) return;
  if (view && (next.selectedHost !== view.selectedHost || next.snapshot?.revision !== view.snapshot?.revision)) {
    hostGeneration++; detailSerial++;
    detailKey = null; returnScroll = 0; returnFocus = null; message = ''; detailsLoading = false;
    confirmRedeemKey = null; redeemingKey = null; redeemNotice = null;
    localIntents.clear(); localMutationErrors.clear(); busy = false; hostMenuOpen = false;
    refreshingPools.clear();
    if (pageMode === 'detail') pageMode = 'accounts';
  }
  view = next;
  initialLoading = false;
  if (next.targetProvider) applyTargetProvider(next.targetProvider);
  for (const [key, item] of localMutationErrors) {
    const match = view.snapshot?.accounts.find(a => a.key === key);
    if (!match || match.identity?.name !== item.identity.name || match.identity?.authIndex !== item.identity.authIndex) {
      localMutationErrors.delete(key);
    }
  }
  if (detailKey && !view.snapshot?.accounts.some(a => a.key === detailKey)) {
    detailSerial++; detailsLoading = false; detailKey = null;
    confirmRedeemKey = null; redeemingKey = null; redeemNotice = null;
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

async function selectHost(id) {
  hostMenuOpen = false;
  if (!id || id === view?.selectedHost) { render(); return; }
  hostGeneration++; localIntents.clear();
  userSelectedProvider = false;
  selectedPlan = null;
  const selection = ++selectionSerial;
  detailSerial++; detailsLoading = false;
  confirmRedeemKey = null; redeemingKey = null; redeemNotice = null;
  detailKey = null; returnScroll = 0; message = ''; busy = true;
  if (pageMode === 'detail') pageMode = 'accounts';
  render();
  await request('usage.selectHost', { id });
  if (selection === selectionSerial) { busy = false; render(); }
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
  confirmRedeemKey = null; redeemNotice = null;
  returnTab = 'accounts';
  pageMode = 'detail';
  hostMenuOpen = false;
  message = '';
  detailsLoading = true;
  focusAfterRender = 'back';
  render();
  content.scrollTop = 0;
  await request('usage.details', target(account), current);
  if (generation === hostGeneration && current()) { detailsLoading = false; render(); }
}

function goBack() {
  detailSerial++;
  detailsLoading = false;
  confirmRedeemKey = null; redeemNotice = null;
  detailKey = null;
  pageMode = returnTab;
  message = '';
  render();
  if (pageMode === 'accounts') {
    content.scrollTop = returnScroll;
    const row = [...content.querySelectorAll('[data-account]')].find(node => node.dataset.account === returnFocus);
    row?.focus({ preventScroll: true });
  }
}

function openConnections() {
  hostMenuOpen = false;
  if (pageMode === 'accounts' || pageMode === 'forecast') returnTab = pageMode;
  pageMode = 'connections';
  confirmDeleteId = null;
  directNotice = null;
  editingLocal = view?.selectedHost === 'local';
  const directProfiles = (view?.profiles ?? []).filter(p => p.transport === 'direct');
  const selected = directProfiles.find(p => p.id === view?.selectedHost) ?? directProfiles[0];
  directDraft = selected
    ? { id: selected.id, label: selected.label, baseUrl: selected.baseUrl ?? '', apiKey: '' }
    : { id: crypto.randomUUID(), label: '', baseUrl: '', apiKey: '' };
  focusAfterRender = 'back';
  message = '';
  render();
}

function hostDotState() {
  if (!view?.selectedHost) return 'idle';
  if (view?.snapshot?.rejected || view?.snapshot?.error) return 'error';
  if (view?.snapshot?.observedAt && !fresh()) return 'warn';
  return 'ok';
}

function renderHeader(activeAccount) {
  header.replaceChildren();

  if (pageMode === 'detail' && activeAccount) {
    const backBtn = button('', goBack, { className: 'nav-back', focus: 'back' });
    backBtn.append(icon('chevronLeft'), el('span', 'Accounts'));
    const start = el('div', undefined, 'nav-start');
    start.append(backBtn);

    const center = el('div', 'Account', 'nav-center');

    const end = el('div', undefined, 'nav-end');
    if (!activeAccount.readOnly) {
      const refreshing = checkingUsage(activeAccount);
      const reload = iconButton('Refresh quota', 'refresh', () => refreshQuota(activeAccount), { disabled: refreshing, focus: 'refresh-quota' });
      if (refreshing) reload.classList.add('reading');
      reload.setAttribute('aria-busy', String(refreshing));
      end.append(reload);
    }

    header.append(start, center, end);
    return;
  }

  if (pageMode === 'connections') {
    const backBtn = button('', goBack, { className: 'nav-back', focus: 'back' });
    backBtn.append(icon('chevronLeft'), el('span', 'Back'));
    const start = el('div', undefined, 'nav-start');
    start.append(backBtn);

    const center = el('div', 'Connections', 'nav-center');

    const end = el('div', undefined, 'nav-end');
    const addBtn = button('+ New', () => {
      editingLocal = false;
      directDraft = { id: crypto.randomUUID(), label: '', baseUrl: '', apiKey: '' };
      directNotice = null;
      confirmDeleteId = null;
      render();
    }, { className: 'nav-pill-btn', focus: 'new-connection' });
    end.append(addBtn);

    header.append(start, center, end);
    return;
  }

  // Primary pages ('accounts' | 'forecast'): single clean iOS top bar
  const start = el('div', undefined, 'nav-start');
  const currentHost = (view?.profiles ?? []).find(p => p.id === view?.selectedHost);
  const hostBtn = button('', () => { hostMenuOpen = !hostMenuOpen; render(); }, { className: 'host-pill', focus: 'host' });
  hostBtn.id = 'host';
  hostBtn.setAttribute('aria-label', 'Switch host');
  hostBtn.setAttribute('aria-haspopup', 'menu');
  hostBtn.setAttribute('aria-expanded', String(hostMenuOpen));
  const dot = el('span', undefined, 'host-dot');
  dot.dataset.state = hostDotState();
  hostBtn.append(dot, el('span', currentHost?.label ?? 'Select Host', 'host-label'), icon('chevronDown', 'host-chevron'));
  start.append(hostBtn);

  const center = el('div', pageMode === 'forecast' ? 'Forecast' : 'Accounts', 'nav-center');

  const end = el('div', undefined, 'nav-end');
  const reading = checkingAccounts() || detailsLoading || !!view?.snapshot?.loadingDetails?.length;
  const reload = iconButton('Refresh', 'refresh', refresh, { disabled: reading || !view?.selectedHost || view?.snapshot?.rejected, focus: 'refresh' });
  reload.setAttribute('aria-busy', String(reading));
  if (reading) reload.classList.add('reading');
  reload.title = reading ? 'Refreshing usage…' : view?.snapshot?.rejected ? 'Connection paused' : view?.snapshot?.error ? 'Refresh · could not update usage' : 'Refresh';
  const feedback = el('span', reading ? 'Refreshing usage…' : '', 'sr-only');
  feedback.setAttribute('role', 'status');
  reload.append(feedback);
  end.append(reload);

  header.append(start, center, end);

  if (hostMenuOpen) {
    const menu = el('div', undefined, 'host-menu');
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Hosts and connections');
    for (const profile of view?.profiles ?? []) {
      const selected = profile.id === view?.selectedHost;
      const item = button('', () => selectHost(profile.id), { className: 'host-menu-item' });
      item.setAttribute('role', 'menuitemradio');
      item.setAttribute('aria-checked', String(selected));
      item.append(el('span', profile.label));
      if (selected) item.append(icon('check'));
      menu.append(item);
    }
    if ((view?.profiles ?? []).length) menu.append(el('div', undefined, 'host-menu-sep'));
    const manage = button('', openConnections, { className: 'host-menu-item' });
    manage.setAttribute('role', 'menuitem');
    manage.append(el('span', 'Manage Connections…'), icon('sliders'));
    menu.append(manage);
    header.append(menu);
  }
}

function renderTabBar() {
  tabbar.replaceChildren();
  if (pageMode !== 'accounts' && pageMode !== 'forecast') return;
  tabbar.setAttribute('role', 'tablist');
  for (const [mode, label, kind] of [['forecast', 'Forecast', 'forecast'], ['accounts', 'Accounts', 'accounts']]) {
    const tab = button('', () => {
      if (pageMode === mode) return;
      pageMode = mode;
      hostMenuOpen = false;
      render();
    }, { className: 'tab-btn', focus: `tab:${mode}` });
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(pageMode === mode));
    tab.append(icon(kind), el('span', label));
    tabbar.append(tab);
  }
}

function renderNotice() {
  notice.replaceChildren();
  const actions = [];
  if (view?.configurationError) notice.append(el('p', view.configurationError, 'error small'));
  if (view?.snapshot?.localWarning) notice.append(el('p', `Local Orca accounts: ${view.snapshot.localWarning}`, 'quiet small'));
  if (!view && !initialLoading) actions.push(button('Retry', () => request('usage.state')));
  if (view?.snapshot?.rejected) {
    notice.append(el('p', 'Authentication failed. Check your connection settings.', 'error small'));
    actions.push(button('Retry connection', () => request('usage.retryAuthentication', { revision: view.snapshot.revision })));
  }
  if (actions.length) {
    const row = el('div', undefined, 'notice-actions');
    row.append(...actions);
    notice.append(row);
  }
}

function providerDisplayName(provider) {
  return provider === 'codex' ? 'Codex' : provider === 'claude' ? 'Claude' : provider === 'antigravity' ? 'Antigravity' : provider;
}

function renderProviderTabs(accounts) {
  const providers = [...new Set(['codex', 'claude', 'antigravity', ...accounts.map(account => account.provider)])];
  if (!providers.includes(selectedProvider)) selectedProvider = providers[0];
  else if (!userSelectedProvider && accounts.length && !accounts.some(account => account.provider === selectedProvider)) {
    selectedProvider = accounts[0].provider;
  }
  const tabs = el('div', undefined, 'provider-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Credential provider');
  for (const provider of providers) {
    const entries = accounts.filter(account => account.provider === provider);
    const visibleName = providerDisplayName(provider);
    const title = `${visibleName} credentials`;
    const tab = button('', () => { userSelectedProvider = true; selectedProvider = provider; selectedPlan = null; render(); }, { className: 'provider-tab', focus: `provider:${provider}` });
    const mark = providerMark(provider);
    if (mark) tab.append(mark);
    tab.append(
      el('span', visibleName, 'provider-tab-name'),
      el('span', ' · ', 'provider-tab-sep'),
      el('span', String(entries.length), 'provider-tab-count'),
    );
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-label', `${title} · ${entries.length}`);
    tab.title = `${visibleName} · ${entries.length}`;
    tab.setAttribute('aria-selected', String(selectedProvider === provider));
    tab.tabIndex = selectedProvider === provider ? 0 : -1;
    tabs.append(tab);
  }
  return tabs;
}

function renderWindowRow(window, detailed = false) {
  const row = el('div', undefined, 'window-row');
  const top = el('div', undefined, 'window-top');
  const heading = el('span', undefined, 'window-heading');
  heading.append(el('span', windowLabel(window), 'window-name'));
  if (!detailed) {
    const inlineReset = resetInline(window?.resetAt);
    if (inlineReset) heading.append(el('span', ` · ${inlineReset}`, 'window-reset'));
  }
  top.append(heading);
  const figures = el('div', undefined, 'window-figures');
  figures.append(el('span', remainingText(window), 'usage'));
  top.append(figures);
  row.append(top, bar(window));

  if (detailed) {
    const meta = el('div', undefined, 'window-detail-meta');
    const when = resetDetail(window.resetAt);
    meta.append(el('span', when ?? ''));
    if (window.usedPercent != null || window.resetAt != null) meta.append(el('span', age(window.observedAt) ?? 'Update time unknown'));
    row.append(meta);
  }
  return row;
}

function accountSortRank(account) {
  if (account.disabled === true) return 3;
  if (account.disabled == null || account.requiresSignIn) return 2;
  if (account.available) return 0;
  const nonModelCooldowns = (account.cooldowns ?? []).filter(c => c.scope !== 'model');
  if (account.quotaBlocked || nonModelCooldowns.length) return 1;
  return 2;
}

function groupAccountsByPlan(accounts) {
  const entries = accounts
    .filter(account => account.provider === selectedProvider)
    .sort((a, b) => subscriptionLabel(a).localeCompare(subscriptionLabel(b))
      || accountSortRank(a) - accountSortRank(b)
      || a.email.localeCompare(b.email)
      || a.key.localeCompare(b.key));
  const groups = new Map();
  for (const account of entries) {
    const plan = subscriptionLabel(account);
    if (!groups.has(plan)) groups.set(plan, []);
    groups.get(plan).push(account);
  }
  return { entries, groups };
}

function renderSubnav() {
  subnav.replaceChildren();
  if (!view?.selectedHost || (pageMode !== 'accounts' && pageMode !== 'forecast')) return;
  const accounts = view.snapshot?.accounts ?? [];
  subnav.append(renderProviderTabs(accounts));
  if (pageMode !== 'accounts' || !accounts.length) return;
  const { groups } = groupAccountsByPlan(accounts);
  if (!groups.size) return;
  if (selectedPlan && !groups.has(selectedPlan)) selectedPlan = null;
  const strip = el('div', undefined, 'plan-pills');
  strip.setAttribute('role', 'group');
  strip.setAttribute('aria-label', 'Subscription groups');
  const allBtn = button('All', () => { selectedPlan = null; render(); }, { className: 'plan-pill', focus: 'plan:all' });
  allBtn.setAttribute('aria-pressed', String(selectedPlan === null));
  strip.append(allBtn);
  for (const [plan, members] of groups) {
    const availableCount = fresh() ? members.filter(account => account.available).length : '—';
    const active = selectedPlan === plan;
    const pill = button('', () => { selectedPlan = active ? null : plan; render(); }, { className: 'plan-pill', focus: `plan:${plan}` });
    pill.setAttribute('aria-pressed', String(active));
    pill.append(el('span', plan, 'plan-pill-name'), el('span', `${availableCount}/${members.length}`, 'plan-pill-count'));
    strip.append(pill);
  }
  const updatePlanFade = () => {
    const overflow = strip.scrollWidth > strip.clientWidth + 1;
    if (!overflow) { delete strip.dataset.fade; return; }
    const left = strip.scrollLeft > 1;
    const right = strip.scrollLeft + strip.clientWidth < strip.scrollWidth - 1;
    if (left && right) strip.dataset.fade = 'both';
    else if (right) strip.dataset.fade = 'right';
    else if (left) strip.dataset.fade = 'left';
    else delete strip.dataset.fade;
  };
  strip.addEventListener('scroll', updatePlanFade, { passive: true });
  strip.addEventListener('wheel', event => {
    if (strip.scrollWidth <= strip.clientWidth + 1) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
      event.preventDefault();
      strip.scrollLeft += event.deltaY;
      updatePlanFade();
    }
  }, { passive: false });
  subnav.append(strip);
  requestAnimationFrame(updatePlanFade);
}

function renderList() {
  if (!view) { content.append(el('div', initialLoading ? 'Loading usage…' : 'Could not load usage.', 'empty')); return; }
  if (!view.selectedHost) {
    const empty = el('div', undefined, 'empty');
    empty.append(el('p', 'Select or add a host to view quota.'));
    const btn = button('Manage Connections', openConnections, { className: 'nav-pill-btn' });
    btn.style.marginTop = '12px';
    empty.append(btn);
    content.append(empty);
    return;
  }

  const accounts = view.snapshot?.accounts ?? [];
  if (!accounts.length) {
    content.append(el('div', checkingAccounts() ? 'Checking accounts…' : view.snapshot?.rejected ? 'Connection paused.' : view.snapshot?.error ? 'Could not update accounts.' : fresh() ? 'No accounts on this host.' : 'No usage data yet. Tap refresh.', 'empty'));
    return;
  }

  const { entries, groups } = groupAccountsByPlan(accounts);
  if (!entries.length) {
    content.append(el('div', `No ${providerDisplayName(selectedProvider)} credentials on this host.`, 'empty'));
    return;
  }

  const visibleGroups = selectedPlan && groups.has(selectedPlan)
    ? [[selectedPlan, groups.get(selectedPlan)]]
    : [...groups.entries()];

  for (const [plan, members] of visibleGroups) {
    const sectionKey = `${selectedProvider}:${plan}`;
    const collapsed = selectedPlan === null && collapsedPlans.has(sectionKey);
    const section = el('section', undefined, 'provider-section');
    const card = el('div', undefined, 'ios-group');
    const head = button('', () => {
      if (selectedPlan !== null) {
        selectedPlan = null;
      } else if (collapsedPlans.has(sectionKey)) {
        collapsedPlans.delete(sectionKey);
      } else {
        collapsedPlans.add(sectionKey);
      }
      render();
    }, { className: 'section-head section-toggle', focus: `section:${sectionKey}` });
    head.setAttribute('aria-expanded', String(!collapsed));
    const left = el('div', undefined, 'section-head-left');
    const mark = providerMark(selectedProvider);
    if (mark) left.append(mark);
    left.append(el('h2', plan));
    const right = el('div', undefined, 'section-head-right');
    const counts = el('span', fresh() ? `${members.filter(account => account.available).length}/${members.length}` : `—/${members.length}`, 'count-pill');
    right.append(counts, icon(collapsed ? 'chevronRight' : 'chevronDown', 'section-chevron'));
    head.append(left, right);
    card.append(head);

    if (!collapsed) {
      for (const account of members) {
        const row = button('', () => openAccount(account), { className: 'account', focus: `account:${account.key}` });
        row.dataset.account = account.key;
        row.setAttribute('aria-label', `Open ${accountLabel(account, members)}`);

        const top = el('div', undefined, 'account-head');
        top.append(el('span', credentialLabel(account), 'email'));
        if (account.sourceLabel) top.append(el('span', account.sourceLabel, 'source-pill'));
        const status = statusLabel(account);
        if (status) top.append(el('span', status, 'badge'));
        top.append(icon('chevronRight', 'chevron'));
        row.append(top);

        const quotaWindows = windows(account);
        const stack = el('div', undefined, 'windows-stack');
        if (!quotaWindows.length) {
          stack.append(renderWindowRow({ label: 'Usage', usedPercent: null, observedAt: null, resetAt: null }));
        } else {
          for (const w of quotaWindows) stack.append(renderWindowRow(w));
        }
        row.append(stack);
        card.append(row);
      }
    }
    section.append(card);
    content.append(section);
  }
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
  for (let index = bounds.length - 1; index > 0; index--) path += ` V ${bounds[index - 1].lower} H ${bounds[index - 1].x}`;
  return `${path} Z`;
}

function forecastRefreshButton(pool, title) {
  const poolId = `${selectedProvider}:${pool.group ?? ''}:${pool.period}`;
  const staleKeys = pool.staleKeys ?? [];
  const memberKeys = pool.memberKeys ?? [];
  const affectedKeys = staleKeys.length ? staleKeys : memberKeys;
  const refreshing = refreshingPools.has(poolId) || affectedKeys.some(key => view?.snapshot?.loadingDetails?.includes(key));
  const label = staleKeys.length
    ? `Refresh ${affectedKeys.length} affected credential(s) for ${title}`
    : `Refresh quota for ${title}`;
  const btn = iconButton(label, 'refresh', async () => {
    const generation = hostGeneration;
    refreshingPools.add(poolId);
    render();
    try {
      await request('usage.refreshPool', {
        profileId: view?.selectedHost,
        revision: view?.snapshot?.revision,
        keys: affectedKeys,
      });
    } finally {
      refreshingPools.delete(poolId);
      if (generation === hostGeneration) render();
    }
  }, { disabled: refreshing || !affectedKeys.length, focus: `forecast-refresh:${poolId}` });
  btn.classList.add('forecast-refresh-btn');
  if (refreshing) btn.classList.add('reading');
  btn.setAttribute('aria-busy', String(refreshing));
  return btn;
}

function renderForecastCard(pool, grouped = false) {
  const card = el('section', undefined, 'forecast-card');
  const title = grouped || !pool.group ? periodLabel(pool.period) : `${pool.group} · ${periodLabel(pool.period)}`;
  const refreshBtn = forecastRefreshButton(pool, title);

  const titleRow = el('div', undefined, 'forecast-title-row');
  titleRow.append(el('div', title, 'forecast-card-title'), refreshBtn);

  if (!pool.points.length) {
    card.classList.add('forecast-card-empty');
    const head = el('div', undefined, 'forecast-card-head forecast-card-head-empty');
    const statusText = pool.excluded
      ? `${pool.excluded} missing or stale quota`
      : 'No upcoming reset in this cycle';
    head.append(titleRow, el('span', statusText, 'forecast-empty-status'));
    card.append(head);
    return card;
  }

  const nowValue = Math.round(pool.points[0].value);
  const nextEvent = pool.events.find(event => event.change > 0.5);
  const nextReset = nextEvent?.at ?? pool.events[0]?.at;
  const subText = nextEvent
    ? `+${Math.round(nextEvent.change)}% in ${shortCountdown(nextEvent.at)}`
    : nextReset
      ? `Next reset in ${shortCountdown(nextReset)}`
      : `${pool.points[0].segments.length} active`;

  const head = el('div', undefined, 'forecast-card-head');
  const headLeft = el('div');
  headLeft.append(titleRow);
  headLeft.append(el('div', subText, 'forecast-card-sub'));

  const readout = el('div', undefined, 'forecast-readout');
  const valueLine = el('div');
  const valueNum = el('span', `${nowValue}%`, 'forecast-hero-value');
  const valueUnit = el('span', 'left', 'forecast-hero-unit');
  valueLine.append(valueNum, valueUnit);
  readout.append(valueLine);

  head.append(headLeft, readout);
  card.append(head);

  const latest = pool.points.at(-1).at;
  const maxValue = Math.max(0, ...pool.points.map(point => point.value));
  const magnitude = 10 ** Math.floor(Math.log10(maxValue || 1));
  const leading = maxValue / magnitude;
  const scaleMax = maxValue <= 0 ? 100
    : Math.max(10, (leading <= 1 ? 1 : leading <= 2 ? 2 : leading <= 5 ? 5 : 10) * magnitude);
  const plotLeft = 36;
  const plotRight = 350;
  const plotTop = 10;
  const plotBottom = 136;
  const x = at => plotLeft + (at - pool.points[0].at) / (latest - pool.points[0].at || 1) * (plotRight - plotLeft);
  const y = value => plotBottom - Math.max(0, Math.min(scaleMax, value)) / scaleMax * (plotBottom - plotTop);

  const plot = el('div', undefined, 'forecast-plot');
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('forecast-chart');
  svg.setAttribute('viewBox', '0 0 360 170');
  svg.setAttribute('role', 'group');
  svg.setAttribute('aria-label', `${title} total remaining capacity over time`);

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

  const inspector = el('div', undefined, 'forecast-inspector');
  inspector.hidden = true;
  const bandColors = new Map();

  const series = pool.points[0].segments;
  const paths = [];
  for (const [index, segment] of series.entries()) {
    const color = BAND_COLORS[index % BAND_COLORS.length];
    bandColors.set(segment.key, color);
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

  const vGuide = document.createElementNS(svg.namespaceURI, 'line');
  vGuide.setAttribute('y1', String(plotTop));
  vGuide.setAttribute('y2', String(plotBottom));
  vGuide.setAttribute('class', 'forecast-guide');
  vGuide.setAttribute('visibility', 'hidden');

  const hGuide = document.createElementNS(svg.namespaceURI, 'line');
  hGuide.setAttribute('x1', String(plotLeft));
  hGuide.setAttribute('x2', String(plotRight));
  hGuide.setAttribute('class', 'forecast-guide');
  hGuide.setAttribute('visibility', 'hidden');
  svg.append(vGuide, hGuide);

  const makeAxisPill = className => {
    const group = document.createElementNS(svg.namespaceURI, 'g');
    group.setAttribute('class', `forecast-axis-pill ${className}`);
    group.setAttribute('visibility', 'hidden');
    const bg = document.createElementNS(svg.namespaceURI, 'rect');
    bg.setAttribute('rx', '4');
    bg.setAttribute('class', 'forecast-axis-pill-bg');
    const txt = document.createElementNS(svg.namespaceURI, 'text');
    txt.setAttribute('class', 'forecast-axis-pill-text');
    group.append(bg, txt);
    return { group, bg, txt };
  };
  const xPill = makeAxisPill('forecast-guide-x');
  const yPill = makeAxisPill('forecast-guide-y');

  let pinnedAccountKey = '';
  let lastClientX = 0;
  let lastClientY = null;

  const setActiveBand = key => {
    svg.dataset.hasActive = key ? 'true' : 'false';
    for (const area of paths) area.dataset.active = String(area.dataset.account === key);
  };

  const showAxisPills = (at, value) => {
    const isNow = at <= pool.points[0].at + 60000;
    const xLabel = isNow ? 'Now' : formatClockAt(at, pool.points[0].at);
    const xWidth = Math.max(36, xLabel.length * 6.5 + 14);
    const cx = Math.max(plotLeft + xWidth / 2, Math.min(plotRight - xWidth / 2, x(at)));
    xPill.bg.setAttribute('x', String(cx - xWidth / 2));
    xPill.bg.setAttribute('y', '155');
    xPill.bg.setAttribute('width', String(xWidth));
    xPill.bg.setAttribute('height', '15');
    xPill.txt.setAttribute('x', String(cx));
    xPill.txt.setAttribute('y', '166');
    xPill.txt.setAttribute('text-anchor', 'middle');
    xPill.txt.textContent = xLabel;
    xPill.group.setAttribute('visibility', 'visible');

    const yLabel = `${Math.round(value)}%`;
    const yWidth = Math.max(24, yLabel.length * 6.4 + 8);
    const cy = Math.max(plotTop + 7, Math.min(plotBottom - 7, y(value)));
    yPill.bg.setAttribute('x', String(Math.max(0, plotLeft - 4 - yWidth)));
    yPill.bg.setAttribute('y', String(cy - 7));
    yPill.bg.setAttribute('width', String(yWidth));
    yPill.bg.setAttribute('height', '14');
    yPill.txt.setAttribute('x', String(plotLeft - 7));
    yPill.txt.setAttribute('y', String(cy + 3.5));
    yPill.txt.setAttribute('text-anchor', 'end');
    yPill.txt.textContent = yLabel;
    yPill.group.setAttribute('visibility', 'visible');
    svg.dataset.hasGuides = 'true';
  };

  const hideGuides = () => {
    svg.dataset.hasGuides = 'false';
    vGuide.setAttribute('visibility', 'hidden');
    hGuide.setAttribute('visibility', 'hidden');
    xPill.group.setAttribute('visibility', 'hidden');
    yPill.group.setAttribute('visibility', 'hidden');
  };

  const positionInspector = (clientX, clientY) => {
    const plotRect = plot.getBoundingClientRect();
    const tipW = inspector.offsetWidth || 180;
    const tipH = inspector.offsetHeight || 44;
    const rx = clientX - plotRect.left;
    const ry = (clientY ?? (plotRect.top + plotRect.height * 0.45)) - plotRect.top;
    const left = Math.max(4, Math.min(Math.max(4, plotRect.width - tipW - 4), rx - tipW * 0.5));
    const above = ry - tipH - 10;
    const top = Math.max(4, Math.min(Math.max(4, plotRect.height - tipH - 4), above >= 4 ? above : ry + 12));
    inspector.style.left = `${Math.round(left)}px`;
    inspector.style.top = `${Math.round(top)}px`;
  };

  const renderInspector = (segment, pointAt, clientX = null, clientY = null) => {
    inspector.replaceChildren();
    if (!segment) {
      inspector.hidden = true;
      return;
    }
    inspector.hidden = false;
    const dot = el('span', undefined, 'forecast-inspector-dot');
    dot.style.background = bandColors.get(segment.key) ?? 'var(--ios-blue)';
    const titleWrap = el('div', undefined, 'forecast-inspector-main');
    const nameRow = el('div', undefined, 'forecast-inspector-top');
    nameRow.append(dot, el('span', segment.label, 'forecast-inspector-name'), el('span', segment.plan, 'forecast-inspector-plan'));
    const resetText = Number.isFinite(segment.resetAt) && segment.resetAt > pointAt
      ? `Resets ${formatClockAt(segment.resetAt, pool.points[0].at)}`
      : segment.active === false ? 'Blocked in this cycle' : 'Active';
    const metaRow = el('div', `${Math.round(segment.rawRemainingPercent ?? segment.remainingPercent)}% left · ${Math.round(segment.contribution)}% of pool · ${resetText}`, 'forecast-inspector-meta');
    titleWrap.append(nameRow, metaRow);
    inspector.append(titleWrap);
    if (clientX !== null) positionInspector(clientX, clientY);
  };

  const inspectAt = (accountKey, clientX, clientY = null) => {
    lastClientX = clientX;
    lastClientY = clientY;
    const bounds = svg.getBoundingClientRect();
    const plotPxLeft = bounds.left + (plotLeft / 360) * bounds.width;
    const plotPxWidth = ((plotRight - plotLeft) / 360) * bounds.width;
    const fraction = Math.max(0, Math.min(1, (clientX - plotPxLeft) / (plotPxWidth || 1)));
    const at = pool.points[0].at + fraction * (latest - pool.points[0].at);
    const point = [...pool.points].reverse().find(item => item.at <= at) ?? pool.points[0];
    const targetKey = accountKey || pinnedAccountKey;
    const segment = (targetKey ? point.segments.find(item => item.key === targetKey) : null)
      ?? [...point.segments].reverse().find(item => item.contribution > 0)
      ?? point.segments[0];
    setActiveBand(targetKey || segment?.key || '');
    const plotPxTop = bounds.top + (plotTop / 170) * bounds.height;
    const plotPxHeight = ((plotBottom - plotTop) / 170) * bounds.height;
    const yFraction = clientY !== null
      ? Math.max(0, Math.min(1, 1 - (clientY - plotPxTop) / (plotPxHeight || 1)))
      : Math.max(0, Math.min(1, point.value / (scaleMax || 1)));
    const pointerValue = yFraction * scaleMax;
    const px = x(at);
    const py = y(pointerValue);
    vGuide.setAttribute('x1', String(px));
    vGuide.setAttribute('x2', String(px));
    vGuide.setAttribute('visibility', 'visible');
    hGuide.setAttribute('y1', String(py));
    hGuide.setAttribute('y2', String(py));
    hGuide.setAttribute('visibility', 'visible');
    showAxisPills(at, pointerValue);
    renderInspector(segment, at, clientX, clientY);
  };

  const resetInspect = () => {
    hideGuides();
    if (pinnedAccountKey) {
      const segment = pool.points[0].segments.find(item => item.key === pinnedAccountKey);
      setActiveBand(pinnedAccountKey);
      renderInspector(segment, pool.points[0].at, lastClientX || null, lastClientY);
      return;
    }
    setActiveBand('');
    renderInspector(null, pool.points[0].at);
  };

  svg.addEventListener('pointermove', event => {
    const targetBand = event.target instanceof Element ? event.target.closest('.forecast-band') : null;
    inspectAt(targetBand?.dataset?.account ?? '', event.clientX, event.clientY);
  });
  svg.addEventListener('pointerleave', resetInspect);
  svg.addEventListener('click', event => {
    const targetBand = event.target instanceof Element ? event.target.closest('.forecast-band') : null;
    const clickedKey = targetBand?.dataset?.account ?? '';
    pinnedAccountKey = clickedKey && clickedKey !== pinnedAccountKey ? clickedKey : '';
    if (pinnedAccountKey) inspectAt(pinnedAccountKey, event.clientX, event.clientY);
    else resetInspect();
  });

  for (const area of paths) {
    area.addEventListener('focus', () => {
      const bounds = svg.getBoundingClientRect();
      inspectAt(area.dataset.account, bounds.left + bounds.width * 0.5, bounds.top + bounds.height * 0.45);
    });
    area.addEventListener('blur', resetInspect);
  }

  const axis = document.createElementNS(svg.namespaceURI, 'line');
  axis.setAttribute('x1', String(plotLeft));
  axis.setAttribute('x2', String(plotRight));
  axis.setAttribute('y1', '150');
  axis.setAttribute('y2', '150');
  axis.setAttribute('class', 'forecast-time-axis');
  svg.append(axis);

  const tickTimes = [...new Set([pool.points[0].at, ...pool.events.map(event => event.at), latest])].sort((a, b) => a - b);
  let lastLabelX = -Infinity;
  for (const at of tickTimes) {
    const position = x(at);
    const start = at === pool.points[0].at;
    const terminal = at === latest;
    const mark = document.createElementNS(svg.namespaceURI, 'line');
    mark.setAttribute('x1', String(position));
    mark.setAttribute('x2', String(position));
    mark.setAttribute('y1', '145');
    mark.setAttribute('y2', '154');
    mark.setAttribute('class', terminal || start ? 'forecast-time-tick forecast-terminal-tick' : 'forecast-time-tick forecast-event-tick');
    svg.append(mark);

    if (!terminal && !start && (position - lastLabelX < 46 || plotRight - position < 38)) continue;
    lastLabelX = position;
    const text = document.createElementNS(svg.namespaceURI, 'text');
    text.setAttribute('x', String(position));
    text.setAttribute('y', '166');
    text.setAttribute('text-anchor', terminal ? 'end' : start || position < plotLeft + 24 ? 'start' : 'middle');
    text.setAttribute('class', 'forecast-time-label');
    text.textContent = start ? 'Now' : terminal ? periodAxisLabel(pool.period) : formatClockAt(at, pool.points[0].at);
    svg.append(text);
  }

  svg.append(xPill.group, yPill.group);
  plot.append(svg, inspector);
  card.append(plot);

  if (pool.excluded) card.append(el('p', `${pool.excluded} omitted (missing or stale quota).`, 'quiet small'));
  return card;
}

function renderForecastPage() {
  if (!view) { content.append(el('div', initialLoading ? 'Loading forecast…' : 'Could not load usage.', 'empty')); return; }
  if (!view.selectedHost) { content.append(el('div', 'Select a host to view forecast.', 'empty')); return; }
  const accounts = view.snapshot?.accounts ?? [];
  const page = el('section', undefined, 'forecast-page');

  const providerAccounts = accounts.filter(account => account.provider === selectedProvider);
  if (!providerAccounts.length) {
    page.append(el('div', 'No credentials for this provider.', 'empty'));
    content.append(page);
    return;
  }

  const pools = cyclePools(accounts, selectedProvider);
  if (!pools.length) {
    page.append(el('div', 'No quota windows available for forecast.', 'empty'));
    content.append(page);
    return;
  }

  const groups = new Map();
  for (const pool of pools) {
    const key = pool.group ?? '';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(pool);
  }
  for (const [groupName, members] of groups) {
    const stack = el('div', undefined, 'forecast-cards');
    const grouped = groupName !== '';
    for (const pool of members) stack.append(renderForecastCard(pool, grouped));
    if (!grouped) {
      page.append(stack);
      continue;
    }
    const section = el('section', undefined, 'forecast-group');
    const head = el('div', undefined, 'forecast-group-head');
    head.append(el('h3', groupName));
    section.append(head, stack);
    page.append(section);
  }
  content.append(page);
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

async function redeemResetCredit(account, creditId) {
  const generation = hostGeneration;
  const sequence = detailSerial;
  const key = account.key;
  const identity = { ...account.identity };
  const current = () => generation === hostGeneration && sequence === detailSerial && detailKey === key;
  confirmRedeemKey = null;
  redeemingKey = key;
  redeemNotice = null;
  render();
  try {
    const next = await window.orca.plugin.request('usage.redeemResetCredit', { ...target(account), creditId }, { timeoutMs: 120000 });
    if (generation !== hostGeneration) return;
    if (redeemingKey === key) redeemingKey = null;
    const match = next?.snapshot?.accounts?.find(item => item.key === key && item.identity?.name === identity.name && item.identity?.authIndex === identity.authIndex);
    if (current() && match) {
      if (next.redeemOutcome === 'reset') {
        redeemNotice = { key, tone: next.redeemWarning ? 'warn' : 'success', text: next.redeemWarning ?? 'Reset credit redeemed. Quota refreshed.' };
      } else if (next.redeemOutcome === 'already_redeemed') {
        redeemNotice = { key, tone: next.redeemWarning ? 'warn' : 'info', text: next.redeemWarning ?? 'Reset credit already redeemed. Quota refreshed.' };
      } else if (next.redeemOutcome === 'nothing_to_reset') {
        redeemNotice = { key, tone: 'info', text: 'Nothing to reset right now.' };
      } else if (next.redeemOutcome === 'no_credit') {
        redeemNotice = { key, tone: 'error', text: 'No reset credit available.' };
      }
    }
    adopt(next);
  } catch (error) {
    if (generation !== hostGeneration) return;
    if (redeemingKey === key) redeemingKey = null;
    if (current()) {
      redeemNotice = { key, tone: 'error', text: typeof error?.message === 'string' ? error.message : 'Could not redeem reset credit.' };
    }
    render();
  }
}

function renderDetail(account) {
  const box = el('section', undefined, 'detail');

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
  const providerLabel = providerDisplayName(account.provider);
  identityText.append(el('p', [providerLabel, account.rich?.plan ?? account.plan].filter(Boolean).join(' · '), 'quiet small'));
  identityTop.append(identityText);
  identityCard.append(identityTop);

  const metadata = el('div', undefined, 'account-meta');
  const local = localIntents.get(account.key);
  const intent = local && local.identity.name === account.identity?.name && local.identity.authIndex === account.identity?.authIndex ? local : null;
  const pending = !!intent || !!account.mutation;
  const desired = intent?.disabled ?? account.mutationDisabled;

  const statusWrap = el('div', undefined, 'account-meta-status');
  if (pending) {
    statusWrap.append(el('span', 'Saving…', 'quiet small'));
  } else {
    const status = statusLabel(account);
    if (status) statusWrap.append(el('span', status, 'badge'));
    else statusWrap.append(el('span', 'Ready', 'badge badge-ok'));
    if (account.sourceLabel) statusWrap.append(el('span', account.sourceLabel, 'source-pill'));
  }
  metadata.append(statusWrap);

  if (account.readOnly) {
    metadata.append(el('span', 'Managed by Orca', 'quiet small'));
  } else {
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
  }
  identityCard.append(metadata);

  const localErr = localMutationErrors.get(account.key);
  const matchingLocalErr = localErr && localErr.identity.name === account.identity?.name && localErr.identity.authIndex === account.identity?.authIndex
    ? localErr.message : null;
  if (account.mutationError) identityCard.append(el('p', account.mutationError, 'error small'));
  if (matchingLocalErr) identityCard.append(el('p', matchingLocalErr, 'error small'));
  box.append(identityCard);

  const quotaCard = el('div', undefined, 'detail-card');
  const quotaHead = el('div', undefined, 'section-head');
  quotaHead.style.padding = '0';
  quotaHead.append(el('h3', 'Quota'));
  if (account.rich?.observedAt) quotaHead.append(el('span', age(account.rich.observedAt) ?? '', 'quiet small'));
  quotaCard.append(quotaHead);

  const accountWindows = windows(account);
  if (!accountWindows.length) {
    quotaCard.append(renderWindowRow({ label: 'Usage', usedPercent: null, observedAt: null, resetAt: null }, true));
  } else {
    for (const w of accountWindows) quotaCard.append(renderWindowRow(w, true));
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
  const activeProfile = (view?.profiles ?? []).find(profile => profile.id === view?.selectedHost);
  const nextCreditId = typeof entitlements?.nextCreditId === 'string' && entitlements.nextCreditId ? entitlements.nextCreditId : null;
  const canRedeem = !account.readOnly && activeProfile?.transport === 'direct' && account.provider === 'codex'
    && Number(entitlements?.available) > 0 && !!nextCreditId;
  const activeRedeemNotice = redeemNotice?.key === account.key ? redeemNotice : null;
  if (details.childElementCount || canRedeem || activeRedeemNotice) {
    const metaCard = el('div', undefined, 'detail-card');
    if (details.childElementCount) metaCard.append(details);
    if (canRedeem || activeRedeemNotice) {
      const redeemBox = el('div', undefined, 'redeem-box');
      if (canRedeem) {
        const confirming = confirmRedeemKey === account.key;
        const redeeming = redeemingKey === account.key;
        const label = redeeming ? 'Redeeming…' : confirming ? 'Tap again to redeem' : 'Use reset credit';
        const btn = button(label, () => {
          if (redeeming) return;
          if (!confirming) {
            confirmRedeemKey = account.key;
            redeemNotice = null;
            render();
            return;
          }
          void redeemResetCredit(account, nextCreditId);
        }, {
          className: confirming ? 'btn-primary redeem-btn' : 'btn-secondary redeem-btn',
          disabled: redeeming || pending || account.disabled === true || !!view?.snapshot?.rejected,
          focus: 'redeem-credit',
        });
        btn.setAttribute('aria-busy', String(redeeming));
        redeemBox.append(btn);
      }
      if (activeRedeemNotice) {
        const msgClass = activeRedeemNotice.tone === 'error' ? 'error small' : activeRedeemNotice.tone === 'success' ? 'success small' : 'quiet small';
        const msg = el('p', activeRedeemNotice.text, msgClass);
        msg.setAttribute('role', 'status');
        redeemBox.append(msg);
      }
      metaCard.append(redeemBox);
    }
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
    for (const w of account.modelWindows) {
      modelCard.append(el('p', w.model, 'quiet small'), renderWindowRow(w, true));
    }
    box.append(modelCard);
  }

  content.append(box);
}

function renderConnectionsPage() {
  const page = el('section', undefined, 'connections-page');
  const profiles = view?.profiles ?? [];

  const includeLocal = view?.preferences?.includeLocal === true;
  if (profiles.length) {
    const list = el('div', undefined, 'ios-group');
    for (const profile of profiles) {
      const isDirect = profile.transport === 'direct';
      const active = isDirect ? (!editingLocal && directDraft?.id === profile.id) : editingLocal;
      const item = el('button', undefined, 'profile-item');
      item.type = 'button';
      item.setAttribute('aria-current', String(active));
      item.addEventListener('click', () => {
        if (isDirect) {
          editingLocal = false;
          directDraft = { id: profile.id, label: profile.label, baseUrl: profile.baseUrl ?? '', apiKey: '' };
        } else {
          editingLocal = true;
        }
        directNotice = null;
        confirmDeleteId = null;
        render();
      });
      const info = el('div', undefined, 'profile-item-info');
      info.append(el('span', profile.label, 'profile-item-title'));
      info.append(el('span', isDirect ? profile.baseUrl : 'Orca managed accounts', 'profile-item-sub'));
      item.append(info);
      const right = el('div', undefined, 'profile-item-right');
      if (!isDirect) right.append(el('span', includeLocal ? 'Included' : 'Local', includeLocal ? 'profile-tag included' : 'profile-tag'));
      right.append(icon('chevronRight', 'chevron'));
      item.append(right);
      list.append(item);
    }
    page.append(list);
  }

  const card = el('div', undefined, 'connection-card');
  if (editingLocal) {
    card.append(el('h3', 'Local (Orca Accounts)'));
    card.append(el('p', 'Reads Codex, Claude, and Antigravity accounts via Orca CLI. Enable below to always include them alongside your selected Direct CPA host.', 'local-settings-note'));
    const toggleRow = el('div', undefined, 'local-toggle-row');
    const toggleLabel = el('label', 'Include Local in CPA hosts');
    toggleLabel.htmlFor = 'include-local-switch';
    const switchWrap = el('div', undefined, 'switch-row');
    const switchInput = el('input');
    switchInput.type = 'checkbox';
    switchInput.id = 'include-local-switch';
    switchInput.setAttribute('role', 'switch');
    switchInput.checked = includeLocal;
    switchInput.disabled = busy;
    switchInput.addEventListener('change', async () => {
      busy = true;
      render();
      try {
        await request('usage.includeLocal', { includeLocal: Boolean(switchInput.checked) });
      } finally {
        busy = false;
        render();
      }
    });
    switchWrap.append(toggleLabel, switchInput);
    toggleRow.append(el('span', includeLocal ? 'Merged into CPA views' : 'Separate host only', 'quiet small'), switchWrap);
    card.append(toggleRow);
    if (view?.snapshot?.localWarning) card.append(el('p', view.snapshot.localWarning, 'error small'));
    page.append(card);
    content.append(page);
    return;
  }

  const directProfiles = profiles.filter(p => p.transport === 'direct');
  const editingExisting = directProfiles.some(p => p.id === directDraft?.id);
  card.append(el('h3', editingExisting ? 'Edit Direct CPA' : 'New Direct CPA'));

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

  const labelInput = addField('label', 'Name', 'text', 'Optional (defaults to host)', draft.label);
  const urlInput = addField('baseUrl', 'URL', 'url', 'http://127.0.0.1:8317', draft.baseUrl);
  const keyInput = addField('apiKey', 'API Key', 'password', editingExisting ? 'Leave blank to keep saved key' : 'Management API key', draft.apiKey);

  if (directNotice) {
    const cls = directNotice.tone === 'success' ? 'success small' : directNotice.tone === 'error' ? 'error small' : 'quiet small';
    form.append(el('p', directNotice.text, cls));
  }

  const draftPayload = () => ({ id: draft.id, label: String(labelInput.value), baseUrl: String(urlInput.value), apiKey: String(keyInput.value) });
  const syncDraft = input => {
    draft.label = input.label; draft.baseUrl = input.baseUrl; draft.apiKey = input.apiKey;
  };

  const actions = el('div', undefined, 'connection-actions');
  let removeBtn = null;
  const testBtn = button('Test', async () => {
    if (!form.reportValidity()) return;
    const input = draftPayload();
    syncDraft(input);
    confirmDeleteId = null;
    testBtn.disabled = true; save.disabled = true; if (removeBtn) removeBtn.disabled = true;
    directNotice = { tone: 'info', text: 'Testing connection…' };
    render();
    try {
      const result = await window.orca.plugin.request('usage.testDirect', input, { timeoutMs: 25000 });
      if (!result || typeof result !== 'object') throw new Error('Unexpected response.');
      directNotice = {
        tone: result.connected === true ? 'success' : 'error',
        text: typeof result.message === 'string' ? result.message : result.connected === true ? 'Connection succeeded.' : 'Connection failed.',
      };
    } catch (error) {
      directNotice = { tone: 'error', text: typeof error?.message === 'string' ? error.message : 'Connection test failed.' };
    } finally {
      render();
    }
  }, { className: 'btn-secondary' });
  const save = button('Save', () => {}, { className: 'btn-primary' });
  save.type = 'submit';
  actions.append(testBtn, save);
  form.append(actions);

  if (editingExisting) {
    const dangerZone = el('div', undefined, 'connection-danger-zone');
    const confirming = confirmDeleteId === draft.id;
    removeBtn = button(confirming ? 'Tap again to remove' : 'Remove', async () => {
      if (!confirming) {
        confirmDeleteId = draft.id;
        render();
        return;
      }
      removeBtn.disabled = true; testBtn.disabled = true; save.disabled = true;
      try {
        const next = await window.orca.plugin.request('usage.deleteDirect', { id: draft.id }, { timeoutMs: 25000 });
        directDraft = null;
        confirmDeleteId = null;
        directNotice = { tone: 'success', text: 'Connection removed.' };
        adopt(next);
      } catch (error) {
        directNotice = { tone: 'error', text: typeof error?.message === 'string' ? error.message : 'Could not remove connection.' };
        render();
      }
    }, { className: 'btn-danger' });
    dangerZone.append(removeBtn);
    form.append(dangerZone);
  }

  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (!form.reportValidity()) return;
    const input = { ...draftPayload(), saveOnly: true };
    syncDraft(input);
    confirmDeleteId = null;
    save.disabled = true; testBtn.disabled = true; if (removeBtn) removeBtn.disabled = true;
    directNotice = { tone: 'info', text: 'Saving connection…' };
    render();
    try {
      const result = await window.orca.plugin.request('usage.configureDirect', input, { timeoutMs: 25000 });
      if (!result || typeof result !== 'object') throw new Error('Unexpected response.');
      directNotice = {
        tone: 'success',
        text: typeof result.message === 'string' ? result.message : 'Connection saved.',
      };
      const id = typeof result.id === 'string' ? result.id : draft.id;
      await request('usage.state');
      directDraft = null;
      pageMode = returnTab;
      await request('usage.selectHost', { id });
    } catch (error) {
      directNotice = { tone: 'error', text: typeof error?.message === 'string' ? error.message : 'Could not save connection.' };
    } finally {
      render();
    }
  });

  card.append(form);
  page.append(card);
  content.append(page);
}

function render(fromBackground = false) {
  clearTimeout(freshnessTimer);
  if (view?.selectedHost) {
    const freshnessDeadline = fresh() ? view.snapshot.observedAt + OBSERVATION_FRESH_MS + 1 - Date.now() : 30000;
    freshnessTimer = setTimeout(() => render(true), Math.max(1, Math.min(30000, freshnessDeadline)));
  }

  const editingConnections = fromBackground && pageMode === 'connections' && renderedPageMode === 'connections'
    && document.activeElement?.matches?.('.connection-form input');

  const pageChanged = renderedPageMode !== pageMode;
  const scroll = pageChanged ? 0 : content.scrollTop;
  const focus = focusAfterRender ?? document.activeElement?.dataset?.focus;
  focusAfterRender = null;

  const activeAccount = pageMode === 'detail' && detailKey ? view?.snapshot?.accounts.find(a => a.key === detailKey) : null;
  if (pageMode === 'detail' && !activeAccount) pageMode = 'accounts';

  renderHeader(activeAccount);
  renderNotice();
  renderSubnav();
  renderTabBar();
  if (editingConnections) return;

  content.replaceChildren();
  if (pageMode === 'connections') renderConnectionsPage();
  else if (activeAccount) renderDetail(activeAccount);
  else if (pageMode === 'forecast') renderForecastPage();
  else renderList();

  renderedPageMode = pageMode;
  content.scrollTop = scroll;
  syncOverlayScrollbar();
  if (focus) [...document.querySelectorAll('[data-focus]')].find(node => node.dataset.focus === focus)?.focus({ preventScroll: true });
}

function syncOverlayScrollbar() {
  if (!scrollShell || !overlayScrollbar || !overlayThumb) return;
  const maxScroll = content.scrollHeight - content.clientHeight;
  if (maxScroll <= 1) {
    scrollShell.classList.remove('is-scrollable');
    return;
  }
  scrollShell.classList.add('is-scrollable');
  const trackHeight = overlayScrollbar.clientHeight || Math.max(0, content.clientHeight - 8);
  const thumbHeight = Math.max(24, Math.round((content.clientHeight / content.scrollHeight) * trackHeight));
  const travel = Math.max(0, trackHeight - thumbHeight);
  const top = Math.round((content.scrollTop / maxScroll) * travel);
  overlayThumb.style.height = `${thumbHeight}px`;
  overlayThumb.style.transform = `translateY(${top}px)`;
}

content.addEventListener('scroll', () => {
  syncOverlayScrollbar();
  if (!scrollShell) return;
  scrollShell.classList.add('is-scrolling');
  clearTimeout(scrollActivityTimer);
  scrollActivityTimer = setTimeout(() => scrollShell.classList.remove('is-scrolling'), 700);
}, { passive: true });

if (typeof ResizeObserver === 'function') {
  new ResizeObserver(() => {
    syncOverlayScrollbar();
    const strip = subnav.querySelector('.plan-pills');
    if (strip) strip.dispatchEvent(new Event('scroll'));
  }).observe(content);
}

if (overlayThumb && overlayScrollbar && scrollShell) {
  overlayThumb.addEventListener('pointerdown', event => {
    const maxScroll = content.scrollHeight - content.clientHeight;
    if (maxScroll <= 1) return;
    event.preventDefault();
    const trackHeight = overlayScrollbar.clientHeight || Math.max(0, content.clientHeight - 8);
    const thumbHeight = Math.max(24, Math.round((content.clientHeight / content.scrollHeight) * trackHeight));
    const travel = Math.max(1, trackHeight - thumbHeight);
    draggingScrollbar = { startY: event.clientY, startScroll: content.scrollTop, maxScroll, travel };
    scrollShell.classList.add('is-dragging');
    overlayThumb.setPointerCapture?.(event.pointerId);
  });
  overlayThumb.addEventListener('pointermove', event => {
    if (!draggingScrollbar) return;
    const deltaY = event.clientY - draggingScrollbar.startY;
    content.scrollTop = draggingScrollbar.startScroll + (deltaY / draggingScrollbar.travel) * draggingScrollbar.maxScroll;
  });
  const endDrag = () => {
    if (!draggingScrollbar) return;
    draggingScrollbar = null;
    scrollShell.classList.remove('is-dragging');
  };
  overlayThumb.addEventListener('pointerup', endDrag);
  overlayThumb.addEventListener('pointercancel', endDrag);
}

document.addEventListener('pointerdown', event => {
  if (hostMenuOpen && !header.contains(event.target)) {
    hostMenuOpen = false;
    render();
  }
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && hostMenuOpen) {
    hostMenuOpen = false;
    focusAfterRender = 'host';
    render();
  }
});

let hiddenAt = 0;
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    hiddenAt = Date.now();
    return;
  }
  if (document.visibilityState === 'visible' && hiddenAt && Date.now() - hiddenAt >= 15000 && view?.selectedHost && !view?.snapshot?.rejected && !busy) {
    hiddenAt = 0;
    void request('usage.foreground', null, () => !busy, () => {});
  }
});

render();
window.orca.plugin.on('usage.changed', next => {
  if (Array.isArray(next?.profiles)) adopt(next);
  else void request('usage.state');
});
window.orca.plugin.on('usage.provider', payload => {
  if (payload?.provider === 'codex' || payload?.provider === 'claude' || payload?.provider === 'antigravity') {
    applyTargetProvider(payload.provider);
    render(true);
  }
});
await request('usage.state');
initialLoading = false;
render();
