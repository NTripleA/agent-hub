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
