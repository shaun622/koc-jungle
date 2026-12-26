// Isolated synthetic fixture only; no event backend or user browser profile.
import { chromium, webkit } from 'playwright';
import assert from 'node:assert/strict';
const base = process.env.SCOREBOARD_CHECK_URL || 'http://127.0.0.1:4183';
const browser = process.env.KOC_BROWSER_CHANNEL === 'webkit'
  ? await webkit.launch({ executablePath: process.env.KOC_WEBKIT_EXECUTABLE })
  : await chromium.launch({ channel: process.env.KOC_BROWSER_CHANNEL || 'msedge', headless: true });
const context = await browser.newContext({ serviceWorkers: 'block' });
await context.route('**/*', route => {
  const url = new URL(route.request().url());
  return url.origin === base || (!process.env.KOC_OFFLINE_FONTS && ['fonts.googleapis.com', 'fonts.gstatic.com'].includes(url.hostname))
    ? route.continue() : route.abort();
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', error => errors.push(error.message));
const settle = async () => {
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(() => document.getAnimations().forEach(animation => {
    if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
  }));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
};
const inspect = () => page.evaluate(() => {
  const problems = [];
  const main = document.querySelector('.tv-main').getBoundingClientRect();
  const lower = document.querySelector('.tv-lower').getBoundingClientRect();
  const timer = document.querySelector('[role=timer]').getBoundingClientRect();
  if (lower.height < main.height * .5) problems.push('side courts and timer collapsed');
  if (timer.height < Math.min(60, innerHeight * .12)) problems.push('timer too small');
  for (const button of document.querySelectorAll('.tv-tie-btn,.tv-score-btn')) {
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (!button.contains(hit)) problems.push('blocked: ' + button.ariaLabel);
    if (rect.height < Math.min(14, innerHeight * .03)) problems.push('collapsed: ' + button.outerHTML.slice(0,90));
    if (button.matches('.tv-zero-confirm') && (rect.height > 60 || button.scrollWidth > button.clientWidth + 1))
      problems.push('incorrectly sized: ' + button.ariaLabel);
  }
  if (document.documentElement.scrollWidth > innerWidth + 1 || document.documentElement.scrollHeight > innerHeight + 1) problems.push('document scroll');
  for (const panel of document.querySelectorAll('.tv-courts-col,.tv-lb-list')) {
    if (panel.scrollHeight > panel.clientHeight + 1) problems.push(`panel scroll: ${panel.className}`);
  }
  for (const element of document.querySelectorAll('.tv-court-name,.tv-court-team-name,.tv-lb-players,.tv-centre-team-name,.tv-timer-value,.tv-score-btn,.tv-court-score,.tv-centre-score,.tv-tie-btn')) {
    const host = element.closest('.tv-court-row,.tv-lb-row,.tv-centre,.night-timer,.tv-court,.tv-centre-tie');
    if (!host) { problems.push('control outside court: ' + element.ariaLabel); continue; }
    const bounds = host.getBoundingClientRect();
    let text = element.getBoundingClientRect();
    if (element.tagName !== 'BUTTON') {
      const range = document.createRange(); range.selectNodeContents(element);
      text = range.getBoundingClientRect();
    }
    if (text.left < bounds.left - 1 || text.right > bounds.right + 1 || text.top < bounds.top - 1 || text.bottom > bounds.bottom + 1) problems.push(`${element.className}: ${element.textContent}`);
  }
  return problems;
});
let checked = 0;
try {
  for (const teams of [6,14,16]) for (const theme of ['dark','light']) {
    await page.goto(`${base}/scripts/design-check.html?page=display&teams=${teams}&theme=${theme}`);
    await page.locator('.tv-display--quiet').waitFor();
    const initial = await page.evaluate(async () => (await import('/src/store/eventStore.ts')).useEventStore.getState().event);
    for (const [width, height] of [[1960,1152],[1920,1080],[1366,768],[1366,610],[1180,820],[1024,768],[1024,650],[844,390]]) {
      await page.setViewportSize({ width, height });
      await page.evaluate(async event => (await import('/src/store/eventStore.ts')).useEventStore.setState({ event }), initial);
      await settle();
      assert.equal(await page.locator('.tv-lb-row').count(), teams);
      assert.equal(await page.locator('.tv-score-btn:visible').count(), teams * 2);
      assert.equal(await page.locator('.tv-court-team-label:visible').count(), teams - 2, 'Keep team names above the player names, including dense columns');
      assert.deepEqual(await inspect(), [], `${width}x${height}, ${teams} teams, ${theme}`); checked++;
      // The ordinary fixture has scores. Recreate a new round before anyone has touched a score.
      await page.evaluate(async () => {
        const store = (await import('/src/store/eventStore.ts')).useEventStore;
        const event = structuredClone(store.getState().event);
        const round = event.rounds.at(-1);
        event.rounds = [round];
        round.index = 1;
        round.startedAt = round.pausedAt = undefined;
        round.matches.forEach(match => { match.scoreA = match.scoreB = 0; match.resultEntered = false; });
        store.setState({ event });
      });
      await settle();
      const zero = page.getByRole('button', { name: /^Confirm played 0–0 on / });
      assert.equal(await zero.count(), teams / 2);
      assert.deepEqual(await inspect(), [], `Unscored: ${width}x${height}, ${teams} teams, ${theme}`); checked++;
      await page.getByRole('button', { name: 'Confirm played 0–0 on Court 1' }).click();
      await settle();
      assert.equal(await zero.count(), teams / 2 - 1);
      assert.deepEqual(await inspect(), [], `Mixed: ${width}x${height}, ${teams} teams, ${theme}`); checked++;
      // Worst-case dense board: every court tied and showing its winner picker.
      await page.evaluate(async () => {
        const store = (await import('/src/store/eventStore.ts')).useEventStore;
        const event = structuredClone(store.getState().event);
        event.rounds.at(-1).matches.forEach(match => { match.scoreA = 10; match.scoreB = 10; match.resultEntered = true; });
        store.setState({ event });
      });
      await settle();
      assert.deepEqual(await inspect(), [], `Ties: ${width}x${height}, ${teams} teams, ${theme}`); checked++;
    }
  }
  await page.setViewportSize({ width:1024, height:768 });
  await page.goto(`${base}/scripts/design-check.html?page=display&teams=16&theme=dark`);
  await page.locator('.tv-display--quiet').waitFor(); await settle();
  const group = page.locator('.tv-centre-score-group').first();
  const before = Number(await group.locator('.tv-centre-score').textContent());
  await group.locator('button').last().focus(); await page.keyboard.press('Enter');
  assert.equal(Number(await group.locator('.tv-centre-score').textContent()), before + 1);
  await group.locator('button').first().click();
  assert.equal(Number(await group.locator('.tv-centre-score').textContent()), before);
  await page.getByRole('button', { name:/Resume/i }).click();
  await page.getByRole('button', { name:/Pause/i }).waitFor();
  await page.getByRole('button', { name:/Pause/i }).click();
  // Landscape/portrait transition uses the existing readable phone/tablet view.
  await page.setViewportSize({ width:390, height:844 });
  await page.locator('.mobile-display').waitFor();
  assert.equal(await page.locator('.mobile-court').count(), 8);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
  await page.setViewportSize({ width:1024, height:768 });
  await page.locator('.tv-display--quiet').waitFor(); await settle();
  assert.deepEqual(await inspect(), [], 'Return to landscape');
  assert.deepEqual(errors, []);
  console.log(`${checked} layout checks passed with mouse/keyboard scoring, timer controls and portrait/landscape transition.`);
} finally { await browser.close(); }
