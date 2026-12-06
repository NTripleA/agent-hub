import { expect, test, type Page } from '@playwright/test';

import { hub } from './hub';

/**
 * Hardening task 6: the experimental Claude usage read failing three ways, on the phone. Usage says "unavailable" and why; the
 * Board's plan-limit pause, Dot and the Inbox carry on as normal, and nothing overflows the screen.
 */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

/** Errors and banners shown to the user (Next's empty route announcer is also role=alert; it isn't one). */
const alerts = (page: Page) => page.locator('[role="alert"]:not(#__next-route-announcer__)');

const failures = [
  { mode: 'error', reason: 'the Claude CLI exited with code 1' },
  { mode: 'timeout', reason: 'the Claude CLI didn\'t answer within 400 ms' },
  { mode: 'shape', reason: 'Claude answered in a shape Agent Hub doesn\'t recognise.' },
] as const;

for (const { mode, reason } of failures) {
  test(`Claude usage read fails (${mode}): Usage shows unavailable; Board pause, Dot and Inbox still work`, async ({ page, request }) => {
    const h = hub(request);
    await h.usage(mode);
    const { repo } = await h.boardState();
    const headers = { 'x-hub': '1' };
    const board = await (await request.post('/api/boards', { headers, data: { name: 'Site', folder: repo, cardPrefix: 'ST' } })).json() as { id: string };
    await request.post(`/api/boards/${board.id}/cards`, { headers, data: { title: 'Checkout button', column: 'ready' } });

    // Usage: the Claude card says unavailable and why; the rest of the page is intact.
    await page.goto('/usage/');
    const claude = page.getByRole('region', { name: 'Claude plan' });
    await expect(claude.locator('.pill')).toHaveText('unavailable');
    await expect(claude).toContainText(reason);
    await expect(claude.getByRole('meter')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'ChatGPT plan (Codex)' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'API keys' })).toContainText('not connected');
    await expect(page.getByRole('heading', { name: 'Where it went this week' })).toBeVisible();
    await expect(alerts(page)).toHaveCount(0);
    expect(await page.locator('main').innerText()).not.toMatch(/NaN|undefined|Infinity/);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), 'no sideways scrolling').toBe(true);

    // The Board's plan-limit pause doesn't depend on the usage read: a worker that hits its limit still parks the card.
    await expect.poll(async () => (await h.boardState()).dispatches.map((d) => d.key)).toContain('ST-001');
    await h.fail('ST-001', 'You have hit your usage limit. Try again at 5pm.');
    await page.goto('/board/');
    await page.getByRole('tab', { name: /Needs you/ }).tap();
    await expect(page.locator('[data-card="ST-001"]')).toContainText(/plan limit/i);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

    // Dot and the Inbox load as usual.
    await page.goto('/dot/');
    await expect(page.getByRole('button', { name: 'Dot’s work' })).toBeVisible();
    await expect(alerts(page)).toHaveCount(0);
    await page.goto('/inbox/');
    await expect(page.getByTestId('mac-chip')).toBeVisible();
    await expect(alerts(page)).toHaveCount(0);
  });
}
