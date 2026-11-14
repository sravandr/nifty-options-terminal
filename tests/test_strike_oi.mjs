import test from 'node:test';
import assert from 'node:assert/strict';
import { compactOi, moneyness, renderStrikeOiCard, strikeOiChart, strikeOiLines } from '../dist/strike-oi.js';

const data = {atm: 25200, strikes: [25050, 25100, 25150, 25200, 25250, 25300, 25350], series: [
  {time: 1000, oi: [[100, 900], [200, 800], [300, 700], [400, 600], [500, 500], [600, 400], [700, 300]]},
  {time: 1180, oi: [[110, 950], null, [330, 650], [480, 600], [520, 450], [600, 400], [700, 330]]},
  {time: 3000, oi: [[120, 990], [260, 760], [360, 640], [500, 610], [560, 420], [610, 410], [690, 320]]},
]};

test('moneyness tags CE strikes below ATM and PE strikes above ATM as ITM', () => {
  assert.equal(moneyness(25200, 25200, 'CE', 50).tag, 'ATM');
  assert.equal(moneyness(25100, 25200, 'CE', 50).tag, 'ITM 2');
  assert.equal(moneyness(25100, 25200, 'PE', 50).tag, 'OTM 2');
  assert.equal(moneyness(25350, 25200, 'PE', 50).tag, 'ITM 3');
});

test('strike lines carry latest OI and change from each strike\'s first saved value', () => {
  const ce = strikeOiLines(data, 'CE');
  assert.equal(ce.length, 7);
  assert.equal(ce[3].tag, 'ATM');
  assert.equal(ce[3].latest, 500);
  assert.equal(ce[3].change, 100);
  assert.equal(ce[1].values[1].value, null, 'a missing strike stays empty');
  assert.equal(ce[1].change, 60);
  const pe = strikeOiLines(data, 'PE', 'change');
  assert.deepEqual(pe[0].values.map(point => point.value), [0, 50, 90]);
  assert.equal(pe[0].tag, 'OTM 3');
});

test('chart draws one group per strike, ATM last, and leaves collection gaps open', () => {
  const svg = strikeOiChart(strikeOiLines(data, 'CE'), {side: 'CE'});
  assert.equal((svg.match(/<g>/g) || []).length, 7);
  assert.match(svg, /CE 25200 · ATM<\/title>[^]*$/);
  assert.ok(svg.lastIndexOf('25200 · ATM') > svg.lastIndexOf('25050 · ITM 3'));
  // The 30-minute gap after 1180 splits every line into a path plus a lone point.
  assert.ok((svg.match(/<circle/g) || []).length >= 6);
  assert.equal(strikeOiChart([], {}), '');
});

test('card offers the OI / change toggle and degrades without FYERS', () => {
  const html = renderStrikeOiCard({strikeOi: data, sessionStart: 900, sessionEnd: 4000}, {mode: 'change'});
  assert.match(html, /data-action="oi-strike-mode" data-value="change" class="active"/);
  assert.match(html, /CALLS · CE OI CHANGE/);
  assert.match(html, /3 snapshots/);
  assert.match(renderStrikeOiCard(null, {live: false}), /Available with FYERS chain snapshots/);
  assert.equal(compactOi(1234567), '12.3L');
  assert.equal(compactOi(-25000), '−25.0K');
});
