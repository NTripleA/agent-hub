import { expect, test } from '@playwright/test';

import { hub } from './hub';

/** The InboxPhone layout at 390×844 with touch (BUILD-PLAN.md M2). */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

test('a Codex request approved from the phone: the hub runs it once and Codex gets the output', async ({ page, request }) => {
  const h = hub(request);
  await h.codex('git push origin main');
  await page.goto('/inbox/');

  await expect(page.locator('.rail')).toBeHidden();
  const card = page.locator('article.card');
  await expect(card.getByTestId('item-title')).toHaveText('Codex asks to run: git push origin main');
  await expect(card.getByTestId('exact-input')).toHaveText('git push origin main');
  await expect(card.getByTestId('approval-status')).toContainText('Approving runs this command once');

  await card.getByRole('button', { name: 'Approve and run' }).tap();
  await expect(card.getByTestId('run-output')).toContainText('* [new branch]      main -> main');
  await expect(card.getByTestId('approval-status')).toContainText('Approved and run once: exit 0. Codex got the output.');

  const state = await h.state();
  expect(state.actions.map((action) => action.argv)).toEqual([['git', 'push', 'origin', 'main']]);
  expect(state.messages).toHaveLength(1);
  expect(state.messages[0]).toMatchObject({ sessionId: 'codex-1' });
  expect(state.messages[0]!.content).toContain('Approved and run by the hub (once): git push origin main');

  // Approving again is impossible: the item is resolved and the command never runs twice.
  await expect(card.getByRole('button', { name: 'Approve and run' })).toHaveCount(0);
});

test('one card on top, the rest under "Also waiting"; tapping a row brings it up', async ({ page, request }) => {
  const h = hub(request);
  await h.codex('git push origin main');
  await h.question('Blue or amber palette?');
  await page.goto('/inbox/');

  await expect(page.locator('.phone-head .badge')).toHaveText('2');
  const card = page.locator('article.card');
  const first = await card.getByTestId('item-title').textContent();
  await expect(page.getByText('Also waiting')).toBeVisible();
  const row = page.locator('.row-link').first();
  const other = (await row.locator('.row-title').textContent())!;
  expect(other).not.toEqual(first);

  await row.tap();
  await expect(card.getByTestId('item-title')).toHaveText(other);
  await expect(page.locator('.row-link .row-title')).toHaveText([first!]);
});

test('audio on the phone: tap the waveform to seek', async ({ page, request }) => {
  const h = hub(request);
  await h.review('Night Drive (final mix)');
  await page.goto('/inbox/');
  const card = page.locator('article.card');
  await expect(card.locator('.wave span')).toHaveCount(48);
  const wave = card.getByRole('slider');
  const box = (await wave.boundingBox())!;
  await wave.tap({ position: { x: box.width / 2, y: box.height / 2 } });
  await expect(card.getByTestId('position')).toHaveText(/^[45]:\d\d$/);
  await expect(card.getByRole('button', { name: 'Approve and upload' })).toBeVisible();
});
