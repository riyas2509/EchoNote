import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';

process.env.ECHONOTE_SKIP_AUTO_START = 'true';

const { isApprovedCorsOrigin, isApprovedEchoNoteCloudRunOrigin, parseConfiguredCorsOrigins, createCorsMiddleware } = await import('../server.ts');

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => void | Promise<void>) {
  try {
    await fn();
    passed++;
    console.log(`  PASS: ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  FAIL: ${name}: ${err?.message || err}`);
  }
}

function invokeCorsPreflight(
  origin: string | undefined,
  env: string,
  customOrigins: string[] = []
): Promise<{ status: number; headers: Record<string, string> }> {
  return new Promise((resolve) => {
    const middleware = createCorsMiddleware(env, customOrigins);
    const headers: Record<string, string> = {};
    const req: any = {
      method: 'OPTIONS',
      headers: origin !== undefined ? { origin, 'access-control-request-method': 'POST' } : {},
    };
    const res: any = {
      statusCode: 200,
      setHeader(k: string, v: string) {
        headers[k.toLowerCase()] = String(v);
      },
      getHeader(k: string) {
        return headers[k.toLowerCase()];
      },
      end() {
        resolve({ status: this.statusCode, headers });
      },
    };
    middleware(req, res, () => resolve({ status: res.statusCode, headers }));
  });
}

await runTest('1. Approved staging origins are allowed in staging', () => {
  const allowed = [
    'https://echonote-staging.vercel.app',
    'https://echonote-stage.vercel.app',
    'https://echonote-staging.web.app',
    'https://echonote-staging.firebaseapp.com',
    'https://echonote-staging-3fgo4kkjgq-uw.a.run.app',
    'https://b15-verify---echonote-staging-3fgo4kkjgq-uw.a.run.app',
  ];
  for (const origin of allowed) {
    assert.strictEqual(isApprovedCorsOrigin(origin, 'staging'), true, `Expected ${origin} to be allowed in staging`);
  }
});

await runTest('2. Production origins are rejected in staging', () => {
  const prodOrigins = [
    'https://echonote-2509.web.app',
    'https://echonote-2509.firebaseapp.com',
    'https://echonote-25.vercel.app',
    'https://echonote.vercel.app',
    'https://echotechai.in',
    'https://www.echotechai.in',
    'https://echonote-zfo2izdqla-uw.a.run.app',
  ];
  for (const origin of prodOrigins) {
    assert.strictEqual(isApprovedCorsOrigin(origin, 'staging'), false, `Expected prod origin ${origin} to be rejected in staging`);
    assert.strictEqual(isApprovedCorsOrigin(origin, 'production'), true, `Expected prod origin ${origin} to be allowed in production`);
  }
});

await runTest('3. Broad *.google.com, attacker, and dev localhost origins are rejected in staging', () => {
  const rejected = [
    'https://google.com',
    'https://evil.google.com',
    'https://attacker.vercel.app',
    'https://evil.example.com',
    'http://localhost:3000',
    'http://127.0.0.1:5173',
  ];
  for (const origin of rejected) {
    assert.strictEqual(isApprovedCorsOrigin(origin, 'staging'), false, `Expected ${origin} to be rejected in staging`);
  }
});

await runTest('4. Missing, null, empty, and malformed Origin headers handled safely', () => {
  assert.strictEqual(isApprovedCorsOrigin(undefined, 'staging'), true, 'No Origin header (non-browser/same-origin) allowed');
  assert.strictEqual(isApprovedCorsOrigin('null', 'staging'), false, '"null" origin rejected');
  assert.strictEqual(isApprovedCorsOrigin('', 'staging'), true, 'Empty undefined-equivalent origin');
  assert.strictEqual(isApprovedCorsOrigin('not-a-valid-url', 'staging'), false, 'Malformed origin rejected');
  assert.strictEqual(isApprovedCorsOrigin('javascript:alert(1)', 'staging'), false, 'Non-HTTP(S) scheme rejected');
});

await runTest('5. Preflight OPTIONS sets ACAO, credentials, and Vary for approved staging origin and omits ACAO for unapproved', async () => {
  const ok = await invokeCorsPreflight('https://echonote-staging.vercel.app', 'staging');
  assert.strictEqual(ok.status, 204);
  assert.strictEqual(ok.headers['access-control-allow-origin'], 'https://echonote-staging.vercel.app');
  assert.strictEqual(ok.headers['access-control-allow-credentials'], 'true');
  assert.ok((ok.headers['vary'] || '').toLowerCase().includes('origin'));

  const blocked = await invokeCorsPreflight('https://echonote-2509.web.app', 'staging');
  assert.strictEqual(blocked.headers['access-control-allow-origin'], undefined);
});

