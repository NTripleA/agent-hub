import { expect, test } from '@playwright/test';

import { hub } from './hub';

/** Dot, Usage and the M5 settings (BUILD-PLAN.md M5), desktop. */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

test('Dot: the first message starts it in its own folder; its work panel shows what needs you and reminders', async ({ page, request }) => {
  const h = hub(request);
  await h.question('Which hosting provider?');
  await page.goto('/dot/');
  const work = page.getByRole('complementary', { name: 'Dot\'s work' });
  await expect(work.getByRole('heading', { name: 'Needs you · 1' })).toBeVisible();
  await expect(work.getByRole('link', { name: /Which hosting provider\?/ })).toHaveAttribute('href', /\/inbox\/\?item=/);
  await expect(work.getByText('No workers running.')).toBeVisible();

  const chat = page.getByRole('region', { name: 'Dot chat' });
  await chat.getByLabel('Message Claude Code').fill('What needs me today?');
  await chat.getByLabel('Message Claude Code').press('Enter');
  await expect(chat.locator('.bubble')).toHaveText('What needs me today?');
  await expect(page.getByTestId('dot-status')).toContainText('No boards yet · next check 7:00 AM');
  const first = (await h.state()).messages.at(-1)!;
  expect(first.content).toContain('You are Dot, the user\'s assistant in Agent Hub.');
  expect(first.content).toContain('[Agent Hub board context]');
  expect(first.content).toContain('Open in the user\'s inbox: Which hosting provider?');

  // Reminders from the panel.
  await work.getByRole('button', { name: '+ Add a reminder' }).click();
  await work.getByLabel('Remind me to').fill('Check the budget notes');
  await work.getByLabel('Repeat').selectOption('weekdays');
  await work.getByRole('button', { name: 'Add reminder' }).click();
  await expect(work.locator('.dw-reminder')).toContainText('Check the budget notes');
  await expect(work.locator('.dw-reminder')).toContainText('weekdays');
  await work.getByRole('button', { name: 'Cancel Check the budget notes' }).click();
  await expect(work.locator('.dw-reminder')).toHaveCount(0);
});

test('Usage: both plans, API keys not connected, and where it went', async ({ page }) => {
  await page.goto('/usage/');
  const claude = page.getByRole('region', { name: 'Claude plan' });
  await expect(claude).toContainText('pro');
  await expect(claude.getByRole('meter', { name: 'Current session' })).toHaveAttribute('aria-valuenow', '62');
  await expect(claude).toContainText(/Resets in 2h 1\dm/);
  await expect(claude).toContainText('above 80%');
  const codex = page.getByRole('region', { name: 'ChatGPT plan (Codex)' });
  await expect(codex).toContainText('unavailable');
  await expect(codex).toContainText('No Codex sessions on this Mac yet.');
  await expect(page.getByRole('region', { name: 'API keys' })).toContainText('not connected');
  await expect(page.getByText('No sessions run through Agent Hub in this period yet.')).toBeVisible();
  await page.getByRole('button', { name: 'This month' }).click();
  await expect(page.getByRole('heading', { name: 'Where it went this month' })).toBeVisible();
});

test('Settings: Telegram on/off and detail, Dot\'s quiet hours and morning check, accounts', async ({ page }) => {
  await page.goto('/settings/');
  await expect(page.getByLabel('What a ping says')).toHaveValue('titles');
  await page.getByLabel('What a ping says').selectOption('minimal');
  await expect(page.getByLabel('What a ping says')).toHaveValue('minimal');
  await page.getByLabel('Send Telegram pings').uncheck();
  await expect(page.getByLabel('Send Telegram pings')).not.toBeChecked();

  const dot = page.getByRole('region', { name: 'Dot' });
  await expect(dot.getByLabel('Quiet from')).toHaveValue('22:00');
  await dot.getByLabel('Quiet from').fill('23:30');
  await dot.getByLabel('Morning summary time').fill('06:45');
  await dot.getByRole('button', { name: 'Save Dot settings' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Saved Dot’s settings.' })).toBeVisible();
  await page.reload();
  await expect(dot.getByLabel('Quiet from')).toHaveValue('23:30');
  await expect(dot.getByLabel('Morning summary time')).toHaveValue('06:45');
  await expect(page.getByLabel('Send Telegram pings')).not.toBeChecked();

  const accounts = page.getByRole('region', { name: 'Accounts' });
  await expect(accounts).toContainText('Codex');
  await expect(accounts).toContainText('0.173.0 · ChatGPT plan');
  await expect(accounts.getByRole('link', { name: 'Usage and plan limits' })).toHaveAttribute('href', '/usage/');
});
