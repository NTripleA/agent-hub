import assert from 'node:assert/strict';
import test from 'node:test';

import { parsePower } from '../src/power.js';

const display = (types: string[]) => JSON.stringify({ SPDisplaysDataType: [{ spdisplays_ndrvs: types.map((type) => ({ spdisplays_connection_type: type })) }] });
const batt = (source: 'AC Power' | 'Battery Power', percent = 92) => `Now drawing from '${source}'\n -InternalBattery-0 (id=1)\t${percent}%; discharging; present: true`;
const lid = (closed: boolean) => `  |   "AppleClamshellCausesSleep" = No\n  |   "AppleClamshellState" = ${closed ? 'Yes' : 'No'}`;

test('closing the lid: sleeps on battery, sleeps on power without a display, stays awake on power with one', () => {
  const battery = parsePower({ batt: batt('Battery Power', 80), clamshell: lid(false), displaysJson: display(['spdisplays_internal']) }, true);
  assert.deepEqual([battery.source, battery.batteryPercent, battery.lidCloseSleeps, battery.externalDisplays], ['battery', 80, true, 0]);
  assert.match(battery.verdict, /On battery: closing the lid puts the Mac to sleep/);

  const power = parsePower({ batt: batt('AC Power'), clamshell: lid(false), displaysJson: display(['spdisplays_internal']) }, true);
  assert.equal(power.lidCloseSleeps, true);
  assert.match(power.verdict, /without an external display/);

  const docked = parsePower({ batt: batt('AC Power'), clamshell: lid(true), displaysJson: display(['spdisplays_internal', 'spdisplays_displayport']) }, true);
  assert.deepEqual([docked.lidCloseSleeps, docked.lidClosed, docked.externalDisplays], [false, true, 1]);
  assert.match(docked.verdict, /Lid closed on power with an external display: the Mac stays awake/);

  const off = parsePower({ batt: batt('AC Power'), clamshell: lid(false), displaysJson: display(['spdisplays_internal', 'spdisplays_hdmi']) }, false);
  assert.match(off.verdict, /Keep-awake is off/);

  const unknown = parsePower({ batt: '', clamshell: '', displaysJson: 'not json' }, true);
  assert.deepEqual([unknown.source, unknown.lidCloseSleeps, unknown.lidClosed], ['unknown', null, null]);
});