await runTest('6. Development mode still allows localhost and Cloud Run helper stays isolated', () => {
  assert.strictEqual(isApprovedCorsOrigin('http://localhost:5173', 'development'), true);
  assert.strictEqual(isApprovedCorsOrigin('https://evil.google.com', 'development'), false);
  assert.strictEqual(isApprovedEchoNoteCloudRunOrigin('https://echonote-staging-3fgo4kkjgq-uw.a.run.app', 'staging'), true);
  assert.strictEqual(isApprovedEchoNoteCloudRunOrigin('https://echonote-zfo2izdqla-uw.a.run.app', 'staging'), false);
});

await runTest('7. GET /api/payment/config-status omits hasSecret, prefix, and runtime internals', () => {
  const serverSource = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
  const startIdx = serverSource.indexOf('app.get("/api/payment/config-status"');
  const endIdx = serverSource.indexOf('async function resolveUserContext', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'Could not locate /api/payment/config-status handler');
  const handlerBlock = serverSource.slice(startIdx, endIdx);

  assert.ok(!handlerBlock.includes('hasSecret'), '/api/payment/config-status must not expose hasSecret');
  assert.ok(!handlerBlock.includes('prefix'), '/api/payment/config-status must not expose plan prefix');
  assert.ok(!handlerBlock.includes('K_REVISION'), '/api/payment/config-status must not expose K_REVISION');
  assert.ok(!handlerBlock.includes('K_SERVICE'), '/api/payment/config-status must not expose K_SERVICE');
  assert.ok(handlerBlock.includes('keyConfigured'), '/api/payment/config-status must preserve keyConfigured');
  assert.ok(handlerBlock.includes('keyMode'), '/api/payment/config-status must preserve keyMode');
});

await runTest('8. Production origins in staging customOrigins are rejected (isolation cannot be bypassed)', () => {
  const poisonedStagingCustomOrigins = [
    'https://echonote-25.vercel.app',
    'https://echonote.vercel.app',
    'https://echonote-2509.web.app',
    'https://echonote-2509.firebaseapp.com',
    'https://echotechai.in',
    'https://www.echotechai.in',
    'https://echonote-zfo2izdqla-uw.a.run.app',
    'https://candidate---echonote-zfo2izdqla-uw.a.run.app',
  ];
  for (const origin of poisonedStagingCustomOrigins) {
    assert.strictEqual(
      isApprovedCorsOrigin(origin, 'staging', poisonedStagingCustomOrigins),
      false,
      `Expected production origin ${origin} to be rejected in staging even when present in customOrigins`
    );
  }
});

await runTest('9. Staging origins in production customOrigins are rejected (isolation cannot be bypassed)', () => {
  const poisonedProdCustomOrigins = [
    'https://echonote-staging.vercel.app',
    'https://echonote-stage.vercel.app',
    'https://echonote-staging.web.app',
    'https://echonote-staging.firebaseapp.com',
    'https://echonote-staging-3fgo4kkjgq-uw.a.run.app',
    'https://candidate---echonote-staging-3fgo4kkjgq-uw.a.run.app',
  ];
  for (const origin of poisonedProdCustomOrigins) {
    assert.strictEqual(
      isApprovedCorsOrigin(origin, 'production', poisonedProdCustomOrigins),
      false,
      `Expected staging origin ${origin} to be rejected in production even when present in customOrigins`
    );
  }
});

await runTest('10. Legitimate environment-specific custom domains are accepted and malformed custom origins rejected', () => {
  const stagingCustom = ['https://preview.staging-partner.example'];
  const prodCustom = ['https://app.enterprise-customer.example'];

  assert.strictEqual(isApprovedCorsOrigin('https://preview.staging-partner.example', 'staging', stagingCustom), true);
  assert.strictEqual(isApprovedCorsOrigin('https://preview.staging-partner.example/', 'staging', stagingCustom), true);
  assert.strictEqual(isApprovedCorsOrigin('https://app.enterprise-customer.example', 'production', prodCustom), true);

  // Strict trailing-slash policy on requested origin
  assert.strictEqual(isApprovedCorsOrigin('https://custom.example.com/', 'staging', ['https://custom.example.com']), true);
  assert.strictEqual(isApprovedCorsOrigin('https://custom.example.com//', 'staging', ['https://custom.example.com']), false);
  assert.strictEqual(isApprovedCorsOrigin('https://custom.example.com///', 'staging', ['https://custom.example.com']), false);

  const malformedCustom = [
    'null',
    'not-a-url',
    'javascript:alert(1)',
    'ftp://files.example.com',
    'https://user:pass@custom.example.com',
    'https://custom.example.com/with/path',
    'https://custom.example.com?query=1',
    'https://custom.example.com#hash',
    'https://valid.partner.example//',
    'https://valid.partner.example///',
  ];
  for (const bad of malformedCustom) {
    assert.strictEqual(
      isApprovedCorsOrigin(bad, 'staging', malformedCustom),
      false,
      `Expected malformed custom origin "${bad}" to be rejected`
    );
  }
});

