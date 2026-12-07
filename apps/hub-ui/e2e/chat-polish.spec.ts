import { expect, test, type Page } from '@playwright/test';

import { hub } from './hub';

/** Claude's questions as cards, folded steps, drafts per chat, and the note when a mode change waits for the next message. */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

async function openChat(page: Page, title: string) {
  await page.goto('/chats/');
  await page.getByRole('link', { name: new RegExp(title) }).click();
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
}

test('Claude\'s multiple-choice question is answered with buttons in the Inbox', async ({ page, request }) => {
  const h = hub(request);
  const asked = await h.prompt({ questions: [{ question: 'Which database?', header: 'Storage', multiSelect: false,
    options: [{ label: 'SQLite', description: 'One file, no server' }, { label: 'Postgres', description: 'A server' }] }] }, 'AskUserQuestion');
  await page.goto(`/inbox/?item=${asked.itemId}`);
  await expect(page.getByText('asks to run')).toHaveCount(0);
  const card = page.getByRole('radiogroup', { name: 'Which database?' });
  await card.getByRole('button', { name: /SQLite/ }).click();
  await expect(card.getByRole('button', { name: /SQLite/ })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect.poll(async () => (await h.state()).frames.filter((frame) => frame.type === 'chat.permission-response').at(-1))
    .toMatchObject({ allow: true, updatedInput: { answers: { 'Which database?': 'SQLite' } } });
});

test('tool calls and thinking fold into one line that opens to show each step', async ({ page, request }) => {
  const h = hub(request);
  await openChat(page, 'Fix the checkout page');
  const box = page.getByLabel('Message Claude Code');
  await box.fill('Check the build');
  await box.press('Enter');
  await h.chatEvent('chat-claude', { kind: 'thinking', content: 'Start with the tests' });
  await h.chatEvent('chat-claude', { kind: 'tool_use', toolName: 'Bash', toolId: 'x1', toolInput: { command: 'npm test' }, toolResult: { content: 'ok' } });
  await h.chatEvent('chat-claude', { kind: 'tool_use', toolName: 'Edit', toolId: 'x2', toolInput: { file_path: '/site/a.ts' }, toolResult: { content: 'ok' } });
  await h.chatEvent('chat-claude', { kind: 'tool_use', toolName: 'Bash', toolId: 'x3', toolInput: { command: 'npm run build' } });
  const steps = page.locator('.steps').last();
  await expect(steps.getByRole('button')).toContainText('Ran 2 commands, edited 1 file, thought once');
  await expect(steps.getByRole('button')).toContainText('now: run npm run build');
  await expect(steps.locator('.tool')).toHaveCount(0);
  await steps.getByRole('button').first().click();
  await expect(steps.locator('.tool')).toHaveCount(3);
});

test('what you were writing stays with its chat when you switch chats', async ({ page }) => {
  await openChat(page, 'Fix the checkout page');
  await page.getByLabel('Message Claude Code').fill('half a thought about the footer');
  await page.getByRole('link', { name: /Write release notes/ }).click();
  await expect(page.getByLabel('Message Codex')).toHaveValue('');
  await page.getByLabel('Message Codex').fill('notes draft');
  await page.getByRole('link', { name: /Fix the checkout page/ }).click();
  await expect(page.getByLabel('Message Claude Code')).toHaveValue('half a thought about the footer');
  await page.reload();
  await expect(page.getByLabel('Message Claude Code')).toHaveValue('half a thought about the footer');
});

test('switching to Claude auto while a turn runs says it starts with the next message', async ({ page, request }) => {
  const h = hub(request);
  await openChat(page, 'Fix the checkout page');
  await page.getByLabel('Message Claude Code').fill('Go');
  await page.getByLabel('Message Claude Code').press('Enter');
  await h.running('chat-claude', true);
  await h.chatEvent('chat-claude', { kind: 'text', role: 'assistant', content: 'On it' });
  await page.getByRole('button', { name: /Claude Code · default model/ }).click();
  const picker = page.getByRole('dialog', { name: 'Agent and model' });
  await picker.getByRole('radio', { name: 'Claude auto' }).click();
  await picker.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('Claude auto starts with your next message; this turn keeps running as Ask before acting.')).toBeVisible();
});
