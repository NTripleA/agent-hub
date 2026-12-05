import { expect, test } from '@playwright/test';

import { hub, openItem } from './hub';

/**
 * The M1 approval scenarios, driven from the desktop UI (BUILD-PLAN.md M2).
 * Each assertion on `state()` checks what hub-helper actually sent to
 * CloudCLI (the fake records it), not just what the page shows.
 */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

test('a live Claude prompt shows the exact command and countdown; Allow once answers it live', async ({ page, request }) => {
  const h = hub(request);
  const { itemId, requestId } = await h.prompt({ command: 'npm run build && npm test', description: 'Build and run the tests' });
  await openItem(page, itemId);

  await expect(page.getByTestId('exact-input')).toHaveText('npm run build && npm test');
  await expect(page.getByTestId('approval-status')).toContainText(/If nobody answers in 1[45]:\d\d, the hub pauses the session/);
  await expect(page.locator('.item[aria-current="true"] .item-eyebrow')).toContainText('live · pauses in');

  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.getByTestId('resolved')).toContainText('Allowed once. Claude Code is running it now.');
  const { frames } = await h.state();
  expect(frames).toContainEqual({ type: 'chat.permission-response', requestId, allow: true });
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
});

test('an unanswered prompt is paused, never denied; approving resumes the same session and the re-ask is allowed once', async ({ page, request }) => {
  const h = hub(request);
  const input = { command: 'git push origin main', description: 'Publish' };
  const { itemId, approvalId } = await h.prompt(input);
  await openItem(page, itemId);
  await expect(page.getByTestId('approval-status')).toContainText('waiting on this right now');

  const after = await h.expire(approvalId);
  expect(after.status).toBe('waiting');
  // The page updates by itself (event socket), no reload.
  await expect(page.getByTestId('approval-status')).toContainText('Paused because nobody answered in time');
  let state = await h.state();
  expect(state.frames.filter((frame) => frame.type === 'chat.abort')).toHaveLength(1);
  expect(state.frames.filter((frame) => frame.type === 'chat.permission-response')).toHaveLength(0);

  await page.getByRole('button', { name: 'Allow once' }).click();
  await expect(page.getByTestId('resolved')).toContainText('The same session continues, and this exact action is allowed once.');
  state = await h.state();
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({ sessionId: 'claude-1', options: { enforcePermissionMode: true } });
  expect(state.messages[0]!.content).toContain('Approved by you: git push origin main');

  // The resumed turn asks for the same action: allowed by the grant, no new inbox item.
  const reask = await h.prompt(input);
  state = await h.state();
  expect(state.frames).toContainEqual({ type: 'chat.permission-response', requestId: reask.requestId, allow: true });
  expect(state.grants).toEqual([expect.objectContaining({ tool_name: 'Bash', consumed_at: expect.any(String) })]);
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
});

test('send back needs feedback; with it, the live prompt is denied with your words', async ({ page, request }) => {
  const h = hub(request);
  const { itemId, requestId } = await h.prompt({ command: 'rm -rf dist' });
  await openItem(page, itemId);

  await page.getByRole('button', { name: 'Send back with feedback' }).click();
  await expect(page.locator('.form-error')).toContainText('Say what to change');
  expect((await h.state()).frames).toHaveLength(0);

  await page.getByLabel('Feedback for the agent (optional)').fill('Only delete dist/cache');
  await page.getByRole('button', { name: 'Send back with feedback' }).click();
  await expect(page.getByTestId('resolved')).toContainText('Sent back with your feedback');
  expect((await h.state()).frames).toContainEqual({ type: 'chat.permission-response', requestId, allow: false, message: 'Only delete dist/cache' });
});

test('a review with audio: waveform from peaks, seeking fetches a byte range, approve sends your note', async ({ page, request }) => {
  const h = hub(request);
  const { itemId } = await h.review('Night Drive (final mix)', [
    { ok: true, text: 'Generated the track from your brief' },
    { ok: false, text: 'Loop point near 4:10 may click' },
  ]);
  await openItem(page, itemId);

  await expect(page.getByTestId('item-title')).toHaveText('Night Drive (final mix)');
  await expect(page.locator('.wave span')).toHaveCount(90);
  await expect(page.locator('.times span').last()).toHaveText('10:00');
  await expect(page.getByText('Loop point near 4:10 may click')).toBeVisible();

  const wave = page.getByRole('slider', { name: /Position in track\.mp3/ });
  const box = (await wave.boundingBox())!;
  await wave.click({ position: { x: box.width * 0.75, y: box.height / 2 } });
  await expect(page.getByTestId('position')).toHaveText(/^7:[23]\d$/);
  // The browser fetched from the middle of the file: hub-helper answered a Range request.
  await expect.poll(async () => (await h.state()).ranges.some((range) => Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) > 1_000_000)).toBe(true);

  await wave.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByTestId('position')).toHaveText(/^7:[12]\d$/);

  await page.getByLabel('Feedback for the agent (optional)').fill('Fix the loop first');
  await page.getByRole('button', { name: 'Approve and upload' }).click();
  await expect(page.getByTestId('resolved')).toContainText('Approved. The agent continues from here.');
  const { messages } = await h.state();
  expect(messages).toEqual([expect.objectContaining({ sessionId: 'claude-2', content: 'Approved by you. Fix the loop first Continue.' })]);
});

