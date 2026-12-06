import { test, expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { fixture } from './fixture.ts';

const hostThemes = JSON.parse(readFileSync(new URL('../fixtures/orca-frame-themes.json', import.meta.url), 'utf8')) as { light: Record<string, string>; dark: Record<string, string> };

function contrastRatio(foreground: string, background: string) {
  const luminance = (color: string) => color.match(/[\d.]+/g)!.slice(0, 3).map(Number).reduce((sum, value, index) => {
    const channel = value / 255;
    return sum + (channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4) * [.2126, .7152, .0722][index]!;
  }, 0);
  const a = luminance(foreground); const b = luminance(background);
  return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
}

async function applyFrameTheme(page: Page, scheme: string, tokens: Record<string, string>) {
  await page.evaluate(({ scheme, tokens }) => {
    document.documentElement.className = scheme;
    for (const [key, value] of Object.entries(tokens)) document.documentElement.style.setProperty(`--orca-${key}`, value);
  }, { scheme, tokens });
}

test('shipped Orca dark and light tokens set panel surface and color-scheme', async ({ page }) => {
  await fixture(page);
  await applyFrameTheme(page, 'dark', hostThemes.dark);
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(23, 23, 23)');
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(240, 240, 240)');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await applyFrameTheme(page, 'light', hostThemes.light);
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(page.locator('body')).toHaveCSS('color', 'rgb(10, 10, 10)');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'light');
});

test('Forecast tab opens by default on initial load and sits left of Accounts', async ({ page }) => {
  await fixture(page);
  await expect(page.locator('nav#tabbar [role="tab"]')).toHaveText(['Forecast', 'Accounts']);
  await expect(page.getByRole('tab', { name: 'Forecast', exact: true })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByRole('tab', { name: 'Accounts', exact: true })).toHaveAttribute('aria-selected', 'false');
  await expect(page.locator('.forecast-page')).toBeVisible();
});

test('in-place host theme updates preserve detail state, scroll, and focus', async ({ page }) => {
  await page.setViewportSize({ width: 297, height: 620 });
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  const row = page.locator('[data-account="entry-8"]');
  await row.scrollIntoViewIfNeeded();
  const scroll = await page.locator('main').evaluate(node => node.scrollTop);
  await row.click();
  const back = page.getByRole('button', { name: 'Accounts', exact: true });
  await back.focus();
  const requests = await page.evaluate(() => (window as any).requests.length);
  const tokens = {
    ...hostThemes.light, background: '#ffffff', foreground: '#000000', card: 'rgb(38 45 57)', 'card-foreground': '#fafbfc',
    secondary: '#f5f5f5', 'secondary-foreground': '#123456', accent: 'color-mix(in srgb, #e0e0e0 50%, #ffffff)', 'accent-foreground': '#182838',
    muted: '#424a56', 'muted-foreground': '#e1e5ea', border: '#ffffff26',
  };
  await page.mouse.move(0, 0);
  await applyFrameTheme(page, 'light', tokens);
  await expect(back).toBeFocused();
  await expect(page.locator('.detail-email')).toHaveText('account-8@example.test');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(38, 45, 57)');
  await expect(page.locator('.detail-email')).toHaveCSS('color', 'rgb(250, 251, 252)');
  await back.click();
  expect(await page.locator('main').evaluate(node => node.scrollTop)).toBe(scroll);
  await expect(row).toBeFocused();
  expect(await page.evaluate(() => (window as any).requests.length)).toBe(requests);
  await applyFrameTheme(page, 'dark', hostThemes.dark);
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(23, 23, 23)');
  await expect(row).toBeFocused();
});

