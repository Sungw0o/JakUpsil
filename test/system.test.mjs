import test from 'node:test';
import assert from 'node:assert/strict';
import { freemem, totalmem } from 'node:os';
import { memoryUsage } from '../server.mjs';

const fallback = () => Math.round(100 * (1 - freemem() / totalmem()));
const inRange = value => assert.ok(Math.abs(value - fallback()) <= 2, `${value} vs ${fallback()}`);

test('macOS memory usage comes from the kernel free level', () => {
  assert.equal(memoryUsage('darwin', () => '64\n'), 36);
  assert.equal(memoryUsage('darwin', () => '0'), 100);
  assert.equal(memoryUsage('darwin', () => '100'), 0);
});

test('macOS falls back to freemem when the level is unreadable', () => {
  inRange(memoryUsage('darwin', () => ''));
  inRange(memoryUsage('darwin', () => '101'));
  inRange(memoryUsage('darwin', () => 'error'));
  inRange(memoryUsage('darwin', () => { throw Error('no sysctl'); }));
});

test('other platforms keep the freemem formula', () => {
  inRange(memoryUsage('win32', () => '64'));
});