test('new items appear live, with the nav badge, without reloading', async ({ page, request }) => {
  const h = hub(request);
  await page.goto('/inbox/');
  await expect(page.getByText('Nothing needs you right now.')).toBeVisible();
  await expect(page.locator('.rail .badge')).toHaveCount(0);

  await h.question('Blue or amber palette?');
  await expect(page.locator('.item', { hasText: 'Blue or amber palette?' })).toBeVisible();
  await expect(page.locator('.rail .badge')).toHaveText('1');
  await h.codex('git push origin main');
  await expect(page.locator('.rail .badge')).toHaveText('2');
  await expect(page.getByText('2 waiting')).toBeVisible();
  await expect(page).toHaveTitle(/^\(2\) /);
});

test('a ping link opens its item; a question is answered, not approved', async ({ page, request }) => {
  const h = hub(request);
  await h.codex('git push origin main');
  const { itemId } = await h.question('Blue or amber palette?');
  await page.goto(`/inbox/${itemId}`);
  await expect(page).toHaveURL(new RegExp(`/inbox/\\?item=${itemId}$`));
  await expect(page.getByTestId('item-title')).toHaveText('Blue or amber palette?');
  await expect(page.getByRole('button', { name: /Approve/ })).toHaveCount(0);

  await page.getByLabel('Your answer').fill('Amber');
  await page.getByRole('button', { name: 'Send answer' }).click();
  await expect(page.getByTestId('resolved')).toContainText('Answered.');
  expect((await h.state()).messages).toEqual([expect.objectContaining({ sessionId: 'claude-1', content: 'The user answered: Amber' })]);
});

test('category chips filter the list; snooze moves an item under snoozed', async ({ page, request }) => {
  const h = hub(request);
  await h.review('Lanterns');
  const codex = await h.codex('git push origin main');
  await page.goto('/inbox/');
  await expect(page.getByRole('button', { name: 'All 2' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Media 1' }).click();
  await expect(page.locator('.item')).toHaveCount(1);
  await expect(page.locator('.item')).toContainText('Lanterns');
  await page.getByRole('button', { name: 'All 2' }).click();

  await page.locator('.item', { hasText: 'git push' }).click();
  await expect(page.getByTestId('item-title')).toContainText('git push origin main');
  await page.getByRole('button', { name: 'Snooze' }).click();
  await page.getByRole('button', { name: '1 hour' }).click();
  await expect(page.locator('.item', { hasText: 'git push' }).locator('.item-eyebrow')).toContainText('snoozed until');
  await expect(page.getByText('1 waiting')).toBeVisible();
  const detail = await (await request.get(`/api/inbox/${codex.itemId}`)).json();
  expect(detail.item.status).toBe('snoozed');
});

test('settings: no-sleep toggles and reports its state; Telegram test ping', async ({ page }) => {
  await page.goto('/settings/');
  await expect(page.getByTestId('keep-awake-state')).toHaveText('Off');
  await page.getByLabel(/Keep the Mac awake/).check();
  await expect(page.getByTestId('keep-awake-state')).toHaveText('Active: idle sleep is blocked');
  await page.getByRole('button', { name: 'Send a test ping' }).click();
  await expect(page.getByText('Test ping sent. Check Telegram.')).toBeVisible();
  await page.getByLabel(/Pause an unanswered prompt/).fill('91');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.locator('.form-error')).toContainText('at most 90');
  await page.getByLabel(/Keep the Mac awake/).uncheck();
  await expect(page.getByTestId('keep-awake-state')).toHaveText('Off');
});

test('approving while the agent is still finishing its turn: recorded now, delivered when the turn ends', async ({ page, request }) => {
  const h = hub(request);
  const { itemId } = await h.review('Lanterns');
  await h.busy('claude-2', true);
  await openItem(page, itemId);
  await page.getByRole('button', { name: 'Approve and upload' }).click();
  await expect(page.getByTestId('resolved')).toContainText('Approved.');
  await expect(page.getByTestId('outbox-pending')).toBeVisible();
  expect((await h.state()).messages).toHaveLength(0);

  await h.busy('claude-2', false);
  await h.complete('claude-2');
  await expect(page.getByTestId('outbox-pending')).toHaveCount(0);
  expect((await h.state()).messages).toEqual([expect.objectContaining({ sessionId: 'claude-2', content: 'Approved by you. Continue.' })]);
});

test('a Codex install request shows the exact steps and any script warning; approving runs it once', async ({ page, request }) => {
  const h = hub(request);
  const { itemId } = await h.install(['left-pad@1.3.0'], true);
  await openItem(page, itemId);
  await expect(page.getByTestId('item-title')).toHaveText('Codex asks to install: left-pad@1.3.0');
  await expect(page.getByTestId('exact-input')).toHaveText('npm install --save-exact left-pad@1.3.0');
  await expect(page.getByTestId('install-note')).toContainText('Runs the packages\' install scripts on this Mac');
  await page.getByRole('button', { name: 'Approve and run' }).click();
  await expect(page.getByTestId('approval-status')).toContainText('Approved and run once');
  const state = await h.state();
  expect(state.actions.map((action) => action.argv)).toEqual([['npm', 'install', '--save-exact', 'left-pad@1.3.0']]);
});