test('single top bar, bottom tab bar, and detail navigation restore scroll and focus', async ({ page }) => {
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await expect(page.locator('header')).toHaveCount(1);
  await expect(page.getByRole('button', { name: 'Compact', exact: true })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Detailed', exact: true })).toHaveCount(0);
  await expect(page.locator('nav#tabbar [role="tab"]')).toHaveCount(2);

  const row = page.locator('[data-account="entry-8"]');
  await row.scrollIntoViewIfNeeded();
  const before = await page.locator('main').evaluate(node => node.scrollTop);
  expect(before).toBeGreaterThan(0);
  await row.click();
  await expect(page.locator('nav#tabbar [role="tab"]')).toHaveCount(0);
  await expect(page.getByRole('switch', { name: 'Enabled', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  await expect(page.locator('nav#tabbar [role="tab"]')).toHaveCount(2);
  expect(await page.locator('main').evaluate(node => node.scrollTop)).toBe(before);
  await expect(row).toBeFocused();
});

test('keyboard Enter opens details; hostile labels and errors remain safe text', async ({ page }) => {
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  const row = page.locator('[data-account="entry-0"]');
  await row.focus(); await page.keyboard.press('Enter');
  await expect(page.getByRole('switch', { name: 'Enabled' })).toBeVisible();
  await expect(page.locator('img')).toHaveCount(0);
  await page.evaluate(() => { (window as any).toggleOutcome = 'error'; });
  await page.getByRole('switch', { name: 'Enabled' }).click();
  await expect(page.getByRole('switch', { name: 'Enabled' })).toBeDisabled();
  await page.evaluate(() => (window as any).resolveToggle());
  await expect(page.locator('.detail')).toContainText('rejected');
  await expect(page.locator('img')).toHaveCount(0);
  expect(await page.evaluate(() => (window as any).pwned)).toBeUndefined();
});

test('status badges are unified and orthogonal to quota bar colors', async ({ page }) => {
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.evaluate(async () => {
    const host = window as any; const view = await host.orca.plugin.request('usage.state');
    const now = Date.now();
    // Disabled with 80% remaining -> Disabled badge + green (high) bar
    view.snapshot.accounts[1].disabled = true; view.snapshot.accounts[1].available = false;
    view.snapshot.accounts[1].windows = [{ label: 'Weekly', minutes: 10080, usedPercent: 20, observedAt: now, resetAt: now + 86400000 }];
    // Cooldown with 75% remaining -> Limited · 2h badge + green (high) bar
    view.snapshot.accounts[2].available = false;
    view.snapshot.accounts[2].cooldowns = [{ scope: 'credential', model: null, reason: 'rate limit', retryAt: now + 2 * 3600000, httpStatus: 429 }];
    view.snapshot.accounts[2].windows = [{ label: 'Weekly', minutes: 10080, usedPercent: 25, observedAt: now, resetAt: now + 86400000 }];
    // Quota blocked with 0% remaining -> Limited badge + red (low) bar
    view.snapshot.accounts[3].available = false; view.snapshot.accounts[3].quotaBlocked = true;
    view.snapshot.accounts[3].windows = [{ label: 'Weekly', minutes: 10080, usedPercent: 100, observedAt: now, resetAt: now + 86400000 }];
    // Sign-in required
    view.snapshot.accounts[4].available = false; view.snapshot.accounts[4].requiresSignIn = true;
    // Unavailable (neither limited nor disabled)
    view.snapshot.accounts[5].available = false; view.snapshot.accounts[5].unavailable = true;
    host.push(view);
  });

  await expect(page.locator('[data-account="entry-0"] .badge')).toHaveCount(0);
  await expect(page.locator('[data-account="entry-1"] .badge')).toHaveText('Disabled');
  await expect(page.locator('[data-account="entry-1"] .bar-fill')).toHaveAttribute('data-level', 'high');
  await expect(page.locator('[data-account="entry-1"]')).toContainText('80% left');

  await expect(page.locator('[data-account="entry-2"] .badge')).toContainText('Limited · 2h');
  await expect(page.locator('[data-account="entry-2"] .bar-fill')).toHaveAttribute('data-level', 'high');

  await expect(page.locator('[data-account="entry-3"] .badge')).toHaveText('Limited');
  await expect(page.locator('[data-account="entry-3"] .bar-fill')).toHaveAttribute('data-level', 'low');
  await expect(page.locator('[data-account="entry-3"]')).toContainText('0% left');

  await expect(page.locator('[data-account="entry-4"] .badge')).toHaveText('Sign-in required');
  await expect(page.locator('[data-account="entry-5"] .badge')).toHaveText('Unavailable');
  await expect(page.locator('body')).not.toContainText(/Cooling down|Limit reached/);

  const keys = await page.locator('.account').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-account')));
  // Available/limited accounts appear before unavailable/sign-in, which in turn appear before disabled accounts.
  expect(keys.indexOf('entry-3')).toBeLessThan(keys.indexOf('entry-4'));
  expect(keys.indexOf('entry-3')).toBeLessThan(keys.indexOf('entry-5'));
  expect(keys.indexOf('entry-5')).toBeLessThan(keys.indexOf('entry-1'));
});

test('accounts display remaining percentages and multi-window bars without mode toggles', async ({ page }) => {
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.evaluate(async () => {
    const host = window as any; const view = await host.orca.plugin.request('usage.state'); const now = Date.now();
    view.snapshot.accounts[1].windows = [
      { id: '5h', label: '5 hours', minutes: 300, usedPercent: 30, observedAt: now, resetAt: now + 2 * 3600000 },
      { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 65, observedAt: now, resetAt: now + 3 * 86400000 },
    ];
    host.push(view);
  });
  const row = page.locator('[data-account="entry-1"]');
  await expect(row).toContainText('5-hour · resets in');
  await expect(row.locator('.window-reset').first()).toContainText('resets in');
  await expect(row.locator('.window-figures').first()).toHaveText('70% left');
  await expect(row).toContainText('70% left');
  await expect(row).toContainText('Weekly · resets in 3d');
  await expect(row).toContainText('35% left');
  await expect(row.getByRole('meter')).toHaveCount(2);
});

test('account details format credits, entitlements, restrictions, and omit empty metadata', async ({ page }) => {
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.evaluate(async () => {
    const host = window as any; const view = await host.orca.plugin.request('usage.state'); const now = Date.now();
    const account = view.snapshot.accounts[1];
    account.windows = [{ label: 'Primary Window', minutes: 43200, usedPercent: 24, observedAt: now, resetAt: now + 259200000 }];
    account.rich = {
      windows: [], observedAt: now, credits: { balance: 8068.4245375, unlimited: false },
      resetEntitlements: { available: 3, applicable: null, expiresAt: [now + 432000000, now + 259200000, now - 86400000, null] },
      subscriptionUntil: now + 7776000000,
    };
    view.snapshot.accounts[2].plan = null; view.snapshot.accounts[2].credits = null;
    view.snapshot.accounts[2].windows = [{ label: 'Primary Window', minutes: 43200, usedPercent: null, resetAt: null, observedAt: null }];
    host.push(view);
  });

  await page.locator('[data-account="entry-1"]').click();
  await expect(page.getByText('Monthly', { exact: true })).toBeVisible();
  await expect(page.locator('body')).toContainText('76% left');
  await expect(page.locator('body')).toContainText('8,068.42');
  await expect(page.locator('dt', { hasText: 'Resets remaining' })).toHaveCount(1);
  await expect(page.locator('dt', { hasText: 'Next expires' }).locator('xpath=following-sibling::dd[1]')).toHaveText('in 3 days');

  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  await page.locator('[data-account="entry-2"]').click();
  await expect(page.getByText('N/A', { exact: true })).toBeVisible();
  await expect(page.locator('.detail dt')).toHaveCount(0);
});

test('host switcher popover switches hosts and opens Connections management', async ({ page }) => {
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.getByRole('button', { name: 'Switch host', exact: true }).click();
  await expect(page.getByRole('menu', { name: 'Hosts and connections' })).toBeVisible();
  await page.getByRole('menuitemradio', { name: 'Remote CPA' }).click();
  await expect(page.locator('#host')).toContainText('Remote CPA');
  await expect(page.locator('[data-account="entry-0"]')).toContainText('remote-entry-0');

  await page.getByRole('button', { name: 'Switch host', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Manage Connections…' }).click();
  await expect(page.locator('.connections-page')).toBeVisible();
});

test('Connections subpage separates Test, Save, and Remove in clear action hierarchy', async ({ page }) => {
  await fixture(page);
  await page.getByRole('button', { name: 'Switch host', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Manage Connections…' }).click();
  await page.getByRole('button', { name: '+ New', exact: true }).click();
  await page.getByLabel('Name').fill('My CPA');
  await page.getByLabel('URL').fill('https://cpa.example.test');
  await page.getByLabel('API Key').fill('retained-key');
  await page.evaluate(() => { (window as any).failDirectConfig = true; });
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.locator('.connections-page')).toContainText('Connection test failed');
  await expect(page.getByLabel('Name')).toHaveValue('My CPA');
  await expect(page.getByLabel('API Key')).toHaveValue('retained-key');
  // Test alone does not save the profile.
  await expect.poll(() => page.evaluate(() => (window as any).requests.some((r: any) => r.name === 'usage.configureDirect'))).toBe(false);

  await page.evaluate(() => { (window as any).failDirectConfig = false; });
  await page.getByRole('button', { name: 'Test', exact: true }).click();
  await expect(page.locator('.connections-page')).toContainText('Connected (2 credentials).');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.connections-page')).toHaveCount(0);

  await page.getByRole('button', { name: 'Switch host', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Manage Connections…' }).click();
  const actionButtons = await page.locator('.connection-form button').allTextContents();
  expect(actionButtons).toEqual(['Test', 'Save', 'Remove']);
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('button', { name: 'Tap again to remove', exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).requests.some((r: any) => r.name === 'usage.deleteDirect'))).toBe(true);
});

test('Forecast tab displays all quota periods stacked vertically with multi-color bands and live readout', async ({ page }) => {
  await page.setViewportSize({ width: 297, height: 760 });
  await fixture(page);
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state'); const now = Date.now();
    const first = state.snapshot.accounts[0]; const second = state.snapshot.accounts[1];
    first.provider = 'codex'; first.plan = 'Plus'; first.email = 'plus@example.test'; first.name = 'plus.json'; first.available = false;
    first.windows = [
      { id: 'session', label: '5 hours', minutes: 300, usedPercent: 40, observedAt: now, resetAt: now + 2 * 60 * 60_000 },
      { id: 'weekly', label: 'Weekly', minutes: 10080, usedPercent: 50, observedAt: now, resetAt: now + 5 * 86400_000 },
    ];
    first.cooldowns = [{ scope: 'credential', model: null, reason: 'quota', retryAt: now + 3 * 86400_000, httpStatus: 429 }];
    second.provider = 'codex'; second.plan = 'Pro 200'; second.email = 'pro@example.test'; second.name = 'pro.json'; second.available = true;
    second.windows = [
      { id: 'session', label: '5 hours', minutes: 300, usedPercent: 30, observedAt: now, resetAt: now + 2 * 60 * 60_000 },
      { id: 'weekly', label: 'Weekly', minutes: 10080, usedPercent: 90, observedAt: now, resetAt: now + 6 * 86400_000 },
    ];
    state.snapshot.accounts = [first, second]; host.push(state);
  });

  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.screenshot({ path: 'test-results/accounts-page-297.png', fullPage: true });
  await page.getByRole('tab', { name: 'Forecast', exact: true }).click();
  await expect(page.locator('.forecast-page')).toBeVisible();
  await expect(page.locator('.forecast-card')).toHaveCount(2);
  await expect(page.locator('.forecast-card').nth(0)).toContainText('5-hour');
  await expect(page.locator('.forecast-card').nth(1)).toContainText('Weekly');

  await expect(page.locator('.forecast-legend')).toHaveCount(0);
  await expect(page.locator('.forecast-page')).not.toContainText('plus@example.test');
  await expect(page.locator('.forecast-page')).not.toContainText('pro@example.test');

  const fiveHourCard = page.locator('.forecast-card').nth(0);
  const weeklyCard = page.locator('.forecast-card').nth(1);
  await expect(fiveHourCard.locator('.forecast-time-label').last()).toHaveText('5h');
  await expect(weeklyCard.locator('.forecast-time-label').last()).toHaveText('7d');
  const bandColors = await weeklyCard.locator('.forecast-band').evaluateAll(nodes => nodes.map(node => getComputedStyle(node).fill));
  expect(new Set(bandColors).size).toBe(2);

  const selectedBand = weeklyCard.locator('.forecast-band[data-account="entry-1"]');
  const bandBox = (await selectedBand.boundingBox())!;
  await page.mouse.click(bandBox.x + bandBox.width * 0.5, bandBox.y + bandBox.height * 0.94);
  await expect(weeklyCard.locator('.forecast-hero-value')).toHaveText('10%');
  await expect(weeklyCard.locator('.forecast-hero-unit')).toHaveText('left');
  await expect(weeklyCard.locator('.forecast-hover-line')).toHaveCount(0);
  await expect(weeklyCard.locator('.forecast-guide-y')).toHaveAttribute('visibility', 'visible');
  await expect(weeklyCard.locator('.forecast-guide-x')).toHaveAttribute('visibility', 'visible');
  await expect(weeklyCard.locator('.forecast-guide-y-text, .forecast-guide-y text')).toContainText('%');
  await expect(weeklyCard.locator('.forecast-inspector')).toBeVisible();
  await expect(weeklyCard.locator('.forecast-inspector')).toContainText('pro@example.test');
  await expect(weeklyCard.locator('.forecast-inspector')).toContainText('10% left');
  const activeStroke = await selectedBand.evaluate(node => getComputedStyle(node).stroke);
  expect(activeStroke).toBe('none');
  await page.screenshot({ path: 'test-results/forecast-page-297.png', fullPage: true });
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [297, 360]) {
    test(`${theme} ${width}px renders Accounts, Detail, Forecast, and Connections cleanly without overflow`, async ({ page }) => {
      await page.setViewportSize({ width, height: 760 });
      await fixture(page, theme);
      await applyFrameTheme(page, theme, hostThemes[theme]);
      await page.evaluate(async () => {
        const host = window as any; const state = await host.orca.plugin.request('usage.state'); const now = Date.now();
        const [first, second] = state.snapshot.accounts;
        first.email = 'alpha@example.test'; first.plan = 'Pro 200';
        first.windows = [
          { id: '5h', label: '5 hours', minutes: 300, usedPercent: 25, observedAt: now, resetAt: now + 2 * 3600000 },
          { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 55, observedAt: now, resetAt: now + 4 * 86400000 },
        ];
        second.email = 'beta@example.test'; second.plan = 'Pro 200'; second.available = false;
        second.cooldowns = [{ scope: 'credential', model: null, reason: 'quota', retryAt: now + 3 * 3600000, httpStatus: 429 }];
        second.windows = [
          { id: '5h', label: '5 hours', minutes: 300, usedPercent: 10, observedAt: now, resetAt: now + 2 * 3600000 },
          { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 85, observedAt: now, resetAt: now + 5 * 86400000 },
        ];
        state.snapshot.accounts = [first, second];
        host.push(state);
      });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
      if (width === 360 && theme === 'dark') await page.screenshot({ path: 'test-results/accounts-page-360.png', fullPage: true });
      if (width === 297 && theme === 'light') await page.screenshot({ path: 'test-results/light-accounts-297.png', fullPage: true });

      await page.locator('[data-account="entry-0"]').click();
      await expect(page.locator('.detail')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width === 297 && theme === 'dark') await page.screenshot({ path: 'test-results/credential-detail-page-297.png', fullPage: true });
      if (width === 297 && theme === 'light') await page.screenshot({ path: 'test-results/light-detail-297.png', fullPage: true });

      await page.getByRole('button', { name: 'Accounts', exact: true }).click();
      await page.getByRole('tab', { name: 'Forecast', exact: true }).click();
      await expect(page.locator('.forecast-page')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width === 360 && theme === 'dark') await page.screenshot({ path: 'test-results/forecast-page-360.png', fullPage: true });

      await page.getByRole('button', { name: 'Switch host', exact: true }).click();
      await page.getByRole('menuitem', { name: 'Manage Connections…' }).click();
      await expect(page.locator('.connections-page')).toBeVisible();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (width === 297 && theme === 'dark') await page.screenshot({ path: 'test-results/connection-settings-page-297.png', fullPage: true });
    });
  }
}

test('async toggle focus and error stay attached to account without locking switch', async ({ page }) => {
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.locator('[data-account="entry-1"]').click();
  const toggle = page.getByRole('switch', { name: 'Enabled', exact: true });
  await toggle.focus(); await page.keyboard.press('Space');
  await expect(toggle).not.toBeChecked(); await expect(toggle).toBeDisabled();
  await page.evaluate(() => (window as any).resolveToggle());
  await expect(toggle).not.toBeChecked(); await expect(toggle).toBeEnabled(); await expect(toggle).toBeFocused();

  await page.evaluate(() => { (window as any).toggleOutcome = 'error'; });
  await page.keyboard.press('Space');
  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  await page.locator('[data-account="entry-2"]').click();
  await page.evaluate(() => (window as any).resolveToggle());
  await expect(page.locator('.detail')).not.toContainText('rejected');
  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  await page.locator('[data-account="entry-1"]').click();
  await expect(page.locator('.detail')).toContainText('rejected');
  await expect(page.getByRole('switch', { name: 'Enabled', exact: true })).toBeEnabled();
});

test('provider tabs allow switching to a provider with zero credentials on Accounts and Forecast', async ({ page }) => {
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state');
    state.snapshot.accounts = state.snapshot.accounts.map((a: any) => ({ ...a, provider: 'codex' }));
    host.push(state);
  });

  const claudeTab = page.getByRole('tab', { name: /Claude credentials/i });
  await claudeTab.click();
  await expect(claudeTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.empty')).toContainText('No Claude credentials on this host.');

  await page.getByRole('tab', { name: 'Forecast', exact: true }).click();
  const forecastClaudeTab = page.getByRole('tab', { name: /Claude credentials/i });
  await expect(forecastClaudeTab).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.empty')).toContainText('No credentials for this provider.');
});

test('pace marker moves right-to-left with remaining time, account cards omit stale hints, and subscription groups collapse cleanly', async ({ page }) => {
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state'); const now = Date.now();
    const a1 = { ...state.snapshot.accounts[0], key: 'a1', provider: 'codex', plan: 'Pro 200', windows: [{ label: 'Weekly', minutes: 10080, usedPercent: 25, observedAt: now - 300_000, resetAt: now + 80 * 60_000 }] };
    // Simulate a 100-minute-like or known window: here Weekly resetAt = now + 0.8 * 10080m -> 80% time left -> marker around 80%.
    a1.windows[0].resetAt = now + Math.round(0.8 * 10080 * 60_000);
    state.snapshot.accounts = [a1];
    host.push(state);
  });

  const markerLeft = await page.locator('.pace-marker').first().evaluate(node => parseFloat((node as HTMLElement).style.left));
  expect(markerLeft).toBeGreaterThan(78);
  expect(markerLeft).toBeLessThan(82);
  await expect(page.locator('.stale-hint')).toHaveCount(0);

  const toggle = page.locator('.section-toggle').first();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.account')).toHaveCount(1);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(page.locator('.account')).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('.account')).toHaveCount(1);

  // Top subscription filter pills allow instant jump without scrolling through large groups.
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state'); const now = Date.now();
    state.snapshot.accounts.push({ ...state.snapshot.accounts[0], key: 'team-1', provider: 'codex', plan: 'Team', email: 'team@example.test', windows: [{ label: 'Weekly', minutes: 10080, usedPercent: 10, observedAt: now, resetAt: now + 86400_000 }] });
    host.push(state);
  });
  await expect(page.locator('#subnav .plan-pill')).toHaveCount(3);
  await page.locator('#subnav .plan-pill', { hasText: 'Team' }).click();
  await expect(page.locator('.account')).toHaveCount(1);
  await expect(page.locator('.account')).toContainText('team@example.test');
  await page.locator('#subnav .plan-pill', { hasText: 'All' }).click();
  await expect(page.locator('.account')).toHaveCount(2);
});

test('targetProvider and usage.provider messages open the clicked status bar provider tab', async ({ page }) => {
  await fixture(page);
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state');
    host.push({ ...state, targetProvider: 'claude' });
  });
  await expect(page.getByRole('tab', { name: /Claude credentials/i })).toHaveAttribute('aria-selected', 'true');

  await page.evaluate(() => {
    const host = window as any;
    host.emit('usage.provider', { provider: 'codex' });
  });
  await expect(page.getByRole('tab', { name: /Codex credentials/i })).toHaveAttribute('aria-selected', 'true');

  await page.evaluate(() => {
    const host = window as any;
    host.emit('usage.provider', { provider: 'antigravity' });
  });
  await expect(page.getByRole('tab', { name: /Antigravity credentials/i })).toHaveAttribute('aria-selected', 'true');
});