await runTest('11. Invalid customOrigins entries (including multiple trailing slashes) do not approve valid requested origin', () => {
  const invalidCustomEntries = [
    'https://valid.partner.example//',
    'https://valid.partner.example///',
    'https://valid.partner.example/path',
    'https://valid.partner.example?foo=bar',
    'https://valid.partner.example#frag',
    'https://user:pass@valid.partner.example',
    'ftp://valid.partner.example',
    'null',
    'not-a-url',
  ];
  assert.strictEqual(
    isApprovedCorsOrigin('https://valid.partner.example', 'staging', invalidCustomEntries),
    false,
    'Valid requested origin must NOT be approved when customOrigins contains only malformed entries'
  );
  assert.strictEqual(
    isApprovedCorsOrigin('https://valid.partner.example', 'staging', [...invalidCustomEntries, 'https://valid.partner.example/']),
    true,
    'Valid requested origin must be approved when a valid single-root-slash customOrigin entry is present'
  );
});

await runTest('12. Environment-configured ALLOWED_ORIGINS parsing preserves raw entries without repairing trailing slashes', () => {
  const rawEnv = [
    '  https://partner.staging.example  ',
    '',
    'https://partner2.staging.example/',
    'https://bad-double.example//',
    'https://bad-triple.example///',
    'https://bad-path.example/sub',
    'https://bad-query.example?a=1',
    'https://bad-hash.example#x',
    'https://u:p@bad-cred.example',
    'ftp://bad-scheme.example',
  ].join(',');

  const parsed = parseConfiguredCorsOrigins(rawEnv);
  assert.strictEqual(parsed.length, 9, 'Empty entries must be filtered while raw non-empty entries are preserved');

  assert.strictEqual(isApprovedCorsOrigin('https://partner.staging.example', 'staging', parsed), true);
  assert.strictEqual(isApprovedCorsOrigin('https://partner2.staging.example', 'staging', parsed), true);
  assert.strictEqual(isApprovedCorsOrigin('https://partner2.staging.example/', 'staging', parsed), true);

  assert.strictEqual(isApprovedCorsOrigin('https://bad-double.example', 'staging', parsed), false);
  assert.strictEqual(isApprovedCorsOrigin('https://bad-double.example//', 'staging', parsed), false);
  assert.strictEqual(isApprovedCorsOrigin('https://bad-triple.example', 'staging', parsed), false);
  assert.strictEqual(isApprovedCorsOrigin('https://bad-triple.example///', 'staging', parsed), false);
  assert.strictEqual(isApprovedCorsOrigin('https://bad-path.example', 'staging', parsed), false);
  assert.strictEqual(isApprovedCorsOrigin('https://bad-query.example', 'staging', parsed), false);
  assert.strictEqual(isApprovedCorsOrigin('https://bad-hash.example', 'staging', parsed), false);
  assert.strictEqual(isApprovedCorsOrigin('https://bad-cred.example', 'staging', parsed), false);
  assert.strictEqual(isApprovedCorsOrigin('ftp://bad-scheme.example', 'staging', parsed), false);
});

await runTest('13. Actual Express createCorsMiddleware enforces strict origin validation at production boundary', async () => {
  const stagingCustom = ['https://custom.example.com', 'https://echonote-25.vercel.app', 'https://echonote-2509.web.app'];
  const prodCustom = ['https://custom.example.com', 'https://echonote-staging.vercel.app', 'https://echonote-staging.web.app'];

  const acceptedExact = await invokeCorsPreflight('https://custom.example.com', 'staging', stagingCustom);
  assert.strictEqual(acceptedExact.headers['access-control-allow-origin'], 'https://custom.example.com');

  const acceptedSingleSlash = await invokeCorsPreflight('https://custom.example.com/', 'staging', stagingCustom);
  assert.strictEqual(acceptedSingleSlash.headers['access-control-allow-origin'], 'https://custom.example.com/');

  const rejectedOrigins = [
    'https://custom.example.com//',
    'https://custom.example.com///',
    'https://custom.example.com/path',
    'https://user:pass@custom.example.com',
    'https://custom.example.com?x=1',
    'https://custom.example.com#x',
    'https://echonote-25.vercel.app',
    'https://echonote-2509.web.app',
  ];
  for (const badOrigin of rejectedOrigins) {
    const res = await invokeCorsPreflight(badOrigin, 'staging', stagingCustom);
    assert.strictEqual(
      res.headers['access-control-allow-origin'],
      undefined,
      `Expected production CORS middleware in staging to reject ${badOrigin}`
    );
  }

  for (const stagingOrigin of ['https://echonote-staging.vercel.app', 'https://echonote-staging.web.app']) {
    const res = await invokeCorsPreflight(stagingOrigin, 'production', prodCustom);
    assert.strictEqual(
      res.headers['access-control-allow-origin'],
      undefined,
      `Expected production CORS middleware in production to reject ${stagingOrigin}`
    );
  }
});

console.log(`\nREM-03 Tests Summary: passed=${passed}, failed=${failed}`);
if (failed > 0) {
  process.exit(1);
}
