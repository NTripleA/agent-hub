import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

import { hub } from './hub';

/**
 * Board (BUILD-PLAN.md M4), desktop. The real dispatcher and board code run in
 * the e2e server; workers are fake CloudCLI sessions whose reports the test plays.
 */

test.beforeEach(async ({ request }) => {
  await hub(request).reset();
});

async function createBoard(page: Page, request: APIRequestContext) {
  const { repo } = await hub(request).boardState();
  await page.goto('/board/');
  await expect(page.getByRole('heading', { name: 'New board' })).toBeVisible();
  await page.getByLabel('Name').fill('Site');
  await page.getByLabel('Project folder').fill(repo);
  await page.getByLabel('Card prefix (optional)').fill('ST');
  await page.getByRole('button', { name: 'Create board' }).click();
  await expect(page.getByRole('region', { name: 'Board' })).toBeVisible();
}

const column = (page: Page, name: string) => page.getByRole('region', { name, exact: true });

test('create a board, add a spec → build card; the spec is reviewed, then Codex builds it', async ({ page, request }) => {
  const h = hub(request);
  await createBoard(page, request);
  for (const name of ['Draft', 'Ready', 'Picked up', 'Needs you', 'Done']) {
    await expect(column(page, name)).toBeVisible();
  }

  await page.getByRole('button', { name: 'New card' }).click();
  const drawer = page.getByRole('dialog', { name: 'New card' });
  await drawer.getByLabel('Title').fill('Checkout button on mobile');
  await drawer.getByLabel('What to do').fill('The button does nothing on iOS Safari.');
  // New cards start with one build stage: add a spec, drop the first build, add build again → spec, build.
  await drawer.getByLabel('Add a stage').selectOption('spec');
  await drawer.getByRole('button', { name: 'Remove build stage' }).click();
  await drawer.getByLabel('Add a stage').selectOption('build');
  await expect(drawer.locator('.stage-chip')).toHaveText([/spec/, /build/]);
  await drawer.getByRole('button', { name: 'Add to Ready' }).click();

  const picked = column(page, 'Picked up');
  await expect(picked.locator('[data-card="ST-001"]')).toContainText('Claude Code · default');
  await expect(picked.locator('[data-card="ST-001"]')).toContainText('spec Claude → build Codex');
  await expect(page.getByTestId('running')).toHaveText('1 running');
  const brief = (await h.state()).messages.at(-1)!;
  expect(brief.content).toContain('Spec writer for card ST-001');
  expect(brief.content).toContain('The button does nothing on iOS Safari.');

  await h.report('ST-001', 'done', 'Spec written to docs/specs/ST-001.md');
  const needs = column(page, 'Needs you');
  await expect(needs.locator('[data-card="ST-001"]')).toContainText('The spec is ready for your review.');
  await needs.getByRole('button', { name: /ST-001/ }).click();
  const card = page.getByRole('dialog', { name: /ST-001/ });
  await expect(card).toContainText('Spec written to docs/specs/ST-001.md');
  await card.getByRole('link', { name: 'Open in Inbox' }).click();
  await expect(page).toHaveURL(/\/inbox\//);
  await page.getByRole('button', { name: 'Approve the spec' }).click();

  // "Start building as soon as I approve" is off: the card waits in Draft at the build stage.
  await page.goto('/board/');
  await expect(column(page, 'Draft').locator('[data-card="ST-001"]')).toContainText('Next: Codex · build');
  await column(page, 'Draft').locator('[data-card="ST-001"]').dragTo(column(page, 'Ready'));
  await expect(column(page, 'Picked up').locator('[data-card="ST-001"]')).toContainText('Codex · default');
  const build = (await h.state()).messages.at(-1)!;
  expect(build.content).toContain('Builder for card ST-001');
  expect(build.content).toContain('The previous stage (Spec writer) reported:\nSpec written to docs/specs/ST-001.md');
  expect(build.options).toMatchObject({ permissionMode: 'acceptEdits' });

  await h.report('ST-001', 'done', 'Built on branch st-001; tests pass.');
  await expect(column(page, 'Done').locator('[data-card="ST-001"]')).toContainText('specced Claude · built Codex');
  const { dispatches } = await h.boardState();
  expect(dispatches.map((entry) => [entry.key, entry.role, entry.agent, entry.status])).toEqual([
    ['ST-001', 'spec', 'claude', 'finished'], ['ST-001', 'build', 'codex', 'finished'],
  ]);
});

test('drag and drop: Draft → Ready starts it, Picked up refuses drops, and the card drawer shows what happened', async ({ page, request }) => {
  const h = hub(request);
  await createBoard(page, request);
  await page.getByRole('button', { name: 'New card' }).click();
  await page.getByRole('dialog', { name: 'New card' }).getByLabel('Title').fill('Hero image');
  await page.getByRole('dialog', { name: 'New card' }).getByRole('button', { name: 'Add to Draft' }).click();
  const tile = column(page, 'Draft').locator('[data-card="ST-001"]');
  await expect(tile).toContainText('No agent yet · assigned on Ready');

  await tile.dragTo(column(page, 'Picked up'));
  await expect(page.locator('.form-error')).toContainText('Cards are picked up by the hub: drop it on Ready.');
  await column(page, 'Draft').locator('[data-card="ST-001"]').dragTo(column(page, 'Ready'));
  await expect(column(page, 'Picked up').locator('[data-card="ST-001"]')).toBeVisible();

  await h.report('ST-001', 'blocked', 'Which aspect ratio, 16:9 or 4:3?');
  await expect(column(page, 'Needs you').locator('[data-card="ST-001"]')).toContainText('Which aspect ratio');
  await column(page, 'Needs you').getByRole('button', { name: /ST-001/ }).click();
  const drawer = page.getByRole('dialog', { name: /ST-001/ });
  await expect(drawer.locator('.events')).toContainText('Worker reported blocked: Which aspect ratio, 16:9 or 4:3?');
  await expect(drawer.locator('.events')).toContainText('Hub moved it · Ready → Picked up');
  await expect(drawer.getByRole('link', { name: 'Open the worker’s session' })).toBeVisible();
  // Ready is refused while its question is open in the Inbox.
  await drawer.getByRole('button', { name: 'Ready', exact: true }).click();
  await expect(drawer.getByRole('alert')).toContainText('has an open item in your Inbox');
});

test('board settings: instructions, workers, a role\'s model, the plan-limit policy; gates stay on', async ({ page, request }) => {
  await createBoard(page, request);
  await page.getByRole('button', { name: 'Board settings' }).click();
  const settings = page.getByRole('region', { name: 'Board settings' });
  await settings.getByLabel('Instructions').fill('Keep changes small. Ask when unsure.');
  await settings.getByLabel('Workers running at once').fill('3');
  await settings.getByLabel('Builder model', { exact: true }).selectOption('gpt-6-sol');
  await settings.getByLabel('Spec writer agent').selectOption('codex');
  await expect(settings.getByLabel('Spec writer mode', { exact: true })).toHaveValue('acceptEdits');
  await settings.getByLabel('Spec writer agent').selectOption('claude');
  await settings.getByText('Switch to the other agent').click();
  await expect(settings.getByLabel('Orchestrator agent')).toBeDisabled();
  await expect(settings.getByText('Move to Needs you before pushing or opening a PR')).toBeVisible();
  await settings.getByRole('button', { name: 'Save changes' }).click();
  await expect(settings.getByRole('status')).toContainText('Saved.');

  await page.reload();
  await expect(settings.getByLabel('Instructions')).toHaveValue('Keep changes small. Ask when unsure.');
  await expect(settings.getByLabel('Workers running at once')).toHaveValue('3');
  await expect(settings.getByLabel('Builder model', { exact: true })).toHaveValue('gpt-6-sol');
  await expect(settings.getByRole('radio', { name: 'Switch to the other agent' })).toBeChecked();
});

test('the orchestrator: the first message starts it with the board context; the cards it creates appear on the board', async ({ page, request }) => {
  const h = hub(request);
  await createBoard(page, request);
  const panel = page.getByRole('complementary', { name: 'Orchestrator chat' });
  await panel.getByLabel('Message Claude Code').fill('Plan a login page');
  await panel.getByLabel('Message Claude Code').press('Enter');
  await expect(panel.getByRole('heading', { name: 'Orchestrator' })).toBeVisible();
  await expect(panel.locator('.bubble')).toHaveText('Plan a login page');
  const first = (await h.state()).messages.at(-1)!;
  expect(first.content).toContain('You are the orchestrator of an Agent Hub board.');
  expect(first.content).toContain('[Agent Hub board context]');
  expect(first.content.endsWith('Plan a login page')).toBe(true);

  await h.orchestratorTool('create_card', { title: 'Login form', stages: ['spec', 'build'] });
  await h.orchestratorTool('create_card', { title: 'Password reset', waits_on: ['ST-001'] });
  await expect(column(page, 'Draft').locator('[data-card="ST-001"]')).toContainText('Login form');
  await h.orchestratorTool('move_card', { key: 'ST-002', to: 'ready' });
  await expect(column(page, 'Ready').locator('[data-card="ST-002"]')).toContainText('waits on ST-001');
  expect((await h.boardState()).dispatches).toEqual([]);
});