test('Antigravity renders on single-row 297px tabs and separates model groups in Forecast', async ({ page }) => {
  await page.setViewportSize({ width: 297, height: 700 });
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state'); const now = Date.now();
    state.snapshot.accounts.push({
      key: 'agy-1', identity: { name: 'antigravity:agy-1', authIndex: 'agy-1' },
      provider: 'antigravity', email: 'agy@example.test', name: 'agy-1', status: 'active',
      disabled: false, available: true, requiresSignIn: false, quotaBlocked: false, unavailable: false,
      priority: 0, plan: 'Personal', credits: null, cooldowns: [], recent: [], modelWindows: [],
      windows: [
        { id: 'gemini-300', group: 'Gemini Models', label: '5 hours', minutes: 300, usedPercent: 20, resetAt: now + 7200_000, observedAt: now },
        { id: 'claude-300', group: 'Claude & GPT', label: '5 hours', minutes: 300, usedPercent: 60, resetAt: now + 3600_000, observedAt: now },
      ],
    });
    host.push({ ...state, targetProvider: 'antigravity' });
  });

  // All 3 provider tabs must align on a single row with equal column widths at 297px and show icon + count cleanly without clipping.
  const tabRects = await page.locator('.provider-tab').evaluateAll(nodes => nodes.map(n => {
    const r = n.getBoundingClientRect();
    return { top: r.top, width: r.width, scrollW: n.scrollWidth, clientW: n.clientWidth, text: (n as HTMLElement).innerText.replace(/\s+/g, ' ').trim(), title: n.getAttribute('title') };
  }));
  expect(tabRects.length).toBe(3);
  expect(Math.max(...tabRects.map(r => r.top)) - Math.min(...tabRects.map(r => r.top))).toBeLessThan(4);
  expect(Math.max(...tabRects.map(r => r.width)) - Math.min(...tabRects.map(r => r.width))).toBeLessThan(1.5);
  expect(tabRects.map(r => r.title)).toContain('Antigravity · 1');
  expect(tabRects.map(r => r.text)).toEqual(['12', '8', '1']);
  for (const r of tabRects) expect(r.scrollW).toBeLessThanOrEqual(r.clientW + 1);
  const agyLoaded = await page.locator('.provider-tab img.provider-mark').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
  expect(agyLoaded).toBe(true);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  const mainScrollbarWidth = await page.locator('main').evaluate(el => getComputedStyle(el).scrollbarWidth);
  expect(mainScrollbarWidth).toBe('none');

  // Widening past the container threshold restores full provider names while preserving equal tab widths.
  await page.setViewportSize({ width: 440, height: 700 });
  const wideRects = await page.locator('.provider-tab').evaluateAll(nodes => nodes.map(n => ({ width: n.getBoundingClientRect().width, text: (n as HTMLElement).innerText.replace(/\s+/g, ' ').trim() })));
  expect(Math.max(...wideRects.map(r => r.width)) - Math.min(...wideRects.map(r => r.width))).toBeLessThan(1.5);
  expect(wideRects.map(r => r.text)).toContain('Antigravity · 1');
  await page.setViewportSize({ width: 297, height: 700 });

  await expect(page.locator('.account')).toContainText('Gemini Models · 5-hour');
  await expect(page.locator('.account')).toContainText('Claude & GPT · 5-hour');

  await page.getByRole('tab', { name: 'Forecast', exact: true }).click();
  await expect(page.locator('.forecast-group-head h3')).toHaveText(['Gemini Models', 'Claude & GPT']);
  await expect(page.locator('.forecast-card-title')).toHaveCount(2);
  await expect(page.locator('.forecast-card-title').nth(0)).toHaveText('5-hour');
  await expect(page.locator('.forecast-card-title').nth(1)).toHaveText('5-hour');

  // Cached observations from an unexpired cycle stay charted with a cached-age note.
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state');
    const cachedAt = Date.now() - 600_000;
    const agy = state.snapshot.accounts.find((a: any) => a.provider === 'antigravity');
    if (agy) {
      agy.windows = agy.windows.map((w: any) => ({ ...w, observedAt: cachedAt }));
    }
    host.push({ ...state, targetProvider: 'antigravity' });
  });
  await expect(page.locator('.forecast-group-head h3')).toHaveText(['Gemini Models', 'Claude & GPT']);
  await expect(page.locator('.forecast-card .forecast-chart')).toHaveCount(2);
  await expect(page.locator('.forecast-card').first()).not.toContainText('cached');

  // Missing quota windows render compact status on the right of the header with inline refresh targeting affected credentials.
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state');
    const agy = state.snapshot.accounts.find((a: any) => a.provider === 'antigravity');
    if (agy) {
      agy.windows = agy.windows.map((w: any) => ({ ...w, usedPercent: null, observedAt: null, resetAt: null }));
    }
    host.push({ ...state, targetProvider: 'antigravity' });
  });
  await expect(page.locator('.forecast-card-head-empty .forecast-card-title').first()).toHaveText('5-hour');
  await expect(page.locator('.forecast-card-head-empty .forecast-empty-status').first()).toHaveText('1 missing or stale quota');

  // Period card refresh button sits inline beside the title and requests usage.refreshPool for affected credential keys.
  const fiveHourRefresh = page.locator('.forecast-card').first().locator('.forecast-title-row .forecast-refresh-btn');
  await expect(fiveHourRefresh).toBeVisible();
  await fiveHourRefresh.click();
  await expect.poll(() => page.evaluate(() => {
    const req = (window as any).requests.find((r: any) => r.name === 'usage.refreshPool');
    return req?.input?.keys ?? null;
  })).toEqual(['agy-1']);
});

