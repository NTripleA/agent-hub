import { expect, test } from '@playwright/test';

import { hub } from './hub';

/** Chats at 390×844 with touch: the list, then one chat full screen (BUILD-PLAN.md M3). */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

test('phone: list, open a chat, send, watch the reply, go back', async ({ page, request }) => {
  const h = hub(request);
  await page.goto('/chats/');
  await expect(page.locator('.rail')).toBeHidden();
  await expect(page.getByRole('heading', { level: 1, name: 'Chats' })).toBeVisible();
  await page.getByRole('link', { name: /Write release notes/ }).tap();

  await expect(page.getByRole('heading', { level: 1, name: 'Write release notes' })).toBeVisible();
  await expect(page.getByRole('region', { name: 'Chat folders' })).toBeHidden();
  const box = page.getByLabel('Message Codex');
  await box.fill('Shorter, please');
  await page.getByRole('button', { name: 'Send' }).tap();
  await expect(page.locator('.bubble').last()).toHaveText('Shorter, please');
  await h.reply('chat-codex', 'Done: three bullets.');
  await expect(page.locator('.md').last()).toHaveText('Done: three bullets.');
  const sent = (await h.state()).messages.at(-1)!;
  expect(sent.options).toMatchObject({ permissionMode: 'acceptEdits', enforcePermissionMode: true });

  // The composer fits the screen.
  const composer = await page.locator('.composer').boundingBox();
  expect(composer!.x).toBeGreaterThanOrEqual(0);
  expect(composer!.x + composer!.width).toBeLessThanOrEqual(390);

  await page.getByRole('button', { name: 'Back to chats' }).tap();
  await expect(page.getByRole('heading', { level: 1, name: 'Chats' })).toBeVisible();
});

test('phone: the tab bar moves between Chats, Inbox and Settings, and steps aside in an open chat', async ({ page, request }) => {
  await hub(request).question('Which colour?');
  await page.goto('/chats/');
  const tabs = page.locator('nav.tabbar');
  await expect(tabs).toBeVisible();
  await expect(tabs.getByRole('link', { name: /Inbox/ })).toContainText('1');
  await tabs.getByRole('link', { name: /Inbox/ }).tap();
  await expect(page).toHaveURL(/\/inbox\//);
  await expect(page.getByRole('heading', { level: 1, name: 'Needs you' })).toBeVisible();
  await tabs.getByRole('link', { name: 'Settings' }).tap();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
  await tabs.getByRole('link', { name: 'Chats' }).tap();
  await page.getByRole('link', { name: /Write release notes/ }).tap();
  await expect(tabs).toBeHidden();
  await page.getByRole('button', { name: 'Back to chats' }).tap();
  await expect(tabs).toBeVisible();
});

test('phone: the board as column tabs; a card opens full screen and moves with buttons', async ({ page, request }) => {
  const h = hub(request);
  const { repo } = await h.boardState();
  await page.goto('/board/');
  await page.getByLabel('Name').fill('Site');
  await page.getByLabel('Project folder').fill(repo);
  await page.getByRole('button', { name: 'Create board' }).tap();
  await expect(page.getByRole('heading', { level: 1, name: 'Site' })).toBeVisible();
  await expect(page.locator('nav.tabbar').getByRole('link', { name: 'Board' })).toHaveAttribute('aria-current', 'page');

  await page.getByRole('button', { name: 'New card' }).tap();
  await page.getByRole('dialog', { name: 'New card' }).getByLabel('Title').fill('Fix footer');
  await page.getByRole('dialog', { name: 'New card' }).getByRole('button', { name: 'Add to Draft' }).tap();
  await page.getByRole('tab', { name: /Draft/ }).tap();
  await page.getByRole('button', { name: /Fix footer/ }).tap();
  const drawer = page.getByRole('dialog', { name: /Fix footer/ });
  await expect(drawer).toBeVisible();
  const box = await drawer.boundingBox();
  expect(box!.width).toBeLessThanOrEqual(390);
  await drawer.getByRole('button', { name: 'Ready', exact: true }).tap();
  await drawer.getByRole('button', { name: 'Close' }).tap();
  await page.getByRole('tab', { name: /Picked up/ }).tap();
  await expect(page.getByRole('button', { name: /Fix footer/ })).toContainText('Codex');

  await page.getByRole('button', { name: 'Orchestrator' }).tap();
  await expect(page.locator('nav.tabbar')).toBeHidden();
  await page.getByRole('button', { name: 'Board', exact: true }).tap();
  await expect(page.locator('nav.tabbar')).toBeVisible();
});

test('phone: Dot is the first tab; its work panel opens full screen', async ({ page }) => {
  await page.goto('/dot/');
  await expect(page.locator('nav.tabbar').getByRole('link', { name: 'Dot' })).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('complementary', { name: 'Dot\'s work' })).toBeHidden();
  await page.getByRole('button', { name: 'Dot’s work' }).tap();
  await expect(page.getByRole('complementary', { name: 'Dot\'s work' })).toBeVisible();
  await expect(page.locator('nav.tabbar')).toBeHidden();
  await page.getByRole('button', { name: 'Back to Dot' }).tap();
  await expect(page.locator('nav.tabbar')).toBeVisible();
});

test('phone: the Mac status is on the Inbox, and losing the Mac says since when', async ({ page, context }) => {
  test.setTimeout(90_000);
  await page.goto('/inbox/');
  const chip = page.getByTestId('mac-chip');
  await expect(chip).toContainText('Mac awake · on battery 80% · closing the lid sleeps it');
  await expect(page.locator('nav.tabbar').getByLabel('Mac may sleep')).toBeVisible();
  await page.locator('nav.tabbar').getByRole('link', { name: /Settings/ }).tap();
  await expect(page.getByTestId('mac-verdict')).toContainText('On battery: closing the lid puts the Mac to sleep');

  // The Mac goes away (asleep, or off Tailscale): the page says so.
  await context.setOffline(true);
  await expect(page.getByTestId('mac-unreachable')).toContainText(/Can’t reach your Mac since \d{1,2}:\d{2}/, { timeout: 30_000 });
  await expect(page.locator('nav.tabbar').getByLabel('Mac unreachable')).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByTestId('mac-unreachable')).toBeHidden({ timeout: 30_000 });
});
