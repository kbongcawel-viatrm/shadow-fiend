import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateRequest, normalizeHost, validatePolicy } from '../src/policy.js';

test('normalizes host casing and trailing dot', () => {
  assert.equal(normalizeHost('Example.COM.'), 'example.com');
});

test('blocks exact and subdomain host matches but not suffix lookalikes', () => {
  const policy = { blockedHosts: ['example.com'] };
  assert.equal(evaluateRequest(new Request('https://example.com/'), policy).action, 'block');
  assert.equal(evaluateRequest(new Request('https://a.example.com/'), policy).action, 'block');
  assert.equal(evaluateRequest(new Request('https://notexample.com/'), policy).action, 'allow');
});

test('allowlist blocks hosts not explicitly covered', () => {
  const policy = { allowedHosts: ['home-security.uk'] };
  assert.equal(evaluateRequest(new Request('https://api.home-security.uk/'), policy).action, 'allow');
  assert.equal(evaluateRequest(new Request('https://evil.test/'), policy).reason, 'host_not_allowlisted');
});

test('blocks configured methods and path prefixes', () => {
  const policy = { blockedMethods: ['TRACE'], blockedPaths: ['/private'] };
  assert.equal(evaluateRequest({ url: 'https://example.com/', method: 'TRACE' }, policy).reason, 'blocked_method');
  assert.equal(evaluateRequest(new Request('https://example.com/private/key'), policy).reason, 'blocked_path');
  assert.equal(evaluateRequest(new Request('https://example.com/privateer'), policy).action, 'allow');
});

test('accepts valid policy and rejects malformed collections', () => {
  assert.equal(validatePolicy({ blockedHosts: ['example.com'] }), null);
  assert.match(validatePolicy({ blockedHosts: 'example.com' }), /blockedHosts/);
  assert.match(validatePolicy({ allowedHosts: [''] }), /allowedHosts/);
});