test('plan pills scroll cleanly on single row via wheel and floating overlay scrollbar uses zero layout width', async ({ page }) => {
  await page.setViewportSize({ width: 297, height: 380 });
  await fixture(page);
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state');
    state.snapshot.accounts = ['Free', 'Plus', 'Pro 200', 'Team', 'Enterprise'].map((plan, i) => ({
      ...state.snapshot.accounts[0],
      key: `p-${i}`,
      identity: { name: `codex:p-${i}`, authIndex: `p-${i}` },
      provider: 'codex',
      plan,
      email: `u${i}@example.test`,
    }));
    host.push({ ...state, targetProvider: 'codex' });
  });
  const pillTops = await page.locator('#subnav .plan-pill').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().top));
  expect(Math.max(...pillTops) - Math.min(...pillTops)).toBeLessThan(4);
  const pills = page.locator('#subnav .plan-pills');
  const stripMetrics = await pills.evaluate(el => ({ scrollW: el.scrollWidth, clientW: el.clientWidth, scrollLeft: el.scrollLeft, fade: (el as HTMLElement).dataset.fade }));
  expect(stripMetrics.scrollW).toBeGreaterThan(stripMetrics.clientW);
  expect(stripMetrics.fade).toBe('right');

  await pills.dispatchEvent('wheel', { deltaY: 120, deltaX: 0, bubbles: true, cancelable: true });
  await expect.poll(() => pills.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);

  await expect(page.locator('#scroll-shell')).toHaveClass(/is-scrollable/);
  const thumbHeight = await page.locator('#overlay-thumb').evaluate(el => el.getBoundingClientRect().height);
  expect(thumbHeight).toBeGreaterThanOrEqual(24);
});

