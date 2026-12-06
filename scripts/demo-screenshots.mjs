import { chromium } from '@playwright/test';
import { spawn } from 'node:child_process';
import { mkdir, readFile } from 'node:fs/promises';
import { fixture } from '../tests/ui/fixture.ts';

const hostThemes = JSON.parse(await readFile(new URL('../tests/fixtures/orca-frame-themes.json', import.meta.url), 'utf8'));

const server = spawn(process.execPath, ['scripts/serve-ui.mjs'], { stdio: 'ignore' });
const browser = await chromium.launch({ headless: true });
try {
  for (let attempt = 0; attempt < 50; attempt++) {
    try { if ((await fetch('http://127.0.0.1:4179')).ok) break; } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await mkdir('assets', { recursive: true });

  const page = await browser.newPage({
    viewport: { width: 348, height: 760 },
    deviceScaleFactor: 2,
    baseURL: 'http://127.0.0.1:4179',
  });
  await fixture(page, 'dark');
  await page.evaluate(darkTokens => {
    document.documentElement.className = 'dark';
    for (const [key, value] of Object.entries(darkTokens)) {
      document.documentElement.style.setProperty(`--orca-${key}`, String(value));
    }
  }, hostThemes.dark);

  await page.evaluate(async () => {
    const host = window;
    const view = await host.orca.plugin.request('usage.state');
    const now = Date.now();
    view.profiles = [
      { id: 'local', label: 'Local', revision: 'rev-local', transport: 'local' },
      { id: 'remote', label: 'Main CPA', revision: 'rev-remote', transport: 'direct', baseUrl: 'https://cpa.example.test' },
    ];
    view.selectedHost = 'remote';
    view.snapshot.profileId = 'remote';
    view.snapshot.revision = 'rev-remote';
    view.snapshot.observedAt = now;
    view.snapshot.accounts = [
      {
        key: 'demo-codex-0',
        identity: { authIndex: 'codex-0', name: 'alex-pro.json' },
        name: 'alex-pro.json',
        email: 'alex@example.test',
        provider: 'codex',
        plan: 'Pro 200',
        disabled: false,
        available: true,
        status: 'active',
        requiresSignIn: false,
        quotaBlocked: false,
        unavailable: false,
        priority: 10,
        credits: { balance: 1250.5, unlimited: false },
        windows: [
          { id: '5h', label: '5 hours', minutes: 300, usedPercent: 18, observedAt: now, resetAt: now + 2.4 * 3600_000 },
          { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 32, observedAt: now, resetAt: now + 1.8 * 86400_000 },
        ],
        rich: {
          windows: [
            { id: '5h', label: '5 hours', minutes: 300, usedPercent: 18, observedAt: now, resetAt: now + 2.4 * 3600_000 },
            { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 32, observedAt: now, resetAt: now + 1.8 * 86400_000 },
          ],
          observedAt: now,
          plan: 'Pro 200',
          credits: { balance: 1250.5, unlimited: false },
          resetEntitlements: {
            available: 2,
            applicable: 2,
            expiresAt: [now + 9 * 86400_000, now + 18 * 86400_000],
            nextCreditId: 'reset-demo-1',
          },
          subscriptionUntil: now + 24 * 86400_000,
        },
        modelWindows: [],
        cooldowns: [],
        recent: [],
      },
      {
        key: 'demo-codex-1',
        identity: { authIndex: 'codex-1', name: 'morgan-plus.json' },
        name: 'morgan-plus.json',
        email: 'morgan@example.test',
        provider: 'codex',
        plan: 'Plus',
        disabled: false,
        available: true,
        status: 'active',
        requiresSignIn: false,
        quotaBlocked: false,
        unavailable: false,
        priority: 8,
        credits: null,
        windows: [
          { id: '5h', label: '5 hours', minutes: 300, usedPercent: 64, observedAt: now, resetAt: now + 1.1 * 3600_000 },
          { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 48, observedAt: now, resetAt: now + 3.4 * 86400_000 },
        ],
        modelWindows: [],
        cooldowns: [],
        recent: [],
      },
      {
        key: 'demo-codex-2',
        identity: { authIndex: 'codex-2', name: 'sam-plus.json' },
        name: 'sam-plus.json',
        email: 'sam@example.test',
        provider: 'codex',
        plan: 'Plus',
        disabled: false,
        available: false,
        status: 'quota',
        requiresSignIn: false,
        quotaBlocked: true,
        unavailable: false,
        priority: 6,
        credits: null,
        windows: [
          { id: '5h', label: '5 hours', minutes: 300, usedPercent: 100, observedAt: now, resetAt: now + 3.8 * 3600_000 },
          { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 100, observedAt: now, resetAt: now + 5.1 * 86400_000 },
        ],
        modelWindows: [],
        cooldowns: [{ scope: 'credential', model: null, reason: 'quota', retryAt: now + 3.8 * 3600_000, httpStatus: 429 }],
        recent: [],
      },
      {
        key: 'demo-claude-0',
        identity: { authIndex: 'claude-0', name: 'taylor-max.json' },
        name: 'taylor-max.json',
        email: 'taylor@example.test',
        provider: 'claude',
        plan: 'Max',
        disabled: false,
        available: true,
        status: 'active',
        requiresSignIn: false,
        quotaBlocked: false,
        unavailable: false,
        priority: 9,
        credits: null,
        windows: [
          { id: '5h', label: '5 hours', minutes: 300, usedPercent: 25, observedAt: now, resetAt: now + 2.2 * 3600_000 },
          { id: '7d', label: 'Weekly', minutes: 10080, usedPercent: 40, observedAt: now, resetAt: now + 4.2 * 86400_000 },
        ],
        modelWindows: [],
        cooldowns: [],
        recent: [],
      },
      {
        key: 'demo-agy-0',
        identity: { authIndex: 'agy-0', name: 'casey-agy.json' },
        name: 'casey-agy.json',
        email: 'casey@example.test',
        provider: 'antigravity',
        plan: 'Personal',
        disabled: false,
        available: true,
        status: 'active',
        requiresSignIn: false,
        quotaBlocked: false,
        unavailable: false,
        priority: 7,
        credits: null,
        windows: [
          { id: 'gemini-300', group: 'Gemini Models', label: '5 hours', minutes: 300, usedPercent: 20, observedAt: now, resetAt: now + 2.1 * 3600_000 },
          { id: 'claude-300', group: 'Claude & GPT', label: '5 hours', minutes: 300, usedPercent: 55, observedAt: now, resetAt: now + 2.9 * 3600_000 },
        ],
        modelWindows: [],
        cooldowns: [],
        recent: [],
      },
    ];
    host.push(view);
  });

  // 1. Default Forecast view (left tab active)
  await page.waitForSelector('.forecast-card .forecast-chart');
  await page.screenshot({ path: 'assets/forecast.png' });

  // 2. Accounts overview
  await page.getByRole('tab', { name: 'Accounts', exact: true }).click();
  await page.waitForSelector('[data-account="demo-codex-0"]');
  await page.screenshot({ path: 'assets/accounts.png' });

  // 3. Credential detail with Codex Reset Credit entry
  await page.locator('[data-account="demo-codex-0"]').click();
  await page.waitForSelector('.redeem-btn');
  await page.screenshot({ path: 'assets/detail.png' });

  // 4. Composite gallery strip (3 views)
  const gallery = await browser.newPage({ viewport: { width: 1280, height: 920 }, deviceScaleFactor: 1 });
  const panels = await Promise.all([
    { file: 'forecast', title: 'Forecast (Default)' },
    { file: 'accounts', title: 'Accounts & Pacing' },
    { file: 'detail', title: 'Credential Detail & Reset' },
  ].map(async ({ file, title }) => ({
    title,
    image: (await readFile(`assets/${file}.png`)).toString('base64'),
  })));

  await gallery.setContent(`
    <style>
      body { margin: 0; background: #0f1318; color: #eef2f7; font: 20px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: grid; align-content: center; min-height: 100vh; }
      h1 { text-align: center; font-size: 26px; font-weight: 600; letter-spacing: -0.4px; margin: 0 0 22px; }
      main { display: flex; justify-content: center; gap: 28px; }
      figure { margin: 0; }
      figcaption { text-align: center; font-size: 14px; font-weight: 500; color: #9aa7b8; margin-bottom: 10px; }
      img { width: 348px; border: 1px solid #2b323d; border-radius: 14px; display: block; box-shadow: 0 18px 42px rgba(0, 0, 0, 0.45); }
    </style>
    <h1>Quota Forecast for Orca · Synthetic Demo</h1>
    <main>
      ${panels.map(({ title, image }) => `<figure><figcaption>${title}</figcaption><img src="data:image/png;base64,${image}" alt="${title}"></figure>`).join('')}
    </main>
  `);
  await gallery.screenshot({ path: 'assets/gallery.png' });

  // 5. Cover PNG & Icon PNG
  const art = await browser.newPage({ viewport: { width: 1200, height: 500 }, deviceScaleFactor: 2 });
  const svg = await readFile('assets/hero.svg', 'utf8');
  await art.setContent(`<style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block;width:1200px;height:500px}</style>${svg}`);
  await art.screenshot({ path: 'assets/cover.png', omitBackground: true });

  await art.setViewportSize({ width: 256, height: 256 });
  await art.setContent(`
    <style>body{margin:0;background:transparent}</style>
    <svg xmlns="http://www.w3.org/2000/svg" width="256" height="256" viewBox="0 0 256 256">
      <defs>
        <linearGradient id="ibg" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#17202c"/><stop offset="100%" stop-color="#0e131a"/></linearGradient>
        <linearGradient id="icurve" x1="0" y1="1" x2="1" y2="0"><stop offset="0%" stop-color="#0a84ff"/><stop offset="55%" stop-color="#30d158"/><stop offset="100%" stop-color="#64d2ff"/></linearGradient>
      </defs>
      <rect width="256" height="256" rx="52" fill="url(#ibg)"/>
      <path d="M44 196h168" stroke="#2c3846" stroke-width="6" stroke-linecap="round"/>
      <path d="M52 174 L92 174 L92 134 L144 134 L144 84 L204 84 L204 196 L52 196 Z" fill="#0a84ff" fill-opacity="0.22"/>
      <path d="M52 174 L92 174 L92 134 L144 134 L144 84 L204 84" fill="none" stroke="url(#icurve)" stroke-width="14" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="92" cy="134" r="9" fill="#64d2ff"/>
      <circle cx="144" cy="84" r="9" fill="#eef6ff"/>
    </svg>
  `);
  await art.screenshot({ path: 'assets/icon.png' });

  console.log('Generated assets/forecast.png, accounts.png, detail.png, gallery.png, cover.png, icon.png');
} finally {
  await browser.close();
  server.kill();
}
