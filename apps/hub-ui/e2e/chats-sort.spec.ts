import { expect, test, type Page } from '@playwright/test';

import { hub } from './hub';

/** Chats: pinned folders, sort (shared, on the Mac) and filters (this device), from one "Sort and filter" button. */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

const list = (page: Page) => page.getByRole('region', { name: 'Chat folders' });
const folderNames = (page: Page) => list(page).locator('.folder-head > span:first-child').allInnerTexts();

test('pin a folder to the top from its header; unpin puts it back', async ({ page }) => {
  await page.goto('/chats/');
  await expect.poll(() => folderNames(page)).toEqual(['site', 'thumbnails']);
  await list(page).getByRole('button', { name: 'Pin thumbnails to the top' }).click();
  await expect.poll(() => folderNames(page)).toEqual(['thumbnails', 'site']);
  await expect(list(page).getByRole('button', { name: 'Unpin thumbnails' })).toHaveAttribute('aria-pressed', 'true');
  await page.reload();
  await expect.poll(() => folderNames(page)).toEqual(['thumbnails', 'site']);
  await list(page).getByRole('button', { name: 'Unpin thumbnails' }).click();
  await expect.poll(() => folderNames(page)).toEqual(['site', 'thumbnails']);
});

test('sort and filter: A–Z is saved; filters narrow the list, count on the button, and stay after a reload', async ({ page }) => {
  await page.goto('/chats/');
  await page.getByRole('button', { name: 'Sort and filter' }).click();
  const panel = page.getByRole('group', { name: 'Sort and filter chats' });
  await panel.getByRole('button', { name: 'A–Z' }).click();
  await expect(panel.getByRole('button', { name: 'A–Z' })).toHaveAttribute('aria-pressed', 'true');

  await panel.getByRole('button', { name: 'Codex' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(1);
  await expect(list(page).locator('.chat-row')).toContainText('Write release notes');
  await expect(page.getByLabel('1 filters on')).toBeVisible();

  await panel.getByRole('button', { name: 'Folders' }).click();
  await expect(page.getByText('No chats match these filters.')).toBeVisible();
  await panel.getByRole('button', { name: 'Folders' }).click();

  await page.reload();
  await expect(list(page).locator('.chat-row')).toHaveCount(1);
  await expect(page.getByText('1 filter on')).toBeVisible();
  await page.getByRole('button', { name: 'Sort and filter' }).click();
  await expect(panel.getByRole('button', { name: 'A–Z' })).toHaveAttribute('aria-pressed', 'true');
  await panel.getByRole('button', { name: 'Clear filters' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(3);
  await panel.getByRole('button', { name: 'Recent activity' }).click();
  await panel.getByRole('button', { name: 'Done' }).click();
  await expect(panel).toBeHidden();
});

test('status filters: needs you, and working', async ({ page, request }) => {
  const h = hub(request);
  await h.running('chat-thumbs', true);
  await page.goto('/chats/');
  await page.getByRole('button', { name: 'Sort and filter' }).click();
  const panel = page.getByRole('group', { name: 'Sort and filter chats' });
  await panel.getByRole('button', { name: 'Working' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(1);
  await expect(list(page).locator('.chat-row')).toContainText('Thumbnail style tests');
  await panel.getByRole('button', { name: 'Needs you' }).click();
  await expect(page.getByText('No chats match these filters.')).toBeVisible();
  await panel.getByRole('button', { name: 'Clear filters' }).click();
});

test('the + in a folder\'s header starts a chat there; "No folder" says where the chat goes', async ({ page }) => {
  await page.goto('/chats/');
  await list(page).getByRole('button', { name: 'New chat in thumbnails' }).click();
  await expect(page).toHaveURL(/new=1/);
  const folder = page.locator('#new-folder');
  await expect(folder.locator('option:checked')).toHaveText(/^thumbnails /);
  await folder.selectOption({ label: 'No folder (for one-off chats)' });
  await expect(page.getByText('The chat is listed under')).toContainText('No folder');
  await expect(page.getByText('The chat is listed under')).toContainText('~/.agent-hub/loose');
});