test('Connections opens clickable Local settings and toggles includeLocal cleanly', async ({ page }) => {
  await fixture(page);
  await page.getByRole('button', { name: 'Switch host', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Manage Connections…' }).click();

  const localBtn = page.locator('.profile-item', { hasText: 'Local' });
  await expect(localBtn).toBeVisible();
  await localBtn.click();
  await expect(page.locator('.connections-page')).toContainText('Local (Orca Accounts)');

  const switchEl = page.locator('#include-local-switch');
  await expect(switchEl).not.toBeChecked();
  await switchEl.click();
  await expect(switchEl).toBeChecked();
  await expect.poll(() => page.evaluate(() => (window as any).requests.find((r: any) => r.name === 'usage.includeLocal')?.input?.includeLocal)).toBe(true);
  await expect(localBtn).toContainText('Included');
});

test('Detail card balances healthy status pill on left and supports readOnly Local overlay', async ({ page }) => {
  await page.setViewportSize({ width: 297, height: 700 });
  await fixture(page);
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state');
    state.selectedHost = 'remote';
    state.preferences.includeLocal = true;
    state.snapshot.profileId = 'remote';
    state.snapshot.localWarning = 'Local unavailable: cli missing';
    state.snapshot.accounts = [
      { ...state.snapshot.accounts[0], email: 'healthy@example.test', available: true, status: 'active' },
      { ...state.snapshot.accounts[1], key: 'local:entry-1', email: 'local-ro@example.test', readOnly: true, sourceLabel: 'Local', available: false, quotaBlocked: true, status: 'quota' },
    ];
    host.push(state);
  });

  await expect(page.locator('#notice')).toContainText('Local unavailable: cli missing');
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.locator('[data-account="entry-0"]').click();
  await expect(page.locator('.detail .account-meta-status .badge-ok')).toHaveText('Ready');
  await expect(page.locator('.detail #enabled')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Refresh quota', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Accounts', exact: true }).click();
  const roRow = page.locator('[data-account="local:entry-1"]');
  await expect(roRow.locator('.source-pill')).toHaveText('Local');
  await roRow.click();
  await expect(page.locator('.detail .source-pill')).toHaveText('Local');
  await expect(page.locator('.detail .account-meta')).toContainText('Managed by Orca');
  await expect(page.locator('.detail #enabled')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Refresh quota', exact: true })).toHaveCount(0);
});

