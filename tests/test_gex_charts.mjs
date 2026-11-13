import test from 'node:test';
import assert from 'node:assert/strict';
import { gammaCurveChart, gexSessionChart } from '../dist/gex-charts.js';

test('gamma curve uses modeled price coordinates and marks high and low', () => {
  const curve = [{spot: 100, net: -8}, {spot: 110, net: 4},
    {spot: 140, net: 12}, {spot: 160, net: -3}];
  const result = gammaCurveChart(curve, {flip: 107, spot: 125});
  assert.equal(result.high.spot, 140);
  assert.equal(result.low.spot, 100);
  assert.match(result.svg, /High: 140/);
  assert.match(result.svg, /Low: 100/);
  assert.match(result.svg, /font-size="8"/);
  assert.match(result.svg, /GEX flip 107/);
  assert.match(result.svg, /160<\/text>/);
  assert.equal((result.svg.match(/<text x=/g) || []).length, 12);
});

test('session chart keeps missing flip and collection outages open', () => {
  const start = 1_000_000;
  const points = [
    {time:start, flip:100, callWall:110},
    {time:start+180, flip:null, callWall:111},
    {time:start+360, flip:102, callWall:112},
    {time:start+1800, flip:103, callWall:113},
  ];
  const svg = gexSessionChart(points, ['flip','callWall']);
  assert.match(svg, /Session GEX levels chart/);
  assert.match(svg, /font-size="9"/);
  assert.match(svg, /font-family="Segoe UI, Arial, sans-serif"/);
  assert.equal((svg.match(/<path d=/g) || []).length, 1);
  assert.equal((svg.match(/<circle cx=/g) || []).length, 4);
  assert.doesNotMatch(svg, /NaN|Infinity/);
});

test('session exposure chart includes zero reference and signed sides', () => {
  const svg = gexSessionChart([
    {time:1_000_000, netGex:5, callGex:10, putGex:-5},
    {time:1_000_180, netGex:-2, callGex:7, putGex:-9},
  ], ['netGex','callGex','putGex'], {exposure:true});
  assert.match(svg, /Session gamma exposure chart/);
  assert.match(svg, /stroke-dasharray="4 4"/);
  assert.equal((svg.match(/<path d=/g) || []).length, 3);
});

test('GEX strike chart trims near-zero tails and labels without overlap', async () => {
  const { trimGexProfile } = await import('../dist/data.js');
  const { bars } = await import('../dist/charts.js');
  const profile = Array.from({ length: 101 }, (_, i) => {
    const strike = 20300 + i * 50, size = 100 * Math.exp(-Math.abs(strike - 22800) / 300);
    return { strike, call: size, put: -size / 2, net: size / 2 };
  });
  const trimmed = trimGexProfile(profile, [{ value: 23000 }, { value: 22700 }, { value: 22611 }, { value: 22811 }]);
  assert.ok(trimmed.length < 60 && trimmed.length > 20);
  assert.ok(trimmed[0].strike <= 22600 && trimmed.at(-1).strike >= 23000);
  // A level far out keeps its strike in range.
  assert.ok(trimGexProfile(profile, [{ value: 25000 }]).at(-1).strike >= 25000);
  const svg = bars(profile.map(p => ({ label: String(p.strike), strike: p.strike, value: p.net })), 740, 310, []);
  const xs = [...svg.matchAll(/<text x="([\d.]+)"[^>]*>(\d+)</g)].map(m => [Number(m[1]), Number(m[2])]);
  assert.ok(xs.length >= 8 && xs.length <= 16);
  for (let i = 1; i < xs.length; i++) assert.ok(xs[i][0] - xs[i - 1][0] >= 40, 'labels at least 40 units apart');
  assert.ok(xs.every(([, strike]) => strike % 100 === 0), 'labels land on round strikes');
});
