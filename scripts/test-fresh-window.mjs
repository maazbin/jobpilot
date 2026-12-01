import assert from 'node:assert/strict';
import { freshPostedAt, FRESH_HOURS, aggregatorClock } from '../src/mcp/sources.js';

assert.equal(FRESH_HOURS, 24);
assert.equal(freshPostedAt(''), false);
assert.equal(freshPostedAt(null), false);
assert.equal(freshPostedAt(new Date().toISOString()), true);
assert.equal(freshPostedAt(new Date(Date.now() - 23 * 3600e3).toISOString()), true);
assert.equal(freshPostedAt(new Date(Date.now() - 25 * 3600e3).toISOString()), false);
const feed = Date.now();
const may = Date.parse('2026-05-13T00:00:00.000Z');
assert.equal(aggregatorClock(feed, null), feed);
assert.equal(aggregatorClock(feed, may), may);
assert.equal(Number.isFinite(aggregatorClock(feed, NaN)), false);
console.log('fresh window ok');