test('Direct Codex detail shows two-step Use reset credit flow, omits on Local/readOnly, and updates quota on redeem', async ({ page }) => {
  await page.setViewportSize({ width: 297, height: 700 });
  await fixture(page);
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state');
    const now = Date.now();
    state.snapshot.accounts = [{
      ...state.snapshot.accounts[0],
      rich: {
        windows: [{ label: '5 hours', usedPercent: 100, resetAt: now + 18_000_000, observedAt: now, minutes: 300 }],
        observedAt: now,
        resetEntitlements: { available: 1, applicable: 1, expiresAt: [now + 86_400_000], nextCreditId: 'reset-1' },
      },
    }];
    host.push(state);
  });

  // Hidden on Local host even when resetEntitlements are present.
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.locator('[data-account="entry-0"]').click();
  await expect(page.locator('.detail')).toContainText('Resets remaining');
  await expect(page.getByRole('button', { name: 'Use reset credit', exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Accounts', exact: true }).click();

  // Visible on Direct host with two-step confirm and post-redeem feedback.
  await page.evaluate(async () => {
    const host = window as any; const state = await host.orca.plugin.request('usage.state');
    const now = Date.now();
    state.selectedHost = 'remote';
    state.snapshot.profileId = 'remote';
    state.snapshot.accounts = [{
      ...state.snapshot.accounts[0],
      rich: {
        windows: [{ label: '5 hours', usedPercent: 100, resetAt: now + 18_000_000, observedAt: now, minutes: 300 }],
        observedAt: now,
        resetEntitlements: { available: 1, applicable: 1, expiresAt: [now + 86_400_000], nextCreditId: 'reset-1' },
      },
    }];
    host.push(state);
  });

  await page.locator('[data-account="entry-0"]').click();
  const redeemBtn = page.getByRole('button', { name: 'Use reset credit', exact: true });
  await expect(redeemBtn).toBeVisible();
  await redeemBtn.click();
  const confirmBtn = page.getByRole('button', { name: 'Tap again to redeem', exact: true });
  await expect(confirmBtn).toBeVisible();
  await confirmBtn.click();

  await expect(page.locator('.redeem-box')).toContainText('Reset credit redeemed. Quota refreshed.');
  await expect(page.getByRole('button', { name: 'Use reset credit', exact: true })).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as any).requests.find((r: any) => r.name === 'usage.redeemResetCredit')?.input?.creditId)).toBe('reset-1');
});
