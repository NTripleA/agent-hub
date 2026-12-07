import { expect, test, type Page } from '@playwright/test';

import { hub } from './hub';

/**
 * Chats (BUILD-PLAN.md M3), desktop. The e2e server seeds three CloudCLI
 * sessions; every assertion on hub state checks what hub-helper actually sent
 * to the fake CloudCLI.
 */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

async function openChat(page: Page, title: string) {
  await page.goto('/chats/');
  await page.getByRole('link', { name: new RegExp(title) }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}

test('the list groups chats by folder; a chat shows its history with tool calls and formatted replies', async ({ page }) => {
  await page.goto('/chats/');
  const list = page.getByRole('region', { name: 'Chat folders' });
  await expect(list.locator('.folder-head').first()).toContainText('site');
  await expect(list.locator('.folder-head').first().getByRole('img', { name: 'Git repository' })).toBeVisible();
  await expect(list.locator('.folder').nth(1).locator('.folder-head').getByRole('img', { name: 'Folder' })).toBeVisible();
  await expect(list.locator('.chat-row')).toHaveCount(3);

  await list.getByRole('link', { name: /Fix the checkout page/ }).click();
  await expect(page).toHaveURL(/\?chat=chat-claude/);
  const thread = page.getByRole('region', { name: 'Thread' });
  await expect(thread.locator('.bubble')).toHaveText('The checkout button does nothing on mobile.');
  await expect(thread.locator('.tool summary')).toContainText('runnpm test -- checkout');
  await thread.locator('.tool summary').click();
  await expect(thread.locator('.tool .code').last()).toHaveText('14 passed');
  await expect(thread.locator('.md strong')).toHaveText('click handler');
  await expect(thread.locator('.md li')).toHaveCount(2);
  await expect(thread.locator('.md-code')).toHaveText('useEffect');
  await expect(page.locator('.now-pill')).toContainText('Now on Claude Code');

  // Search narrows the list.
  await page.getByLabel('Search chats').fill('thumb');
  await expect(list.locator('.chat-row')).toHaveCount(1);
  await expect(list.locator('.chat-row')).toContainText('Thumbnail style tests');
});

test('sending adopts the chat; live events show while the agent works, then history takes over', async ({ page, request }) => {
  const h = hub(request);
  await openChat(page, 'Fix the checkout page');
  const box = page.getByLabel('Message Claude Code');
  await box.fill('Also check Safari, please.');
  await box.press('Enter');

  await expect(page.locator('.bubble').last()).toHaveText('Also check Safari, please.');
  await expect(page.getByRole('status').filter({ hasText: 'Claude Code is working…' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  const sent = (await h.state()).messages.at(-1)!;
  expect(sent.sessionId).toBe('chat-claude');
  expect(sent.content).toMatch(/^You are running in an Agent Hub session\.\nYour hub_ref is hub_/);
  expect(sent.content.endsWith('Also check Safari, please.')).toBe(true);
  expect(sent.options).toMatchObject({ permissionMode: 'default', enforcePermissionMode: true });

  await h.chatEvent('chat-claude', { kind: 'tool_use', toolName: 'Read', toolId: 'live-1', toolInput: { file_path: 'src/checkout.tsx' } });
  await expect(page.locator('.tool summary').last()).toContainText('readsrc/checkout.tsx');
  await expect(page.locator('.tool summary').last()).toContainText('running…');
  await h.chatEvent('chat-claude', { kind: 'tool_result', toolId: 'live-1', content: 'export function Checkout() {}' });
  await expect(page.locator('.tool summary').last()).not.toContainText('running…');

  await h.reply('chat-claude', 'Safari works too: the **same fix** covers it.');
  await expect(page.locator('.md strong').last()).toHaveText('same fix');
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
  // After the catch-up refetch, the reply is there once (history), not twice.
  await page.waitForTimeout(2200);
  await expect(page.locator('.md strong').filter({ hasText: 'same fix' })).toHaveCount(1);

  // The second message carries no preamble.
  await box.fill('Thanks');
  await box.press('Enter');
  await expect.poll(async () => (await h.state()).messages.at(-1)?.content).toBe('Thanks');
});

test('background work needs a confirm before sending; a busy run offers Stop', async ({ page, request }) => {
  const h = hub(request);
  await openChat(page, 'Fix the checkout page');
  await h.running('chat-claude', true, true);
  const box = page.getByLabel('Message Claude Code');
  await box.fill('Go on');
  const first = page.waitForEvent('dialog');
  await box.press('Enter');
  const refused = await first;
  expect(refused.message()).toContain('Background work is running in this session. Sending now stops it.');
  await refused.dismiss();
  await expect(box).toHaveValue('Go on');
  expect((await h.state()).messages).toHaveLength(0);

  const second = page.waitForEvent('dialog');
  await box.press('Enter');
  await (await second).accept();
  await expect.poll(async () => (await h.state()).messages.length).toBe(1);
  await expect(box).toHaveValue('');

  // A run in the foreground: no sending at all until it ends (Stop is offered instead).
  await h.running('chat-claude', true, false);
  await page.reload();
  await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
  await page.getByRole('button', { name: 'Stop' }).click();
  await expect.poll(async () => (await h.state()).frames).toContainEqual({ type: 'chat.abort', sessionId: 'chat-claude' });
});

test('the picker: model and effort from the catalog, read-only billing, the modes the hub offers; Tab cycles modes', async ({ page, request }) => {
  const h = hub(request);
  await openChat(page, 'Fix the checkout page');
  await page.getByRole('button', { name: /Claude Code · default model/ }).click();
  const picker = page.getByRole('dialog', { name: 'Agent and model' });
  await expect(picker.getByRole('radiogroup', { name: 'Permissions' }).getByRole('radio')).toHaveText(['Ask before acting', 'Accept edits', 'Auto · hub checks', 'Claude auto', 'Plan only']);
  await expect(picker.getByText('Claude account')).toBeVisible();
  await picker.getByRole('radio', { name: /haiku/ }).click();
  await picker.getByRole('radiogroup', { name: 'Reasoning effort' }).getByRole('radio', { name: 'low', exact: true }).click();
  await picker.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('button', { name: /Claude Code · haiku · low/ })).toBeVisible();

  const box = page.getByLabel('Message Claude Code');
  await box.focus();
  await box.press('Tab');
  await expect(page.locator('.mode-btn')).toHaveText('Accept edits');
  await box.fill('Use the smaller model');
  await box.press('Enter');
  await expect.poll(async () => (await h.state()).messages.at(-1)?.options).toMatchObject({ model: 'haiku', effort: 'low', permissionMode: 'acceptEdits' });

  // Codex offers one mode, and its plan shows.
  await page.getByRole('button', { name: /Claude Code · haiku/ }).click();
  await picker.getByRole('radio', { name: 'Codex' }).click();
  await expect(picker.getByRole('radiogroup', { name: 'Permissions' }).getByRole('radio')).toHaveText(['Work in this folder']);
  await expect(picker.getByText('ChatGPT plan')).toBeVisible();
  await picker.getByRole('button', { name: 'Cancel' }).click();
});

test('switching agent: summary, edit, send; the chat continues on Codex in a new linked session', async ({ page, request }) => {
  const h = hub(request);
  await openChat(page, 'Fix the checkout page');
  await page.getByLabel('Message Claude Code').fill('Start');
  await page.getByLabel('Message Claude Code').press('Enter');
  await h.reply('chat-claude', 'Started.');
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();

  await page.getByRole('button', { name: /^Claude Code/ }).click();
  const picker = page.getByRole('dialog', { name: 'Agent and model' });
  await picker.getByRole('radio', { name: 'Codex' }).click();
  await picker.getByRole('radio', { name: /gpt-6-sol/ }).click();
  await picker.getByRole('button', { name: 'Switch to Codex' }).click();

  const panel = page.getByRole('region', { name: 'Handoff' });
  await expect(panel).toContainText('Asking Claude Code for a handoff summary for Codex…');
  await expect(page.getByLabel('Message Claude Code')).toBeDisabled();
  expect((await h.state()).messages.at(-1)!.content).toContain('[Agent Hub handoff] The user is moving this conversation to Codex');

  await h.reply('chat-claude', '**Goal:** fix checkout\n**Decided:** move the handler\n**Branch:** fix-checkout\n**Open questions:** none\n**Files:** src/checkout.tsx');
  await expect(panel).toContainText('Handoff summary for Codex · starts a new session');
  await panel.getByRole('button', { name: 'Edit before sending' }).click();
  await panel.getByLabel('Handoff summary').fill('Goal: fix checkout\nDecided: move the handler\nAlso: run the Safari check');
  await panel.getByRole('button', { name: 'Save summary' }).click();
  await panel.getByRole('button', { name: 'Send to Codex' }).click();

  await expect(page.locator('.now-pill')).toContainText('Now on Codex · gpt-6-sol');
  await expect(page.getByText('Session 2 of 2 · after Claude Code')).toBeVisible();
  await expect(page.locator('.divider-line').filter({ hasText: 'Handed to Codex · new session from a handoff summary' })).toBeVisible();
  const { created } = await h.chatState();
  expect(created.at(-1)).toMatchObject({ provider: 'codex', initialMessage: 'Fix the checkout page', model: 'gpt-6-sol', permissionMode: 'acceptEdits' });
  const forward = (await h.state()).messages.at(-1)!;
  expect(forward.content).toContain('Also: run the Safari check');
  await expect(page).toHaveURL(/\?chat=new-/);

  // The old session's history is still in the timeline, with the handoff marker after it.
  await expect(page.locator('.bubble').first()).toHaveText('The checkout button does nothing on mobile.');
  await page.locator('.divider-line').getByRole('button', { name: 'View summary' }).click();
  await expect(page.locator('.summary-box')).toContainText('Also: run the Safari check');
});

test('a new chat with no folder gets its own folder; attachments and scheduling go to CloudCLI', async ({ page, request }) => {
  const h = hub(request);
  await page.goto('/chats/');
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await page.locator('#new-folder').selectOption({ label: 'No folder (for one-off chats)' });
  await page.locator('input[type=file]').setInputFiles({ name: 'brief.txt', mimeType: 'text/plain', buffer: Buffer.from('Make it blue') });
  await expect(page.locator('.attachment')).toContainText('brief.txt');
  await page.getByLabel('Message Claude Code').fill('Read the brief and suggest a palette');
  await page.getByRole('button', { name: 'Send' }).click();

  await expect(page).toHaveURL(/\?chat=new-/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Read the brief and suggest a palette');
  const chat = await h.chatState();
  expect(chat.created.at(-1)!.projectPath.startsWith(`${chat.loose}/`)).toBe(true);
  expect(chat.uploads).toEqual([{ name: 'brief.txt', mimeType: 'text/plain', size: 12 }]);
  const first = (await h.state()).messages.at(-1)!;
  expect(first.options.attachments).toEqual([{ path: '/assets/brief.txt', name: 'brief.txt', mimeType: 'text/plain', size: 12 }]);
  await h.reply(first.sessionId, 'Try navy and sky.');
  await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();

  // Schedule a follow-up.
  await page.getByLabel('Message Claude Code').fill('Now make a dark variant');
  await page.getByRole('button', { name: 'Schedule this message' }).click();
  const dialog = page.getByRole('dialog', { name: 'Schedule this message' });
  const later = new Date(Date.now() + 2 * 3_600_000);
  const pad = (value: number) => String(value).padStart(2, '0');
  await dialog.getByLabel('Send this message at').fill(`${later.getFullYear()}-${pad(later.getMonth() + 1)}-${pad(later.getDate())}T${pad(later.getHours())}:${pad(later.getMinutes())}`);
  await dialog.getByRole('button', { name: 'Schedule' }).click();
  await expect(page.locator('.scheduled-row')).toContainText('Now make a dark variant');
  expect((await h.chatState()).scheduled[0]).toMatchObject({ content: 'Now make a dark variant', status: 'pending' });
  await page.locator('.scheduled-row').getByRole('button', { name: 'Cancel' }).click();
  await expect(page.locator('.scheduled-row')).toHaveCount(0);
});

test('a live prompt from a chat shows in its timeline and can be allowed there', async ({ page, request }) => {
  const h = hub(request);
  await openChat(page, 'Fix the checkout page');
  await page.getByLabel('Message Claude Code').fill('Run the build');
  await page.getByLabel('Message Claude Code').press('Enter');
  await expect.poll(async () => (await h.state()).messages.length).toBe(1);

  const { requestId } = await h.prompt({ command: 'npm run build' }, 'Bash', 'chat-claude');
  const marker = page.locator('.marker');
  await expect(marker).toContainText('Claude Code asked to run');
  await expect(marker).toContainText('npm run build');
  await expect(marker).toContainText('Asked live · in your Inbox');
  await marker.getByRole('button', { name: 'Allow once' }).click();
  await expect(marker).toContainText('Approved from the desktop · allowed once');
  expect((await h.state()).frames).toContainEqual({ type: 'chat.permission-response', requestId, allow: true });
});

test('settings: choosing import folders narrows the chat list', async ({ page, request }) => {
  const h = hub(request);
  const { plain } = await h.chatState();
  await page.goto('/settings/');
  await expect(page.getByTestId('roots-empty')).toHaveText('All folders (the default)');
  await page.getByLabel('Folder to add').fill(plain);
  await page.getByRole('button', { name: 'Add' }).click();
  await expect(page.locator('.root-row')).toContainText(plain);
  await page.goto('/chats/');
  await expect(page.getByRole('region', { name: 'Chat folders' }).locator('.chat-row')).toHaveText([/Thumbnail style tests/]);
});
