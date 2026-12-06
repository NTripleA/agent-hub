import { expect, test, type Page } from '@playwright/test';

import { hub } from './hub';

/**
 * Chats feedback, desktop: choosing folders in place, hiding and deleting
 * chats and folders, pictures (pasted, and in history), and Markdown in the
 * composer and in your own messages.
 */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

const list = (page: Page) => page.getByRole('region', { name: 'Chat folders' });

test('"Choose folders" opens in the sidebar, not Settings, and narrows the list', async ({ page, request }) => {
  const { plain } = await hub(request).chatState();
  await page.goto('/chats/');
  await page.getByRole('button', { name: 'Choose folders' }).click();
  await expect(page).toHaveURL(/\/chats\/$/);
  const chooser = page.getByRole('group', { name: 'Chat import folders' });
  await expect(chooser.getByTestId('roots-empty')).toBeVisible();
  await chooser.getByLabel('Folder to add').fill(plain);
  await chooser.getByRole('button', { name: 'Add' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(1);
  await expect(list(page).locator('.chat-row')).toContainText('Thumbnail style tests');
  await chooser.getByRole('button', { name: 'Remove' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(3);
  await chooser.getByRole('button', { name: 'Done' }).click();
  await expect(chooser).toBeHidden();
});

test('hide a chat, find it under Hidden, bring it back; delete asks first and removes it for good', async ({ page, request }) => {
  await page.goto('/chats/');
  await list(page).getByRole('button', { name: 'More for Write release notes' }).click();
  await page.getByRole('menuitem', { name: 'Hide' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(2);
  expect((await hub(request).chatState()).archived).toEqual(['chat-codex']);

  await page.getByRole('button', { name: 'Hidden (1)' }).click();
  const hidden = page.getByRole('region', { name: 'Hidden chats' });
  await expect(hidden.locator('.hidden-row')).toHaveCount(1);
  await expect(hidden).toContainText('Write release notes');
  await hidden.getByRole('button', { name: 'Unhide' }).click();
  await expect(hidden).toContainText('Nothing hidden.');
  await page.getByRole('button', { name: 'Back to chats' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(3);

  // Dismissing the confirm deletes nothing.
  page.once('dialog', (dialog) => void dialog.dismiss());
  await list(page).getByRole('button', { name: 'More for Thumbnail style tests' }).click();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(3);
  expect((await hub(request).chatState()).deleted).toEqual([]);

  let asked = '';
  page.once('dialog', (dialog) => {
    asked = dialog.message();
    void dialog.accept();
  });
  await list(page).getByRole('button', { name: 'More for Thumbnail style tests' }).click();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(2);
  expect(asked).toContain('Thumbnail style tests');
  expect(asked).toContain('Files in the folder aren’t touched');
  expect((await hub(request).chatState()).deleted).toEqual(['chat-thumbs']);
});

test('a folder\'s menu hides all its chats at once; deleting the open chat goes back to the list', async ({ page, request }) => {
  await page.goto('/chats/');
  await list(page).getByRole('button', { name: 'More for the site folder' }).click();
  await page.getByRole('menuitem', { name: 'Hide all 2 chats' }).click();
  await expect(list(page).locator('.chat-row')).toHaveCount(1);
  expect((await hub(request).chatState()).archived.sort()).toEqual(['chat-claude', 'chat-codex']);
  await expect(page.getByRole('button', { name: 'Hidden (2)' })).toBeVisible();

  await list(page).getByRole('link', { name: /Thumbnail style tests/ }).click();
  await expect(page).toHaveURL(/\?chat=chat-thumbs/);
  page.once('dialog', (dialog) => void dialog.accept());
  await list(page).getByRole('button', { name: 'More for Thumbnail style tests' }).click();
  await page.getByRole('menuitem', { name: 'Delete…' }).click();
  await expect(page).not.toHaveURL(/\?chat=/);
  await expect(page.getByText('Pick a chat on the left, or start a new one.')).toBeVisible();
});

test('a picture in history shows in your message; tables and your own Markdown render', async ({ page }) => {
  await page.goto('/chats/?chat=chat-thumbs');
  const thread = page.getByRole('region', { name: 'Thread' });
  const picture = thread.getByRole('img', { name: 'Picture 1 sent with this message' });
  await expect(picture).toBeVisible();
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(4);
  await expect(picture).toHaveAttribute('src', /^\/api\/chat-images\/[0-9a-f]{32}\.png$/);
  // Opens in the page, not a new window; Escape closes it.
  await thread.getByRole('button', { name: 'Open picture 1 full size' }).click();
  const viewer = page.getByRole('dialog', { name: 'Picture' });
  await expect(viewer.getByRole('img')).toBeVisible();
  expect(page.context().pages()).toHaveLength(1);
  await page.keyboard.press('Escape');
  await expect(viewer).toBeHidden();
  const table = thread.locator('.md table');
  await expect(table.locator('th')).toHaveText(['Style', 'Contrast']);
  await expect(table.locator('tbody tr')).toHaveCount(2);
  await expect(table.locator('tbody tr').first().locator('strong')).toHaveText('high');
  await expect(table.locator('th').nth(1)).toHaveCSS('text-align', 'center');
});

test('paste a screenshot: it uploads, shows a thumbnail, and goes with the message', async ({ page, request }) => {
  await page.goto('/chats/?chat=chat-claude');
  const box = page.getByLabel('Message Claude Code');
  await box.focus();
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 8;
    canvas.height = 8;
    canvas.getContext('2d')!.fillRect(0, 0, 8, 8);
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((value) => resolve(value!), 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    document.getElementById('thread-msg')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  const chip = page.locator('.attachment.has-thumb');
  await expect(chip).toBeVisible();
  await expect(chip.locator('.attachment-name')).toHaveText(/^pasted-\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}\.png$/);
  await expect.poll(() => chip.locator('img').evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(8);
  await box.fill('What do you see?');
  await page.getByRole('button', { name: 'Send' }).click();
  await expect(chip).toBeHidden();
  const { uploads } = await hub(request).chatState();
  expect(uploads.map((upload) => upload.mimeType)).toEqual(['image/png']);
  const sent = (await hub(request).state()).messages.at(-1)!;
  expect(JSON.stringify(sent.options)).toContain('pasted-');
});

test('the composer shows Markdown as you type, and the caret stays lined up with the text', async ({ page }) => {
  await page.goto('/chats/?chat=chat-claude');
  const box = page.getByLabel('Message Claude Code');
  await box.fill('# Plan\nUse **bold**, `code` and *slant*\n- one\n- two\n```\nnpm test\n```');
  const mirror = page.locator('.md-mirror');
  await expect(mirror.locator('.mdi-h')).toContainText('Plan');
  await expect(mirror.locator('.mdi-bold')).toHaveText('**bold**');
  await expect(mirror.locator('.mdi-code')).toHaveText('`code`');
  await expect(mirror.locator('.mdi-em')).toHaveText('*slant*');
  await expect(mirror.locator('.mdi-bullet')).toHaveCount(2);
  await expect(mirror.locator('.mdi-code-block')).toHaveCount(3);
  // What's sent is exactly what was typed.
  await expect(box).toHaveValue('# Plan\nUse **bold**, `code` and *slant*\n- one\n- two\n```\nnpm test\n```');
  // Same wrapping: a long line wraps at the same place in both, so their heights match.
  await box.fill(`${'A long line with **bold words** in it that wraps. '.repeat(6)}\n`);
  const heights = await page.evaluate(() => {
    const area = document.getElementById('thread-msg') as HTMLTextAreaElement;
    const copy = document.querySelector('.md-mirror') as HTMLElement;
    return [area.scrollHeight, copy.scrollHeight];
  });
  expect(Math.abs(heights[0]! - heights[1]!)).toBeLessThanOrEqual(1);
});
