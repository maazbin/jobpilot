import assert from 'node:assert/strict';
import { freshPostedAt, FRESH_HOURS } from '../src/mcp/sources.js';

assert.equal(FRESH_HOURS, 24);
assert.equal(freshPostedAt(''), false);
assert.equal(freshPostedAt(null), false);
assert.equal(freshPostedAt(new Date().toISOString()), true);
assert.equal(freshPostedAt(new Date(Date.now() - 23 * 3600e3).toISOString()), true);
assert.equal(freshPostedAt(new Date(Date.now() - 25 * 3600e3).toISOString()), false);
console.log('fresh window ok');
