import { expect, test, type Page } from '@playwright/test';

import { hub } from './hub';

/**
 * Fewer prompts and messages while the agent works, desktop: "Always allow" from the Inbox and Settings'
 * list of what's remembered; queueing for Codex and steering for Claude; a picture showing right after sending.
 */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

async function openChat(page: Page, title: string) {
  await page.goto('/chats/');
  await page.getByRole('link', { name: new RegExp(title) }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}

test('"Always allow in this chat" from the Inbox: the next matching prompt never reaches you; Settings can forget it', async ({ page, request }) => {
  const h = hub(request);
  const first = await h.prompt({ command: 'git diff --stat | grep src' });
  await page.goto(`/inbox/?item=${first.itemId}`);
  await expect(page.getByText('Remembers')).toContainText('git diff');
  await expect(page.getByText('Remembers')).toContainText('grep');
  await page.getByRole('button', { name: 'Always allow in this chat' }).click();
  await expect.poll(async () => (await h.state()).frames.filter((frame) => frame.type === 'chat.permission-response').length).toBe(1);

  const second = await h.prompt({ command: 'git diff HEAD~1 | grep -n x' });
  expect(second.approvalId, 'the hub answered: no approval, nothing in the Inbox').toBeUndefined();

  await page.goto('/settings/#remembered');
  const section = page.getByRole('region', { name: 'Remembered permissions' });
  await expect(section.locator('.root-row')).toHaveCount(2);
  await expect(section).toContainText('git diff');
  await section.locator('.root-row').first().getByRole('button', { name: 'Forget' }).click();
  await expect(section.locator('.root-row')).toHaveCount(1);
});

test('pushes never offer "Always allow"', async ({ page, request }) => {
  const push = await hub(request).prompt({ command: 'git push origin main' });
  await page.goto(`/inbox/?item=${push.itemId}`);
  await expect(page.getByRole('button', { name: 'Allow once' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Always allow/ })).toHaveCount(0);
});

test('while Codex works, a message waits in the queue (removable) and goes when the run ends', async ({ page, request }) => {
  const h = hub(request);
  await openChat(page, 'Write release notes');
  const box = page.getByLabel('Message Codex');
  await box.fill('Start with the headline');
  await box.press('Enter');
  await expect.poll(async () => (await h.state()).messages.length).toBe(1);

  await h.running('chat-codex', true);
  await h.chatEvent('chat-codex', { kind: 'text', role: 'assistant', content: 'Working on it' });
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await box.fill('Oops, wrong one');
  await page.getByRole('button', { name: 'Send while it works' }).click();
  const queued = page.getByRole('region', { name: 'Queued messages' });
  await expect(queued).toContainText('sent together when Codex finishes');
  await queued.getByRole('button', { name: /Remove queued message: Oops/ }).click();
  await expect(queued).toBeHidden();

  await box.fill('Then add the upgrade notes');
  await box.press('Enter');
  await expect(queued).toContainText('Then add the upgrade notes');
  expect((await h.state()).messages).toHaveLength(1);

  await h.running('chat-codex', false);
  await h.reply('chat-codex', 'Headline done.');
  await expect.poll(async () => (await h.state()).messages.at(-1)?.content).toBe('Then add the upgrade notes');
  await expect(queued).toBeHidden();
});

test('while Claude works, a message goes straight into its turn', async ({ page, request }) => {
  const h = hub(request);
  await openChat(page, 'Fix the checkout page');
  const box = page.getByLabel('Message Claude Code');
  await box.fill('Look at the mobile breakpoint');
  await box.press('Enter');
  await expect.poll(async () => (await h.state()).messages.length).toBe(1);
  await h.running('chat-claude', true);
  await h.chatEvent('chat-claude', { kind: 'text', role: 'assistant', content: 'Reading the CSS' });
  // Typed right away, while the first message may still be on its way: it must not be cleared by that send finishing.
  await box.fill('Also check Safari');
  await box.press('Enter');
  await expect.poll(async () => (await h.chatState()).steered.map((entry) => entry.content)).toEqual(['Also check Safari']);
  await expect(page.locator('.bubble').last()).toContainText('Also check Safari');
  await expect(page.getByRole('region', { name: 'Queued messages' })).toHaveCount(0);
});

test('a picture you send shows in your message straight away', async ({ page }) => {
  await openChat(page, 'Fix the checkout page');
  await page.getByLabel('Message Claude Code').focus();
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 20;
    canvas.height = 20;
    canvas.getContext('2d')!.fillRect(0, 0, 20, 20);
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((value) => resolve(value!), 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    document.getElementById('thread-msg')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await expect(page.locator('.attachment.has-thumb')).toBeVisible();
  await page.getByLabel('Message Claude Code').fill('This is what I see');
  await page.getByRole('button', { name: 'Send' }).click();
  const sent = page.locator('.bubble').last();
  await expect(sent).toContainText('This is what I see');
  const picture = sent.getByRole('img', { name: 'Picture 1 sent with this message' });
  await expect.poll(() => picture.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(20);
});

test('the model picker closes when you click outside it, so typing goes to the message box', async ({ page }) => {
  await openChat(page, 'Fix the checkout page');
  await page.getByRole('button', { name: /Claude Code · default model/ }).click();
  const picker = page.getByRole('dialog', { name: 'Agent and model' });
  await expect(picker).toBeVisible();
  await page.getByLabel('Message Claude Code').click();
  await expect(picker).toBeHidden();
  await page.keyboard.type('hello');
  await expect(page.getByLabel('Message Claude Code')).toHaveValue('hello');
  // The button still toggles it.
  await page.getByRole('button', { name: /Claude Code · default model/ }).click();
  await expect(picker).toBeVisible();
  await page.getByRole('button', { name: /Claude Code · default model/ }).click();
  await expect(picker).toBeHidden();
});

test('an attached picture opens full size before sending; the viewer sits over the whole page', async ({ page }) => {
  await openChat(page, 'Fix the checkout page');
  await page.getByLabel('Message Claude Code').focus();
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 40;
    canvas.height = 30;
    canvas.getContext('2d')!.fillRect(0, 0, 40, 30);
    const blob = await new Promise<Blob>((resolve) => canvas.toBlob((value) => resolve(value!), 'image/png'));
    const data = new DataTransfer();
    data.items.add(new File([blob], 'image.png', { type: 'image/png' }));
    document.getElementById('thread-msg')!.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await page.getByRole('button', { name: /^Preview pasted-/ }).click();
  const viewer = page.getByRole('dialog', { name: 'Picture' });
  await expect(viewer.getByRole('img')).toBeVisible();
  expect(await viewer.evaluate((element) => element.parentElement === document.body), 'rendered into <body>, over everything').toBe(true);
  await viewer.click({ position: { x: 5, y: 5 } });
  await expect(viewer).toBeHidden();
});
